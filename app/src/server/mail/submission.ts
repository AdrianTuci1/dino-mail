/**
 * SMTP submission server: authenticated mail clients (Apple Mail, Thunderbird,
 * any MUA) hand us a composed message and we relay it through `sendMail()`.
 *
 * This is deliberately separate from the inbound listener in smtp.ts:
 *   - inbound (SMTP_IN_PORT, default 2525, port 25 in production) accepts mail
 *     from other servers: no AUTH, files into the Inbox;
 *   - submission (SUBMISSION_PORT, default 2587) is for our own users: AUTH is
 *     required (PLAIN/LOGIN), the body is parsed and passed to the outbound
 *     provider path, which also stores the Sent copy.
 *
 * Auth goes through `auth/app-passwords.verify()`, so an account password or a
 * revocable app password works. TLS: with certificates configured the plain
 * listener offers STARTTLS (587) and a second listener speaks implicit TLS
 * (465), so Apple Mail and other MUAs can authenticate safely; without
 * certificates the listener keeps the old plaintext behaviour for localhost and
 * private networks. AUTH is refused on a plaintext socket whenever TLS is
 * configured (`SUBMISSION_TLS_MODE=both|starttls`), and `implicit` mode does not
 * start a plaintext listener at all. Auth failures are throttled (shared with
 * IMAP) and concurrent connections are capped per IP. See listener-tls.ts and
 * docs/imap.md for the env variables and limits.
 *
 * Attachments: the submitted MIME is decoded by postal-mime, so its attachment
 * parts are passed to `sendMail()` as `OutgoingAttachment`s (the providers must
 * send them, and the Sent copy must contain them) and then linked into the
 * content-addressed attachment store with the same helper the composer route
 * uses (`persistOutgoingAttachments`). Linking is best-effort: a store failure
 * leaves the Sent copy readable through its raw MIME, exactly like every other
 * write path. The outbound send caps still apply (10 files / 5 MiB total), so an
 * oversized submission is rejected with a 552 instead of being silently
 * stripped of its attachments.
 *
 * Node-only: smtp-server + postal-mime + the SQLite store.
 */

import {SMTPServer, type SMTPServerSession, type SMTPServerDataStream} from 'smtp-server';
import PostalMime, {type Email as ParsedEmail} from 'postal-mime';
import {verify} from '../auth/app-passwords.js';
import {
  checkAuthThrottle,
  recordAuthFailure,
  recordAuthSuccess,
} from './auth-rate-limit.js';
import {IpConnectionLimiter} from './connection-limit.js';
import {attachmentPartsFromMime, persistOutgoingAttachments, toBase64} from './attachments.js';
import {db} from './db.js';
import {loadDkimConfig, signRawMessage} from './dkim.js';
import {SendApiError} from './send/errors.js';
import {sendMail, type Outgoing, type SendResult} from './send/index.js';
import type {OutgoingAttachment} from './send/attachments.js';
import {
  implicitTlsEnabled,
  loadListenerTls,
  startTlsEnabled,
  type ListenerTlsConfig,
} from './listener-tls.js';

const DEFAULT_PORT = 2587;
const DEFAULT_MAX_SIZE = 25 * 1024 * 1024;
const DEFAULT_MAX_CONNECTIONS = 200;
/** Apple Mail/submission clients can hold more than one connection; 12 leaves headroom. */
const DEFAULT_MAX_CONNECTIONS_PER_IP = 12;

/** Reads a positive integer env override; invalid values keep the default. */
function readLimitEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`[submission] ignoring invalid ${name}="${raw}" (using ${fallback})`);
    return fallback;
  }
  return Math.min(value, max);
}

export interface SubmissionOptions {
  /** Defaults to SUBMISSION_PORT, then 2587. */
  port?: number;
  host?: string;
  maxSize?: number;
}

/** An SMTP error with an explicit reply code (smtp-server uses it verbatim). */
interface SmtpError extends Error {
  responseCode: number;
}

function smtpError(responseCode: number, message: string): SmtpError {
  const error = new Error(message) as SmtpError;
  error.responseCode = responseCode;
  return error;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ');
}

/**
 * True when the bytes start with a plausible RFC 5322 header block: at least one
 * `Name: value` line before the first blank line, and no NUL/NUL-ish binary.
 * postal-mime is very forgiving, so this catches "not a message at all" garbage.
 */
function looksLikeMimeMessage(raw: Buffer): boolean {
  if (raw.length === 0) return false;
  if (raw.includes(0)) return false;
  const headerEnd = raw.indexOf('\r\n\r\n') >= 0 ? raw.indexOf('\r\n\r\n') : raw.indexOf('\n\n');
  if (headerEnd <= 0) return false;
  const headerBlock = raw.subarray(0, headerEnd).toString('utf8');
  return /^(?:[A-Za-z0-9-]+:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*)$/m.test(headerBlock);
}

/** Reads the DATA stream, refusing to buffer more than `maxSize` bytes. */
function readStream(stream: SMTPServerDataStream, maxSize: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      // Keep draining the stream even when oversized so the client gets a reply
      // instead of a broken pipe, but stop retaining bytes.
      if (total <= maxSize) chunks.push(buffer);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/** Envelope recipients, falling back to the To: header for odd clients. */
function recipientsOf(parsed: ParsedEmail, session: SMTPServerSession): string[] {
  const isAddress = (address: string | undefined): address is string =>
    typeof address === 'string' && address.length > 0;
  const envelope = session.envelope.rcptTo.map(recipient => recipient.address).filter(isAddress);
  if (envelope.length > 0) return envelope;
  return (parsed.to ?? []).map(recipient => recipient.address).filter(isAddress);
}

/**
 * Parses the submitted MIME message and hands it to the outbound provider.
 * Throws SmtpError on anything we cannot accept.
 */
async function handleSubmission(
  stream: SMTPServerDataStream,
  session: SMTPServerSession,
  maxSize: number,
): Promise<SendResult> {
  const raw = await readStream(stream, maxSize);
  if (stream.sizeExceeded) throw smtpError(552, '5.3.4 Message exceeds the maximum allowed size');
  if (!looksLikeMimeMessage(raw)) throw smtpError(554, '5.6.0 Message is not a valid MIME message');

  let parsed: ParsedEmail;
  try {
    parsed = await new PostalMime().parse(raw);
  } catch (error) {
    throw smtpError(554, `5.6.0 Message could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const recipients = recipientsOf(parsed, session);
  if (recipients.length === 0) throw smtpError(550, '5.1.1 No recipients in the message envelope or headers');

  // Sign before storing the Sent copy so the stored message is the one a relay
  // would put on the wire. A bad key logs and degrades to an unsigned send.
  let signedRaw: Buffer | null = null;
  const dkim = loadDkimConfig();
  if (dkim) {
    try {
      signedRaw = await signRawMessage(raw, dkim);
    } catch (error) {
      console.warn(
        `[submission] DKIM signing failed, sending unsigned: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Attachments are decoded once here and travel as the same
  // `{filename, mimeType, contentBase64}` shape the composer uses: the provider
  // needs them on the wire, the Sent copy needs them in its raw MIME (otherwise
  // the links created below would point at payloads the stored message lacks),
  // and `persistOutgoingAttachments` decodes them straight back into the store.
  const attachmentParts = attachmentPartsFromMime(parsed.attachments);
  const attachments: OutgoingAttachment[] = attachmentParts.map(part => ({
    filename: part.info.filename,
    mimeType: part.info.mimeType,
    contentBase64: toBase64(part.bytes),
  }));

  const text = parsed.text ?? (parsed.html ? stripHtml(parsed.html) : '');
  const message: Outgoing = {
    to: recipients.join(', '),
    subject: parsed.subject?.trim() || '(no subject)',
    text,
    ...(parsed.html ? {html: parsed.html} : {}),
    ...(attachments.length > 0 ? {attachments} : {}),
  };

  // The authenticated account owns the Sent copy and is the From identity, so
  // sends from Apple Mail land in the right Sent folder and the From address is
  // the account's own address (what Resend expects for a verified domain).
  const authAccountId = typeof session.user === 'string' && session.user.length > 0 ? session.user : null;
  const authAccount = authAccountId
    ? (db.prepare('SELECT id, email FROM accounts WHERE id = ?').get(authAccountId) as unknown as
        | {id: string; email: string}
        | undefined)
    : undefined;
  const identity = authAccount ? {accountId: authAccount.id, fromAddress: authAccount.email} : undefined;

  let result: SendResult;
  try {
    result = await sendMail(message, identity);
  } catch (error) {
    // The send caps (10 files / 5 MiB total) and provider rejections are
    // SendApiErrors. Turn them into an SMTP reply instead of a generic
    // "submission failed", and never accept a message whose attachments were
    // dropped: the client must see the failure.
    if (error instanceof SendApiError) {
      const tooLarge = error.status === 413;
      throw smtpError(tooLarge ? 552 : 554, `${tooLarge ? '5.3.4' : '5.6.0'} ${error.message}`);
    }
    throw error;
  }

  // send/index.ts stores a Sent copy from the parsed fields. For the local
  // provider that copy is the only record of the message, so replace its raw with
  // the signed message: IMAP/UI then show the DKIM-Signature produced here.
  // For resend/smtp the provider composes its own wire message (Resend signs with
  // its own domain; the SMTP relay needs the `dkim` transport option wired in
  // send/index.ts), so leaving the stored raw unsigned would be more truthful.
  if (signedRaw && result.provider === 'local') {
    db.prepare('UPDATE messages SET raw = ?, size = ? WHERE id = ?').run(
      signedRaw.toString('utf8'),
      signedRaw.length,
      result.id,
    );
  } else if (signedRaw) {
    console.warn(
      `[submission] generated a DKIM-Signature for a ${result.provider} send; configure the ` +
        'nodemailer dkim transport option in send/index.ts for it to be applied on the wire',
    );
  }

  // Link the Sent copy's parts into the content-addressed store (the composer
  // and the Agent API do the same). The Sent copy is owned by whatever account
  // sendMail() stored it under, so read that back instead of assuming: SMTP
  // submission auth identifies the user but the send pipeline resolves its own
  // identity today. Best-effort by contract: the message row exists and its raw
  // MIME carries the parts either way.
  if (attachments.length > 0) {
    const owner = db
      .prepare('SELECT account_id FROM messages WHERE id = ?')
      .get(result.id) as unknown as {account_id: string} | undefined;
    if (owner) {
      try {
        await persistOutgoingAttachments(result.id, owner.account_id, attachments);
        console.log(
          `[submission] linked ${attachments.length} attachment(s) of Sent copy ${result.id} to the attachment store`,
        );
      } catch (error) {
        console.error(
          '[submission] attachments not stored for the Sent copy, raw MIME kept:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  return result;
}

/**
 * Starts the authenticated submission listener. Returns the SMTPServer so the
 * caller can close it on shutdown.
 */
export function startSubmissionServer({
  port = Number(process.env.SUBMISSION_PORT ?? DEFAULT_PORT),
  host = '0.0.0.0',
  maxSize = DEFAULT_MAX_SIZE,
}: SubmissionOptions = {}): SMTPServer[] {
  const tls = loadListenerTls('SUBMISSION');
  const useStartTls = startTlsEnabled(tls);
  const useImplicit = implicitTlsEnabled(tls);
  const servers: SMTPServer[] = [];
  const maxConnections = readLimitEnv('SUBMISSION_MAX_CONNECTIONS', DEFAULT_MAX_CONNECTIONS, 100_000);
  const maxConnectionsPerIp = readLimitEnv(
    'SUBMISSION_MAX_CONNECTIONS_PER_IP',
    DEFAULT_MAX_CONNECTIONS_PER_IP,
    10_000,
  );
  // Shared across the plain/STARTTLS and implicit-TLS listeners: one source
  // gets one submission connection budget whichever port it uses.
  const connectionLimiter = new IpConnectionLimiter(maxConnectionsPerIp);
  /** session id -> remote IP, so onClose only releases what onConnect reserved. */
  const acceptedConnections = new Map<string, string>();

  const createServer = (opts: {port: number; implicit: boolean; tls: ListenerTlsConfig | null}): SMTPServer => {
    const server = new SMTPServer({
      name: 'dino-mail-submission',
      // Implicit TLS is secure from the first byte; the plain listener starts in
      // clear text and upgrades with STARTTLS when a certificate is configured.
      secure: opts.implicit,
      ...(opts.tls ? {key: opts.tls.key, cert: opts.tls.cert} : {}),
      // With TLS available AUTH must happen after the upgrade. Without a
      // certificate we keep plaintext AUTH for localhost/private networks.
      allowInsecureAuth: opts.implicit || opts.tls === null,
      ...(opts.tls ? {} : {disabledCommands: ['STARTTLS'], hideSTARTTLS: true}),
      authMethods: ['PLAIN', 'LOGIN'],
      // Submission must never accept a message from an unauthenticated client.
      authOptional: false,
      authRequiredMessage: '5.7.0 Authentication required',
      size: maxSize,
      maxClients: maxConnections,
      onConnect(session, callback) {
        if (!connectionLimiter.tryAcquire(session.remoteAddress)) {
          console.warn(`[submission] connection limit reached for ${session.remoteAddress}`);
          callback(smtpError(421, '4.7.0 Too many connections from this IP, try again later'));
          return;
        }
        acceptedConnections.set(session.id, session.remoteAddress);
        callback();
      },
      onClose(session, callback) {
        const ip = acceptedConnections.get(session.id);
        if (ip !== undefined) {
          acceptedConnections.delete(session.id);
          connectionLimiter.release(ip);
        }
        callback();
      },
      onAuth(auth, session, callback) {
        // Defense in depth: a TLS-configured plain listener already refuses AUTH
        // before STARTTLS (allowInsecureAuth is off). Never accept credentials on
        // a socket that has not upgraded, even if the options ever drift.
        if (opts.tls && !session.secure) {
          callback(smtpError(538, '5.7.0 Must issue a STARTTLS command first'));
          return;
        }
        const username = typeof auth.username === 'string' ? auth.username : '';
        const password = typeof auth.password === 'string' ? auth.password : '';
        const attempt = {ip: session.remoteAddress, username};
        const throttle = checkAuthThrottle(attempt);
        if (!throttle.allowed) {
          const retryAfterSeconds = Math.max(1, Math.ceil(throttle.retryAfterMs / 1000));
          console.warn(
            `[submission] ${auth.method} auth throttled for ${username || '(empty)'} from ${session.remoteAddress} retryAfter=${retryAfterSeconds}s`,
          );
          callback(smtpError(454, '4.7.0 Too many failed authentication attempts, try again later'));
          return;
        }
        if (!username || !password) {
          recordAuthFailure(attempt);
          callback(smtpError(535, '5.7.8 Authentication credentials invalid'));
          return;
        }
        verify(username, password, 'smtp')
          .then(account => {
            if (!account) {
              recordAuthFailure(attempt);
              console.warn(`[submission] failed ${auth.method} auth for ${username} from ${session.remoteAddress}`);
              callback(smtpError(535, '5.7.8 Authentication credentials invalid'));
              return;
            }
            recordAuthSuccess(attempt);
            console.log(`[submission] ${auth.method} auth ok for ${account.email} from ${session.remoteAddress}`);
            callback(null, {user: account.id});
          })
          .catch(error => {
            console.error('[submission] auth error', error);
            callback(smtpError(454, '4.7.0 Temporary authentication failure'));
          });
      },
      onData(stream, session, callback) {
        if (!session.user) {
          // Defense in depth: authOptional is false, so smtp-server already rejects
          // MAIL/RCPT/DATA before this point.
          callback(smtpError(530, '5.7.0 Authentication required'));
          return;
        }
        handleSubmission(stream, session, maxSize)
          .then(result => {
            const to = session.envelope.rcptTo.map(recipient => recipient.address).join(', ');
            console.log(`[submission] accepted ${result.provider} message ${result.id} for ${to}`);
            callback(null, `Message accepted as ${result.id}`);
          })
          .catch(error => {
            console.error('[submission] submission failed', error);
            callback(error instanceof Error ? error : new Error(String(error)));
          });
      },
    });

    server.on('error', error => console.error('[submission] server error', error.message));
    server.listen(opts.port, host, () => {
      const dkim = loadDkimConfig();
      const tlsText = opts.implicit
        ? 'implicit TLS'
        : opts.tls
          ? 'STARTTLS available'
          : 'no STARTTLS';
      console.log(
        `[submission] listening on ${host}:${opts.port} (${tlsText}; AUTH PLAIN/LOGIN required; DKIM ${
          dkim ? 'enabled' : 'disabled'
        })`,
      );
      if (dkim) console.log(`[submission] DKIM signing as ${dkim.selector}._domainkey.${dkim.domain}`);
    });
    servers.push(server);
    return server;
  };

  const implicitPort = Number(process.env.SUBMISSION_TLS_PORT ?? 465);
  // A plaintext listener is only started when it either keeps plaintext on
  // purpose (no certificate: localhost/private-network fallback) or can upgrade
  // with STARTTLS. In implicit-only mode a plaintext AUTH listener would expose
  // credentials on a port that cannot upgrade, so it is not created at all.
  const servePlain = tls === null || useStartTls;
  const serveImplicit = useImplicit && tls !== null;

  if (!servePlain) {
    console.log(
      `[submission] SUBMISSION_TLS_MODE=implicit: no plaintext listener on ${host}:${port}; implicit TLS on ${host}:${
        implicitPort === port ? port : implicitPort
      }`,
    );
  }

  // Plain submission listener: 587 in production (2587 in dev). With a
  // certificate and mode starttls/both it offers STARTTLS; with no certificate
  // it keeps the dev plaintext fallback.
  if (servePlain) {
    createServer({port, implicit: false, tls: useStartTls ? tls : null});
  }

  if (serveImplicit && tls !== null) {
    if (implicitPort === port) {
      if (servePlain) {
        console.error(
          `[submission] SUBMISSION_TLS_PORT equals SUBMISSION_PORT (${port}); the implicit TLS listener is disabled`,
        );
      } else {
        // Implicit-only mode with both ports set to the same value: the
        // implicit-TLS listener is the single listener on that port.
        createServer({port, implicit: true, tls});
      }
    } else {
      createServer({port: implicitPort, implicit: true, tls});
    }
  }

  if (!servePlain && !serveImplicit) {
    console.error('[submission] no listener was started; check SUBMISSION_TLS_MODE and SUBMISSION_TLS_PORT');
  }

  return servers;
}

export {DEFAULT_PORT as SUBMISSION_DEFAULT_PORT};
