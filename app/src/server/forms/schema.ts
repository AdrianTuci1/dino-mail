/**
 * Forms schema: public form definitions (`forms`) and their stored submissions
 * (`form_submissions`).
 *
 * Created lazily and idempotently on first use (every statement is
 * `IF NOT EXISTS`), like `mail/aliases.ts` and `mail/send/config-store.ts`, so
 * an installation that never opens Admin → Forms never pays for the tables.
 *
 * Node-only (node:sqlite), like the rest of the local store.
 */

import {db} from '../mail/db.js';
import {defaultInboxTag} from './inbox-tag.js';

export interface FormRow {
  id: string;
  account_id: string;
  name: string;
  /** Secret URL-safe token in `/api/forms/:token`; >= 32 chars, unguessable. */
  public_token: string;
  recipient_address: string;
  /** Newline-separated origins (`scheme://host[:port]`) or `*`; '' allows none. */
  allowed_origins: string;
  success_redirect: string | null;
  /** Payload key holding the visitor email (default `email`). */
  email_field: string;
  /**
   * Inbox category notifications are tagged with (`forms` + this tag).
   * NULL = legacy row that predates the column: fall back to
   * `form-<public_token>`; '' = auto-tagging explicitly disabled.
   */
  inbox_tag: string | null;
  active: number;
  store_submissions: number;
  created_at: number;
  updated_at: number;
}

export interface SubmissionRow {
  id: string;
  form_id: string;
  account_id: string;
  /** JSON object of the flat fields as submitted (insertion order preserved). */
  data_json: string;
  visitor_email: string | null;
  visitor_name: string | null;
  ip: string | null;
  user_agent: string | null;
  created_at: number;
  /** Null while unread; epoch ms when marked read. */
  read_at: number | null;
  /** Epoch ms of the latest reply sent from Admin → Forms, or null. */
  replied_at: number | null;
  /** `messages.id` (Sent copy) of the latest reply, or null. */
  reply_message_id: string | null;
}

export const FORM_COLUMNS =
  'id, account_id, name, public_token, recipient_address, allowed_origins, success_redirect, email_field, inbox_tag, active, store_submissions, created_at, updated_at';

export const SUBMISSION_COLUMNS =
  'id, form_id, account_id, data_json, visitor_email, visitor_name, ip, user_agent, created_at, read_at, replied_at, reply_message_id';

let schemaReady = false;

/** Creates the forms tables/indices. Idempotent; safe to call on every read/write. */
export function ensureFormsSchema(): void {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS forms (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      public_token TEXT NOT NULL UNIQUE,
      recipient_address TEXT NOT NULL,
      allowed_origins TEXT NOT NULL DEFAULT '',
      success_redirect TEXT,
      email_field TEXT NOT NULL DEFAULT 'email',
      inbox_tag TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      store_submissions INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS forms_account ON forms(account_id);
    CREATE INDEX IF NOT EXISTS forms_token ON forms(public_token);

    CREATE TABLE IF NOT EXISTS form_submissions (
      id TEXT PRIMARY KEY,
      form_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      data_json TEXT NOT NULL,
      visitor_email TEXT,
      visitor_name TEXT,
      ip TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      read_at INTEGER,
      replied_at INTEGER,
      reply_message_id TEXT
    );
    CREATE INDEX IF NOT EXISTS form_submissions_form ON form_submissions(form_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS form_submissions_account ON form_submissions(account_id, created_at DESC);
  `);
  // Schema evolution without a migration step (same pattern as
  // `messages.body_html` in mail/db.ts): existing installs get the column lazily
  // and every existing form is backfilled with its derived default tag
  // (`form-<public_token>`), so the live `contact` form becomes `form-contact`
  // as soon as this code runs. '' is preserved (auto-tagging disabled).
  const columns = db.prepare('PRAGMA table_info(forms)').all() as unknown as Array<{name: string}>;
  if (!columns.some(column => column.name === 'inbox_tag')) {
    db.exec('ALTER TABLE forms ADD COLUMN inbox_tag TEXT');
  }
  const legacy = db
    .prepare('SELECT id, public_token FROM forms WHERE inbox_tag IS NULL')
    .all() as unknown as Array<{id: string; public_token: string}>;
  if (legacy.length > 0) {
    const update = db.prepare('UPDATE forms SET inbox_tag = ? WHERE id = ?');
    for (const row of legacy) update.run(defaultInboxTag(row.public_token), row.id);
  }
  schemaReady = true;
}
