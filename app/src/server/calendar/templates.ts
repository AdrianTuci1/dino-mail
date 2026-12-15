/**
 * Event content templates: reusable presets for an event's content (title,
 * description, location, invitation note) and default duration.
 *
 * Stored in the lazily created `event_templates` table (see schema.ts), scoped
 * to the acting account. The calendar UI offers them in the new-event and
 * occurrence editors ("Content template" selector) and manages them from the
 * Content templates area; `routes.ts` validates the wire input and maps these
 * rows to the API shape. Templates are plain content — they never touch events
 * or invitations by themselves.
 */

import {randomUUID} from 'node:crypto';
import {db} from '../mail/db.js';
import './schema.js';

/** Raw row shape of `event_templates`. */
export interface EventTemplateRow {
  id: string;
  account_id: string;
  name: string;
  title: string;
  description: string | null;
  location: string | null;
  email_note: string | null;
  duration_minutes: number | null;
  created_at: number;
  updated_at: number;
}

/** Wire shape of a template (`emailNote`/`durationMinutes` camelCase like the event DTO). */
export interface ApiEventTemplate {
  id: string;
  name: string;
  title: string;
  description: string | null;
  location: string | null;
  emailNote: string | null;
  durationMinutes: number | null;
  createdAt: string;
  updatedAt: string;
}

const TEMPLATE_COLUMNS =
  'id, account_id, name, title, description, location, email_note, duration_minutes, created_at, updated_at';

/** Fields accepted when creating a template (already validated by routes.ts). */
export interface TemplateInput {
  name: string;
  title: string;
  description?: string | null;
  location?: string | null;
  emailNote?: string | null;
  durationMinutes?: number | null;
}

/** Every field of TemplateInput is patchable. */
export type TemplatePatch = Partial<TemplateInput>;

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Maps a stored template row to the JSON shape of `/api/calendar/templates`. */
export function toApiTemplate(row: EventTemplateRow): ApiEventTemplate {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    description: row.description,
    location: row.location,
    emailNote: row.email_note,
    durationMinutes: row.duration_minutes,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/** The account's templates, alphabetical by name (then oldest first). */
export function listTemplates(accountId: string): EventTemplateRow[] {
  return db
    .prepare(
      `SELECT ${TEMPLATE_COLUMNS} FROM event_templates
        WHERE account_id = ?
        ORDER BY name COLLATE NOCASE, created_at, id`,
    )
    .all(accountId) as unknown as EventTemplateRow[];
}

/** One template, scoped to its owner; undefined when missing or foreign. */
export function getTemplate(accountId: string, id: string): EventTemplateRow | undefined {
  return db
    .prepare(`SELECT ${TEMPLATE_COLUMNS} FROM event_templates WHERE account_id = ? AND id = ?`)
    .get(accountId, id) as unknown as EventTemplateRow | undefined;
}

/** Inserts a template and returns the stored row. */
export function createTemplate(accountId: string, input: TemplateInput): EventTemplateRow {
  const now = Date.now();
  const row: EventTemplateRow = {
    id: randomUUID(),
    account_id: accountId,
    name: input.name,
    title: input.title,
    description: input.description ?? null,
    location: input.location ?? null,
    email_note: input.emailNote ?? null,
    duration_minutes: input.durationMinutes ?? null,
    created_at: now,
    updated_at: now,
  };
  db.prepare(
    `INSERT INTO event_templates
       (id, account_id, name, title, description, location, email_note, duration_minutes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.account_id,
    row.name,
    row.title,
    row.description,
    row.location,
    row.email_note,
    row.duration_minutes,
    row.created_at,
    row.updated_at,
  );
  return row;
}

/** Applies a partial update; undefined when the template does not exist. */
export function updateTemplate(
  accountId: string,
  id: string,
  patch: TemplatePatch,
): EventTemplateRow | undefined {
  const existing = getTemplate(accountId, id);
  if (!existing) return undefined;
  const next: EventTemplateRow = {
    ...existing,
    name: patch.name ?? existing.name,
    title: patch.title ?? existing.title,
    description: patch.description === undefined ? existing.description : patch.description,
    location: patch.location === undefined ? existing.location : patch.location,
    email_note: patch.emailNote === undefined ? existing.email_note : patch.emailNote,
    duration_minutes:
      patch.durationMinutes === undefined ? existing.duration_minutes : patch.durationMinutes,
    updated_at: Date.now(),
  };
  db.prepare(
    `UPDATE event_templates
        SET name = ?, title = ?, description = ?, location = ?, email_note = ?,
            duration_minutes = ?, updated_at = ?
      WHERE account_id = ? AND id = ?`,
  ).run(
    next.name,
    next.title,
    next.description,
    next.location,
    next.email_note,
    next.duration_minutes,
    next.updated_at,
    accountId,
    id,
  );
  return next;
}

/** Deletes a template; true when a row was removed. */
export function deleteTemplate(accountId: string, id: string): boolean {
  const result = db
    .prepare('DELETE FROM event_templates WHERE account_id = ? AND id = ?')
    .run(accountId, id);
  return Number(result.changes) > 0;
}
