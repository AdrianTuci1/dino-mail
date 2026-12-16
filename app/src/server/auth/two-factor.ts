/**
 * Two-factor authentication: TOTP (RFC 6238) + single-use recovery codes.
 *
 * The store is two lazily created tables (see `ensureTwoFactorSchema`, also run
 * at boot from `auth/schema.ts`):
 *
 *   account_totp       one pending or enabled enrolment per account:
 *                      base32 TOTP secret, enabled 0/1, timestamps, the last
 *                      TOTP time step that was spent (login replay protection)
 *                      and the recovery-code hashes as a JSON array.
 *   totp_challenges    a short-lived login challenge (5 minutes, 5 attempts)
 *                      created after the password was accepted and consumed by
 *                      the second step. Only the SHA-256 of the challenge id is
 *                      stored, like session tokens and password links.
 *
 * TOTP: 6 digits, 30-second step, SHA-1, ±1 step clock tolerance. A login code
 * must be newer than the last spent step (`last_used_step`), so an observed
 * code cannot be replayed against a second challenge. Authenticated step-up
 * actions (enabling, disabling, regenerating recovery codes) accept the current
 * ±1 window even when the same step was already spent: they additionally prove
 * the account password and run on an authenticated session.
 *
 * Recovery codes: 10 random base32 codes (10 characters, shown as XXXXX-XXXXX).
 * Only a salted SHA-256 hash of each code is stored; verification hashes the
 * supplied code against every entry in constant time and removes the matched
 * entry with a conditional UPDATE, so each code works exactly once.
 *
 * Node-only (node:sqlite) like the rest of auth; only `node:crypto` primitives
 * are used, which also exist under Workers `nodejs_compat`.
 */

import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {db} from '../mail/db.js';

export const TOTP_ISSUER = 'DinoMail';
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_PERIOD_MS = TOTP_PERIOD_SECONDS * 1000;
/** Clock tolerance: accept the previous, current and next time step. */
export const TOTP_WINDOW_STEPS = 1;

/** A login challenge lives for five minutes. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Wrong codes allowed per challenge before it is retired. */
export const MAX_CHALLENGE_ATTEMPTS = 5;

export const RECOVERY_CODE_COUNT = 10;
/** 10 base32 characters = 50 bits of entropy; shown as XXXXX-XXXXX. */
export const RECOVERY_CODE_LENGTH = 10;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_CODE_PATTERN = new RegExp(`^[A-Z2-7]{${RECOVERY_CODE_LENGTH}}$`);
const TOTP_CODE_PATTERN = /^\d{6}$/;
/** Raw challenge ids are 32 random bytes -> 43 base64url chars. */
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;
const TOTP_SECRET_BYTES = 20;
const RECOVERY_SALT_BYTES = 16;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS account_totp (
    account_id TEXT PRIMARY KEY,
    -- Base32 TOTP secret. Never returned after setup; needed to verify codes.
    secret TEXT NOT NULL,
    -- 0 = pending setup (secret issued, not confirmed), 1 = enabled.
    enabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    confirmed_at INTEGER,
    -- Last TOTP time step spent; login rejects a code from this step or earlier.
    last_used_step INTEGER,
    -- JSON array of salted SHA-256 hashes of the single-use recovery codes.
    recovery_codes TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS totp_challenges (
    -- SHA-256 of the opaque challenge id handed to the client. The id itself is
    -- never stored, so a database dump alone cannot resume a pending login.
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    -- Wrong codes tried against this challenge; retired at MAX_CHALLENGE_ATTEMPTS.
    attempts INTEGER NOT NULL DEFAULT 0,
    -- Set when consumed, retired after too many attempts, or superseded.
    used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS totp_challenges_account ON totp_challenges(account_id);
  CREATE INDEX IF NOT EXISTS totp_challenges_expires ON totp_challenges(expires_at);
`;

let schemaReady = false;

/**
 * Creates the two tables on first use and clears stale challenges. Idempotent;
 * `auth/schema.ts` calls it during the boot migration so backups/restores see
 * the tables even before the first account enrols.
 */
export function ensureTwoFactorSchema(): void {
  if (schemaReady) return;
  db.exec(SCHEMA_SQL);
  // Lazy cleanup; expired rows would be rejected anyway.
  db.prepare('DELETE FROM totp_challenges WHERE expires_at <= ?').run(Date.now());
  schemaReady = true;
}

// ---------------------------------------------------------------------------
// Base32 + TOTP (RFC 4648 / RFC 4226 / RFC 6238)
// ---------------------------------------------------------------------------

function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(input: string): Buffer | null {
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/[\s-]+/g, '');
  if (clean.length === 0 || !/^[A-Z2-7]+$/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

/** HMAC-SHA1 HOTP value for one time step, zero-padded to six digits. */
function hotp(secret: Buffer, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    ((digest[offset] ?? 0) & 0x7f) * 0x1000000 +
    (((digest[offset + 1] ?? 0) & 0xff) << 16) +
    (((digest[offset + 2] ?? 0) & 0xff) << 8) +
    ((digest[offset + 3] ?? 0) & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

function codesMatch(expected: string, supplied: string): boolean {
  if (expected.length !== supplied.length) return false;
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(supplied, 'utf8'));
}

function generateTotpSecret(): string {
  // 20 random bytes = 160 bits, RFC 4226's recommended HMAC-SHA1 key length.
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

function currentTimeStep(now = Date.now()): number {
  return Math.floor(now / TOTP_PERIOD_MS);
}

export type TotpMatchMode = 'login' | 'step-up';

/**
 * Finds the time step whose code matches `code`, within ±1 step. Returns null
 * when nothing matches or when replay protection rejects the match:
 *   - login:   step must be strictly newer than `lastUsedStep` (same code twice
 *              against different challenges is a replay);
 *   - step-up: step must be >= `lastUsedStep` (the current code still works
 *              right after enabling or signing in).
 */
function matchTotpStep(
  secret: string,
  code: string,
  lastUsedStep: number | null,
  mode: TotpMatchMode,
): number | null {
  if (!TOTP_CODE_PATTERN.test(code)) return null;
  const key = base32Decode(secret);
  if (!key) return null;
  const current = currentTimeStep();
  // Prefer the current step, then tolerate one step of clock skew either way.
  const candidates = [current, current - 1, current + TOTP_WINDOW_STEPS];
  for (const step of candidates) {
    if (step < 0) continue;
    if (!codesMatch(hotp(key, step), code)) continue;
    if (lastUsedStep !== null) {
      if (mode === 'login' && step <= lastUsedStep) continue;
      if (mode === 'step-up' && step < lastUsedStep) continue;
    }
    return step;
  }
  return null;
}

/** The otpauth:// URI an authenticator app scans. */
export function buildOtpAuthUri(email: string, secret: string): string {
  const label = `${TOTP_ISSUER}:${email}`;
  // Keep the Issuer:account label readable (authenticators accept ':' and '@')
  // while still escaping anything unusual in the address.
  const encodedLabel = encodeURIComponent(label)
    .replace(/%3A/i, ':')
    .replace(/%40/g, '@');
  return (
    `otpauth://totp/${encodedLabel}?secret=${secret}` +
    `&issuer=${TOTP_ISSUER}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`
  );
}

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

function formatRecoveryCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Accepts `XXXXX-XXXXX`, lowercase, spaces or bare `XXXXXXXXXX`. */
export function normalizeRecoveryCode(input: string): string | null {
  const normalized = input.toUpperCase().replace(/[\s-]+/g, '');
  return RECOVERY_CODE_PATTERN.test(normalized) ? normalized : null;
}

function hashRecoveryCode(code: string, salt: Buffer): string {
  const digest = createHash('sha256').update(salt).update(code, 'utf8').digest();
  return `sha256$${salt.toString('base64url')}$${digest.toString('base64url')}`;
}

function generateRecoveryCodes(): {plain: string[]; hashes: string[]} {
  const plain: string[] = [];
  const hashes: string[] = [];
  for (let index = 0; index < RECOVERY_CODE_COUNT; index += 1) {
    // 256 is a multiple of 32, so `byte & 31` is uniform over the base32 alphabet.
    const bytes = randomBytes(RECOVERY_CODE_LENGTH);
    let raw = '';
    for (const byte of bytes) raw += BASE32_ALPHABET[byte & 31];
    plain.push(formatRecoveryCode(raw));
    hashes.push(hashRecoveryCode(raw, randomBytes(RECOVERY_SALT_BYTES)));
  }
  return {plain, hashes};
}

function parseRecoveryHashes(stored: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface TwoFactorRow {
  account_id: string;
  secret: string;
  enabled: number;
  created_at: number;
  confirmed_at: number | null;
  last_used_step: number | null;
  recovery_codes: string;
}

function getRow(accountId: string): TwoFactorRow | undefined {
  return db
    .prepare(
      `SELECT account_id, secret, enabled, created_at, confirmed_at, last_used_step, recovery_codes
         FROM account_totp WHERE account_id = ?`,
    )
    .get(accountId) as unknown as TwoFactorRow | undefined;
}

export interface TwoFactorStatus {
  enabled: boolean;
  /** True when a setup was started but not yet confirmed. */
  pending: boolean;
  recoveryCodesRemaining: number;
  confirmedAt: number | null;
}

/** Account-facing status; never includes the secret or code hashes. */
export function getTwoFactorStatus(accountId: string): TwoFactorStatus {
  ensureTwoFactorSchema();
  const row = getRow(accountId);
  if (!row) {
    return {enabled: false, pending: false, recoveryCodesRemaining: 0, confirmedAt: null};
  }
  return {
    enabled: row.enabled === 1,
    pending: row.enabled !== 1,
    recoveryCodesRemaining: parseRecoveryHashes(row.recovery_codes).length,
    confirmedAt: row.confirmed_at,
  };
}

/** True only for a confirmed enrolment (pending setups do not gate login). */
export function isTwoFactorEnabled(accountId: string): boolean {
  ensureTwoFactorSchema();
  const row = db
    .prepare('SELECT enabled FROM account_totp WHERE account_id = ?')
    .get(accountId) as unknown as {enabled: number} | undefined;
  return row?.enabled === 1;
}

export interface TwoFactorSetup {
  secret: string;
  otpauthUri: string;
  /** Plaintext recovery codes, returned exactly once (hashes are stored). */
  recoveryCodes: string[];
}

export type BeginSetupResult =
  | {ok: true; setup: TwoFactorSetup}
  | {ok: false; reason: 'already_enabled'};

/**
 * Starts (or restarts) an enrolment: generates a fresh secret and ten recovery
 * codes and stores them as pending. Re-running before confirmation replaces the
 * previous pending secret/codes, so nothing from an abandoned setup survives.
 * Never touches a confirmed enrolment.
 */
export function beginTwoFactorSetup(accountId: string, email: string): BeginSetupResult {
  ensureTwoFactorSchema();
  const existing = getRow(accountId);
  if (existing?.enabled === 1) return {ok: false, reason: 'already_enabled'};

  const secret = generateTotpSecret();
  const {plain, hashes} = generateRecoveryCodes();
  const now = Date.now();
  db.prepare(
    `INSERT INTO account_totp
       (account_id, secret, enabled, created_at, confirmed_at, last_used_step, recovery_codes)
     VALUES (?, ?, 0, ?, NULL, NULL, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       secret = excluded.secret,
       enabled = 0,
       created_at = excluded.created_at,
       confirmed_at = NULL,
       last_used_step = NULL,
       recovery_codes = excluded.recovery_codes`,
  ).run(accountId, secret, now, JSON.stringify(hashes));
  deleteChallengesForAccount(accountId);

  return {
    ok: true,
    setup: {
      secret,
      otpauthUri: buildOtpAuthUri(email, secret),
      recoveryCodes: plain,
    },
  };
}

export type EnableTwoFactorResult =
  | {ok: true; step: number}
  | {ok: false; reason: 'already_enabled' | 'not_started' | 'invalid_code'};

/** Confirms a pending enrolment with a valid TOTP code and arms the account. */
export function enableTwoFactor(accountId: string, code: unknown): EnableTwoFactorResult {
  ensureTwoFactorSchema();
  const row = getRow(accountId);
  if (row?.enabled === 1) return {ok: false, reason: 'already_enabled'};
  if (!row) return {ok: false, reason: 'not_started'};
  if (typeof code !== 'string') return {ok: false, reason: 'invalid_code'};
  const step = matchTotpStep(row.secret, code.trim(), null, 'step-up');
  if (step === null) return {ok: false, reason: 'invalid_code'};

  db.prepare(
    `UPDATE account_totp
        SET enabled = 1, confirmed_at = ?, last_used_step = ?
      WHERE account_id = ? AND enabled = 0`,
  ).run(Date.now(), step, accountId);
  deleteChallengesForAccount(accountId);
  return {ok: true, step};
}

export type SecondFactorResult =
  | {ok: true; method: 'totp' | 'recovery'}
  | {ok: false; reason: 'not_enabled' | 'invalid_code'};

/**
 * Verifies a TOTP or recovery code for an enabled account.
 *
 * `forLogin` enables strict TOTP replay protection (the code's step must be
 * newer than `last_used_step`); authenticated step-up checks accept the current
 * ±1 window. Either way the spent step/code is recorded before returning.
 */
export function verifySecondFactor(
  accountId: string,
  code: unknown,
  options: {forLogin: boolean},
): SecondFactorResult {
  ensureTwoFactorSchema();
  const row = getRow(accountId);
  if (!row || row.enabled !== 1) return {ok: false, reason: 'not_enabled'};
  if (typeof code !== 'string') return {ok: false, reason: 'invalid_code'};
  const trimmed = code.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return {ok: false, reason: 'invalid_code'};

  // A six-digit input is always a TOTP code; recovery codes are base32 with
  // hyphens, so the two shapes never overlap.
  if (TOTP_CODE_PATTERN.test(trimmed)) {
    const mode: TotpMatchMode = options.forLogin ? 'login' : 'step-up';
    const step = matchTotpStep(row.secret, trimmed, row.last_used_step, mode);
    if (step === null) return {ok: false, reason: 'invalid_code'};

    if (options.forLogin) {
      // Conditional update closes the race between two challenges spending the
      // same code: only the request that moves last_used_step forward wins.
      const updated = db
        .prepare(
          `UPDATE account_totp SET last_used_step = ?
            WHERE account_id = ? AND enabled = 1
              AND (last_used_step IS NULL OR last_used_step < ?)`,
        )
        .run(step, accountId, step);
      if (Number(updated.changes) !== 1) return {ok: false, reason: 'invalid_code'};
    } else {
      db.prepare(
        `UPDATE account_totp
            SET last_used_step = CASE
              WHEN last_used_step IS NULL OR last_used_step < ? THEN ?
              ELSE last_used_step
            END
          WHERE account_id = ? AND enabled = 1`,
      ).run(step, step, accountId);
    }
    return {ok: true, method: 'totp'};
  }

  return consumeRecoveryCode(row, trimmed)
    ? {ok: true, method: 'recovery'}
    : {ok: false, reason: 'invalid_code'};
}

/**
 * Checks a recovery code against every stored salted hash (constant time per
 * entry, no early exit) and removes the matched entry atomically.
 */
function consumeRecoveryCode(row: TwoFactorRow, input: string): boolean {
  const normalized = normalizeRecoveryCode(input);
  if (!normalized) return false;
  const entries = parseRecoveryHashes(row.recovery_codes);
  if (entries.length === 0) return false;

  let matchIndex = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const parts = entry.split('$');
    if (parts.length !== 3 || parts[0] !== 'sha256') continue;
    const salt = Buffer.from(parts[1] ?? '', 'base64url');
    const expected = Buffer.from(parts[2] ?? '', 'base64url');
    if (salt.length === 0 || expected.length === 0) continue;
    const actual = createHash('sha256').update(salt).update(normalized, 'utf8').digest();
    if (actual.length === expected.length && timingSafeEqual(actual, expected) && matchIndex === -1) {
      matchIndex = index;
    }
  }
  if (matchIndex === -1) return false;

  const remaining = entries.filter((_, index) => index !== matchIndex);
  // The `recovery_codes = ?` guard makes a simultaneous redemption of the same
  // code lose instead of deleting a second code.
  const updated = db
    .prepare(
      `UPDATE account_totp SET recovery_codes = ?
        WHERE account_id = ? AND enabled = 1 AND recovery_codes = ?`,
    )
    .run(JSON.stringify(remaining), row.account_id, row.recovery_codes);
  return Number(updated.changes) === 1;
}

/** Replaces the recovery codes; returns the new plaintext codes exactly once. */
export function regenerateRecoveryCodes(accountId: string): string[] | null {
  ensureTwoFactorSchema();
  const row = getRow(accountId);
  if (!row || row.enabled !== 1) return null;
  const {plain, hashes} = generateRecoveryCodes();
  db.prepare(
    'UPDATE account_totp SET recovery_codes = ? WHERE account_id = ? AND enabled = 1',
  ).run(JSON.stringify(hashes), accountId);
  return plain;
}

export interface ClearTwoFactorResult {
  /** True when an enrolment (pending or enabled) existed and was removed. */
  hadTwoFactor: boolean;
  /** True only when the removed enrolment was confirmed/enabled. */
  wasEnabled: boolean;
  challengesRemoved: number;
}

/**
 * Removes an enrolment and its login challenges. Used by self-service disable
 * and by the admin/owner Reset 2FA recovery path.
 */
export function clearTwoFactor(accountId: string): ClearTwoFactorResult {
  ensureTwoFactorSchema();
  const row = getRow(accountId);
  const challengesRemoved = deleteChallengesForAccount(accountId);
  if (row) db.prepare('DELETE FROM account_totp WHERE account_id = ?').run(accountId);
  return {
    hadTwoFactor: row !== undefined,
    wasEnabled: row?.enabled === 1,
    challengesRemoved,
  };
}

// ---------------------------------------------------------------------------
// Login challenges
// ---------------------------------------------------------------------------

interface ChallengeRow {
  id: string;
  account_id: string;
  expires_at: number;
  attempts: number;
  used_at: number | null;
}

export interface LoginChallenge {
  /** Raw id (sha256 hash stored server-side). */
  challenge: string;
  /** Unix epoch milliseconds. */
  expiresAt: number;
}

function hashChallenge(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Creates a login challenge after the password was verified. Any previous
 * unused challenge for the account is retired so only the newest one can be
 * redeemed (opening a second login tab supersedes the first).
 */
export function createLoginChallenge(accountId: string): LoginChallenge {
  ensureTwoFactorSchema();
  const now = Date.now();
  db.prepare('DELETE FROM totp_challenges WHERE expires_at <= ?').run(now);
  deleteChallengesForAccount(accountId);
  const raw = randomBytes(32).toString('base64url');
  const expiresAt = now + CHALLENGE_TTL_MS;
  db.prepare(
    `INSERT INTO totp_challenges (id, account_id, created_at, expires_at, attempts, used_at)
     VALUES (?, ?, ?, ?, 0, NULL)`,
  ).run(hashChallenge(raw), accountId, now, expiresAt);
  return {challenge: raw, expiresAt};
}

export interface ChallengeState {
  id: string;
  accountId: string;
  expiresAt: number;
  attempts: number;
  usedAt: number | null;
}

/** Resolves a raw challenge id; null when forged or unknown. */
export function findChallenge(challenge: unknown): ChallengeState | null {
  ensureTwoFactorSchema();
  if (typeof challenge !== 'string' || !CHALLENGE_PATTERN.test(challenge)) return null;
  const row = db
    .prepare(
      `SELECT id, account_id, expires_at, attempts, used_at
         FROM totp_challenges WHERE id = ?`,
    )
    .get(hashChallenge(challenge)) as unknown as ChallengeRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    expiresAt: row.expires_at,
    attempts: row.attempts,
    usedAt: row.used_at,
  };
}

/**
 * Counts one wrong code for the challenge and retires it once the cap is hit.
 * Returns the new attempt count.
 */
export function recordChallengeAttempt(id: string): number {
  ensureTwoFactorSchema();
  const now = Date.now();
  db.prepare(
    `UPDATE totp_challenges
        SET attempts = attempts + 1,
            used_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE used_at END
      WHERE id = ?`,
  ).run(MAX_CHALLENGE_ATTEMPTS, now, id);
  const row = db
    .prepare('SELECT attempts FROM totp_challenges WHERE id = ?')
    .get(id) as unknown as {attempts: number} | undefined;
  return row?.attempts ?? MAX_CHALLENGE_ATTEMPTS;
}

/** Marks a challenge used after its code verified; false when it was already spent. */
export function consumeChallenge(id: string): boolean {
  ensureTwoFactorSchema();
  const updated = db
    .prepare('UPDATE totp_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .run(Date.now(), id);
  return Number(updated.changes) === 1;
}

/** Retires a challenge without a successful verification (e.g. disabled account). */
export function invalidateChallenge(id: string): void {
  ensureTwoFactorSchema();
  db.prepare('UPDATE totp_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').run(
    Date.now(),
    id,
  );
}

/** Deletes every challenge of an account (setup, disable, admin reset). */
export function deleteChallengesForAccount(accountId: string): number {
  ensureTwoFactorSchema();
  const result = db.prepare('DELETE FROM totp_challenges WHERE account_id = ?').run(accountId);
  return Number(result.changes);
}

/** Deletes expired challenges (called lazily on create; safe to call any time). */
export function purgeExpiredChallenges(now = Date.now()): number {
  ensureTwoFactorSchema();
  const result = db.prepare('DELETE FROM totp_challenges WHERE expires_at <= ?').run(now);
  return Number(result.changes);
}
