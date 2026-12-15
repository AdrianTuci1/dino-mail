/**
 * Form store: form CRUD, public-token lookup, submission storage/queries and
 * recipient suggestions.
 *
 * Every query is scoped by the acting account (`account_id`): forms and their
 * submissions belong to the account that created them; another account's ids
 * answer the same as unknown ids (404 at the route).
 *
 * Node-only (node:sqlite), like the rest of the local store.
 */

import {randomBytes, randomUUID} from 'node:crypto';
import {db} from '../mail/db.js';
import {
  listAliases,
  normalizeAddress,
  primaryDomain,
} from '../mail/aliases.js';
import {addTagRow, listMailAccountSummaries} from '../mail/api.js';
import {bumpMessageModseq} from '../mail/imap/condstore.js';
import {resolveRecipient} from '../mail/routing.js';
import {listDomains} from '../domains/schema.js';
import {
  ensureFormsSchema,
  FORM_COLUMNS,
  SUBMISSION_COLUMNS,
  type FormRow,
  type SubmissionRow,
} from './schema.js';
import {
  buildPreview,
  buildQuote,
  humanizeKey,
  type FieldEntry,
} from './format.js';
import {
  FORM_GROUP_TAG,
  FORM_TOKEN_HEADER,
  defaultInboxTag,
  effectiveInboxTag,
} from './inbox-tag.js';
import {splitOriginList, type FormPatch} from './validation.js';

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface FormSubmissionCounts {
  total: number;
  unread: number;
}

/** What the admin API and UI see for one form. */
export interface FormView {
  id: string;
  name: string;
  public_token: string;
  /** Absolute public endpoint, `${origin}/api/forms/<token>`. */
  endpoint: string;
  recipient_address: string;
  allowed_origins: string[];
  success_redirect: string | null;
  email_field: string;
  /**
   * Inbox category notifications are tagged with (`forms` + this tag). Always a
   * normalised tag, or '' when auto-tagging is disabled for the form.
   */
  inbox_tag: string;
  active: boolean;
  store_submissions: boolean;
  created_at: number;
  updated_at: number;
  submissions: FormSubmissionCounts;
}

export function formEndpoint(token: string, origin: string): string {
  return `${origin.replace(/\/+$/, '')}/api/forms/${encodeURIComponent(token)}`;
}

export function toFormView(
  row: FormRow,
  origin: string,
  counts: FormSubmissionCounts = {total: 0, unread: 0},
): FormView {
  return {
    id: row.id,
    name: row.name,
    public_token: row.public_token,
    endpoint: formEndpoint(row.public_token, origin),
    recipient_address: row.recipient_address,
    allowed_origins: splitOriginList(row.allowed_origins),
    success_redirect: row.success_redirect,
    email_field: row.email_field,
    inbox_tag: effectiveInboxTag(row) ?? '',
    active: row.active === 1,
    store_submissions: row.store_submissions === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    submissions: counts,
  };
}

export interface SubmissionListItem {
  id: string;
  form_id: string;
  form_name: string;
  visitor_email: string | null;
  visitor_name: string | null;
  preview: string;
  created_at: number;
  read: boolean;
  replied: boolean;
  read_at: number | null;
  replied_at: number | null;
}

export interface SubmissionReplyView {
  /** `messages.id` of the stored Sent copy (`reply_message_id`). */
  id: string;
  /** RFC 5322 Message-ID of the Sent copy, when the row is still readable. */
  message_id: string | null;
  subject: string | null;
  text: string | null;
  to: string[];
  sent_at: number | null;
}

export interface SubmissionDetail extends SubmissionListItem {
  account_id: string;
  ip: string | null;
  user_agent: string | null;
  data: Record<string, string>;
  fields: Array<{key: string; label: string; value: string}>;
  form: {id: string; name: string; recipient_address: string; email_field: string};
  /** Canonical quoted-original block the UI prefills below `\n\n---\n`. */
  reply_quote: string;
  reply_message_id: string | null;
  reply: SubmissionReplyView | null;
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** Random URL-safe token: 24 bytes -> 32 base64url characters, unguessable. */
export function generatePublicToken(): string {
  return randomBytes(24).toString('base64url');
}

function tokenExists(token: string): boolean {
  ensureFormsSchema();
  const row = db
    .prepare('SELECT 1 AS ok FROM forms WHERE public_token = ? LIMIT 1')
    .get(token) as {ok: number} | undefined;
  return Boolean(row);
}

// ---------------------------------------------------------------------------
// Form reads
// ---------------------------------------------------------------------------

function formCounts(accountId: string): Map<string, FormSubmissionCounts> {
  const rows = db
    .prepare(
      `SELECT form_id,
              COUNT(*) AS total,
              SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread
         FROM form_submissions
        WHERE account_id = ?
        GROUP BY form_id`,
    )
    .all(accountId) as unknown as Array<{form_id: string; total: number; unread: number | null}>;
  const map = new Map<string, FormSubmissionCounts>();
  for (const row of rows) {
    map.set(row.form_id, {total: Number(row.total), unread: Number(row.unread ?? 0)});
  }
  return map;
}

/** Every form of the acting account, newest first, with submission counts. */
export function listForms(accountId: string, origin: string): FormView[] {
  ensureFormsSchema();
  const rows = db
    .prepare(
      `SELECT ${FORM_COLUMNS} FROM forms WHERE account_id = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .all(accountId) as unknown as FormRow[];
  const counts = formCounts(accountId);
  return rows.map(row => toFormView(row, origin, counts.get(row.id) ?? {total: 0, unread: 0}));
}

/** One form of the acting account, or undefined. */
export function getFormRow(accountId: string, id: string): FormRow | undefined {
  ensureFormsSchema();
  return db
    .prepare(`SELECT ${FORM_COLUMNS} FROM forms WHERE id = ? AND account_id = ? LIMIT 1`)
    .get(id, accountId) as unknown as FormRow | undefined;
}

/** Public lookup by token; the caller decides what an inactive/unknown token means. */
export function getFormRowByToken(token: string): FormRow | undefined {
  ensureFormsSchema();
  return db
    .prepare(`SELECT ${FORM_COLUMNS} FROM forms WHERE public_token = ? LIMIT 1`)
    .get(token) as unknown as FormRow | undefined;
}

/** Counts for one form (used when a route returns a single form view). */
export function getFormCounts(accountId: string, formId: string): FormSubmissionCounts {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread
         FROM form_submissions WHERE account_id = ? AND form_id = ?`,
    )
    .get(accountId, formId) as unknown as {total: number; unread: number | null} | undefined;
  return {total: Number(row?.total ?? 0), unread: Number(row?.unread ?? 0)};
}

/** Account display contact for the notification From identity. */
export function findFormAccount(
  accountId: string,
): {id: string; email: string; name: string | null} | undefined {
  const row = db
    .prepare('SELECT id, email, name FROM accounts WHERE id = ? LIMIT 1')
    .get(accountId) as unknown as {id: string; email: string; name: string | null} | undefined;
  return row;
}

// ---------------------------------------------------------------------------
// Form writes
// ---------------------------------------------------------------------------

export type FormWriteResult =
  | {ok: true; form: FormRow}
  | {ok: false; status: 400 | 404 | 409; error: string; message: string};

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE/i.test(message);
}

/**
 * Creates a form. `patch.name` and `patch.recipient_address` are required and
 * already validated; optional `patch.public_token` pins a custom token/slug
 * (`contact`), otherwise a random unguessable token is generated.
 */
export function createForm(accountId: string, patch: FormPatch): FormWriteResult {
  ensureFormsSchema();
  const name = patch.name ?? '';
  const recipient = patch.recipient_address ?? '';
  if (name.length === 0 || recipient.length === 0) {
    return {ok: false, status: 400, error: 'invalid_request', message: 'name and recipient_address are required.'};
  }

  const now = Date.now();
  const insert = (token: string): void => {
    // Create semantics: omitted inbox_tag → derived default `form-<token>`;
    // an explicit '' disables tagging; anything else is already normalised.
    const inboxTag = patch.inbox_tag === undefined ? defaultInboxTag(token) : patch.inbox_tag;
    db.prepare(
      `INSERT INTO forms
         (id, account_id, name, public_token, recipient_address, allowed_origins,
          success_redirect, email_field, inbox_tag, active, store_submissions, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      accountId,
      name,
      token,
      recipient,
      patch.allowed_origins ?? '',
      patch.success_redirect ?? null,
      patch.email_field ?? 'email',
      inboxTag,
      patch.active === false ? 0 : 1,
      patch.store_submissions === false ? 0 : 1,
      now,
      now,
    );
  };

  const custom = patch.public_token ?? null;
  if (custom !== null) {
    if (tokenExists(custom)) {
      return {
        ok: false,
        status: 409,
        error: 'token_taken',
        message: `The public token "${custom}" is already used by another form.`,
      };
    }
    try {
      insert(custom);
    } catch (error) {
      if (isUniqueViolation(error)) {
        return {
          ok: false,
          status: 409,
          error: 'token_taken',
          message: `The public token "${custom}" is already used by another form.`,
        };
      }
      throw error;
    }
    const row = db
      .prepare('SELECT id FROM forms WHERE public_token = ?')
      .get(custom) as {id: string} | undefined;
    const created = row ? getFormRow(accountId, row.id) : undefined;
    if (!created) throw new Error('form insert did not persist');
    return {ok: true, form: created};
  }

  // Random token: retry on the (astronomically unlikely) UNIQUE collision.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const token = generatePublicToken();
    try {
      insert(token);
      const row = db
        .prepare('SELECT id FROM forms WHERE public_token = ?')
        .get(token) as {id: string} | undefined;
      const created = row ? getFormRow(accountId, row.id) : undefined;
      if (!created) throw new Error('form insert did not persist');
      return {ok: true, form: created};
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return {
    ok: false,
    status: 400,
    error: 'token_generation_failed',
    message: 'Could not generate a unique public token; try again.',
  };
}

/** Applies a validated partial patch to one form of the acting account. */
export function updateForm(accountId: string, id: string, patch: FormPatch): FormWriteResult {
  ensureFormsSchema();
  const existing = getFormRow(accountId, id);
  if (!existing) {
    return {ok: false, status: 404, error: 'not_found', message: 'No form with that id.'};
  }
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  if (patch.name !== undefined) {
    sets.push('name = ?');
    values.push(patch.name);
  }
  if (patch.recipient_address !== undefined) {
    sets.push('recipient_address = ?');
    values.push(patch.recipient_address);
  }
  if (patch.allowed_origins !== undefined) {
    sets.push('allowed_origins = ?');
    values.push(patch.allowed_origins);
  }
  if (patch.success_redirect !== undefined) {
    sets.push('success_redirect = ?');
    values.push(patch.success_redirect);
  }
  if (patch.email_field !== undefined) {
    sets.push('email_field = ?');
    values.push(patch.email_field);
  }
  if (patch.inbox_tag !== undefined) {
    // '' disables auto-tagging; omitted leaves the stored category untouched.
    sets.push('inbox_tag = ?');
    values.push(patch.inbox_tag);
  }
  if (patch.active !== undefined) {
    sets.push('active = ?');
    values.push(patch.active ? 1 : 0);
  }
  if (patch.store_submissions !== undefined) {
    sets.push('store_submissions = ?');
    values.push(patch.store_submissions ? 1 : 0);
  }
  if (sets.length === 0) return {ok: true, form: existing};
  sets.push('updated_at = ?');
  values.push(Date.now());
  values.push(id, accountId);
  db.prepare(`UPDATE forms SET ${sets.join(', ')} WHERE id = ? AND account_id = ?`).run(...values);
  const updated = getFormRow(accountId, id);
  if (!updated) {
    return {ok: false, status: 404, error: 'not_found', message: 'No form with that id.'};
  }
  return {ok: true, form: updated};
}

/** Deletes a form and cascades its submissions. False when unknown/foreign. */
export function deleteForm(accountId: string, id: string): boolean {
  ensureFormsSchema();
  const existing = getFormRow(accountId, id);
  if (!existing) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM form_submissions WHERE form_id = ? AND account_id = ?').run(id, accountId);
    db.prepare('DELETE FROM forms WHERE id = ? AND account_id = ?').run(id, accountId);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw error;
  }
  return true;
}

/** Replaces the public token with a fresh random one; returns null when unknown. */
export function rotateFormToken(accountId: string, id: string): FormRow | null {
  ensureFormsSchema();
  const existing = getFormRow(accountId, id);
  if (!existing) return null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const token = generatePublicToken();
    if (tokenExists(token)) continue;
    try {
      db.prepare('UPDATE forms SET public_token = ?, updated_at = ? WHERE id = ? AND account_id = ?').run(
        token,
        Date.now(),
        id,
        accountId,
      );
      return getFormRow(accountId, id) ?? null;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new Error('could not generate a unique public token');
}

// ---------------------------------------------------------------------------
// Tag existing notifications (Admin → Forms → Tag existing notifications)
// ---------------------------------------------------------------------------

/** Escapes `%`, `_` and `\` for a SQLite `LIKE ... ESCAPE '\'` pattern. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, match => `\\${match}`);
}

/** Result of `POST /api/admin/forms/:id/tag-existing`. */
export interface TagExistingResult {
  ok: true;
  /** Matching notifications that gained at least one new category row. */
  tagged: number;
  /** Notifications matching the form (already-tagged ones included). */
  matched: number;
  /** Categories applied (`forms` + the form's inbox_tag, deduped). */
  tags: string[];
  /** Effective inbox category of the form ('' when disabled). */
  inbox_tag: string;
  /** Recipient account whose mailbox was scanned, or null for external recipients. */
  account: string | null;
  reason: 'external_recipient' | 'inbox_tag_disabled' | null;
}

/**
 * Tags the notifications that are already sitting in the recipient's mailbox for
 * one form. Used by the "Tag existing notifications" button so notifications
 * delivered before this feature existed show up under Mail → Categories without
 * re-sending anything.
 *
 * Matching (scoped to the recipient's account, excluding Sent/Drafts copies):
 *   From = the form owner account's email (what sendMail uses for notifications)
 *   AND (subject starts with `New form submission: <form name> — `
 *        OR the raw MIME carries `X-DinoMail-Form: <public_token>`).
 *
 * The categories applied are the form's **current** `forms` + `inbox_tag`; rows
 * already carrying them are counted in `matched` but not `tagged`, so calling
 * this repeatedly is idempotent (`tagged: 0`). External recipients have no local
 * mailbox and disabled tags have nothing to apply, so both are no-ops reported
 * through `reason`. Returns null when the form does not belong to the account.
 */
export function tagExistingNotifications(
  accountId: string,
  formId: string,
): TagExistingResult | null {
  ensureFormsSchema();
  const form = getFormRow(accountId, formId);
  if (!form) return null;

  const inboxTag = effectiveInboxTag(form);
  const recipient = resolveRecipient(form.recipient_address);
  const recipientAccount = recipient ? findFormAccount(recipient.accountId) : undefined;
  const accountEmail = recipientAccount?.email ?? null;

  if (!recipient || !recipientAccount) {
    return {
      ok: true,
      tagged: 0,
      matched: 0,
      tags: [],
      inbox_tag: inboxTag ?? '',
      account: null,
      reason: 'external_recipient',
    };
  }
  if (inboxTag === null) {
    return {
      ok: true,
      tagged: 0,
      matched: 0,
      tags: [],
      inbox_tag: '',
      account: accountEmail,
      reason: 'inbox_tag_disabled',
    };
  }

  const owner = findFormAccount(form.account_id);
  const ownerEmail = normalizeAddress(owner?.email ?? '');
  const subjectPrefix = `New form submission: ${form.name} — `;
  const rawTokenMarker = `${FORM_TOKEN_HEADER}: ${form.public_token}`;
  const subjectPattern = `${escapeLike(subjectPrefix)}%`;
  const rawPattern = `%${escapeLike(rawTokenMarker)}%`;
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.mailbox_id AS mailbox_id
         FROM messages m
         JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.account_id = ?
          AND mb.role NOT IN ('sent', 'draft', 'drafts')
          AND lower(COALESCE(m.from_email, '')) = lower(?)
          AND (
            m.subject LIKE ? ESCAPE '\\'
            OR m.raw LIKE ? ESCAPE '\\'
          )
        ORDER BY m.received_at ASC, m.rowid ASC`,
    )
    .all(recipient.accountId, ownerEmail ?? '\u0000', subjectPattern, rawPattern) as unknown as Array<{
    id: string;
    mailbox_id: string;
  }>;

  const tags = inboxTag === FORM_GROUP_TAG ? [FORM_GROUP_TAG] : [FORM_GROUP_TAG, inboxTag];
  let tagged = 0;
  for (const row of rows) {
    let changed = false;
    for (const tag of tags) {
      if (addTagRow(row.id, recipient.accountId, tag)) changed = true;
    }
    if (changed) {
      tagged += 1;
      // A category is an IMAP keyword: keep CONDSTORE in sync, best effort
      // (IMAP side tables may be absent in a mail-only process).
      try {
        bumpMessageModseq(row.id, row.mailbox_id);
      } catch {
        // best effort
      }
    }
  }

  return {
    ok: true,
    tagged,
    matched: rows.length,
    tags,
    inbox_tag: inboxTag,
    account: accountEmail,
    reason: null,
  };
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

export interface CreateSubmissionInput {
  form: FormRow;
  fields: readonly FieldEntry[];
  visitorEmail: string;
  visitorName: string | null;
  ip: string | null;
  userAgent: string | null;
}

/** Stores one submission for `input.form` (the caller checks store_submissions). */
export function createSubmission(input: CreateSubmissionInput): SubmissionRow {
  ensureFormsSchema();
  const id = randomUUID();
  const now = Date.now();
  const data: Record<string, string> = {};
  for (const field of input.fields) data[field.key] = field.value;
  db.prepare(
    `INSERT INTO form_submissions
       (id, form_id, account_id, data_json, visitor_email, visitor_name, ip, user_agent,
        created_at, read_at, replied_at, reply_message_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  ).run(
    id,
    input.form.id,
    input.form.account_id,
    JSON.stringify(data),
    input.visitorEmail,
    input.visitorName,
    input.ip,
    input.userAgent,
    now,
  );
  const row = getSubmissionRow(input.form.account_id, id);
  if (!row) throw new Error('submission insert did not persist');
  return row;
}

function getSubmissionRow(accountId: string, id: string): SubmissionRow | undefined {
  ensureFormsSchema();
  return db
    .prepare(`SELECT ${SUBMISSION_COLUMNS} FROM form_submissions WHERE id = ? AND account_id = ? LIMIT 1`)
    .get(id, accountId) as unknown as SubmissionRow | undefined;
}

/** True when the form belongs to the acting account. */
export function formBelongsToAccount(accountId: string, formId: string): boolean {
  ensureFormsSchema();
  const row = db
    .prepare('SELECT 1 AS ok FROM forms WHERE id = ? AND account_id = ? LIMIT 1')
    .get(formId, accountId) as {ok: number} | undefined;
  return Boolean(row);
}

interface SubmissionListRow extends SubmissionRow {
  form_name: string;
}

function parseData(json: string): Record<string, string> {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        out[key] = typeof value === 'string' ? value : String(value ?? '');
      }
      return out;
    }
  } catch {
    // fall through to empty object
  }
  return {};
}

function fieldsFromData(data: Record<string, string>): FieldEntry[] {
  return Object.entries(data).map(([key, value]) => ({key, value}));
}

function toListItem(row: SubmissionListRow): SubmissionListItem {
  const data = parseData(row.data_json);
  return {
    id: row.id,
    form_id: row.form_id,
    form_name: row.form_name,
    visitor_email: row.visitor_email,
    visitor_name: row.visitor_name,
    preview: buildPreview(fieldsFromData(data), row.visitor_email),
    created_at: row.created_at,
    read: row.read_at !== null,
    replied: row.replied_at !== null,
    read_at: row.read_at,
    replied_at: row.replied_at,
  };
}

export interface ListSubmissionsOptions {
  formId?: string | null;
  limit?: number;
  offset?: number;
}

/** Newest-first submissions of the acting account, optionally filtered by form. */
export function listSubmissions(
  accountId: string,
  options: ListSubmissionsOptions = {},
): {items: SubmissionListItem[]; total: number; limit: number; offset: number} {
  ensureFormsSchema();
  const rawLimit = options.limit ?? 50;
  const limit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50));
  const rawOffset = options.offset ?? 0;
  const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0);

  const where = ['s.account_id = ?'];
  const params: Array<string | number> = [accountId];
  if (options.formId) {
    where.push('s.form_id = ?');
    params.push(options.formId);
  }
  const clause = where.join(' AND ');

  const totalRow = db
    .prepare(`SELECT COUNT(*) AS total FROM form_submissions s WHERE ${clause}`)
    .get(...params) as unknown as {total: number} | undefined;

  const rows = db
    .prepare(
      `SELECT ${SUBMISSION_COLUMNS.split(', ')
        .map(column => `s.${column}`)
        .join(', ')}, f.name AS form_name
         FROM form_submissions s
         JOIN forms f ON f.id = s.form_id
        WHERE ${clause}
        ORDER BY s.created_at DESC, s.rowid DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as unknown as SubmissionListRow[];

  return {
    items: rows.map(toListItem),
    total: Number(totalRow?.total ?? 0),
    limit,
    offset,
  };
}

interface SubmissionDetailRow extends SubmissionListRow {
  account_id: string;
  ip: string | null;
  user_agent: string | null;
  reply_message_id: string | null;
}

/** Full submission detail for the acting account, or null when unknown/foreign. */
export function getSubmissionDetail(accountId: string, id: string): SubmissionDetail | null {
  ensureFormsSchema();
  const row = db
    .prepare(
      `SELECT ${SUBMISSION_COLUMNS.split(', ')
        .map(column => `s.${column}`)
        .join(', ')}, f.name AS form_name, f.recipient_address AS form_recipient,
              f.email_field AS form_email_field
         FROM form_submissions s
         JOIN forms f ON f.id = s.form_id
        WHERE s.id = ? AND s.account_id = ?
        LIMIT 1`,
    )
    .get(id, accountId) as unknown as
    | (SubmissionDetailRow & {form_recipient: string; form_email_field: string})
    | undefined;
  if (!row) return null;

  const data = parseData(row.data_json);
  const fields = fieldsFromData(data);
  const base = toListItem(row);

  let reply: SubmissionReplyView | null = null;
  if (row.reply_message_id) {
    const sent = db
      .prepare(
        `SELECT id, message_id, subject, body_text, to_json, received_at
           FROM messages WHERE id = ? AND account_id = ? LIMIT 1`,
      )
      .get(row.reply_message_id, accountId) as unknown as
      | {
          id: string;
          message_id: string | null;
          subject: string | null;
          body_text: string | null;
          to_json: string | null;
          received_at: number | null;
        }
      | undefined;
    let to: string[] = [];
    if (sent?.to_json) {
      try {
        const parsed = JSON.parse(sent.to_json) as unknown;
        if (Array.isArray(parsed)) to = parsed.filter((item): item is string => typeof item === 'string');
      } catch {
        to = [];
      }
    }
    reply = {
      id: row.reply_message_id,
      message_id: sent?.message_id ?? null,
      subject: sent?.subject ?? null,
      text: sent?.body_text ?? null,
      to,
      sent_at: sent?.received_at ?? row.replied_at ?? null,
    };
  }

  return {
    ...base,
    account_id: row.account_id,
    ip: row.ip,
    user_agent: row.user_agent,
    data,
    fields: fields.map(field => ({
      key: field.key,
      label: humanizeKey(field.key),
      value: field.value,
    })),
    form: {
      id: row.form_id,
      name: row.form_name,
      recipient_address: row.form_recipient,
      email_field: row.form_email_field,
    },
    reply_quote: buildQuote({
      formName: row.form_name,
      visitorName: row.visitor_name,
      visitorEmail: row.visitor_email,
      createdAt: row.created_at,
      fields,
    }),
    reply_message_id: row.reply_message_id,
    reply,
  };
}

/** Marks a submission read/unread (`read_at`); null when unknown/foreign. */
export function setSubmissionRead(
  accountId: string,
  id: string,
  read: boolean,
): SubmissionDetail | null {
  const existing = getSubmissionRow(accountId, id);
  if (!existing) return null;
  if (read) {
    db.prepare(
      'UPDATE form_submissions SET read_at = COALESCE(read_at, ?) WHERE id = ? AND account_id = ?',
    ).run(Date.now(), id, accountId);
  } else {
    db.prepare('UPDATE form_submissions SET read_at = NULL WHERE id = ? AND account_id = ?').run(
      id,
      accountId,
    );
  }
  return getSubmissionDetail(accountId, id);
}

/**
 * Records a sent reply: marks the submission read (if it was unread), sets
 * `replied_at` and stores the Sent copy id in `reply_message_id`.
 */
export function markSubmissionReplied(
  accountId: string,
  id: string,
  sentCopyId: string,
): SubmissionDetail | null {
  const existing = getSubmissionRow(accountId, id);
  if (!existing) return null;
  const now = Date.now();
  db.prepare(
    `UPDATE form_submissions
        SET read_at = COALESCE(read_at, ?), replied_at = ?, reply_message_id = ?
      WHERE id = ? AND account_id = ?`,
  ).run(now, now, sentCopyId, id, accountId);
  return getSubmissionDetail(accountId, id);
}

// ---------------------------------------------------------------------------
// Recipient suggestions (GET /api/admin/forms/recipients)
// ---------------------------------------------------------------------------

export interface RecipientSuggestion {
  address: string;
  label: string;
  kind: 'account' | 'alias' | 'catch_all';
  selectable: boolean;
  detail: string;
}

export interface RecipientsResponse {
  items: RecipientSuggestion[];
  /** Every domain this installation receives mail for (primary + added). */
  domains: string[];
  external_allowed: boolean;
  note: string;
}

/**
 * Recipient suggestions for the form editor: every account address (including
 * mailboxes on added domains) and every exact alias is selectable; catch-all
 * rules (`*@domain`) are listed for reference but are not valid recipients
 * (they route inbound mail, they cannot receive form notifications). External
 * addresses are always allowed and typed by hand.
 */
export function listRecipientSuggestions(): RecipientsResponse {
  const items: RecipientSuggestion[] = [];
  const seen = new Set<string>();

  for (const account of listMailAccountSummaries()) {
    const address = normalizeAddress(account.email) ?? account.email;
    if (seen.has(address)) continue;
    seen.add(address);
    const label = account.name && account.name.trim().length > 0 ? account.name.trim() : address;
    const flags = [account.role, account.roleType, account.disabled ? 'disabled' : 'active'];
    items.push({
      address,
      label,
      kind: 'account',
      selectable: true,
      detail: `Mailbox · ${flags.join(' · ')}`,
    });
  }

  const aliases = listAliases();
  for (const alias of aliases) {
    if (alias.catchAll) continue;
    const address = normalizeAddress(alias.address) ?? alias.address;
    if (seen.has(address)) continue;
    seen.add(address);
    items.push({
      address,
      label: alias.accountEmail || address,
      kind: 'alias',
      selectable: true,
      detail: `Alias → ${alias.accountEmail}${alias.mailboxName ? ` · ${alias.mailboxName}` : ''}`,
    });
  }

  const catchAlls = aliases.filter(alias => alias.catchAll);
  for (const alias of catchAlls) {
    const address = normalizeAddress(alias.address) ?? alias.address;
    items.push({
      address,
      label: `Catch-all · ${alias.address.replace(/^\*@/, '')}`,
      kind: 'catch_all',
      selectable: false,
      detail: `Routes all mail for ${alias.address.replace(/^\*@/, '')} to ${alias.accountEmail}; cannot be a form recipient.`,
    });
  }

  const domains = new Set<string>();
  const primary = primaryDomain();
  if (primary) domains.add(primary);
  for (const domain of listDomains()) domains.add(domain.hostname);

  return {
    items,
    domains: [...domains],
    external_allowed: true,
    note:
      'Pick a mailbox or alias, or type any external email address (e.g. hello@staticlabs.ro). ' +
      'Catch-all rules (*@domain) are listed for reference and cannot be used as a form recipient.',
  };
}
