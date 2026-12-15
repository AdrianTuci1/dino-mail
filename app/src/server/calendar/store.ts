/**
 * CRUD over the `events`/`event_overrides` tables, plus occurrence listing.
 *
 * All functions take the owning `account_id`: the calendar API scopes every row
 * to the signed-in account, and a booking creates a row for the install's
 * default account. Times are UTC epoch milliseconds (see schema.ts).
 *
 * Reads expand recurrence: `listOccurrences` returns the concrete occurrences
 * of every single event and every series master in a window, which is what the
 * list API, the ICS feed and booking availability consume. Detached occurrence
 * overrides (RFC 5545 RECURRENCE-ID, `event_overrides`) are applied by
 * recurrence.ts during expansion, so the list, the feed and booking all agree on
 * the effective (overridden) times. Writes only ever touch the master row plus
 * its override rows; the effective occurrence set is derived.
 */

import {randomUUID} from 'node:crypto';
import {db, defaultAccount} from '../mail/db.js';
import {
  EVENT_COLUMNS,
  EVENT_OVERRIDE_COLUMNS,
  type EventOverrideRow,
  type EventRow,
} from './schema.js';
import {
  expandEvent,
  hasRecurrence,
  occurrenceKey,
  occurrenceUid,
  parseRrule,
  readDateKeys,
  type Occurrence,
} from './recurrence.js';

/** The shape the API returns; instants are ISO-8601 UTC strings. */
export interface ApiEvent {
  /** Master event id; PATCH/DELETE use this. */
  id: string;
  /**
   * Stable per-occurrence UID (`<id>@morrow` or `<id>-<originalStartISO>@morrow`);
   * the `@morrow` suffix is a legacy identifier kept across the DinoMail rename.
   */
  uid: string;
  title: string;
  description: string | null;
  /**
   * Optional organizer note included in invitation/cancellation email bodies
   * (never in the ICS DESCRIPTION); null when unset.
   */
  emailNote: string | null;
  /** Start of this occurrence (effective, i.e. overridden when modified). */
  startsAt: string;
  /** End of this occurrence (effective). */
  endsAt: string;
  allDay: boolean;
  timezone: string;
  location: string | null;
  createdAt: string;
  /** The series rule, or null for a single event. */
  rrule: string | null;
  /** EXDATE dates (`YYYY-MM-DD` in the event timezone) removed from the series. */
  exdates: string[];
  /** RDATE dates (`YYYY-MM-DD` in the event timezone) added to the series. */
  rdates: string[];
  /** Invitee emails (lower-case, deduped); empty for a plain event. */
  attendees: string[];
  /** iTIP SEQUENCE published with invitations; 0 until the first invited edit. */
  sequence: number;
  /** True when this item came from expanding an RRULE (or an RDATE). */
  recurring: boolean;
  /**
   * ISO-8601 start of the generated occurrence: the stable identity of the
   * instance (`/occurrences/:occurrenceStart` uses it). It does not change when
   * an override retimes the occurrence.
   */
  occurrenceStart: string;
  /** True when a stored RECURRENCE-ID override applies to this occurrence. */
  modified: boolean;
}

/** The wire shape of a stored occurrence override (NULL fields inherit). */
export interface ApiOverride {
  /** Series master id. */
  id: string;
  /** Generated occurrence start the override belongs to. */
  occurrenceStart: string;
  title: string | null;
  description: string | null;
  startsAt: string | null;
  endsAt: string | null;
  allDay: boolean | null;
  timezone: string | null;
  cancelled: boolean;
  updatedAt: string;
}

/** Fields a client may send when creating an event. Times are already parsed. */
export interface EventInput {
  title: string;
  description?: string | null;
  /** Optional invitation/cancellation email note; null/omitted = none. */
  emailNote?: string | null;
  startsAt: number;
  endsAt: number;
  allDay?: boolean;
  timezone?: string;
  location?: string | null;
  rrule?: string | null;
  /** Already validated `YYYY-MM-DD` keys (see recurrence.parseExceptionDate). */
  exdates?: string[] | null;
  rdates?: string[] | null;
  /** Already validated, lower-case, deduped invitee emails (see routes.ts). */
  attendees?: string[];
  /**
   * Internal: iTIP SEQUENCE. Only the calendar routes set this when an
   * invitation-relevant edit bumps the event's revision; it is never accepted
   * from a client request body.
   */
  sequence?: number;
}

/** Every field of EventInput is patchable. */
export type EventPatch = Partial<EventInput>;

/**
 * A partial occurrence override. `undefined` leaves the stored override value
 * untouched (so a second PUT can only retime an already-retitled occurrence);
 * `null` means "inherit from the generated occurrence".
 */
export interface OccurrenceOverrideInput {
  title?: string | null;
  description?: string | null;
  startsAt?: number | null;
  endsAt?: number | null;
  allDay?: boolean | null;
  timezone?: string | null;
  /** `true` removes the occurrence from the series; `false` restores it. */
  cancelled?: boolean;
}

/** A series master (with all its override rows) as the ICS feed needs it. */
export interface FeedSeries {
  row: EventRow;
  overrides: EventOverrideRow[];
}

/** What the ICS feed renders: concrete non-series items plus series masters. */
export interface FeedData {
  singles: Occurrence[];
  series: FeedSeries[];
}

/** The install's default account: where public bookings are written. */
export function bookingAccountId(): string {
  return defaultAccount.id;
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** True when the row is a series master with a parseable RRULE. */
function isRecurringSeries(row: EventRow): boolean {
  return hasRecurrence(row) && parseRrule(row.rrule as string).ok;
}

function apiBase(row: EventRow): Omit<ApiEvent, keyof ApiOccurrenceFields> {
  return {
    id: row.id,
    emailNote: row.email_note ?? null,
    location: row.location,
    createdAt: toIso(row.created_at),
    rrule: row.rrule,
    exdates: readDateKeys(row.exdates),
    rdates: readDateKeys(row.rdates),
    attendees: readAttendees(row.attendees),
    sequence: row.sequence ?? 0,
  };
}

/** The per-occurrence part of ApiEvent, filled from effective values. */
interface ApiOccurrenceFields {
  uid: string;
  title: string;
  description: string | null;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  timezone: string;
  recurring: boolean;
  occurrenceStart: string;
  modified: boolean;
}

/** Maps a stored row to the JSON shape for a single (non-expanded) event. */
export function toApiEvent(row: EventRow): ApiEvent {
  return {
    ...apiBase(row),
    uid: occurrenceUid(row, row.starts_at, false),
    title: row.title,
    description: row.description,
    startsAt: toIso(row.starts_at),
    endsAt: toIso(row.ends_at),
    allDay: row.all_day === 1,
    timezone: row.timezone,
    recurring: false,
    occurrenceStart: toIso(row.starts_at),
    modified: false,
  };
}

/** Maps one expanded occurrence to the JSON shape the client consumes. */
export function toApiOccurrence(occurrence: Occurrence): ApiEvent {
  return {
    ...apiBase(occurrence.row),
    uid: occurrence.uid,
    title: occurrence.title,
    description: occurrence.description,
    startsAt: toIso(occurrence.startsAt),
    endsAt: toIso(occurrence.endsAt),
    allDay: occurrence.allDay,
    timezone: occurrence.timezone,
    recurring: occurrence.recurring,
    occurrenceStart: toIso(occurrence.originalStartsAt),
    modified: occurrence.modified,
  };
}

/** Maps a stored override row to the JSON shape of the override API. */
export function toApiOverride(row: EventOverrideRow): ApiOverride {
  return {
    id: row.event_id,
    occurrenceStart: row.occurrence_start_iso,
    title: row.title,
    description: row.description,
    startsAt: row.starts_at === null ? null : toIso(row.starts_at),
    endsAt: row.ends_at === null ? null : toIso(row.ends_at),
    allDay: row.all_day === null ? null : row.all_day === 1,
    timezone: row.timezone,
    cancelled: row.cancelled === 1,
    updatedAt: toIso(row.updated_at),
  };
}

/**
 * All rows of an account that could produce occurrences in `[from, to)`:
 * single events overlapping the window, every series master that starts before
 * the window end (its occurrences may fall inside it), and series masters with
 * an override retimed into the window even when the master itself starts later.
 */
function rowsForRange(accountId: string, from: number, to: number): EventRow[] {
  return db
    .prepare(
      `SELECT ${EVENT_COLUMNS} FROM events
        WHERE account_id = ?
          AND (
            (rrule IS NOT NULL AND rrule <> '' AND starts_at < ?)
            OR (rdates IS NOT NULL AND rdates <> '')
            OR (ends_at > ? AND starts_at < ?)
            OR id IN (
              SELECT event_id FROM event_overrides
               WHERE (starts_at IS NOT NULL AND starts_at < ?)
                  OR (ends_at IS NOT NULL AND ends_at > ?)
            )
          )
        ORDER BY starts_at, created_at`,
    )
    .all(accountId, to, from, to, to, from) as unknown as EventRow[];
}

/** Every override of an account, grouped by the series master id. */
function overridesByEvent(accountId: string): Map<string, EventOverrideRow[]> {
  const rows = db
    .prepare(
      `SELECT o.${EVENT_OVERRIDE_COLUMNS.split(', ').join(', o.')}
         FROM event_overrides o
         JOIN events e ON e.id = o.event_id
        WHERE e.account_id = ?`,
    )
    .all(accountId) as unknown as EventOverrideRow[];
  const map = new Map<string, EventOverrideRow[]>();
  for (const row of rows) {
    const list = map.get(row.event_id);
    if (list) list.push(row);
    else map.set(row.event_id, [row]);
  }
  return map;
}

/**
 * Occurrences overlapping `[from, to)`, ordered by start, with detached
 * occurrence overrides applied. This is the read used by the list API, the ICS
 * feed and booking availability, so `hasOverlap`/booking see overridden times.
 */
export function listOccurrences(accountId: string, from: number, to: number): Occurrence[] {
  const rows = rowsForRange(accountId, from, to);
  const overrides = overridesByEvent(accountId);
  const occurrences: Occurrence[] = [];
  for (const row of rows) {
    occurrences.push(...expandEvent(row, from, to, overrides.get(row.id) ?? []));
  }
  return occurrences.sort(
    (a, b) =>
      a.startsAt - b.startsAt || a.row.created_at - b.row.created_at || a.uid.localeCompare(b.uid),
  );
}

/**
 * The window's data for the ICS feed: concrete occurrences for rows that are not
 * a series, plus every series master that has an occurrence in the window (the
 * feed re-exports its RRULE/EXDATE/RDATE and detached RECURRENCE-ID overrides).
 */
export function readCalendarFeed(accountId: string, from: number, to: number): FeedData {
  const rows = rowsForRange(accountId, from, to);
  const overrides = overridesByEvent(accountId);
  const singles: Occurrence[] = [];
  const series: FeedSeries[] = [];
  for (const row of rows) {
    const rowOverrides = overrides.get(row.id) ?? [];
    if (!isRecurringSeries(row)) {
      singles.push(...expandEvent(row, from, to, rowOverrides));
      continue;
    }
    // A series with no occurrence in the window is just noise: skip it (an
    // all-cancelled window therefore renders as an empty series).
    const occurrences = expandEvent(row, from, to, rowOverrides);
    if (occurrences.length === 0) continue;
    series.push({row, overrides: rowOverrides});
  }
  return {singles, series};
}

/** One event, scoped to its owner; undefined when missing or foreign. */
export function getEvent(accountId: string, id: string): EventRow | undefined {
  return db
    .prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE account_id = ? AND id = ?`)
    .get(accountId, id) as unknown as EventRow | undefined;
}

/** JSON column form of a validated exception-date list (NULL when empty). */
function serializeDateKeys(keys: string[] | null | undefined): string | null {
  if (!keys || keys.length === 0) return null;
  return JSON.stringify([...new Set(keys)]);
}

/**
 * Reads the stored `attendees` JSON column as a clean list: lower-case, trimmed,
 * deduped. Tolerates a NULL column (every pre-invitations event) and a corrupt
 * value (returns an empty list instead of failing the whole read).
 */
export function readAttendees(raw: string | null | undefined): string[] {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const email = entry.trim().toLowerCase();
    if (email.length > 0) seen.add(email);
  }
  return [...seen];
}

/** JSON column form of a validated attendee list (NULL when empty). */
function serializeAttendees(emails: string[] | null | undefined): string | null {
  if (!emails || emails.length === 0) return null;
  const seen = new Set<string>();
  for (const entry of emails) {
    const email = entry.trim().toLowerCase();
    if (email.length > 0) seen.add(email);
  }
  return seen.size === 0 ? null : JSON.stringify([...seen]);
}

/** Inserts an event and returns the stored row. */
export function createEvent(accountId: string, input: EventInput): EventRow {
  const row: EventRow = {
    id: randomUUID(),
    account_id: accountId,
    title: input.title,
    description: input.description ?? null,
    email_note: input.emailNote ?? null,
    starts_at: input.startsAt,
    ends_at: input.endsAt,
    all_day: input.allDay ? 1 : 0,
    timezone: input.timezone ?? 'Europe/Bucharest',
    location: input.location ?? null,
    created_at: Date.now(),
    rrule: input.rrule ?? null,
    exdates: serializeDateKeys(input.exdates),
    rdates: serializeDateKeys(input.rdates),
    attendees: serializeAttendees(input.attendees),
    sequence: input.sequence ?? 0,
  };
  db.prepare(
    `INSERT INTO events
       (id, account_id, title, description, starts_at, ends_at, all_day, timezone, location, created_at, rrule, exdates, rdates, attendees, sequence, email_note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.account_id,
    row.title,
    row.description,
    row.starts_at,
    row.ends_at,
    row.all_day,
    row.timezone,
    row.location,
    row.created_at,
    row.rrule,
    row.exdates,
    row.rdates,
    row.attendees,
    row.sequence,
    row.email_note,
  );
  return row;
}

/** Applies a partial update. Returns undefined when the event does not exist. */
export function updateEvent(
  accountId: string,
  id: string,
  patch: EventPatch,
): EventRow | undefined {
  const existing = getEvent(accountId, id);
  if (!existing) return undefined;

  const next: EventRow = {
    ...existing,
    title: patch.title ?? existing.title,
    description: patch.description === undefined ? existing.description : patch.description,
    email_note: patch.emailNote === undefined ? existing.email_note : patch.emailNote,
    starts_at: patch.startsAt ?? existing.starts_at,
    ends_at: patch.endsAt ?? existing.ends_at,
    all_day: patch.allDay === undefined ? existing.all_day : patch.allDay ? 1 : 0,
    timezone: patch.timezone ?? existing.timezone,
    location: patch.location === undefined ? existing.location : patch.location,
    rrule: patch.rrule === undefined ? existing.rrule : patch.rrule,
    exdates:
      patch.exdates === undefined ? existing.exdates : serializeDateKeys(patch.exdates),
    rdates: patch.rdates === undefined ? existing.rdates : serializeDateKeys(patch.rdates),
    attendees:
      patch.attendees === undefined ? existing.attendees : serializeAttendees(patch.attendees),
    sequence: patch.sequence ?? existing.sequence,
  };
  db.prepare(
    `UPDATE events
        SET title = ?, description = ?, email_note = ?, starts_at = ?, ends_at = ?,
            all_day = ?, timezone = ?, location = ?, rrule = ?,
            exdates = ?, rdates = ?, attendees = ?, sequence = ?
      WHERE account_id = ? AND id = ?`,
  ).run(
    next.title,
    next.description,
    next.email_note,
    next.starts_at,
    next.ends_at,
    next.all_day,
    next.timezone,
    next.location,
    next.rrule,
    next.exdates,
    next.rdates,
    next.attendees,
    next.sequence,
    accountId,
    id,
  );
  return next;
}

/** Deletes an event (a series master deletes its whole series and overrides). */
export function deleteEvent(accountId: string, id: string): boolean {
  const result = db
    .prepare('DELETE FROM events WHERE account_id = ? AND id = ?')
    .run(accountId, id);
  if (Number(result.changes) > 0) {
    db.prepare('DELETE FROM event_overrides WHERE event_id = ?').run(id);
  }
  return Number(result.changes) > 0;
}

/** True when any event occurrence of the account overlaps the half-open interval. */
export function hasOverlap(accountId: string, startsAt: number, endsAt: number): boolean {
  return listOccurrences(accountId, startsAt, endsAt).length > 0;
}

/** Every stored override of one series master, ordered by occurrence start. */
export function listOverrides(eventId: string): EventOverrideRow[] {
  return db
    .prepare(
      `SELECT ${EVENT_OVERRIDE_COLUMNS} FROM event_overrides
        WHERE event_id = ?
        ORDER BY occurrence_start_iso`,
    )
    .all(eventId) as unknown as EventOverrideRow[];
}

/** One stored override, or undefined. `occurrenceStartIso` is canonical ISO. */
export function getOverride(
  eventId: string,
  occurrenceStartIso: string,
): EventOverrideRow | undefined {
  return db
    .prepare(
      `SELECT ${EVENT_OVERRIDE_COLUMNS} FROM event_overrides
        WHERE event_id = ? AND occurrence_start_iso = ?`,
    )
    .get(eventId, occurrenceStartIso) as unknown as EventOverrideRow | undefined;
}

/**
 * Creates or updates the override of one occurrence. A provided field replaces
 * its stored (or inherited, i.e. NULL) value; an omitted field keeps the current
 * value so partial PUTs compose.
 */
export function upsertOverride(
  eventId: string,
  occurrenceStartIso: string,
  input: OccurrenceOverrideInput,
): EventOverrideRow {
  const existing = getOverride(eventId, occurrenceStartIso);
  const row: EventOverrideRow = {
    event_id: eventId,
    occurrence_start_iso: occurrenceStartIso,
    title: input.title === undefined ? existing?.title ?? null : input.title,
    description:
      input.description === undefined ? existing?.description ?? null : input.description,
    starts_at: input.startsAt === undefined ? existing?.starts_at ?? null : input.startsAt,
    ends_at: input.endsAt === undefined ? existing?.ends_at ?? null : input.endsAt,
    all_day:
      input.allDay === undefined
        ? existing?.all_day ?? null
        : input.allDay === null
          ? null
          : input.allDay
            ? 1
            : 0,
    timezone: input.timezone === undefined ? existing?.timezone ?? null : input.timezone,
    cancelled:
      input.cancelled === undefined ? existing?.cancelled ?? 0 : input.cancelled ? 1 : 0,
    updated_at: Date.now(),
  };
  if (existing) {
    db.prepare(
      `UPDATE event_overrides
          SET title = ?, description = ?, starts_at = ?, ends_at = ?,
              all_day = ?, timezone = ?, cancelled = ?, updated_at = ?
        WHERE event_id = ? AND occurrence_start_iso = ?`,
    ).run(
      row.title,
      row.description,
      row.starts_at,
      row.ends_at,
      row.all_day,
      row.timezone,
      row.cancelled,
      row.updated_at,
      row.event_id,
      row.occurrence_start_iso,
    );
  } else {
    db.prepare(
      `INSERT INTO event_overrides
         (event_id, occurrence_start_iso, title, description, starts_at, ends_at,
          all_day, timezone, cancelled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.event_id,
      row.occurrence_start_iso,
      row.title,
      row.description,
      row.starts_at,
      row.ends_at,
      row.all_day,
      row.timezone,
      row.cancelled,
      row.updated_at,
    );
  }
  return row;
}

/** Removes one override; true when a row was deleted. */
export function deleteOverride(eventId: string, occurrenceStartIso: string): boolean {
  const result = db
    .prepare('DELETE FROM event_overrides WHERE event_id = ? AND occurrence_start_iso = ?')
    .run(eventId, occurrenceStartIso);
  return Number(result.changes) > 0;
}

/** Canonical override key of a generated occurrence start. */
export {occurrenceKey};

/**
 * Moves every detached override of a series by `deltaMs` (used when the whole
 * series is retimed, so overrides keep pointing at their occurrence).
 */
export function shiftOverrides(eventId: string, deltaMs: number): number {
  if (!deltaMs) return 0;
  const rows = db
    .prepare('SELECT occurrence_start_iso, starts_at, ends_at FROM event_overrides WHERE event_id = ?')
    .all(eventId) as unknown as Array<{
    occurrence_start_iso: string;
    starts_at: number | null;
    ends_at: number | null;
  }>;
  const update = db.prepare(
    `UPDATE event_overrides
        SET occurrence_start_iso = ?, starts_at = ?, ends_at = ?
      WHERE event_id = ? AND occurrence_start_iso = ?`,
  );
  for (const row of rows) {
    const startMs = Date.parse(row.occurrence_start_iso);
    if (Number.isNaN(startMs)) continue;
    update.run(
      new Date(startMs + deltaMs).toISOString(),
      row.starts_at === null ? null : row.starts_at + deltaMs,
      row.ends_at === null ? null : row.ends_at + deltaMs,
      eventId,
      row.occurrence_start_iso,
    );
  }
  return rows.length;
}

/** Drops every override of a series (the rule changed, so they no longer map). */
export function clearOverrides(eventId: string): number {
  return Number(db.prepare('DELETE FROM event_overrides WHERE event_id = ?').run(eventId).changes);
}
