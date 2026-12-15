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
 */

import {SMTPServer, type SMTPServerSession} from 'smtp-server';
import {authDisabled} from '../auth/session.js';
import {ingestForTargets} from './ingest.js';
import {resolveRecipient, resolveRecipients, type ResolvedTarget} from './routing.js';
import {loadListenerTls} from './listener-tls.js';

export interface SmtpInOptions {
  port: number;
  host?: string;
  maxSize?: number;
}

/** One message is stored once per distinct target mailbox, at most this many. */
export const MAX_RECIPIENTS = 50;

interface SmtpError extends Error {
  /** smtp-server replies with this code verbatim; 550 when unset. */
  responseCode?: number;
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
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH'],
    ...(tls ? {key: tls.key, cert: tls.cert} : {}),
    size: maxSize,
    maxRecipients: MAX_RECIPIENTS,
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
        ingestForTargets(raw, recipients, targets)
          .then(ids => {
            const stored = ids
              .map((id, index) => {
                const target = targets[index];
                return target
                  ? `${id} in ${target.accountId}/${target.mailboxId} via ${target.via} for ${
                      target.address
                    }${tagNote(target.tags)}`
                  : `${id} in the default account`;
              })
              .join('; ');
            console.log(`[smtp] stored ${raw.length} bytes: ${stored}`);
            callback(null, 'Message stored');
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
  server.listen(port, host, () =>
    console.log(`[smtp] listening on ${host}:${port}${tls ? ' (STARTTLS available)' : ''}`),
  );
  return server;
}
