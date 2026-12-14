/**
 * `nodemailer/lib/dkim` for Cloudflare Workers.
 *
 * `mail/dkim.ts` imports nodemailer's DKIM signer statically so the Node
 * submission server can sign relayed mail. Workers cannot run nodemailer (it
 * needs `node:crypto` streams and raw sockets), so `wrangler.jsonc` aliases the
 * subpath to this stub. It only throws when DKIM signing is actually attempted:
 * - Workers outbound mail uses Resend, which DKIM-signs on its own;
 * - the local provider stores an unsigned copy;
 * - `smtp` is unavailable on Workers anyway.
 */

export default class UnavailableDkimSigner {
  constructor(_options?: unknown) {
    throw new Error(
      'DKIM signing via nodemailer is not available on Cloudflare Workers. ' +
        'Resend signs outbound mail for you; use the Resend provider (or the local dev provider).',
    );
  }

  sign(): never {
    throw new Error('DKIM signing via nodemailer is not available on Cloudflare Workers.');
  }
}
