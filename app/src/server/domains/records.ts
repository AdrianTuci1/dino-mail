/**
 * Which DNS records a receiving domain needs, and the DKIM key pair behind one
 * of them.
 *
 * The record set is fixed (this is our own mail server, not a provider):
 *   - MX       @                      -> mail.<hostname> priority 10
 *   - SPF      @                      -> "v=spf1 mx ~all"
 *   - DKIM     <selector>._domainkey  -> "v=DKIM1; k=rsa; p=<public key>"
 *   - DMARC    _dmarc                 -> "v=DMARC1; p=none; rua=mailto:dmarc@<hostname>"
 *
 * The same `DomainRecord[]` is used by the API, the Cloudflare apply step and
 * the UI, so what the UI shows is exactly what gets created.
 *
 * Node-only: RSA key generation uses node:crypto.
 */

import {generateKeyPairSync} from 'node:crypto';

/**
 * Selector used when the caller does not pick one, for NEW domains only.
 * Stored per domain in `domains.dkim_selector`, so domains added before the
 * Dino-Mail rename keep their existing selector and published DNS records.
 */
export const DEFAULT_DKIM_SELECTOR = 'dinomail';

/** TTL for every record we create. Cloudflare accepts 3600 for all types. */
export const DEFAULT_TTL = 3600;

/** The MX host every receiving domain must point at. */
export const MX_HOST_PREFIX = 'mail';

export interface DomainRecord {
  /** Human label: MX / SPF / DKIM / DMARC. */
  purpose: string;
  /** DNS type: MX or TXT. */
  type: 'MX' | 'TXT';
  /** Name relative to the zone, as DNS hosts show it ("@", "mail", "_dmarc", ...). */
  name: string;
  /** Fully qualified name, as the Cloudflare API and `dig` want it. */
  fqdn: string;
  /** Record content (the TXT value or the MX target). Unquoted. */
  value: string;
  ttl: number;
  /** MX only. */
  priority?: number;
  /** One line the UI can show next to the record. */
  description: string;
}

export interface DkimKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
}

/**
 * RSA-2048 DKIM key pair. PKCS#8 for the private key, SPKI for the public one;
 * both PEM. Synchronous on purpose: callers are request handlers that need the
 * key before inserting the row.
 */
export function generateDkimKeyPair(): DkimKeyPair {
  const {privateKey, publicKey} = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: {type: 'spki', format: 'pem'},
    privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
  });
  return {privateKeyPem: privateKey, publicKeyPem: publicKey};
}

/** PEM -> the bare base64 body a DKIM `p=` tag needs. */
export function publicKeyBase64(publicKeyPem: string): string {
  return publicKeyPem
    .replace(/-----BEGIN PUBLIC KEY-----/, '')
    .replace(/-----END PUBLIC KEY-----/, '')
    .replace(/\s+/g, '');
}

/** The TXT value for `<selector>._domainkey`. */
export function dkimTxtValue(publicKeyPem: string): string {
  return `v=DKIM1; k=rsa; p=${publicKeyBase64(publicKeyPem)}`;
}

/**
 * Normalises user input to a bare lowercase hostname, or null when it is not a
 * plausible DNS name. Rejects protocols, paths, wildcards, single labels
 * (localhost) and IP addresses on purpose: they are not domains mail can be
 * routed for.
 */
export function normalizeHostname(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let host = input.trim().toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.length === 0 || host.length > 253) return null;
  // No scheme, path, port, wildcard, spaces or user part.
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return null;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  // A dotted quad is an IP address, not a hostname.
  if (labels.every(label => /^\d+$/.test(label))) return null;
  const tld = labels[labels.length - 1] ?? '';
  if (!/[a-z]/.test(tld)) return null;
  return host;
}

/** Selector labels are part of a DNS name: lowercase, no dots, no leading dash. */
export function normalizeSelector(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const selector = input.trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(selector)) return null;
  // "_" is reserved for service labels such as _dmarc; keep selectors plain.
  return selector;
}

/** The MX hostname for a domain: `mail.<hostname>`. */
export function mxHost(hostname: string): string {
  return `${MX_HOST_PREFIX}.${hostname}`;
}

/**
 * The complete record set for a domain. Values are derived from the stored
 * hostname and public key, so regenerating is deterministic and idempotent.
 */
export function domainRecords(input: {
  hostname: string;
  dkimSelector: string;
  dkimPublicKey: string;
}): DomainRecord[] {
  const hostname = input.hostname.trim().toLowerCase();
  const selector = input.dkimSelector;
  return [
    {
      purpose: 'MX',
      type: 'MX',
      name: '@',
      fqdn: hostname,
      value: mxHost(hostname),
      ttl: DEFAULT_TTL,
      priority: 10,
      description: `Receive mail for ${hostname} at ${mxHost(hostname)}.`,
    },
    {
      purpose: 'SPF',
      type: 'TXT',
      name: '@',
      fqdn: hostname,
      value: 'v=spf1 mx ~all',
      ttl: DEFAULT_TTL,
      description: 'Authorise this mail server to send for the domain.',
    },
    {
      purpose: 'DKIM',
      type: 'TXT',
      name: `${selector}._domainkey`,
      fqdn: `${selector}._domainkey.${hostname}`,
      value: dkimTxtValue(input.dkimPublicKey),
      ttl: DEFAULT_TTL,
      description: `Public half of the RSA-2048 signing key (selector ${selector}).`,
    },
    {
      purpose: 'DMARC',
      type: 'TXT',
      name: '_dmarc',
      fqdn: `_dmarc.${hostname}`,
      value: `v=DMARC1; p=none; rua=mailto:dmarc@${hostname}`,
      ttl: DEFAULT_TTL,
      description: `DMARC policy: monitor only, reports to dmarc@${hostname}.`,
    },
  ];
}

/** Stable identity for a record across renders and apply results. */
export function recordKey(record: Pick<DomainRecord, 'type' | 'fqdn'>): string {
  return `${record.type}|${record.fqdn}`;
}

/** Manual DNS-setup steps, shown when Cloudflare is not configured. */
export function manualInstructions(hostname: string): string[] {
  return [
    `Open the DNS zone for ${hostname} at your DNS host.`,
    `Add the four records exactly as shown. The MX target ${mxHost(hostname)} must itself resolve (A/AAAA) to this server.`,
    'Do not replace an existing record with different content; check it by hand first.',
    'Wait for DNS to propagate, then click Verify: it asks a resolver for the MX record and compares it with ' +
      `${mxHost(hostname)}.`,
  ];
}
