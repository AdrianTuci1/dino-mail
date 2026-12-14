/**
 * Calendar write validation for the agent API (scope `calendar.write`).
 *
 * The store is shared with the web calendar (`calendar/store.ts`), so the agent
 * endpoints reuse `createEvent` / `updateEvent` / `deleteEvent` and only add
 * their own request validation. The rules are intentionally the same as the
 * session API in `calendar/routes.ts`:
 *
 * - `title` is required on create, trimmed, 1–200 characters.
 * - `startsAt` / `endsAt` are ISO-8601 instants (or epoch milliseconds); the end
 *   must be after the start.
 * - `description` (max 4000, not trimmed), `location` (max 500, trimmed),
 *   `timezone` (a valid IANA zone), `allDay` (boolean), `rrule` (the supported
 *   RRULE subset, normalized upper-case) and `exdates`/`rdates` (date lists) are
 *   optional.
 * - All-day events are stored date-only (midnight to midnight in the event's own
 *   zone), so recurrence expansion and the ICS export cannot drift across DST.
 *
 * Errors are the same field codes the session API returns (`invalid_title`,
 * `invalid_starts_at`, …) so one client can talk to both. They travel as the
 * agent API's `{error, message}` JSON with HTTP 400.
 *
 * This module deliberately does not import from `calendar/routes.ts` (that file's
 * validators are private and it is out of the v2 write scope); it imports the
 * shared pure helpers from `calendar/recurrence.ts` and `calendar/time.ts`.
 */

import type {EventPatch, EventInput} from '../calendar/store.js';
import type {EventRow} from '../calendar/schema.js';
import {
  MAX_EXCEPTION_DATES,
  allDayRange,
  parseExceptionDate,
  parseRrule,
} from '../calendar/recurrence.js';
import {APP_TIMEZONE, isValidTimeZone} from '../calendar/time.js';

/** Bounds mirrored from the session calendar API. */
export const MAX_TITLE = 200;
export const MAX_DESCRIPTION = 4000;
export const MAX_LOCATION = 500;
export const MAX_TIMEZONE = 64;

/** One validated field, or the error the route turns into a 400. */
export type Field<T> = {ok: true; value: T} | {ok: false; error: string; message: string};

function fail(error: string, message: string): Field<never> {
  return {ok: false, error, message};
}

/** Error side of a Field, for a route's 400 branch. */
export type FieldError = Extract<Field<unknown>, {ok: false}>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses an ISO-8601 instant (or a finite epoch-milliseconds number). */
function instantField(value: unknown, field: string): Field<number> {
  let ms: number | null = null;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) ms = parsed;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value;
  }
  if (ms === null) return fail(`invalid_${field}`, `${field} must be an ISO-8601 instant.`);
  return {ok: true, value: ms};
}

function titleField(value: unknown): Field<string> {
  if (typeof value !== 'string') return fail('invalid_title', 'title is required.');
  const title = value.trim();
  if (title.length === 0) return fail('invalid_title', 'title must not be empty.');
  if (title.length > MAX_TITLE) {
    return fail('invalid_title', `title must be at most ${MAX_TITLE} characters.`);
  }
  return {ok: true, value: title};
}

function nullableTextField(
  value: unknown,
  field: string,
  max: number,
  trim: boolean,
): Field<string | null> {
  if (value === null) return {ok: true, value: null};
  if (typeof value !== 'string') return fail(`invalid_${field}`, `${field} must be a string or null.`);
  const text = trim ? value.trim() : value;
  if (text.length > max) {
    return fail(`invalid_${field}`, `${field} must be at most ${max} characters.`);
  }
  return {ok: true, value: text.length === 0 ? null : text};
}

function timezoneField(value: unknown): Field<string> {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TIMEZONE) {
    return fail('invalid_timezone', 'timezone must be an IANA zone id.');
  }
  if (!isValidTimeZone(value)) {
    return fail('invalid_timezone', 'timezone must be a valid IANA zone id.');
  }
  return {ok: true, value};
}

function allDayField(value: unknown): Field<boolean> {
  if (typeof value !== 'boolean') return fail('invalid_all_day', 'allDay must be a boolean.');
  return {ok: true, value};
}

/**
 * Optional RRULE. `null` and an empty string both mean "not recurring"; any other
 * string is validated against the supported subset and stored normalized.
 */
function rruleField(value: unknown): Field<string | null> {
  if (value === null) return {ok: true, value: null};
  if (typeof value !== 'string') return fail('invalid_rrule', 'rrule must be a string or null.');
  const text = value.trim();
  if (text.length === 0) return {ok: true, value: null};
  const parsed = parseRrule(text);
  if (!parsed.ok) return fail('invalid_rrule', parsed.message);
  return {ok: true, value: text.toUpperCase()};
}

/**
 * EXDATE/RDATE input: an array of date strings, or one comma-separated string
 * (the two forms clients send). Stored as deduplicated `YYYY-MM-DD` keys in the
 * event timezone; anything malformed is a 400 instead of a silent drop.
 */
function dateListField(value: unknown, field: string, timeZone: string): Field<string[]> {
  if (value === null) return {ok: true, value: []};
  let tokens: string[];
  let strict = false;
  if (typeof value === 'string') {
    tokens = value.split(',');
  } else if (Array.isArray(value)) {
    tokens = [];
    strict = true;
    for (const entry of value) {
      if (typeof entry !== 'string') {
        return fail(`invalid_${field}`, `${field} must be a list of date strings.`);
      }
      tokens.push(entry);
    }
  } else {
    return fail(`invalid_${field}`, `${field} must be a list of date strings.`);
  }

  const keys: string[] = [];
  for (const token of tokens) {
    const trimmed = token.trim();
    if (trimmed.length === 0) {
      if (!strict) continue; // tolerate a trailing comma in the string form
      return fail(`invalid_${field}`, `${field} must not contain empty dates.`);
    }
    const key = parseExceptionDate(trimmed, timeZone);
    if (!key) {
      return fail(
        `invalid_${field}`,
        `${field} value "${trimmed}" must be a date (YYYY-MM-DD) or a zoned ISO-8601 instant.`,
      );
    }
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length > MAX_EXCEPTION_DATES) {
    return fail(`invalid_${field}`, `${field} accepts at most ${MAX_EXCEPTION_DATES} dates.`);
  }
  return {ok: true, value: keys};
}

/** Reads the optional all-day/date-list fields shared by create and patch. */
function readCreateExtras(
  body: Record<string, unknown>,
  input: EventInput,
  timeZone: string,
): FieldError | null {
  if (body.exdates !== undefined) {
    const exdates = dateListField(body.exdates, 'exdates', timeZone);
    if (!exdates.ok) return exdates;
    input.exdates = exdates.value;
  }
  if (body.rdates !== undefined) {
    const rdates = dateListField(body.rdates, 'rdates', timeZone);
    if (!rdates.ok) return rdates;
    input.rdates = rdates.value;
  }
  return null;
}

/**
 * Validates `POST /api/agent/calendar/events`. Required: `title`, `startsAt`,
 * `endsAt`. Optional: `description`, `location`, `timezone`, `allDay`, `rrule`,
 * `exdates`, `rdates` (the last two are parity with the session API).
 */
export function parseEventCreate(body: Record<string, unknown>): Field<EventInput> {
  const title = titleField(body.title);
  if (!title.ok) return title;
  const startsAt = instantField(body.startsAt, 'starts_at');
  if (!startsAt.ok) return startsAt;
  const endsAt = instantField(body.endsAt, 'ends_at');
  if (!endsAt.ok) return endsAt;

  const input: EventInput = {title: title.value, startsAt: startsAt.value, endsAt: endsAt.value};

  if (body.description !== undefined) {
    const description = nullableTextField(body.description, 'description', MAX_DESCRIPTION, false);
    if (!description.ok) return description;
    input.description = description.value;
  }
  if (body.location !== undefined) {
    const location = nullableTextField(body.location, 'location', MAX_LOCATION, true);
    if (!location.ok) return location;
    input.location = location.value;
  }
  if (body.timezone !== undefined) {
    const timezone = timezoneField(body.timezone);
    if (!timezone.ok) return timezone;
    input.timezone = timezone.value;
  }
  if (body.allDay !== undefined) {
    const allDay = allDayField(body.allDay);
    if (!allDay.ok) return allDay;
    input.allDay = allDay.value;
  }

  // All-day events are stored date-only: midnight to midnight in the event zone.
  const timeZone = input.timezone ?? APP_TIMEZONE;
  if (input.allDay) {
    const range = allDayRange(input.startsAt, input.endsAt, timeZone);
    input.startsAt = range.startsAt;
    input.endsAt = range.endsAt;
  }
  if (input.endsAt <= input.startsAt) {
    return fail('invalid_range', 'endsAt must be after startsAt.');
  }

  if (body.rrule !== undefined) {
    const rrule = rruleField(body.rrule);
    if (!rrule.ok) return rrule;
    input.rrule = rrule.value;
  }
  const extras = readCreateExtras(body, input, timeZone);
  if (extras) return extras;
  return {ok: true, value: input};
}

/**
 * Validates `PATCH /api/agent/calendar/events/:id` against the stored row and
 * returns the patch `updateEvent` applies. Rejects an empty patch with
 * `invalid_body` (same as the session API) and normalizes an all-day retiming.
 *
 * The route keeps the session API's series semantics: `rrule: null` clears
 * EXDATE/RDATE unless the same PATCH sends new lists, moving the series start
 * shifts detached overrides, and changing the rule drops them.
 */
export function parseEventPatch(
  body: Record<string, unknown>,
  existing: EventRow,
): Field<EventPatch> {
  const patch: EventPatch = {};
  if (body.title !== undefined) {
    const title = titleField(body.title);
    if (!title.ok) return title;
    patch.title = title.value;
  }
  if (body.startsAt !== undefined) {
    const startsAt = instantField(body.startsAt, 'starts_at');
    if (!startsAt.ok) return startsAt;
    patch.startsAt = startsAt.value;
  }
  if (body.endsAt !== undefined) {
    const endsAt = instantField(body.endsAt, 'ends_at');
    if (!endsAt.ok) return endsAt;
    patch.endsAt = endsAt.value;
  }
  if (body.description !== undefined) {
    const description = nullableTextField(body.description, 'description', MAX_DESCRIPTION, false);
    if (!description.ok) return description;
    patch.description = description.value;
  }
  if (body.location !== undefined) {
    const location = nullableTextField(body.location, 'location', MAX_LOCATION, true);
    if (!location.ok) return location;
    patch.location = location.value;
  }
  if (body.timezone !== undefined) {
    const timezone = timezoneField(body.timezone);
    if (!timezone.ok) return timezone;
    patch.timezone = timezone.value;
  }
  if (body.allDay !== undefined) {
    const allDay = allDayField(body.allDay);
    if (!allDay.ok) return allDay;
    patch.allDay = allDay.value;
  }
  if (body.rrule !== undefined) {
    const rrule = rruleField(body.rrule);
    if (!rrule.ok) return rrule;
    patch.rrule = rrule.value;
  }
  if (Object.keys(patch).length === 0 && body.exdates === undefined && body.rdates === undefined) {
    return fail('invalid_body', 'No updatable fields provided.');
  }

  // Exceptions belong to a series: clearing the RRULE clears them too unless the
  // same PATCH explicitly sends new lists.
  if (patch.rrule === null) {
    if (body.exdates === undefined) patch.exdates = null;
    if (body.rdates === undefined) patch.rdates = null;
  }

  const nextAllDay = patch.allDay ?? existing.all_day === 1;
  const nextTimezone = patch.timezone ?? existing.timezone;
  let nextStart = patch.startsAt ?? existing.starts_at;
  let nextEnd = patch.endsAt ?? existing.ends_at;
  if (nextAllDay) {
    const range = allDayRange(nextStart, nextEnd, nextTimezone);
    nextStart = range.startsAt;
    nextEnd = range.endsAt;
    patch.startsAt = nextStart;
    patch.endsAt = nextEnd;
  }
  if (nextEnd <= nextStart) {
    return fail('invalid_range', 'endsAt must be after startsAt.');
  }

  if (body.exdates !== undefined) {
    const exdates = dateListField(body.exdates, 'exdates', nextTimezone);
    if (!exdates.ok) return exdates;
    patch.exdates = exdates.value;
  }
  if (body.rdates !== undefined) {
    const rdates = dateListField(body.rdates, 'rdates', nextTimezone);
    if (!rdates.ok) return rdates;
    patch.rdates = rdates.value;
  }
  return {ok: true, value: patch};
}
