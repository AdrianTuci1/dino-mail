/**
 * Calendar store schema: the `events` and `calendar_settings` tables in the same
 * SQLite file the mail store and auth use (`mail/db.ts`), so a single file is the
 * whole install.
 *
 * `starts_at`/`ends_at` are UTC epoch milliseconds. The wall-clock/timezone of
 * the event is kept alongside (`timezone`) for display, recurrence expansion
 * and ICS export; the instant itself never changes with DST. `rrule` holds the
 * iCalendar recurrence subset the server expands (see recurrence.ts): a row is
 * the series master, and the list/feed expand it into occurrences.
 * `exdates`/`rdates` hold JSON arrays of `YYYY-MM-DD` exception/extra dates
 * (RFC 5545 EXDATE/RDATE) applied when the master is expanded; `calendar_settings`
 * stores the per-account public-booking timezone and slug.
 * `attendees` holds a JSON array of lower-case invitee emails (NULL when the
 * event has none) and `sequence` is the iTIP SEQUENCE published with the event's
 * invitations: it starts at 0 and is bumped by every invitation-relevant edit
 * (see routes.ts/invites.ts), so a mail client can order REQUEST/CANCEL updates.
 * `event_overrides` holds detached single-occurrence edits (RFC 5545
 * RECURRENCE-ID): one row per (series master, original occurrence start) whose
 * columns replace the generated fields when set — `cancelled = 1` drops the
 * occurrence from the expanded set. `calendar_settings`
 * stores the per-account public-booking timezone and slug.
 * `account_id` scopes events to the signed-in account; a booking writes to the
 * install's default account.
 *
 * Migrations are idempotent so an install created by an older build keeps its
 * rows: `CREATE TABLE IF NOT EXISTS` never alters an existing table, so any
 * column added after the first release is checked with `PRAGMA table_info` and
 * added with a plain `ALTER TABLE ... ADD COLUMN`.
 *
 * Node-only (node:sqlite), imported for its side effect by the calendar store.
 */

import {db} from '../mail/db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    timezone TEXT NOT NULL DEFAULT 'Europe/Bucharest',
    location TEXT,
    attendees TEXT,
    sequence INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_account_starts ON events(account_id, starts_at);
  CREATE TABLE IF NOT EXISTS calendar_settings (
    account_id TEXT PRIMARY KEY,
    booking_timezone TEXT NOT NULL DEFAULT 'Europe/Bucharest',
    booking_slug TEXT NOT NULL DEFAULT 'adrian',
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS event_overrides (
    event_id TEXT NOT NULL,
    occurrence_start_iso TEXT NOT NULL,
    title TEXT,
    description TEXT,
    starts_at INTEGER,
    ends_at INTEGER,
    all_day INTEGER,
    timezone TEXT,
    cancelled INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (event_id, occurrence_start_iso)
  );
  CREATE INDEX IF NOT EXISTS event_overrides_event ON event_overrides(event_id);
`);

/** Columns of `events`, read once for the additive migrations below. */
function eventColumns(): Set<string> {
  const rows = db.prepare('PRAGMA table_info(events)').all() as unknown as Array<{
    name: string;
  }>;
  return new Set(rows.map(row => row.name));
}

const columns = eventColumns();

// `timezone` shipped with the calendar feature but the first schema revision
// omitted it in some installs; default the backfill to the app timezone so old
// rows keep rendering exactly where they did before.
if (!columns.has('timezone')) {
  db.exec("ALTER TABLE events ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Europe/Bucharest'");
}

// Recurrence: a valid RRULE string, or NULL for a single event. Added last, so
// a database written by the previous build keeps working untouched.
if (!columns.has('rrule')) {
  db.exec('ALTER TABLE events ADD COLUMN rrule TEXT');
}

// Exceptions (EXDATE) and extra instances (RDATE), each a JSON array of
// `YYYY-MM-DD` keys. Added after `rrule` for the same compatibility reason.
if (!columns.has('exdates')) {
  db.exec('ALTER TABLE events ADD COLUMN exdates TEXT');
}
if (!columns.has('rdates')) {
  db.exec('ALTER TABLE events ADD COLUMN rdates TEXT');
}

// Invitees and the iTIP SEQUENCE that orders their updates. NULL attendees and
// SEQUENCE 0 are exactly what an install created before invitations looks like,
// so old rows keep behaving as plain events.
if (!columns.has('attendees')) {
  db.exec('ALTER TABLE events ADD COLUMN attendees TEXT');
}
if (!columns.has('sequence')) {
  db.exec('ALTER TABLE events ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0');
}

/** Raw row shape of the `events` table. */
export interface EventRow {
  id: string;
  account_id: string;
  title: string;
  description: string | null;
  starts_at: number;
  ends_at: number;
  all_day: number;
  timezone: string;
  location: string | null;
  created_at: number;
  rrule: string | null;
  /** JSON array of `YYYY-MM-DD` EXDATE keys, or NULL. */
  exdates: string | null;
  /** JSON array of `YYYY-MM-DD` RDATE keys, or NULL. */
  rdates: string | null;
  /** JSON array of lower-case invitee emails, or NULL when the event has none. */
  attendees: string | null;
  /** iTIP SEQUENCE: 0 on creation, +1 on every invitation-relevant update. */
  sequence: number;
}

/** Column list reused by every SELECT so row ordering stays in one place. */
export const EVENT_COLUMNS =
  'id, account_id, title, description, starts_at, ends_at, all_day, timezone, location, created_at, rrule, exdates, rdates, attendees, sequence';

/**
 * Raw row shape of `event_overrides`: a detached occurrence edit
 * (RFC 5545 RECURRENCE-ID) keyed by the series master id and the *generated*
 * occurrence start. A NULL column means "inherit from the expanded occurrence";
 * `cancelled = 1` removes the occurrence from the recurrence set entirely.
 * Instants are UTC epoch milliseconds, like `events`.
 */
export interface EventOverrideRow {
  event_id: string;
  /** Canonical ISO-8601 UTC instant of the generated occurrence start. */
  occurrence_start_iso: string;
  title: string | null;
  description: string | null;
  starts_at: number | null;
  ends_at: number | null;
  all_day: number | null;
  timezone: string | null;
  cancelled: number;
  updated_at: number;
}

/** Column list for `event_overrides`, mirroring EVENT_COLUMNS. */
export const EVENT_OVERRIDE_COLUMNS =
  'event_id, occurrence_start_iso, title, description, starts_at, ends_at, all_day, timezone, cancelled, updated_at';
