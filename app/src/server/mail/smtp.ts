/**
 * Inbound SMTP listener for the self-contained setup.
 *
 * Dev: port 2525 on localhost. Production: port 25 behind Caddy/iptables or
 * directly, with STARTTLS once certificates exist.
 *
 * This listener accepts mail from other servers, so it deliberately has no AUTH.
 * Authenticated mail from our own users (MUAs) goes to the separate submission
 * listener in submission.ts instead (SUBMISSION_PORT, default 2587).
 *
 * Every RCPT TO is resolved with `resolveRecipient()` (exact alias -> exact
 * account address -> plus-stripped base -> catch-all). Unknown recipients get 550
 * 5.1.1 instead of silently landing in the default Inbox. With AUTH_DISABLED=1
 * (dev only) the old behaviour is kept: unknown recipients are accepted and filed
 * into the default account, so local testing keeps working before any alias
 * exists.
 *
 * Plus addresses (`you+news@host`) resolve like their base and carry the tag onto
 * the stored copy; when several RCPTs map to the same copy their tags are unioned
 * (see resolveRecipients in routing.ts).
 *
 * Resource limits: total and per-IP concurrent connections are bounded and each
 * remote IP gets a sliding message budget (default 60 messages / 10 min); over
 * budget messages get a temporary `451` so a legitimate MTA retries instead of
 * losing mail. External mail is checked with SPF/DKIM/DMARC via `inbound-auth.ts`.
 */

import {SMTPServer, type SMTPServerSession} from 'smtp-server';
import {authDisabled} from '../auth/session.js';
import {spamMailboxId} from './db.js';
import {verifyInboundAuth} from './inbound-auth.js';
import {ingestForTargets} from './ingest.js';
import {resolveRecipient, resolveRecipients, type ResolvedTarget} from './routing.js';
import {loadListenerTls} from './listener-tls.js';
import {IpConnectionLimiter, normalizeRemoteIp} from './connection-limit.js';

export interface SmtpInOptions {
  port: number;
  host?: string;
  maxSize?: number;
}

/** One message is stored once per distinct target mailbox, at most this many. */
export const MAX_RECIPIENTS = 50;

/**
 * Inbound-SMTP resource limits (overridable by env; see docs/imap.md). Port 25
 * is reachable by every MTA on the internet, so it needs a cap on concurrent
 * connections and on how many messages one source can push.
 */
const DEFAULT_MAX_CONNECTIONS = 200;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 20;
/** 60 messages per 10 minutes per IP: generous for a legit MTA, bounds a flood. */
const DEFAULT_RATE_LIMIT_MAX = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10 * 60_000;
const MAX_RATE_BUCKETS = 5_000;

/** Reads a non-negative integer env override; invalid values keep the default. */
function readLimitEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    console.error(`[smtp] ignoring invalid ${name}="${raw}" (using ${fallback})`);
    return fallback;
  }
  return Math.min(value, max);
}

interface SmtpError extends Error {
  /** smtp-server replies with this code verbatim; 550 when unset. */
  responseCode?: number;
}

/** An SMTP error with an explicit reply code (smtp-server uses it verbatim). */
function smtpError(responseCode: number, message: string): SmtpError {
  const error = new Error(message) as SmtpError;
  error.responseCode = responseCode;
  return error;
}

/**
 * 550 with the standard enhanced status code. smtp-server prefixes the reply
 * with `550 ` and (unless ENHANCEDSTATUSCODES is advertised) does not add the
 * code itself, so the message carries `5.1.1` to produce
 * `550 5.1.1 No such recipient: <address>` on the wire.
 */
function noSuchRecipient(address: string): SmtpError {
  const error = new Error(`5.1.1 No such recipient: ${address}`) as SmtpError;
  error.responseCode = 550;
  return error;
}

/** Unique account/mailbox targets for the recipients accepted for this message. */
function targetsFor(session: SMTPServerSession): ResolvedTarget[] {
  return resolveRecipients(session.envelope.rcptTo.map(entry => entry.address));
}

/** `, tag news` / `, tags news,invoices` for the accept log line. */
function tagNote(tags: readonly string[]): string {
  if (tags.length === 0) return '';
  return tags.length === 1 ? `, tag ${tags[0]}` : `, tags ${tags.join(',')}`;
}

function legacyDefault(): boolean {
  return authDisabled(undefined);
}

export function startSmtpIn({port, host = '0.0.0.0', maxSize = 25 * 1024 * 1024}: SmtpInOptions) {
  // STARTTLS on the inbound listener is optional: with a certificate (SMTP_TLS_*
  // or the shared IMAP_TLS_* fallback) smtp-server advertises STARTTLS, which
  // sending MTAs use opportunistically; without one the listener stays plain.
  // Inbound mail must never require TLS (many senders still speak plain SMTP).
  const tls = loadListenerTls('SMTP');
  const maxConnections = readLimitEnv('SMTP_IN_MAX_CONNECTIONS', DEFAULT_MAX_CONNECTIONS, 1, 100_000);
  const maxConnectionsPerIp = readLimitEnv(
    'SMTP_IN_MAX_CONNECTIONS_PER_IP',
    DEFAULT_MAX_CONNECTIONS_PER_IP,
    1,
    10_000,
  );
  const rateLimitMax = readLimitEnv('SMTP_IN_RATE_LIMIT_MAX', DEFAULT_RATE_LIMIT_MAX, 0, 10_000_000);
  const rateLimitWindowMs = readLimitEnv(
    'SMTP_IN_RATE_LIMIT_WINDOW_MS',
    DEFAULT_RATE_LIMIT_WINDOW_MS,
    1_000,
    86_400_000,
  );
  const connectionLimiter = new IpConnectionLimiter(maxConnectionsPerIp);
  /** session id -> normalised remote IP, so onClose only releases what onConnect reserved. */
  const acceptedConnections = new Map<string, string>();
  /** Per-IP sliding window of accepted messages (timestamps inside the window). */
  const messageHits = new Map<string, number[]>();

  const allowMessage = (
    remoteAddress: string,
    now: number = Date.now(),
  ): {allowed: boolean; retryAfterSeconds: number} => {
    if (rateLimitMax <= 0) return {allowed: true, retryAfterSeconds: 0};
    const ip = normalizeRemoteIp(remoteAddress);
    const cutoff = now - rateLimitWindowMs;
    const hits = (messageHits.get(ip) ?? []).filter(timestamp => timestamp > cutoff);
    if (hits.length >= rateLimitMax) {
      const retryAfterMs = (hits[0] ?? now) + rateLimitWindowMs - now;
      messageHits.set(ip, hits);
      return {allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000))};
    }
    hits.push(now);
    messageHits.set(ip, hits);
    // Lazy cleanup so a long-lived process does not retain idle buckets forever.
    if (messageHits.size > MAX_RATE_BUCKETS) {
      for (const [key, timestamps] of messageHits) {
        const pruned = timestamps.filter(timestamp => timestamp > cutoff);
        if (pruned.length === 0) messageHits.delete(key);
        else messageHits.set(key, pruned);
      }
    }
    return {allowed: true, retryAfterSeconds: 0};
  };

  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH'],
    ...(tls ? {key: tls.key, cert: tls.cert} : {}),
    size: maxSize,
    maxRecipients: MAX_RECIPIENTS,
    maxClients: maxConnections,
    onConnect(session, callback) {
      if (!connectionLimiter.tryAcquire(session.remoteAddress)) {
        console.warn(`[smtp] connection limit reached for ${session.remoteAddress}`);
        callback(smtpError(421, '4.7.0 Too many connections from this IP, try again later'));
        return;
      }
      acceptedConnections.set(session.id, normalizeRemoteIp(session.remoteAddress));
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
    onRcptTo(address, _session, callback) {
      const resolved = resolveRecipient(address.address);
      if (resolved) {
        console.log(
          `[smtp] accept ${address.address} -> ${resolved.accountId}/${resolved.mailboxId} (${resolved.via}${
            resolved.tag ? `, tag ${resolved.tag}` : ''
          })`,
        );
        callback();
        return;
      }
      if (legacyDefault()) {
        console.log(`[smtp] accept ${address.address} -> default account (AUTH_DISABLED=1)`);
        callback();
        return;
      }
      console.log(`[smtp] reject ${address.address}: no alias, account or catch-all`);
      callback(noSuchRecipient(address.address));
    },
    onData(stream, session, callback) {
      // Basic per-IP message budget: temp-fail once a source exceeds it so a
      // flood is not ingested (and a legit MTA retries later instead of losing
      // the mail permanently).
      const limit = allowMessage(session.remoteAddress);
      if (!limit.allowed) {
        console.warn(
          `[smtp] message rate limit reached for ${session.remoteAddress} (retry after ${limit.retryAfterSeconds}s)`,
        );
        callback(smtpError(451, '4.7.0 Too many messages from this IP, try again later'));
        return;
      }
      const recipients = session.envelope.rcptTo.map(entry => entry.address);
      const targets = targetsFor(session);

      // Recipients were validated at RCPT time; keep a defensive check for the
      // dev fallback only (an accepted address whose alias was removed mid-session
      // is a race, not a configuration).
      if (targets.length === 0 && !legacyDefault()) {
        callback(noSuchRecipient(recipients[0] ?? '(unknown)'));
        return;
      }

      const chunks: Buffer[] = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        const raw = Buffer.concat(chunks);
        const mailFrom =
          session.envelope.mailFrom && typeof session.envelope.mailFrom === 'object'
            ? session.envelope.mailFrom.address
            : undefined;
        verifyInboundAuth(raw, {
          ip: session.remoteAddress,
          helo: session.hostNameAppearsAs,
          mailFrom,
        })
          .then(outcome => {
            if (outcome.action === 'reject') {
              console.warn(
                `[smtp] reject ${mailFrom ?? '(empty)'} from ${session.remoteAddress} (${outcome.summary})`,
              );
              callback(smtpError(outcome.code, outcome.message));
              return;
            }
            const effectiveTargets =
              outcome.action === 'spam'
                ? targets.map(target => ({...target, mailboxId: spamMailboxId(target.accountId)}))
                : targets;
            const payload = outcome.authHeaders
              ? Buffer.concat([Buffer.from(outcome.authHeaders, 'utf8'), raw])
              : raw;
            return ingestForTargets(payload, recipients, effectiveTargets).then(ids => {
              const stored = ids
                .map((id, index) => {
                  const target = effectiveTargets[index];
                  return target
                    ? `${id} in ${target.accountId}/${target.mailboxId} via ${target.via} for ${
                        target.address
                      }${tagNote(target.tags)}`
                    : `${id} in the default account`;
                })
                .join('; ');
              console.log(
                `[smtp] stored ${payload.length} bytes (${outcome.action}; ${outcome.summary}): ${stored}`,
              );
              callback(null, 'Message stored');
            });
          })
          .catch(error => {
            console.error('[smtp] ingest failed', error);
            callback(error as Error);
          });
      });
      stream.on('error', error => callback(error));
    },
  });

  server.on('error', error => console.error('[smtp] server error', error.message));
  server.listen(port, host, () => {
    console.log(`[smtp] listening on ${host}:${port}${tls ? ' (STARTTLS available)' : ''}`);
    console.log(
      `[smtp] limits: ${maxConnections} connections, ${maxConnectionsPerIp} per IP, ` +
        `${rateLimitMax > 0 ? `${rateLimitMax} messages / ${Math.round(rateLimitWindowMs / 1000)}s per IP` : 'message rate limit disabled'}`,
    );
  });
  return server;
}
