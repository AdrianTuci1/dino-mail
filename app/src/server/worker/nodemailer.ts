/**
 * `nodemailer` for Cloudflare Workers.
 *
 * `mail/send/index.ts` imports nodemailer at module scope and only calls
 * `createTransport()` for the `smtp` provider. Workers cannot open raw TCP
 * sockets, so the package is aliased (`wrangler.jsonc` → `alias`) to this stub:
 * the module graph bundles, `resend` and `local` sending work, and choosing
 * `smtp` fails with a clear 502 instead of a bundling error.
 *
 * Outbound mail on Workers goes through Resend (HTTP) or the local provider.
 */

function smtpUnavailable(): never {
  throw new Error(
    'The SMTP transport (nodemailer) is not available on Cloudflare Workers. ' +
      'Set SEND_PROVIDER=resend (or local) in Admin → Sending; Workers cannot open SMTP sockets.',
  );
}

/** Minimal stand-in for `nodemailer.createTransport`. */
export function createTransport(_url?: unknown, _options?: unknown): never {
  return smtpUnavailable();
}

const nodemailer = {createTransport};

export default nodemailer;
