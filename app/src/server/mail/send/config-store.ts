/**
 * Persisted outbound-send settings.
 *
 * The table is created lazily here (on first read/write), so the shared
 * `db.ts` schema stays untouched. One row (`id = 1`) holds the operator's
 * choice; missing values fall back to the environment so an existing deploy
 * configured with SEND_PROVIDER/RESEND_API_KEY keeps working.
 *
 * The raw Resend key and the SMTP URL may contain credentials. They are stored
 * as-is (the provider call needs them) but are NEVER returned or logged raw:
 * every response goes through `maskSecret` / `maskUrlCredentials`.
 */

import {db, defaultAccount} from '../db.js';

export type SendProvider = 'local' | 'resend' | 'smtp';

const PROVIDERS: readonly SendProvider[] = ['local', 'resend', 'smtp'];

/** Shape of the single settings row. */
export interface SendConfigRow {
  provider: SendProvider | null;
  resend_api_key: string | null;
  smtp_url: string | null;
  from_address: string | null;
  domain: string | null;
  verified_at: number | null;
  updated_at: number | null;
}

export interface SendConfigPatch {
  provider?: SendProvider;
  resend_api_key?: string | null;
  smtp_url?: string | null;
  from_address?: string | null;
  domain?: string | null;
  verified_at?: number | null;
}

let tableReady = false;

function ensureTable(): void {
  if (tableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS send_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider TEXT,
      resend_api_key TEXT,
      smtp_url TEXT,
      from_address TEXT,
      domain TEXT,
      verified_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `);
  tableReady = true;
}

/** Validates an operator/provider value from env or request body. */
export function normalizeProvider(value: unknown): SendProvider | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  return (PROVIDERS as readonly string[]).includes(lower) ? (lower as SendProvider) : null;
}

/** Masks a credential, keeping the last four characters (for operator recognition). */
export function maskSecret(value: string | null | undefined): string {
  if (!value) return '';
  if (value.length <= 4) return '****';
  return `****${value.slice(-4)}`;
}

/** Last four characters of a credential, or null. */
export function keyLast4(value: string | null | undefined): string | null {
  if (!value || value.length <= 4) return null;
  return value.slice(-4);
}

/** True when a client sent back a masked value instead of a new one. */
export function looksMasked(value: string): boolean {
  return value.startsWith('****') || value.includes('••') || value.includes('•');
}

/** Masks the password inside a URL-like connection string (`smtp://user:pass@host`). */
export function maskUrlCredentials(value: string | null | undefined): string {
  if (!value) return '';
  return value.replace(/\/\/([^/@\s]+):([^/@\s]+)@/, '//$1:****@');
}

/** Reads the stored row, or null when the operator never saved settings. */
export function loadSendConfig(): SendConfigRow | null {
  ensureTable();
  const row = db
    .prepare(
      `SELECT provider, resend_api_key, smtp_url, from_address, domain, verified_at, updated_at
         FROM send_config WHERE id = 1`,
    )
    .get() as unknown as SendConfigRow | undefined;
  return row ?? null;
}

/** Merges a patch into the single row and returns the stored values. */
export function saveSendConfig(patch: SendConfigPatch): SendConfigRow {
  ensureTable();
  const current = loadSendConfig() ?? {
    provider: null,
    resend_api_key: null,
    smtp_url: null,
    from_address: null,
    domain: null,
    verified_at: null,
    updated_at: null,
  };

  const next: SendConfigRow = {
    provider: patch.provider !== undefined ? patch.provider : current.provider,
    resend_api_key:
      patch.resend_api_key !== undefined ? patch.resend_api_key : current.resend_api_key,
    smtp_url: patch.smtp_url !== undefined ? patch.smtp_url : current.smtp_url,
    from_address:
      patch.from_address !== undefined ? patch.from_address : current.from_address,
    domain: patch.domain !== undefined ? patch.domain : current.domain,
    // Editing the key or the from address invalidates a previous verification.
    verified_at:
      patch.verified_at !== undefined
        ? patch.verified_at
        : patch.resend_api_key !== undefined || patch.from_address !== undefined
          ? null
          : current.verified_at,
    updated_at: Date.now(),
  };

  db.prepare(
    `INSERT INTO send_config
       (id, provider, resend_api_key, smtp_url, from_address, domain, verified_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider = excluded.provider,
       resend_api_key = excluded.resend_api_key,
       smtp_url = excluded.smtp_url,
       from_address = excluded.from_address,
       domain = excluded.domain,
       verified_at = excluded.verified_at,
       updated_at = excluded.updated_at`,
  ).run(
    next.provider,
    next.resend_api_key,
    next.smtp_url,
    next.from_address,
    next.domain,
    next.verified_at,
    next.updated_at,
  );

  return next;
}

export interface ResolvedSendConfig {
  provider: SendProvider;
  provider_source: 'db' | 'env' | 'default';
  resend_api_key: string | null;
  key_source: 'db' | 'env' | null;
  smtp_url: string | null;
  smtp_url_source: 'db' | 'env' | null;
  from_address: string;
  from_source: 'db' | 'env' | 'account';
  domain: string;
  domain_source: 'db' | 'from' | 'default';
  verified: boolean;
  verified_at: number | null;
}

function envValue(key: string): string | null {
  const value = process.env[key];
  return value && value.trim().length > 0 ? value.trim() : null;
}

/** Env-first provider choice, matching the pre-DB behaviour. */
function envProvider(): SendProvider | null {
  return normalizeProvider(envValue('SEND_PROVIDER'));
}

function domainOf(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at < 0 || at === address.length - 1) return null;
  return address.slice(at + 1).trim().toLowerCase() || null;
}

/**
 * Effective settings: stored row first, environment second, sensible default
 * last (provider `local`, from address = the seeded account).
 */
export function resolveSendConfig(): ResolvedSendConfig {
  const row = loadSendConfig();

  const storedProvider = row?.provider ?? null;
  const envProv = envProvider();
  const provider = storedProvider ?? envProv ?? 'local';
  const provider_source: ResolvedSendConfig['provider_source'] = storedProvider
    ? 'db'
    : envProv
      ? 'env'
      : 'default';

  const dbKey = row?.resend_api_key && row.resend_api_key.trim().length > 0 ? row.resend_api_key.trim() : null;
  const envKey = envValue('RESEND_API_KEY');
  const resend_api_key = dbKey ?? envKey;
  const key_source: ResolvedSendConfig['key_source'] = dbKey ? 'db' : envKey ? 'env' : null;

  const dbSmtp = row?.smtp_url && row.smtp_url.trim().length > 0 ? row.smtp_url.trim() : null;
  const envSmtp = envValue('SMTP_URL');
  const smtp_url = dbSmtp ?? envSmtp;
  const smtp_url_source: ResolvedSendConfig['smtp_url_source'] = dbSmtp
    ? 'db'
    : envSmtp
      ? 'env'
      : null;

  const dbFrom = row?.from_address && row.from_address.trim().length > 0 ? row.from_address.trim() : null;
  const envFrom = envValue('MAIL_FROM') ?? envValue('ADMIN_EMAIL');
  const from_address = dbFrom ?? envFrom ?? defaultAccount.email;
  const from_source: ResolvedSendConfig['from_source'] = dbFrom
    ? 'db'
    : envFrom
      ? 'env'
      : 'account';

  const dbDomain = row?.domain && row.domain.trim().length > 0 ? row.domain.trim().toLowerCase() : null;
  const derivedDomain = domainOf(from_address);
  const domain = dbDomain ?? derivedDomain ?? 'localhost';
  const domain_source: ResolvedSendConfig['domain_source'] = dbDomain
    ? 'db'
    : derivedDomain
      ? 'from'
      : 'default';

  return {
    provider,
    provider_source,
    resend_api_key,
    key_source,
    smtp_url,
    smtp_url_source,
    from_address,
    from_source,
    domain,
    domain_source,
    verified: row?.verified_at != null,
    verified_at: row?.verified_at ?? null,
  };
}

/** Response-safe view of the settings: the key only ever appears masked. */
export interface PublicSendConfig {
  provider: SendProvider;
  provider_source: ResolvedSendConfig['provider_source'];
  resend_api_key: string;
  resend_api_key_set: boolean;
  key_last4: string | null;
  key_source: ResolvedSendConfig['key_source'];
  smtp_url: string;
  smtp_url_set: boolean;
  smtp_url_source: ResolvedSendConfig['smtp_url_source'];
  from_address: string;
  from_source: ResolvedSendConfig['from_source'];
  domain: string;
  domain_source: ResolvedSendConfig['domain_source'];
  verified: boolean;
  verified_at: number | null;
  updated_at: number | null;
}

export function publicSendConfig(resolved: ResolvedSendConfig = resolveSendConfig()): PublicSendConfig {
  const row = loadSendConfig();
  return {
    provider: resolved.provider,
    provider_source: resolved.provider_source,
    resend_api_key: maskSecret(resolved.resend_api_key),
    resend_api_key_set: resolved.resend_api_key !== null,
    key_last4: keyLast4(resolved.resend_api_key),
    key_source: resolved.key_source,
    smtp_url: maskUrlCredentials(resolved.smtp_url),
    smtp_url_set: resolved.smtp_url !== null,
    smtp_url_source: resolved.smtp_url_source,
    from_address: resolved.from_address,
    from_source: resolved.from_source,
    domain: resolved.domain,
    domain_source: resolved.domain_source,
    verified: resolved.verified,
    verified_at: resolved.verified_at,
    updated_at: row?.updated_at ?? null,
  };
}

/** True when the chosen provider has the credentials it needs (local always does). */
export function providerConfigured(resolved: ResolvedSendConfig): boolean {
  switch (resolved.provider) {
    case 'resend':
      return resolved.resend_api_key !== null;
    case 'smtp':
      return resolved.smtp_url !== null;
    default:
      return true;
  }
}
