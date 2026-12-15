/**
 * DKIM signing for outbound mail.
 *
 * Configuration comes from three environment variables:
 *   DKIM_DOMAIN       signing domain (d=), e.g. example.com
 *   DKIM_SELECTOR     key selector (s=), e.g. dinomail
 *   DKIM_PRIVATE_KEY  PEM, either inline ("-----BEGIN RSA PRIVATE KEY-----...")
 *                     or a path to a .pem/.key file. Values containing
 *                     "-----BEGIN" are treated as inline PEM.
 *
 * When all three are present, messages can be signed with RSA-SHA256 using
 * nodemailer's DKIM signer (same implementation its SMTP transport uses).
 *
 * Two integration points:
 *   - `dkimTransportOptions()` returns the `{domainName, keySelector, privateKey}`
 *     object for nodemailer's `createTransport({dkim})` / `sendMail({dkim})`;
 *     mail/send/index.ts can pass it on the SMTP-relay transport.
 *   - `signRawMessage()` signs an already-composed RFC 822 message, which the
 *     SMTP submission server uses so the stored Sent copy carries the same
 *     DKIM-Signature header as the message handed to the relay.
 *
 * Signing is optional: without configuration every function here is a no-op and
 * mail is sent unsigned. A broken configuration is logged and treated as absent
 * rather than crashing the mail server.
 *
 * Node-only (node:fs + node:crypto through nodemailer).
 */

import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import DKIM from 'nodemailer/lib/dkim';

export interface DkimSigningConfig {
  /** Signing domain (d= tag). */
  domain: string;
  /** Key selector (s= tag), resolves to `<selector>._domainkey.<domain>` in DNS. */
  selector: string;
  /** PEM private key contents (never the file path). */
  privateKey: string;
  /** Where the key came from, for logs. */
  keySource: 'env-inline' | 'file';
}

/** The shape nodemailer's transport `dkim` option accepts. */
export interface DkimTransportOptions {
  domainName: string;
  keySelector: string;
  privateKey: string;
}

const ENV_DOMAIN = 'DKIM_DOMAIN';
const ENV_SELECTOR = 'DKIM_SELECTOR';
const ENV_PRIVATE_KEY = 'DKIM_PRIVATE_KEY';

function envValue(key: string): string | null {
  const value = process.env[key];
  return value && value.trim().length > 0 ? value.trim() : null;
}

interface LoadedKey {
  privateKey: string;
  keySource: DkimSigningConfig['keySource'];
}

/** Resolves DKIM_PRIVATE_KEY: inline PEM, or a filesystem path to PEM. */
function readPrivateKey(raw: string): LoadedKey | null {
  if (raw.includes('-----BEGIN')) {
    // Inline PEM from an env var/secret. A trailing newline makes OpenSSL happy.
    return {privateKey: raw.endsWith('\n') ? raw : `${raw}\n`, keySource: 'env-inline'};
  }

  const path = resolve(raw);
  if (!existsSync(path)) {
    console.warn(`[dkim] ${ENV_PRIVATE_KEY} points to a missing file: ${path}; DKIM signing disabled`);
    return null;
  }
  try {
    const privateKey = readFileSync(path, 'utf8');
    if (!privateKey.includes('-----BEGIN')) {
      console.warn(`[dkim] ${path} does not look like a PEM private key; DKIM signing disabled`);
      return null;
    }
    return {privateKey, keySource: 'file'};
  } catch (error) {
    console.warn(
      `[dkim] cannot read ${ENV_PRIVATE_KEY} from ${path}: ${error instanceof Error ? error.message : String(error)}; DKIM signing disabled`,
    );
    return null;
  }
}

let cached: DkimSigningConfig | null | undefined;

/**
 * Reads the DKIM configuration. Returns null unless domain, selector and a
 * readable private key are all configured. Result is cached for the process.
 */
export function loadDkimConfig(): DkimSigningConfig | null {
  if (cached !== undefined) return cached;

  const domain = envValue(ENV_DOMAIN)?.toLowerCase() ?? null;
  const selector = envValue(ENV_SELECTOR) ?? null;
  const rawKey = envValue(ENV_PRIVATE_KEY);

  if (!domain || !selector || !rawKey) {
    if (rawKey || domain || selector) {
      const missing = [!domain && ENV_DOMAIN, !selector && ENV_SELECTOR, !rawKey && ENV_PRIVATE_KEY]
        .filter(Boolean)
        .join(', ');
      console.warn(`[dkim] incomplete DKIM configuration (missing ${missing}); DKIM signing disabled`);
    }
    cached = null;
    return cached;
  }

  const key = readPrivateKey(rawKey);
  cached = key ? {domain, selector, privateKey: key.privateKey, keySource: key.keySource} : null;
  return cached;
}

/** Forgets the cached configuration (tests / config reloads). */
export function resetDkimConfigCache(): void {
  cached = undefined;
}

/** Nodemailer `dkim` option for the SMTP relay transport, or null when disabled. */
export function dkimTransportOptions(config = loadDkimConfig()): DkimTransportOptions | null {
  if (!config) return null;
  return {
    domainName: config.domain,
    keySelector: config.selector,
    privateKey: config.privateKey,
  };
}

/** One-line description for startup logs. */
export function describeDkimConfig(config = loadDkimConfig()): string {
  if (!config) return 'disabled';
  return `enabled (${config.selector}._domainkey.${config.domain}, key from ${config.keySource})`;
}

/**
 * Signs a complete RFC 822 message and returns the signed bytes.
 *
 * The returned message has a DKIM-Signature header prepended; everything else is
 * byte-identical. Throws when signing fails (bad key material, unsupported
 * algorithm) so callers can decide between rejecting and sending unsigned.
 */
export async function signRawMessage(
  raw: Buffer | string,
  config: DkimSigningConfig | null = loadDkimConfig(),
): Promise<Buffer> {
  if (!config) throw new Error('DKIM is not configured');

  const signer = new DKIM({
    domainName: config.domain,
    keySelector: config.selector,
    privateKey: config.privateKey,
  });
  const stream = signer.sign(Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8'));

  const chunks: Buffer[] = [];
  await new Promise<void>((resolvePromise, reject) => {
    stream.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('end', () => resolvePromise());
    stream.on('error', reject);
  });

  const signed = Buffer.concat(chunks);
  // nodemailer's signer silently returns the message unchanged when the key cannot
  // sign (e.g. wrong key type), so treat a missing header as a failure.
  if (!signed.includes('DKIM-Signature:')) {
    throw new Error('DKIM signing produced no DKIM-Signature header (check DKIM_PRIVATE_KEY)');
  }
  return signed;
}
