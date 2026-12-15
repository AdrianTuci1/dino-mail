/**
 * Per-account mail view preferences (Settings → Mail).
 *
 * Stored per mailbox so switching the acting account switches the layout, just
 * like themes/appearance. A lazy, idempotent table keeps the store untouched:
 * an account with no row gets the default `gmail` layout.
 *
 *   gmail  single full-width list (Gmail-like rows); opening a conversation
 *          shows the reader as a full-width view with a Back button.
 *   split  the classic desktop list + reading pane; phones/tablets still use
 *          the full-window master/detail reader.
 *
 * API (see `mail/routes.ts`):
 *   GET /api/settings/mail  -> {layout, defaults: {layout: 'gmail'}, updatedAt}
 *   PUT /api/settings/mail  {layout} -> same shape
 */

import {db} from './db.js';

/** Layout ids accepted by `PUT /api/settings/mail`. */
export const MAIL_LAYOUTS = ['gmail', 'split'] as const;
export type MailLayout = (typeof MAIL_LAYOUTS)[number];

/** Layout for an account that never saved a preference. */
export const DEFAULT_MAIL_LAYOUT: MailLayout = 'gmail';

export interface MailPrefs {
  layout: MailLayout;
  /** Defaults advertised to the settings UI (currently the same for everyone). */
  defaults: {layout: MailLayout};
  /** Epoch ms of the last save, or null while the account still uses defaults. */
  updatedAt: number | null;
}

export function isMailLayout(value: unknown): value is MailLayout {
  return typeof value === 'string' && (MAIL_LAYOUTS as readonly string[]).includes(value);
}

let schemaReady = false;

function ensureMailPrefsSchema(): void {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_mail_prefs (
      account_id TEXT PRIMARY KEY,
      layout TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  schemaReady = true;
}

/** The acting account's mail layout; defaults to `gmail` when never saved. */
export function getMailPrefs(accountId: string): MailPrefs {
  ensureMailPrefsSchema();
  const row = db
    .prepare('SELECT layout, updated_at FROM account_mail_prefs WHERE account_id = ?')
    .get(accountId) as unknown as {layout: string; updated_at: number} | undefined;
  const layout = row && isMailLayout(row.layout) ? row.layout : DEFAULT_MAIL_LAYOUT;
  return {
    layout,
    defaults: {layout: DEFAULT_MAIL_LAYOUT},
    updatedAt: row ? Number(row.updated_at) : null,
  };
}

/** Saves one account's layout and returns the fresh preference payload. */
export function saveMailPrefs(accountId: string, layout: MailLayout): MailPrefs {
  ensureMailPrefsSchema();
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO account_mail_prefs (account_id, layout, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at`,
  ).run(accountId, layout, updatedAt);
  return {layout, defaults: {layout: DEFAULT_MAIL_LAYOUT}, updatedAt};
}
