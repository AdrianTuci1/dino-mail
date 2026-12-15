/**
 * iCalendar (RFC 5545) output for the calendar feed, booking confirmations and
 * iTIP invitation/cancellation mail (`buildInviteIcs`).
 *
 * Rules that matter to mail clients and tests:
 *   - CRLF line endings, lines folded at 75 octets,
 *   - a recurring series is exported as a **master VEVENT with its RRULE** (plus
 *     RDATE/EXDATE lines for the whole-date exceptions and for cancelled
 *     occurrences), and every modified occurrence as a **detached VEVENT with
 *     the same UID and a RECURRENCE-ID** pointing at the generated start. That
 *     is the RFC 5545 way to say "this one instance moved/was retitled";
 *   - non-recurring events (and RDATE-only extras of a non-series row) are
 *     concrete VEVENTs with per-occurrence UIDs;
 *   - timed events as UTC (`DTSTART:...Z`); all-day events as RFC 5545 DATE
 *     values, because a midnight-UTC stamp would render on the wrong day. The
 *     event's own IANA timezone decides which calendar date "all day" means.
 *   - invitations add the iTIP pieces on top of the same VEVENT: `METHOD:REQUEST`
 *     or `METHOD:CANCEL`, `ORGANIZER;CN=…`, one `ATTENDEE;…;RSVP=TRUE` per
 *     recipient, `SEQUENCE`, and `STATUS:CANCELLED` on a cancellation. Feed and
 *     booking exports stay `METHOD:PUBLISH` and emit none of those.
 *
 * Text is escaped per RFC 5545 (backslash, semicolon, comma, newline).
 */

import {readAttendees, type FeedData, type FeedSeries} from './store.js';
import type {EventRow} from './schema.js';
import {
  baseOccurrenceSpan,
  baseOccurrenceStart,
  isSeriesOccurrenceStart,
  occurrenceUid,
  overrideFieldValues,
  parseRrule,
  readDateKeys,
  type Occurrence,
  type RecurrenceRule,
} from './recurrence.js';
import {APP_TIMEZONE, addDays, dateKey, startOfDay} from './time.js';

const CRLF = '\r\n';

/** 75 octets max per physical line, continuations start with a space. */
const LINE_LIMIT = 75;

const encoder = new TextEncoder();

const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

function byteLength(value: string): number {
  return encoder.encode(value).length;
}

/** Escapes a TEXT value (SUMMARY, DESCRIPTION, LOCATION). */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** Folds one logical content line to the RFC 5545 octet limit. */
export function foldIcsLine(line: string): string {
  if (byteLength(line) <= LINE_LIMIT) return line;
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const char of line) {
    const charBytes = byteLength(char);
    const limit = chunks.length === 0 ? LINE_LIMIT : LINE_LIMIT - 1;
    if (currentBytes + charBytes > limit) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += char;
    currentBytes += charBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join(`${CRLF} `);
}

/** `YYYYMMDDTHHMMSSZ` — a UTC DATE-TIME. */
export function icsUtc(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** `YYYYMMDD` — a DATE value (all-day events). */
function icsDateFromKey(key: string): string {
  return key.replace(/-/g, '');
}

/** UID stable across feed refreshes and re-imports (single event / series). */
export function eventUid(row: EventRow): string {
  return occurrenceUid(row, row.starts_at, false);
}

/** An EXDATE/RDATE/RECURRENCE-ID value: a DATE or a UTC DATE-TIME. */
type IcsDateValue = {kind: 'date'; key: string} | {kind: 'instant'; ms: number};

function dateProperty(name: string, value: IcsDateValue): string {
  return value.kind === 'date'
    ? `${name};VALUE=DATE:${icsDateFromKey(value.key)}`
    : `${name}:${icsUtc(value.ms)}`;
}

/** Effective fields of one rendered VEVENT. */
interface VeventFields {
  title: string;
  description: string | null;
  location: string | null;
  startsAt: number;
  endsAt: number;
  allDay: boolean;
  timezone: string;
}

function fieldsFromRow(row: EventRow): VeventFields {
  return {
    title: row.title,
    description: row.description,
    location: row.location,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    allDay: row.all_day === 1,
    timezone: row.timezone || APP_TIMEZONE,
  };
}

function fieldsFromOccurrence(occurrence: Occurrence): VeventFields {
  return {
    title: occurrence.title,
    description: occurrence.description,
    location: occurrence.row.location,
    startsAt: occurrence.startsAt,
    endsAt: occurrence.endsAt,
    allDay: occurrence.allDay,
    timezone: occurrence.timezone,
  };
}

/**
 * Inclusive DTSTART date + exclusive DTEND date of an all-day range in the
 * event's own timezone. DTEND is exclusive in RFC 5545: keep the computed end
 * date when it is exactly midnight, otherwise the event covers its start day.
 */
function allDayDates(
  startsAt: number,
  endsAt: number,
  timeZone: string,
): {start: string; end: string} {
  const startDay = dateKey(startsAt, timeZone);
  const endDay = dateKey(endsAt, timeZone);
  const endAtMidnight = startOfDay(endDay, timeZone) === endsAt && endDay !== startDay;
  return {start: startDay, end: endAtMidnight ? endDay : addDays(startDay, 1)};
}

/** Canonical RFC 5545 RRULE text (the store accepts ISO UNTIL; ICS does not). */
function icsRrule(rule: RecurrenceRule): string {
  const parts = [`FREQ=${rule.frequency}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count !== null) parts.push(`COUNT=${rule.count}`);
  if (rule.until) {
    parts.push(
      rule.until.kind === 'utc'
        ? `UNTIL=${icsUtc(rule.until.ms)}`
        : `UNTIL=${icsDateFromKey(rule.until.key)}`,
    );
  }
  if (rule.byDay && rule.byDay.length > 0) {
    parts.push(
      `BYDAY=${rule.byDay
        .map(entry => `${entry.ordinal === null ? '' : entry.ordinal}${WEEKDAY_CODES[entry.weekday]}`)
        .join(',')}`,
    );
  }
  return parts.join(';');
}

/** One VEVENT (master, concrete occurrence, or detached override). */
interface VeventOptions {
  uid: string;
  createdAt: number;
  lastModified: number;
  /** Detached occurrence: the generated (pre-override) start. */
  recurrenceId?: IcsDateValue;
  rrule?: string | null;
  exdates?: IcsDateValue[];
  rdates?: IcsDateValue[];
  /**
   * Master id, exported as X-MORROW-SERIES on expanded/detached VEVENTs.
   * Kept under its pre-rename name: the extension property is a stable wire
   * identifier consumed alongside the stable `<id>@morrow` UIDs.
   */
  seriesId?: string | null;
  /** iTIP ORGANIZER for invitation mail (absent in the feed/booking exports). */
  organizer?: {name: string | null; email: string};
  /** iTIP ATTENDEE mailto addresses for invitation mail. */
  attendees?: readonly string[];
  /** iTIP SEQUENCE; emitted only when set (invitations), so feed output is unchanged. */
  sequence?: number;
  /** RFC 5545 STATUS; defaults to CONFIRMED (feed) so existing exports stay identical. */
  status?: 'CONFIRMED' | 'CANCELLED';
}

/**
 * One iCalendar parameter value: unquoted when it is safe `paramtext`, quoted
 * (with DQUOTE folded to `'`, which is never valid inside a quoted-string) when
 * it contains `,`, `;`, `:` or leading/trailing space.
 */
function icsParamValue(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
  return /[,;:]/.test(clean) || clean !== clean.trim() || clean.length === 0
    ? `"${clean}"`
    : clean;
}

/** `ORGANIZER;CN=<name>:mailto:<email>` — CN is omitted when the account has no name. */
function organizerLine(organizer: {name: string | null; email: string}): string {
  const email = organizer.email.trim().toLowerCase();
  const name = (organizer.name ?? '').trim();
  const cn = name.length > 0 ? `;CN=${icsParamValue(name)}` : '';
  return `ORGANIZER${cn}:mailto:${email}`;
}

/** `ATTENDEE;CN=<email>;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:<email>`. */
function attendeeLine(email: string): string {
  const address = email.trim().toLowerCase();
  return `ATTENDEE;CN=${icsParamValue(address)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${address}`;
}

function veventLines(fields: VeventFields, options: VeventOptions): string[] {
  const lines: string[] = [
    'BEGIN:VEVENT',
    `UID:${options.uid}`,
    `DTSTAMP:${icsUtc(options.createdAt)}`,
  ];
  if (options.recurrenceId) lines.push(dateProperty('RECURRENCE-ID', options.recurrenceId));

  if (fields.allDay) {
    const dates = allDayDates(fields.startsAt, fields.endsAt, fields.timezone);
    lines.push(`DTSTART;VALUE=DATE:${icsDateFromKey(dates.start)}`);
    lines.push(`DTEND;VALUE=DATE:${icsDateFromKey(dates.end)}`);
  } else {
    lines.push(`DTSTART:${icsUtc(fields.startsAt)}`);
    lines.push(`DTEND:${icsUtc(fields.endsAt)}`);
  }

  lines.push(`SUMMARY:${escapeIcsText(fields.title)}`);
  if (fields.description) lines.push(`DESCRIPTION:${escapeIcsText(fields.description)}`);
  if (fields.location) lines.push(`LOCATION:${escapeIcsText(fields.location)}`);
  if (options.organizer) lines.push(organizerLine(options.organizer));
  for (const attendee of options.attendees ?? []) lines.push(attendeeLine(attendee));
  if (options.rrule) lines.push(`RRULE:${options.rrule}`);
  for (const value of options.exdates ?? []) lines.push(dateProperty('EXDATE', value));
  for (const value of options.rdates ?? []) lines.push(dateProperty('RDATE', value));
  lines.push(`CREATED:${icsUtc(options.createdAt)}`);
  lines.push(`LAST-MODIFIED:${icsUtc(options.lastModified)}`);
  if (options.sequence !== undefined) lines.push(`SEQUENCE:${options.sequence}`);
  lines.push(`STATUS:${options.status ?? 'CONFIRMED'}`);
  if (options.seriesId) lines.push(`X-MORROW-SERIES:${options.seriesId}`);
  lines.push('END:VEVENT');
  return lines;
}

/** One concrete (non-series) occurrence as its own VEVENT. */
function occurrenceLines(occurrence: Occurrence): string[] {
  return veventLines(fieldsFromOccurrence(occurrence), {
    uid: occurrence.uid,
    createdAt: occurrence.row.created_at,
    lastModified: occurrence.row.created_at,
    seriesId: occurrence.recurring ? occurrence.row.id : null,
  });
}

function calendarLines(
  name: string,
  eventLinesList: string[][],
  method: 'PUBLISH' | 'REQUEST' | 'CANCEL' = 'PUBLISH',
): string[] {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Dino-Mail//Calendar//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
  ];
  // Subscription feeds name the calendar and its display timezone; a single
  // iTIP invitation/cancellation message does not need either.
  if (method === 'PUBLISH') {
    lines.push(`X-WR-CALNAME:${escapeIcsText(name)}`);
    lines.push(`X-WR-TIMEZONE:${APP_TIMEZONE}`);
  }
  lines.push(...eventLinesList.flat(), 'END:VCALENDAR');
  return lines;
}

/** Renders a complete iCalendar document with CRLF endings and folded lines. */
function render(lines: string[]): string {
  return lines.map(foldIcsLine).join(CRLF) + CRLF;
}

/** An EXDATE/RDATE value for a stored `YYYY-MM-DD` key of a series master. */
function dateValueForKey(row: EventRow, key: string, allDay: boolean): IcsDateValue | null {
  if (allDay) return {kind: 'date', key};
  const start = baseOccurrenceStart(row, key);
  return start === null ? null : {kind: 'instant', ms: start};
}

/**
 * Renders one series master: the VEVENT carrying the RRULE/RDATE/EXDATE (all
 * whole-date exceptions plus every cancelled occurrence) and one detached
 * RECURRENCE-ID VEVENT per stored, non-cancelled override.
 *
 * Overrides are exported for the whole series, not just the feed window: a
 * missing detached VEVENT would let a client render the master-generated
 * instance instead of the edited one, and a missing EXDATE would resurrect a
 * cancelled occurrence.
 */
function seriesLines(series: FeedSeries): string[][] {
  const {row, overrides} = series;
  const timeZone = row.timezone || APP_TIMEZONE;
  const masterAllDay = row.all_day === 1;
  const lines: string[][] = [];

  const exdates: IcsDateValue[] = [];
  const rdates: IcsDateValue[] = [];
  const seenExdates = new Set<string>();
  const pushUnique = (list: IcsDateValue[], seen: Set<string>, value: IcsDateValue | null) => {
    if (!value) return;
    const key = value.kind === 'date' ? `d:${value.key}` : `i:${value.ms}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(value);
  };

  const seenRdates = new Set<string>();
  for (const key of readDateKeys(row.exdates)) {
    pushUnique(exdates, seenExdates, dateValueForKey(row, key, masterAllDay));
  }
  for (const key of readDateKeys(row.rdates)) {
    pushUnique(rdates, seenRdates, dateValueForKey(row, key, masterAllDay));
  }
  for (const override of overrides) {
    if (override.cancelled !== 1) continue;
    const keyMs = Date.parse(override.occurrence_start_iso);
    if (!Number.isFinite(keyMs)) continue;
    // An override is keyed by a generated start. If the master's DTSTART/RRULE
    // was edited afterwards the key may no longer be an occurrence (or is now an
    // EXDATE): exporting it would be a detached invention, so skip it.
    if (!isSeriesOccurrenceStart(row, keyMs)) continue;
    pushUnique(
      exdates,
      seenExdates,
      masterAllDay
        ? {kind: 'date', key: dateKey(keyMs, timeZone)}
        : {kind: 'instant', ms: keyMs},
    );
  }

  const parsed = row.rrule ? parseRrule(row.rrule) : null;
  if (parsed?.ok) {
    lines.push(
      veventLines(fieldsFromRow(row), {
        uid: eventUid(row),
        createdAt: row.created_at,
        lastModified: row.created_at,
        rrule: icsRrule(parsed.rule),
        exdates,
        rdates,
        seriesId: row.id,
      }),
    );
  }

  for (const override of overrides) {
    if (override.cancelled === 1) continue;
    const keyMs = Date.parse(override.occurrence_start_iso);
    if (!Number.isFinite(keyMs)) continue;
    // Same guard as the cancelled pass: only export overrides whose RECURRENCE-ID
    // still matches an occurrence of the master's current recurrence set.
    if (!isSeriesOccurrenceStart(row, keyMs)) continue;
    const base = baseOccurrenceSpan(row, keyMs) ?? {
      startsAt: keyMs,
      endsAt: keyMs + Math.max(0, row.ends_at - row.starts_at),
    };
    const fields: VeventFields = {
      ...overrideFieldValues(row, base.startsAt, base.endsAt, override),
      location: row.location,
    };
    lines.push(
      veventLines(fields, {
        uid: eventUid(row),
        createdAt: row.created_at,
        lastModified: override.updated_at,
        // RECURRENCE-ID uses the master DTSTART's value type (DATE or DATE-TIME).
        recurrenceId: masterAllDay
          ? {kind: 'date', key: dateKey(keyMs, timeZone)}
          : {kind: 'instant', ms: keyMs},
        seriesId: row.id,
      }),
    );
  }
  return lines;
}

function occurrenceOfRow(row: EventRow): Occurrence {
  return {
    row,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    uid: eventUid(row),
    recurring: false,
    originalStartsAt: row.starts_at,
    title: row.title,
    description: row.description,
    allDay: row.all_day === 1,
    timezone: row.timezone || APP_TIMEZONE,
    override: null,
    modified: false,
  };
}

/** A one-event calendar, used for the booking confirmation download. */
export function buildEventIcs(row: EventRow, calendarName = 'Dino-Mail booking'): string {
  return render(calendarLines(calendarName, [occurrenceLines(occurrenceOfRow(row))]));
}

/** Everything the invitation builder needs from the acting account. */
export interface InviteOrganizer {
  /** Account display name for ORGANIZER;CN (omitted when null/empty). */
  name: string | null;
  /** Account email: ORGANIZER mailto address and the From of the email. */
  email: string;
}

export interface InviteIcsOptions {
  /** The event row as stored (UID/DTSTART/SUMMARY/.../SEQUENCE come from it). */
  row: EventRow;
  organizer: InviteOrganizer;
  /**
   * ATTENDEE addresses to publish. Defaults to the row's attendees; a CANCEL for
   * a removed attendee passes just that recipient so the message is theirs.
   */
  attendees?: readonly string[];
  /** iTIP method: REQUEST for an invite/update, CANCEL for a cancellation. */
  method: 'REQUEST' | 'CANCEL';
  /**
   * SEQUENCE to publish. Defaults to the row's stored sequence; a delete has no
   * new row to bump, so the route passes the last sequence + 1.
   */
  sequence?: number;
}

/**
 * An iTIP invitation or cancellation document (RFC 5546):
 *
 * - `METHOD:REQUEST` on create/update, `METHOD:CANCEL` + `STATUS:CANCELLED` on
 *   delete and for attendees removed by an edit;
 * - the event's stable UID (the series/master UID, so a client updates the same
 *   calendar entry instead of duplicating it) and its SEQUENCE;
 * - UTC DTSTART/DTEND (all-day events as RFC 5545 DATE values), SUMMARY,
 *   optional DESCRIPTION/LOCATION, RRULE/EXDATE/RDATE for a recurring series;
 * - `ORGANIZER;CN=<account name>:mailto:<account email>` and one
 *   `ATTENDEE;CN=<email>;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:<email>`
 *   per recipient.
 *
 * Per-occurrence overrides/cancellations are not included in the invitation
 * (the series master and its RRULE/EXDATE/RDATE are); see docs/calendar.md.
 */
export function buildInviteIcs(options: InviteIcsOptions): string {
  const {row, organizer, method} = options;
  const attendees = (options.attendees ?? readAttendees(row.attendees))
    .map(email => email.trim().toLowerCase())
    .filter(email => email.length > 0);
  const masterAllDay = row.all_day === 1;
  const parsedRrule = row.rrule ? parseRrule(row.rrule) : null;
  const rrule = parsedRrule?.ok ? icsRrule(parsedRrule.rule) : null;
  const exdates: IcsDateValue[] = [];
  for (const key of readDateKeys(row.exdates)) {
    const value = dateValueForKey(row, key, masterAllDay);
    if (value) exdates.push(value);
  }
  const rdates: IcsDateValue[] = [];
  for (const key of readDateKeys(row.rdates)) {
    const value = dateValueForKey(row, key, masterAllDay);
    if (value) rdates.push(value);
  }
  const now = Date.now();
  const eventLines = veventLines(fieldsFromRow(row), {
    uid: eventUid(row),
    createdAt: row.created_at,
    lastModified: now,
    rrule,
    exdates,
    rdates,
    organizer,
    attendees,
    sequence: options.sequence ?? row.sequence ?? 0,
    status: method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED',
  });
  return render(calendarLines('', [eventLines], method));
}

/**
 * The subscribed feed: concrete events plus, for each recurring series in the
 * window, its RRULE master VEVENT and the detached RECURRENCE-ID VEVENTs of its
 * overridden occurrences.
 */
export function buildCalendarFeed(
  feed: FeedData,
  calendarName = 'Dino-Mail calendar',
): string {
  const eventLinesList: string[][] = [];
  for (const occurrence of feed.singles) eventLinesList.push(occurrenceLines(occurrence));
  for (const series of feed.series) eventLinesList.push(...seriesLines(series));
  return render(calendarLines(calendarName, eventLinesList));
}

/** Download filename for a single event. */
export function icsFilename(row: EventRow): string {
  const slug =
    row.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'event';
  return `${slug}-${dateKey(row.starts_at, row.timezone || 'Europe/Bucharest')}.ics`;
}
