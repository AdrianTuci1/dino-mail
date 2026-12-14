/**
 * `node:sqlite` for Cloudflare Workers.
 *
 * The store code in `src/server/mail/db.ts` (and every schema module that
 * imports it) opens a `DatabaseSync` at import time and talks to it
 * synchronously. On Workers there is no filesystem to hold `mail.db`, but a
 * Durable Object does own a private, transactional SQLite database that is
 * reachable synchronously through `ctx.storage.sql`.
 *
 * `wrangler.jsonc` aliases the whole `node:sqlite` specifier to this file, so
 * the existing store code runs unchanged: one `MailStore` Durable Object owns
 * the database, and this adapter forwards every `prepare()/get()/all()/run()` /
 * `exec()` to `ctx.storage.sql`.
 *
 * Known semantics:
 * - `PRAGMA journal_mode = WAL` is stripped: the Durable Object runtime owns
 *   the journal and rejects SQL that sets it (SQLITE_AUTH). WAL is not needed,
 *   storage is already durable and single-instance.
 * - `BEGIN`/`COMMIT`/`ROLLBACK` cannot be issued through the SQL API (the
 *   runtime asks for `storage.transactionSync()`). They become no-ops; the only
 *   caller is a legacy `mailbox_access` table migration that never runs on a
 *   fresh database. Statements are still individually atomic.
 * - `lastInsertRowid` is reported as 0. The store never reads it (all ids are
 *   UUIDs; rowids come back via `SELECT rowid`).
 */

/** Values the Durable Object SQL API can bind and return. */
export type SqlValue = ArrayBuffer | string | number | null;

/**
 * The subset of `SqlStorage` this adapter needs. Typed structurally so the same
 * file compiles in the Node server build (which has no Workers types) and in
 * the Workers build.
 */
export interface SqlCursorLike {
  toArray(): Array<Record<string, SqlValue>>;
  readonly rowsWritten: number;
  readonly rowsRead: number;
  readonly columnNames: string[];
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
}

/** Result shape of `StatementSync.run()` (the subset the store uses). */
export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

/**
 * SQL that the Durable Object runtime refuses but the Node server issues
 * harmlessly. Only `PRAGMA journal_mode = WAL` exists in this codebase (in
 * `mail/db.ts`); it is removed so the rest of a multi-statement `exec` runs.
 */
const UNSUPPORTED_PRAGMA = /PRAGMA\s+journal_mode\s*(?:=\s*[^;]*)?;?/gi;

/** Statements that open/finish a transaction in Node; no-ops in a DO. */
const TRANSACTION_STATEMENT = /^\s*(?:BEGIN(?:\s+(?:IMMEDIATE|DEFERRED|EXCLUSIVE))?|COMMIT|END|ROLLBACK)\s*;?\s*$/i;

let boundStorage: SqlStorageLike | null = null;

/**
 * Points the adapter at the current Durable Object's SQLite storage. Called
 * once from `MailStore` before the shared Hono app (and therefore the store) is
 * imported, because the store runs its schema migrations at import time.
 */
export function bindSqlStorage(storage: SqlStorageLike): void {
  boundStorage = storage;
}

/** True once a Durable Object bound its storage; used by startup logging. */
export function sqlStorageBound(): boolean {
  return boundStorage !== null;
}

function requireStorage(): SqlStorageLike {
  if (!boundStorage) {
    throw new Error(
      'mail store is not available outside the MailStore Durable Object: ' +
        'node:sqlite is backed by Durable Object storage on Workers',
    );
  }
  return boundStorage;
}

/** Converts Node binding values to the types the Durable Object SQL API takes. */
function bindValue(value: unknown): SqlValue {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Uint8Array) {
    // Durable Object SQL binds ArrayBuffer, not typed-array views. Copy the
    // exact window so a subarray of a larger buffer is not widened.
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  return value as SqlValue;
}

function stripUnsupportedSql(sql: string): string {
  return sql.replace(UNSUPPORTED_PRAGMA, '');
}

/**
 * Synchronous prepared statement backed by `SqlStorage.exec`.
 *
 * Mirrors the `node:sqlite` `StatementSync` API the store actually uses:
 * `get`, `all`, `run` (plus `iterate` for completeness).
 */
export class StatementSync {
  readonly #sql: string;

  constructor(sql: string) {
    this.#sql = String(sql);
  }

  /** First row, or undefined. */
  get(...params: unknown[]): Record<string, unknown> | undefined {
    const rows = this.#rows(params);
    return rows[0];
  }

  /** All rows. */
  all(...params: unknown[]): Array<Record<string, unknown>> {
    return this.#rows(params);
  }

  /** Executes a write statement; reports the number of rows written. */
  run(...params: unknown[]): RunResult {
    const cursor = requireStorage().exec(this.#sql, ...params.map(bindValue));
    const changes = typeof cursor.rowsWritten === 'number' ? cursor.rowsWritten : 0;
    return {changes, lastInsertRowid: 0};
  }

  /** Row iterator, matching `node:sqlite`. */
  *iterate(...params: unknown[]): IterableIterator<Record<string, unknown>> {
    yield* this.#rows(params);
  }

  #rows(params: unknown[]): Array<Record<string, unknown>> {
    return requireStorage().exec(this.#sql, ...params.map(bindValue)).toArray();
  }
}

/**
 * The `node:sqlite` `DatabaseSync` stand-in. The path argument is kept only so
 * log/error messages can mention it; the actual database is the Durable Object
 * storage bound by {@link bindSqlStorage}.
 */
export class DatabaseSync {
  readonly path: string;

  constructor(path?: string) {
    this.path = path === undefined ? ':memory:' : String(path);
  }

  prepare(sql: string): StatementSync {
    return new StatementSync(sql);
  }

  /**
   * Runs one or more SQL statements. Durable Object storage executes all
   * statements in the string; only the last statement's cursor is returned by
   * the underlying API, which is all this codebase needs (its `exec` calls are
   * DDL or schema-only).
   */
  exec(sql: string): void {
    const text = stripUnsupportedSql(String(sql));
    if (TRANSACTION_STATEMENT.test(text)) return; // runtime owns transactions
    if (text.trim().length === 0) return;
    requireStorage().exec(text);
  }

  /** No-op: the Durable Object owns its storage lifecycle. */
  close(): void {}

  /** No-op: the storage is already open. */
  open(): void {}
}

export default {DatabaseSync, StatementSync};
