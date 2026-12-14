/**
 * Agent tokens: bearer credentials for MCP servers and other HTTP agents.
 *
 * Same model as app passwords (auth/app-passwords.ts) with one deliberate
 * difference: the token is high-entropy random bytes and only its SHA-256 hash
 * is stored, so the plaintext is shown exactly once and never recovered. Tokens
 * are per account, scope-limited (`read` / `send` / `calendar` /
 * `calendar.write` / `delete`) and revoked by setting `revoked_at` (rows are
 * kept so the UI can show revoked history).
 *
 * The two v2 scopes are opt-in: a create request that omits `scopes` still gets
 * the original read/send/calendar triple, never calendar writes or permanent
 * delete. Settings.tsx (client) still only renders the original three
 * checkboxes; the API accepts the new scopes today (see docs/agent-api.md).
 *
 * Schema is created lazily on first use, so a deployment that never creates a
 * token never pays for the table and `mail/db.ts` stays untouched.
 *
 * Node-only (node:sqlite via the shared store).
 */

import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {db} from '../mail/db.js';
// Side-effect import: guarantees the accounts auth columns (`disabled`, `role`)
// exist before the account lookup below runs. Idempotent.
import '../auth/schema.js';
import {findAccountById} from '../auth/accounts.js';

/**
 * Scopes a token can carry, in canonical order.
 *
 * `send` also covers flag/move writes and moving a message to Trash;
 * `calendar.write` covers creating/updating/deleting calendar events (it does
 * not grant calendar reads — grant `calendar` too for a read/write agent);
 * `delete` is the only scope that allows a permanent message delete.
 */
export const AGENT_SCOPES = ['read', 'send', 'calendar', 'calendar.write', 'delete'] as const;

export type AgentScope = (typeof AGENT_SCOPES)[number];

/**
 * Scopes granted when a token-creation request omits `scopes`: the v1 triple.
 * The v2 destructive scopes are deliberately opt-in, so an existing client
 * (Settings.tsx) cannot silently mint a delete-capable token.
 */
export const DEFAULT_AGENT_SCOPES: readonly AgentScope[] = ['read', 'send', 'calendar'];

/** Prefix of every token; lets a leaked string be recognised and revoked. */
export const AGENT_TOKEN_PREFIX = 'mm_';

/** 32 random bytes -> 43 base64url chars; with the prefix, 46 chars total. */
const TOKEN_BYTES = 32;

/** A stored token, minus the hash. Never carries the plaintext. */
export interface AgentTokenSummary {
  id: string;
  label: string;
  scopes: AgentScope[];
  createdAt: number;
  lastUsedAt: number | null;
  /** Set when the token was revoked; revoked tokens can never authenticate again. */
  revokedAt: number | null;
  /** Convenience for the UI: `revokedAt === null`. */
  active: boolean;
}

/** Returned by createAgentToken: the plaintext `token` is shown exactly once. */
export interface CreatedAgentToken extends AgentTokenSummary {
  token: string;
}

/** The public account fields a token authenticates as. */
export interface AgentTokenAccount {
  id: string;
  email: string;
  name: string | null;
}

/** Successful authentication result; `account` is the token owner. */
export interface AgentTokenAuth {
  tokenId: string;
  account: AgentTokenAccount;
  scopes: AgentScope[];
}

/** Why a presented token did not authenticate. */
export type AgentTokenFailure = 'invalid' | 'revoked' | 'disabled';

export type AgentTokenResolution =
  | {ok: true; auth: AgentTokenAuth}
  | {ok: false; reason: AgentTokenFailure};

interface AgentTokenRow {
  id: string;
  account_id: string;
  label: string;
  token_hash: string;
  scopes: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

let tableReady = false;

/** Creates the table/index on first use. Idempotent, safe on every boot. */
function ensureTable(): void {
  if (tableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_tokens (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      label TEXT NOT NULL,
      -- SHA-256 hex of the secret. The secret itself is never stored.
      token_hash TEXT NOT NULL UNIQUE,
      -- Comma-separated AgentScope list ('read,send,calendar,calendar.write,delete').
      scopes TEXT NOT NULL DEFAULT 'read',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS agent_tokens_account ON agent_tokens(account_id);
  `);
  tableReady = true;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isAgentScope(value: unknown): value is AgentScope {
  return typeof value === 'string' && (AGENT_SCOPES as readonly string[]).includes(value);
}

/**
 * Normalizes a requested scope list: dedupes, keeps the canonical order and
 * ignores unknown values. Returns null when nothing valid is left, which the
 * route turns into a 400 (a token with no scope could do nothing). An omitted
 * value means the v1 default scopes, not every known scope.
 */
export function normalizeScopes(value: unknown): AgentScope[] | null {
  if (value === undefined || value === null) return [...DEFAULT_AGENT_SCOPES];
  const raw = Array.isArray(value) ? value : [value];
  const wanted = new Set<string>();
  for (const item of raw) {
    const candidate = String(item).trim().toLowerCase();
    if (isAgentScope(candidate)) wanted.add(candidate);
  }
  const scopes = AGENT_SCOPES.filter(scope => wanted.has(scope));
  return scopes.length > 0 ? scopes : null;
}

function scopesFromStored(value: string | null | undefined): AgentScope[] {
  if (!value) return [];
  const wanted = new Set(value.split(',').map(part => part.trim()));
  return AGENT_SCOPES.filter(scope => wanted.has(scope));
}

function scopesToStored(scopes: readonly AgentScope[]): string {
  return scopes.join(',');
}

function summaryOf(row: AgentTokenRow): AgentTokenSummary {
  return {
    id: row.id,
    label: row.label,
    scopes: scopesFromStored(row.scopes),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    active: row.revoked_at === null,
  };
}

const COLUMNS =
  'id, account_id, label, token_hash, scopes, created_at, last_used_at, revoked_at';

/**
 * Creates a token for one account. The returned `token` is the only time the
 * plaintext exists outside the caller's memory: only its SHA-256 is stored.
 */
export function createAgentToken(
  accountId: string,
  label: string,
  scopes: readonly AgentScope[],
): CreatedAgentToken {
  ensureTable();
  const normalizedLabel = label.trim().slice(0, 120) || 'Agent token';
  const normalizedScopes = normalizeScopes([...scopes]) ?? [...DEFAULT_AGENT_SCOPES];
  const token = `${AGENT_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`;
  const id = randomUUID();
  const createdAt = Date.now();

  db.prepare(
    `INSERT INTO agent_tokens (id, account_id, label, token_hash, scopes, created_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(id, accountId, normalizedLabel, hashToken(token), scopesToStored(normalizedScopes), createdAt);

  return {
    id,
    label: normalizedLabel,
    scopes: normalizedScopes,
    createdAt,
    lastUsedAt: null,
    revokedAt: null,
    active: true,
    token,
  };
}

/** All tokens of one account, newest first. Hashes are never returned. */
export function listAgentTokens(accountId: string): AgentTokenSummary[] {
  ensureTable();
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM agent_tokens WHERE account_id = ? ORDER BY created_at DESC`)
    .all(accountId) as unknown as AgentTokenRow[];
  return rows.map(summaryOf);
}

/**
 * Revokes one token (sets `revoked_at`), scoped to the account so an id from
 * another account can never be revoked. Idempotent: revoking twice keeps the
 * original timestamp and still succeeds.
 */
export function revokeAgentToken(accountId: string, id: string): number | null {
  ensureTable();
  const row = db
    .prepare('SELECT id, revoked_at FROM agent_tokens WHERE id = ? AND account_id = ?')
    .get(id, accountId) as unknown as {id: string; revoked_at: number | null} | undefined;
  if (!row) return null;
  if (row.revoked_at !== null) return Number(row.revoked_at);
  const revokedAt = Date.now();
  db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND account_id = ?').run(
    revokedAt,
    id,
    accountId,
  );
  return revokedAt;
}

/** Revokes every token of an account; returns how many were still active. */
export function revokeAllAgentTokens(accountId: string): number {
  ensureTable();
  const result = db
    .prepare('UPDATE agent_tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL')
    .run(Date.now(), accountId);
  return Number(result.changes);
}

/** True when the token list includes the scope (route-level 403 otherwise). */
export function hasScope(scopes: readonly AgentScope[], required: AgentScope): boolean {
  return scopes.includes(required);
}

/**
 * Resolves a presented bearer token to its account. Never throws for bad input:
 * an unknown hash is `invalid`, a revoked row is `revoked`, a disabled/removed
 * owner account is `disabled`. A successful resolution bumps `last_used_at`.
 *
 * The lookup is by hash (indexed); the stored hash is then compared with
 * `timingSafeEqual` so a corrupted row can never authenticate on a prefix match.
 */
export function resolveAgentToken(rawToken: string): AgentTokenResolution {
  ensureTable();
  if (typeof rawToken !== 'string' || !rawToken.startsWith(AGENT_TOKEN_PREFIX)) {
    return {ok: false, reason: 'invalid'};
  }
  const presented = createHash('sha256').update(rawToken).digest();
  const row = db
    .prepare(`SELECT ${COLUMNS} FROM agent_tokens WHERE token_hash = ?`)
    .get(presented.toString('hex')) as unknown as AgentTokenRow | undefined;
  if (!row) return {ok: false, reason: 'invalid'};

  const stored = Buffer.from(row.token_hash, 'hex');
  if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) {
    return {ok: false, reason: 'invalid'};
  }
  if (row.revoked_at !== null) return {ok: false, reason: 'revoked'};

  const account = findAccountById(row.account_id);
  if (!account || account.disabled === 1) return {ok: false, reason: 'disabled'};

  db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id);

  return {
    ok: true,
    auth: {
      tokenId: row.id,
      account: {id: account.id, email: account.email, name: account.name},
      scopes: scopesFromStored(row.scopes),
    },
  };
}
