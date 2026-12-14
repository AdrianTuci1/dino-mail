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
 * revocable app password works. There is no STARTTLS yet (AUTH runs over
 * plaintext on localhost/private networks — documented limitation).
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
import {attachmentPartsFromMime, persistOutgoingAttachments, toBase64} from './attachments.js';
import {db} from './db.js';
import {loadDkimConfig, signRawMessage} from './dkim.js';
import {SendApiError} from './send/errors.js';
import {sendMail, type Outgoing, type SendResult} from './send/index.js';
import type {OutgoingAttachment} from './send/attachments.js';

const DEFAULT_PORT = 2587;
const DEFAULT_MAX_SIZE = 25 * 1024 * 1024;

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

  let result: SendResult;
  try {
    result = await sendMail(message);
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
}: SubmissionOptions = {}): SMTPServer {
  const server = new SMTPServer({
    name: 'morrow-submission',
    // Plaintext listener: allow AUTH without TLS on localhost/private networks.
    // STARTTLS is not implemented yet, so do not advertise it.
    secure: false,
    allowInsecureAuth: true,
    disabledCommands: ['STARTTLS'],
    hideSTARTTLS: true,
    authMethods: ['PLAIN', 'LOGIN'],
    // Submission must never accept a message from an unauthenticated client.
    authOptional: false,
    authRequiredMessage: '5.7.0 Authentication required',
    size: maxSize,
    onAuth(auth, _session, callback) {
      const username = typeof auth.username === 'string' ? auth.username : '';
      const password = typeof auth.password === 'string' ? auth.password : '';
      if (!username || !password) {
        callback(smtpError(535, '5.7.8 Authentication credentials invalid'));
        return;
      }
      verify(username, password, 'smtp')
        .then(account => {
          if (!account) {
            console.warn(`[submission] failed ${auth.method} auth for ${username} from ${_session.remoteAddress}`);
            callback(smtpError(535, '5.7.8 Authentication credentials invalid'));
            return;
          }
          console.log(`[submission] ${auth.method} auth ok for ${account.email} from ${_session.remoteAddress}`);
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
  server.listen(port, host, () => {
    const dkim = loadDkimConfig();
    console.log(
      `[submission] listening on ${host}:${port} (AUTH PLAIN/LOGIN required, no STARTTLS, DKIM ${dkim ? 'enabled' : 'disabled'})`,
    );
    if (dkim) console.log(`[submission] DKIM signing as ${dkim.selector}._domainkey.${dkim.domain}`);
  });
  return server;
}

export {DEFAULT_PORT as SUBMISSION_DEFAULT_PORT};
