/**
 * Inbound aliases: the address -> account/mailbox routing table.
 *
 * One row per inbound address, stored in the shared SQLite file opened by
 * `mail/db.ts`. An alias row is either
 *   - an exact address (`support@example.com`, catch_all = 0), or
 *   - a catch-all for a whole domain (`*@example.com`, catch_all = 1).
 *
 * The `address` column always holds the full address, lowercased, which keeps
 * the UNIQUE constraint enough to prevent two rules for the same address. A
 * mailbox of NULL means "the account's Inbox"; a mailbox id pins delivery to a
 * specific folder of that account.
 *
 * Resolution itself lives in `routing.ts`; this module owns the table, address
 * normalisation and the "is this a domain we receive mail for?" question, which
 * is also what `POST /api/aliases` validates before saving a catch-all.
 *
 * Node-only (node:sqlite), like the rest of the local store.
 */

import {randomUUID} from 'node:crypto';
import {db} from './db.js';

const CATCH_ALL_LOCAL_PART = '*';

export interface AliasRow {
  id: string;
  address: string;
  account_id: string;
  mailbox_id: string | null;
  catch_all: number;
  created_at: number;
}

/** An alias with the display fields the admin API returns. */
export interface AliasView {
  id: string;
  address: string;
  catchAll: boolean;
  accountId: string;
  accountEmail: string;
  mailboxId: string | null;
  mailboxName: string | null;
  createdAt: number;
}

let schemaReady = false;

/** Creates the aliases table/indices. Idempotent; called on every public read/write. */
export function ensureAliasesSchema(): void {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS aliases (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL UNIQUE,
      account_id TEXT NOT NULL,
      mailbox_id TEXT,
      catch_all INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS aliases_account ON aliases(account_id);
  `);
  schemaReady = true;
}

// ---------------------------------------------------------------------------
// Address normalisation
// ---------------------------------------------------------------------------

const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;

/**
 * A domain label check that also accepts a single label such as `localhost`:
 * the installation's own domain can be a dev hostname, and only aliases (which
 * point at accounts of this installation) ever use it.
 */
function isValidDomain(domain: string): boolean {
  if (domain.length === 0 || domain.length > 253) return false;
  if (!/^[a-z0-9.-]+$/.test(domain)) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return domain
    .split('.')
    .every(
      label =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    );
}

/**
 * Normalises a full address to `local@domain` (lowercase, no angle brackets or
 * trailing dot), or null when it is not a usable address. The wildcard local
 * part `*` is accepted: it is how catch-all rows are stored.
 */
export function normalizeAddress(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let value = input.trim().toLowerCase();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (value.length === 0 || value.length > 320) return null;
  if (/\s/.test(value) || value.includes('<') || value.includes('>')) return null;

  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  const localPart = value.slice(0, at);
  const domain = value.slice(at + 1).replace(/\.$/, '');
  if (!isValidDomain(domain)) return null;

  if (localPart === CATCH_ALL_LOCAL_PART) return `${CATCH_ALL_LOCAL_PART}@${domain}`;
  if (localPart.length > 64 || !LOCAL_PART.test(localPart)) return null;
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return null;
  return `${localPart}@${domain}`;
}

/** Splits an already-normalised address; null when it has no domain part. */
export function splitAddress(
  address: string,
): {localPart: string; domain: string} | null {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  return {localPart: address.slice(0, at), domain: address.slice(at + 1)};
}

// ---------------------------------------------------------------------------
// Receiving domains
// ---------------------------------------------------------------------------

/** The domain of the installation's first (owner) account. */
export function primaryDomain(): string | null {
  const row = db
    .prepare('SELECT email FROM accounts ORDER BY created_at, rowid LIMIT 1')
    .get() as unknown as {email: string} | undefined;
  if (!row) return null;
  const at = row.email.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = row.email.slice(at + 1).trim().toLowerCase().replace(/\.$/, '');
  return domain.length > 0 ? domain : null;
}

/**
 * True when we may route catch-all mail for this domain: either it is the
 * installation's own domain (where its accounts live — implicitly local), or it
 * has been added to the `domains` table (the MX/SPF/DKIM onboarding list).
 *
 * This is what stops a catch-all row from claiming mail for a domain the
 * installation never declared it receives mail for.
 */
export function isReceivingDomain(hostname: unknown): boolean {
  if (typeof hostname !== 'string') return false;
  const domain = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (domain.length === 0) return false;
  if (domain === primaryDomain()) return true;
  try {
    // The domains table is created by server/domains/schema.ts, which the Node
    // entry imports before SMTP starts. A guard keeps scripts/tests that import
    // routing only from throwing on a store that has no domains table yet.
    const row = db
      .prepare('SELECT 1 AS ok FROM domains WHERE lower(hostname) = ? LIMIT 1')
      .get(domain);
    return Boolean(row);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Reads (used by routing.ts)
// ---------------------------------------------------------------------------

const COLUMNS = 'id, address, account_id, mailbox_id, catch_all, created_at';

/** Exact address lookup. Catch-all rows are stored as `*@domain`, so they never match. */
export function findAliasByAddress(address: string): AliasRow | undefined {
  ensureAliasesSchema();
  return db
    .prepare(`SELECT ${COLUMNS} FROM aliases WHERE lower(address) = lower(?) LIMIT 1`)
    .get(address) as unknown as AliasRow | undefined;
}

/** The catch-all row for a domain, if one was configured. */
export function findCatchAllForDomain(domain: string): AliasRow | undefined {
  ensureAliasesSchema();
  return db
    .prepare(`SELECT ${COLUMNS} FROM aliases WHERE address = ? AND catch_all = 1 LIMIT 1`)
    .get(`${CATCH_ALL_LOCAL_PART}@${domain.trim().toLowerCase().replace(/\.$/, '')}`) as unknown as
    | AliasRow
    | undefined;
}

const VIEW_QUERY = `
  SELECT a.id, a.address, a.account_id, a.mailbox_id, a.catch_all, a.created_at,
         acc.email AS account_email, mb.name AS mailbox_name
    FROM aliases a
    LEFT JOIN accounts acc ON acc.id = a.account_id
    LEFT JOIN mailboxes mb ON mb.id = a.mailbox_id
`;

interface AliasViewRow extends AliasRow {
  account_email: string | null;
  mailbox_name: string | null;
}

function toView(row: AliasViewRow): AliasView {
  return {
    id: row.id,
    address: row.address,
    catchAll: row.catch_all === 1,
    accountId: row.account_id,
    accountEmail: row.account_email ?? '',
    mailboxId: row.mailbox_id,
    mailboxName: row.mailbox_name,
    createdAt: row.created_at,
  };
}

/** Every alias, exact ones first, then catch-alls, each group by address. */
export function listAliases(): AliasView[] {
  ensureAliasesSchema();
  const rows = db
    .prepare(`${VIEW_QUERY} ORDER BY a.catch_all ASC, a.address ASC, a.created_at ASC`)
    .all() as unknown as AliasViewRow[];
  return rows.map(toView);
}

// ---------------------------------------------------------------------------
// Writes (used by routes.ts)
// ---------------------------------------------------------------------------

export interface CreateAliasInput {
  address: unknown;
  accountId?: unknown;
  mailboxId?: unknown;
  catchAll?: unknown;
}

export type CreateAliasResult =
  | {ok: true; alias: AliasView}
  | {ok: false; status: 400 | 409; error: string; message: string};

/**
 * Validates and stores one alias. A target is required: either an account id
 * (delivery to its Inbox) or a mailbox/folder id of that account.
 */
export function createAlias(input: CreateAliasInput): CreateAliasResult {
  ensureAliasesSchema();

  const normalized = normalizeAddress(input.address);
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_address',
      message: 'address must be a full email address such as support@example.com or *@example.com.',
    };
  }
  const parts = splitAddress(normalized);
  if (!parts) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_address',
      message: 'address must include a domain.',
    };
  }

  if (input.catchAll !== undefined && typeof input.catchAll !== 'boolean') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_catch_all',
      message: 'catchAll must be a boolean.',
    };
  }

  // `*@domain` (or an explicit catchAll: true) means one catch-all per domain.
  const wantsCatchAll = input.catchAll === true || parts.localPart === CATCH_ALL_LOCAL_PART;
  const address = wantsCatchAll ? `${CATCH_ALL_LOCAL_PART}@${parts.domain}` : normalized;
  if (wantsCatchAll && !isReceivingDomain(parts.domain)) {
    return {
      ok: false,
      status: 400,
      error: 'unknown_domain',
      message: `${parts.domain} is not a receiving domain: add it in Domains first, or use the installation's own domain.`,
    };
  }

  // Resolve the target. A mailbox id also identifies its account, so both can be
  // accepted together as long as they agree.
  let accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
  let mailboxId: string | null =
    typeof input.mailboxId === 'string' && input.mailboxId.trim().length > 0
      ? input.mailboxId.trim()
      : null;

  if (mailboxId) {
    const mailbox = db
      .prepare('SELECT id, account_id FROM mailboxes WHERE id = ?')
      .get(mailboxId) as unknown as {id: string; account_id: string} | undefined;
    if (!mailbox) {
      return {
        ok: false,
        status: 400,
        error: 'unknown_mailbox',
        message: 'No such mailbox/folder.',
      };
    }
    if (accountId.length > 0 && accountId !== mailbox.account_id) {
      return {
        ok: false,
        status: 400,
        error: 'mailbox_account_mismatch',
        message: 'mailboxId belongs to a different account than accountId.',
      };
    }
    accountId = mailbox.account_id;
  }

  if (accountId.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'target_required',
      message: 'accountId (or mailboxId) is required: an alias needs a delivery target.',
    };
  }

  const account = db
    .prepare('SELECT id FROM accounts WHERE id = ?')
    .get(accountId) as unknown as {id: string} | undefined;
  if (!account) {
    return {
      ok: false,
      status: 400,
      error: 'unknown_account',
      message: 'No account with that id.',
    };
  }

  const duplicate = db
    .prepare('SELECT id FROM aliases WHERE lower(address) = lower(?)')
    .get(address) as unknown as {id: string} | undefined;
  if (duplicate) {
    return {
      ok: false,
      status: 409,
      error: 'already_exists',
      message: `${address} is already routed.`,
    };
  }

  const id = randomUUID();
  try {
    db.prepare(
      `INSERT INTO aliases (id, address, account_id, mailbox_id, catch_all, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, address, accountId, mailboxId, wantsCatchAll ? 1 : 0, Date.now());
  } catch (error) {
    // The UNIQUE constraint is the race-safe duplicate check.
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE/i.test(message)) {
      return {
        ok: false,
        status: 409,
        error: 'already_exists',
        message: `${address} is already routed.`,
      };
    }
    throw error;
  }

  const created = db
    .prepare(`${VIEW_QUERY} WHERE a.id = ?`)
    .get(id) as unknown as AliasViewRow | undefined;
  if (!created) throw new Error('alias insert did not persist');
  return {ok: true, alias: toView(created)};
}

/** Deletes an alias. Returns false when the id is unknown. */
export function deleteAliasRow(id: string): boolean {
  ensureAliasesSchema();
  const result = db.prepare('DELETE FROM aliases WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}
