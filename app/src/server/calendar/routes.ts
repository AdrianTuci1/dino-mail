/**
 * Calendar API: mounted at /api/calendar by the shared Hono app.
 *
 * Session-guarded with the app permission matrix (roles.ts): reading needs
 * `mailboxes.read`, creating/editing/deleting needs `mailboxes.write`. The .ics
 * feed is the one exception: it also accepts a signed per-account token in the
 * query string (`?token=…`, see feed-token.ts) so an external calendar app can
 * subscribe without a browser session. Everything else still needs the cookie.
 *
 *   GET    /api/calendar/events?from&to     list occurrences (overlapping window)
 *   POST   /api/calendar/events             create (optionally recurring)
 *   PATCH  /api/calendar/events/:id         partial update
 *   DELETE /api/calendar/events/:id         delete (a master deletes the series)
 *   PUT    /api/calendar/events/:id/occurrences/:occurrenceStart
 *                                           create/update one occurrence override
 *                                           (RECURRENCE-ID; retitle/retime/cancel)
 *   DELETE /api/calendar/events/:id/occurrences/:occurrenceStart
 *                                           drop the override (restore generated)
 *   GET    /api/calendar/settings           owner booking timezone + slug
 *   PATCH  /api/calendar/settings           change booking timezone / slug
 *   GET    /api/calendar/feed-token         session-guarded token + subscribe URL
 *   GET    /api/calendar/feed.ics           iCalendar export (session or ?token=)
 *
 * Times travel as ISO-8601 strings and are stored as UTC epoch milliseconds;
 * the list returns expanded occurrences, each with a stable UID. `exdates` and
 * `rdates` are validated date lists (see recurrence.ts) applied at expansion, so
 * the list and the ICS feed agree on the recurrence set. A series occurrence is
 * addressed by its *generated* start (`occurrenceStart`), which stays stable
 * when an override retimes it; overrides are stored in `event_overrides`. All-day events are
 * stored as date-only ranges (midnight to midnight in the event timezone) and
 * exported as RFC 5545 DATE values. Node-only (node:sqlite via the store).
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import type {AppEnv} from '../env.js';
import {readEnv} from '../env.js';
import {readSession} from '../auth/session.js';
import {can, isRole, requireRole, type AppVariables} from '../roles.js';
import {calendarAccountId} from './account.js';
import {feedPath, feedToken, resolveFeedToken} from './feed-token.js';
import {buildCalendarFeed} from './ics.js';
import {
  MAX_EXCEPTION_DATES,
  allDayRange,
  baseOccurrenceSpan,
  isSeriesOccurrenceStart,
  occurrenceKey,
  parseExceptionDate,
  parseOccurrenceKey,
  parseRrule,
} from './recurrence.js';
import {
  getCalendarSettings,
  isValidBookingSlug,
  toApiSettings,
  updateCalendarSettings,
} from './settings.js';
import {
  createEvent,
  deleteEvent,
  deleteOverride,
  getEvent,
  getOverride,
  listOccurrences,
  readCalendarFeed,
  toApiEvent,
  toApiOccurrence,
  toApiOverride,
  updateEvent,
  shiftOverrides,
  clearOverrides,
  upsertOverride,
  type EventInput,
  type EventPatch,
  type OccurrenceOverrideInput,
} from './store.js';
import {
  APP_TIMEZONE,
  addDays,
  dateKey,
  isValidTimeZone,
  parseDateKey,
  startOfDay,
} from './time.js';

/** Router env, identical to the shared app's. */
export type CalendarEnv = {Bindings: AppEnv; Variables: AppVariables};

export const calendarRoutes = new Hono<CalendarEnv>();

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 4000;
const MAX_LOCATION = 500;
const MAX_TIMEZONE = 64;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Default read window when the caller omits from/to: a year back, two ahead. */
const DEFAULT_PAST_MS = 365 * DAY_MS;
const DEFAULT_FUTURE_MS = 730 * DAY_MS;
/** Refuse feed windows wider than this so a token cannot ask for decades. */
const MAX_FEED_SPAN_MS = 10 * 365 * DAY_MS;

/**
 * Bounds on a single occurrence override. They keep an override from moving an
 * instance arbitrarily far away (which would widen recurrence expansion for
 * every read) while still allowing "move this one to next week".
 */
const MAX_OVERRIDE_SHIFT_MS = 366 * DAY_MS;
const MAX_OVERRIDE_DURATION_MS = 366 * DAY_MS;

type Field<T> = {ok: true; value: T} | {ok: false; error: string; message: string};

function fail(error: string, message: string): Field<never> {
  return {ok: false, error, message};
}

type FieldError = Extract<Field<unknown>, {ok: false}>;

function bad(c: Context<CalendarEnv>, field: FieldError) {
  return c.json({error: field.error, message: field.message}, 400);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonBody(c: Context<CalendarEnv>): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await c.req.json();
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Parses an ISO-8601 instant (or epoch milliseconds number) to epoch ms. */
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
 * EXDATE/RDATE input: an array of strings, or one comma-separated string (both
 * are what clients/power users send). Each token is a calendar date
 * (`YYYY-MM-DD`, compact `YYYYMMDD`) or a zoned ISO-8601 date-time; the stored
 * value is the deduplicated `YYYY-MM-DD` keys in the event timezone. Anything
 * malformed is `400 invalid_<field>` instead of silently dropping an exception.
 */
function dateListField(value: unknown, field: string, timeZone: string): Field<string[]> {
  if (value === null) return {ok: true, value: []};
  // A comma-separated string is a convenience form where an empty segment (a
  // trailing comma) is ignorable; inside an array every element must be a date.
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
    return fail(
      `invalid_${field}`,
      `${field} accepts at most ${MAX_EXCEPTION_DATES} dates.`,
    );
  }
  return {ok: true, value: keys};
}

function bookingTimezoneField(value: unknown): Field<string> {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return fail('invalid_booking_timezone', 'bookingTimezone must be an IANA zone id.');
  }
  const timezone = value.trim();
  if (!isValidTimeZone(timezone)) {
    return fail('invalid_booking_timezone', 'bookingTimezone must be a valid IANA zone id.');
  }
  return {ok: true, value: timezone};
}

function bookingSlugField(value: unknown): Field<string> {
  if (typeof value !== 'string') {
    return fail('invalid_booking_slug', 'bookingSlug must be a string.');
  }
  const slug = value.trim().toLowerCase();
  if (!isValidBookingSlug(slug)) {
    return fail(
      'invalid_booking_slug',
      'bookingSlug must be 1-64 lower-case letters, digits or interior hyphens.',
    );
  }
  return {ok: true, value: slug};
}

/**
 * Optional RRULE. `null` and an empty string both mean "not recurring"; any
 * other string is validated against the supported subset and stored in a
 * normalized (upper-case) form.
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
 * Override `description` field. Unlike an event's `description`, `null` means
 * "inherit the master's text" while an empty string clears it: an override row
 * stores NULL for an inherited value, so a cleared description needs to be a
 * distinct, non-NULL empty string.
 */
function overrideDescriptionField(value: unknown): Field<string | null> {
  if (value === null) return {ok: true, value: null};
  if (typeof value !== 'string') {
    return fail('invalid_description', 'description must be a string or null.');
  }
  if (value.length > MAX_DESCRIPTION) {
    return fail('invalid_description', `description must be at most ${MAX_DESCRIPTION} characters.`);
  }
  return {ok: true, value};
}

/** Reads optional `from`/`to` bounds; 'invalid' marks a malformed value. */
function bound(value: string | undefined): number | undefined | 'invalid' {
  if (value === undefined || value.length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 'invalid';
}

/** Resolves request bounds to a concrete window, defaulting to +/- the feed horizon. */
function requestRange(
  from: number | undefined,
  to: number | undefined,
  now: number,
  maxSpan: number,
): {ok: true; from: number; to: number} | {ok: false; message: string} {
  const start = from ?? now - DEFAULT_PAST_MS;
  const end = to ?? now + DEFAULT_FUTURE_MS;
  if (end <= start) return {ok: false, message: 'from must be before to.'};
  if (end - start > maxSpan) return {ok: false, message: 'The window is too large.'};
  return {ok: true, from: start, to: end};
}

function readOnlySession(c: Context<CalendarEnv>): {ok: true} | {ok: false; status: 401 | 403} {
  const user = readSession(c);
  if (!user) return {ok: false, status: 401};
  if (!isRole(user.role) || !can(user.role, 'mailboxes.read')) {
    return {ok: false, status: 403};
  }
  return {ok: true};
}

/** GET /api/calendar/events — occurrences overlapping the optional window. */
calendarRoutes.get('/events', requireRole('mailboxes.read'), c => {
  const from = bound(c.req.query('from'));
  const to = bound(c.req.query('to'));
  if (from === 'invalid' || to === 'invalid') {
    return c.json(
      {error: 'invalid_range', message: 'from and to must be ISO-8601 instants.'},
      400,
    );
  }
  const range = requestRange(from, to, Date.now(), MAX_FEED_SPAN_MS);
  if (!range.ok) return c.json({error: 'invalid_range', message: range.message}, 400);
  const occurrences = listOccurrences(calendarAccountId(c), range.from, range.to);
  return c.json({items: occurrences.map(toApiOccurrence)});
});

/** POST /api/calendar/events — create an event (or a recurring series). */
calendarRoutes.post('/events', requireRole('mailboxes.write'), async c => {
  const body = await readJsonBody(c);
  if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

  const title = titleField(body.title);
  if (!title.ok) return bad(c, title);
  const startsAt = instantField(body.startsAt, 'starts_at');
  if (!startsAt.ok) return bad(c, startsAt);
  const endsAt = instantField(body.endsAt, 'ends_at');
  if (!endsAt.ok) return bad(c, endsAt);

  const input: EventInput = {title: title.value, startsAt: startsAt.value, endsAt: endsAt.value};

  if (body.description !== undefined) {
    const description = nullableTextField(body.description, 'description', MAX_DESCRIPTION, false);
    if (!description.ok) return bad(c, description);
    input.description = description.value;
  }
  if (body.location !== undefined) {
    const location = nullableTextField(body.location, 'location', MAX_LOCATION, true);
    if (!location.ok) return bad(c, location);
    input.location = location.value;
  }
  if (body.timezone !== undefined) {
    const timezone = timezoneField(body.timezone);
    if (!timezone.ok) return bad(c, timezone);
    input.timezone = timezone.value;
  }
  if (body.allDay !== undefined) {
    const allDay = allDayField(body.allDay);
    if (!allDay.ok) return bad(c, allDay);
    input.allDay = allDay.value;
  }

  // All-day events are stored date-only: midnight to midnight in the event's own
  // zone, so expansion and the DATE-valued ICS export cannot drift across DST.
  const timeZone = input.timezone ?? APP_TIMEZONE;
  if (input.allDay) {
    const range = allDayRange(input.startsAt, input.endsAt, timeZone);
    input.startsAt = range.startsAt;
    input.endsAt = range.endsAt;
  }
  if (input.endsAt <= input.startsAt) {
    return c.json({error: 'invalid_range', message: 'endsAt must be after startsAt.'}, 400);
  }

  if (body.rrule !== undefined) {
    const rrule = rruleField(body.rrule);
    if (!rrule.ok) return bad(c, rrule);
    input.rrule = rrule.value;
  }
  if (body.exdates !== undefined) {
    const exdates = dateListField(body.exdates, 'exdates', timeZone);
    if (!exdates.ok) return bad(c, exdates);
    input.exdates = exdates.value;
  }
  if (body.rdates !== undefined) {
    const rdates = dateListField(body.rdates, 'rdates', timeZone);
    if (!rdates.ok) return bad(c, rdates);
    input.rdates = rdates.value;
  }

  const row = createEvent(calendarAccountId(c), input);
  return c.json(toApiEvent(row), 201);
});

/** PATCH /api/calendar/events/:id — change any subset of fields. */
calendarRoutes.patch('/events/:id', requireRole('mailboxes.write'), async c => {
  const accountId = calendarAccountId(c);
  const id = c.req.param('id');
  const existing = getEvent(accountId, id);
  if (!existing) return c.json({error: 'not_found'}, 404);

  const body = await readJsonBody(c);
  if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

  const patch: EventPatch = {};
  if (body.title !== undefined) {
    const title = titleField(body.title);
    if (!title.ok) return bad(c, title);
    patch.title = title.value;
  }
  if (body.startsAt !== undefined) {
    const startsAt = instantField(body.startsAt, 'starts_at');
    if (!startsAt.ok) return bad(c, startsAt);
    patch.startsAt = startsAt.value;
  }
  if (body.endsAt !== undefined) {
    const endsAt = instantField(body.endsAt, 'ends_at');
    if (!endsAt.ok) return bad(c, endsAt);
    patch.endsAt = endsAt.value;
  }
  if (body.description !== undefined) {
    const description = nullableTextField(body.description, 'description', MAX_DESCRIPTION, false);
    if (!description.ok) return bad(c, description);
    patch.description = description.value;
  }
  if (body.location !== undefined) {
    const location = nullableTextField(body.location, 'location', MAX_LOCATION, true);
    if (!location.ok) return bad(c, location);
    patch.location = location.value;
  }
  if (body.timezone !== undefined) {
    const timezone = timezoneField(body.timezone);
    if (!timezone.ok) return bad(c, timezone);
    patch.timezone = timezone.value;
  }
  if (body.allDay !== undefined) {
    const allDay = allDayField(body.allDay);
    if (!allDay.ok) return bad(c, allDay);
    patch.allDay = allDay.value;
  }
  if (body.rrule !== undefined) {
    const rrule = rruleField(body.rrule);
    if (!rrule.ok) return bad(c, rrule);
    patch.rrule = rrule.value;
  }
  if (Object.keys(patch).length === 0 && body.exdates === undefined && body.rdates === undefined) {
    return c.json({error: 'invalid_body', message: 'No updatable fields provided.'}, 400);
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
    return c.json({error: 'invalid_range', message: 'endsAt must be after startsAt.'}, 400);
  }

  if (body.exdates !== undefined) {
    const exdates = dateListField(body.exdates, 'exdates', nextTimezone);
    if (!exdates.ok) return bad(c, exdates);
    patch.exdates = exdates.value;
  }
  if (body.rdates !== undefined) {
    const rdates = dateListField(body.rdates, 'rdates', nextTimezone);
    if (!rdates.ok) return bad(c, rdates);
    patch.rdates = rdates.value;
  }

  const previousStart = existing.starts_at;
  const updated = updateEvent(accountId, id, patch);
  if (!updated) return c.json({error: 'not_found'}, 404);

  // Keep detached overrides meaningful after a whole-series edit: shift them
  // with the series start, and drop them if the recurrence rule changed.
  if (patch.startsAt !== undefined && patch.startsAt !== previousStart) {
    shiftOverrides(id, patch.startsAt - previousStart);
  }
  if (patch.rrule !== undefined) {
    clearOverrides(id);
  }
  return c.json(toApiEvent(updated));
});

/**
 * GET /api/calendar/settings — the signed-in account's booking timezone + slug.
 * The public booking routes use these when a link does not pin `?tz=`/`?slug=`.
 */
calendarRoutes.get('/settings', requireRole('mailboxes.read'), c => {
  return c.json(toApiSettings(getCalendarSettings(calendarAccountId(c))));
});

/** PATCH /api/calendar/settings — change the booking timezone and/or slug. */
calendarRoutes.patch('/settings', requireRole('mailboxes.write'), async c => {
  const body = await readJsonBody(c);
  if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

  const patch: {bookingTimezone?: string; bookingSlug?: string} = {};
  if (body.bookingTimezone !== undefined) {
    const timezone = bookingTimezoneField(body.bookingTimezone);
    if (!timezone.ok) return bad(c, timezone);
    patch.bookingTimezone = timezone.value;
  }
  if (body.bookingSlug !== undefined) {
    const slug = bookingSlugField(body.bookingSlug);
    if (!slug.ok) return bad(c, slug);
    patch.bookingSlug = slug.value;
  }
  if (Object.keys(patch).length === 0) {
    return c.json({error: 'invalid_body', message: 'No updatable fields provided.'}, 400);
  }

  const settings = updateCalendarSettings(calendarAccountId(c), patch);
  return c.json(toApiSettings(settings));
});

/**
 * Resolves the `:id`/`:occurrenceStart` pair shared by PUT and DELETE: the event
 * must be an existing, parseable series and the start must be one of its
 * generated occurrences. Answers 404 for an unknown id and 400
 * `invalid_occurrence` otherwise.
 */
type OccurrenceTarget =
  | {ok: true; event: NonNullable<ReturnType<typeof getEvent>>; startsAt: number; key: string}
  | {ok: false; status: 400 | 404; body: {error: string; message: string}};

function occurrenceTarget(c: Context<CalendarEnv>): OccurrenceTarget {
  const event = getEvent(calendarAccountId(c), c.req.param('id') ?? '');
  if (!event) {
    return {ok: false, status: 404, body: {error: 'not_found', message: 'Event not found.'}};
  }
  if (!event.rrule || event.rrule.trim().length === 0 || !parseRrule(event.rrule).ok) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'invalid_occurrence',
        message: 'Only occurrences of a recurring event can be overridden.',
      },
    };
  }
  const startsAt = parseOccurrenceKey(c.req.param('occurrenceStart') ?? '');
  if (startsAt === null) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'invalid_occurrence_start',
        message: 'occurrenceStart must be an ISO-8601 instant.',
      },
    };
  }
  if (!isSeriesOccurrenceStart(event, startsAt)) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'invalid_occurrence',
        message: 'occurrenceStart is not an occurrence of this series.',
      },
    };
  }
  return {ok: true, event, startsAt, key: occurrenceKey(startsAt)};
}

/**
 * PUT /api/calendar/events/:id/occurrences/:occurrenceStart — create or update
 * a detached occurrence (RFC 5545 RECURRENCE-ID). The body is a partial edit:
 * `title`, `description`, `startsAt`, `endsAt`, `allDay`, `timezone` and/or
 * `cancelled`. Omitted fields keep the stored override value (fields with no
 * override stay inherited from the generated occurrence). `cancelled: true`
 * removes the instance from the series, `cancelled: false` restores it.
 */
calendarRoutes.put(
  '/events/:id/occurrences/:occurrenceStart',
  requireRole('mailboxes.write'),
  async c => {
    const target = occurrenceTarget(c);
    if (!target.ok) return c.json(target.body, target.status);

    const body = await readJsonBody(c);
    if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

    const input: OccurrenceOverrideInput = {};
    let touched = false;
    if (body.title !== undefined) {
      const title = titleField(body.title);
      if (!title.ok) return bad(c, title);
      input.title = title.value;
      touched = true;
    }
    if (body.description !== undefined) {
      const description = overrideDescriptionField(body.description);
      if (!description.ok) return bad(c, description);
      input.description = description.value;
      touched = true;
    }
    if (body.startsAt !== undefined) {
      const startsAt = instantField(body.startsAt, 'starts_at');
      if (!startsAt.ok) return bad(c, startsAt);
      input.startsAt = startsAt.value;
      touched = true;
    }
    if (body.endsAt !== undefined) {
      const endsAt = instantField(body.endsAt, 'ends_at');
      if (!endsAt.ok) return bad(c, endsAt);
      input.endsAt = endsAt.value;
      touched = true;
    }
    if (body.allDay !== undefined) {
      const allDay = allDayField(body.allDay);
      if (!allDay.ok) return bad(c, allDay);
      input.allDay = allDay.value;
      touched = true;
    }
    if (body.timezone !== undefined) {
      const timezone = timezoneField(body.timezone);
      if (!timezone.ok) return bad(c, timezone);
      input.timezone = timezone.value;
      touched = true;
    }
    if (body.cancelled !== undefined) {
      if (typeof body.cancelled !== 'boolean') {
        return c.json(
          {error: 'invalid_cancelled', message: 'cancelled must be a boolean.'},
          400,
        );
      }
      input.cancelled = body.cancelled;
      touched = true;
    }
    if (!touched) {
      return c.json({error: 'invalid_body', message: 'No updatable fields provided.'}, 400);
    }

    const existing = getOverride(target.event.id, target.key);
    const base = baseOccurrenceSpan(target.event, target.startsAt);
    if (!base) {
      return c.json(
        {error: 'invalid_occurrence', message: 'Cannot resolve the generated occurrence.'},
        400,
      );
    }

    // Effective values = (provided field) -> (stored override) -> (generated
    // occurrence). They are validated before anything is written.
    const storedAllDay =
      existing === undefined || existing.all_day === null ? null : existing.all_day === 1;
    const overrideAllDay = input.allDay === undefined ? storedAllDay : input.allDay;
    const allDay =
      overrideAllDay === null ? target.event.all_day === 1 : overrideAllDay;
    const timeZone = input.timezone ?? existing?.timezone ?? target.event.timezone;
    let startsAt = input.startsAt ?? existing?.starts_at ?? base.startsAt;
    let endsAt = input.endsAt ?? existing?.ends_at ?? base.endsAt;
    const timesTouched = input.startsAt !== undefined || input.endsAt !== undefined;
    if (allDay) {
      // All-day overrides are date-only in the (possibly overridden) timezone.
      const range = allDayRange(startsAt, endsAt, timeZone);
      startsAt = range.startsAt;
      endsAt = range.endsAt;
      if (timesTouched) {
        input.startsAt = startsAt;
        input.endsAt = endsAt;
      }
    }
    if (endsAt <= startsAt) {
      return c.json({error: 'invalid_range', message: 'endsAt must be after startsAt.'}, 400);
    }
    if (Math.abs(startsAt - target.startsAt) > MAX_OVERRIDE_SHIFT_MS) {
      return c.json(
        {
          error: 'invalid_override_time',
          message: 'An occurrence may be moved at most 366 days from its original start.',
        },
        400,
      );
    }
    if (endsAt - startsAt > MAX_OVERRIDE_DURATION_MS) {
      return c.json(
        {
          error: 'invalid_override_time',
          message: 'An overridden occurrence may be at most 366 days long.',
        },
        400,
      );
    }

    const stored = upsertOverride(target.event.id, target.key, input);
    return c.json(toApiOverride(stored), existing ? 200 : 201);
  },
);

/**
 * DELETE /api/calendar/events/:id/occurrences/:occurrenceStart — removes the
 * override row, restoring the generated occurrence (retitle/retime/cancel all
 * revert together). `404` when the occurrence has no override.
 */
calendarRoutes.delete(
  '/events/:id/occurrences/:occurrenceStart',
  requireRole('mailboxes.write'),
  c => {
    const event = getEvent(calendarAccountId(c), c.req.param('id'));
    if (!event) return c.json({error: 'not_found'}, 404);
    const startsAt = parseOccurrenceKey(c.req.param('occurrenceStart') ?? '');
    if (startsAt === null) {
      return c.json(
        {
          error: 'invalid_occurrence_start',
          message: 'occurrenceStart must be an ISO-8601 instant.',
        },
        400,
      );
    }
    const key = occurrenceKey(startsAt);
    if (!deleteOverride(event.id, key)) {
      return c.json(
        {error: 'not_found', message: 'That occurrence has no override.'},
        404,
      );
    }
    return c.json({ok: true, occurrenceStart: key});
  },
);

/** DELETE /api/calendar/events/:id — deletes the event (and its series). */
calendarRoutes.delete('/events/:id', requireRole('mailboxes.write'), c => {
  const deleted = deleteEvent(calendarAccountId(c), c.req.param('id'));
  if (!deleted) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true});
});

/**
 * GET /api/calendar/feed-token — the subscribe URL for the signed-in account.
 * The token is derived from SESSION_SECRET, so it is stable for the install.
 */
calendarRoutes.get('/feed-token', requireRole('mailboxes.read'), c => {
  const env = c.env;
  const accountId = calendarAccountId(c);
  const token = feedToken(env, accountId);
  const path = feedPath(env, accountId);
  const appUrl = readEnv(env, 'APP_URL');
  const url = appUrl ? new URL(path, appUrl).toString() : path;
  return c.json({token, path, url, accountId});
});

/**
 * GET /api/calendar/feed.ics — the calendar as iCalendar.
 *
 * Auth is either the session cookie (normal in-app subscription) or a valid
 * `?token=` capability token, which is what external calendar clients use. An
 * explicitly wrong token is always 401, even if a session is present.
 */
calendarRoutes.get('/feed.ics', c => {
  const env = c.env;
  const token = c.req.query('token');
  let accountId: string;
  if (token !== undefined) {
    const resolved = resolveFeedToken(env, token);
    if (!resolved) {
      return c.json({error: 'unauthenticated', message: 'Invalid feed token.'}, 401);
    }
    accountId = resolved;
  } else {
    const session = readOnlySession(c);
    if (!session.ok) {
      return c.json(
        {error: session.status === 401 ? 'unauthenticated' : 'forbidden'},
        session.status,
      );
    }
    accountId = calendarAccountId(c);
  }

  const from = bound(c.req.query('from'));
  const to = bound(c.req.query('to'));
  if (from === 'invalid' || to === 'invalid') {
    return c.json(
      {error: 'invalid_range', message: 'from and to must be ISO-8601 instants.'},
      400,
    );
  }
  const range = requestRange(from, to, Date.now(), MAX_FEED_SPAN_MS);
  if (!range.ok) return c.json({error: 'invalid_range', message: range.message}, 400);

  const feed = readCalendarFeed(accountId, range.from, range.to);
  const body = buildCalendarFeed(feed);
  return c.body(body, 200, {
    'content-type': 'text/calendar; charset=utf-8',
    'content-disposition': 'inline; filename="morrow-calendar.ics"',
    'cache-control': 'no-store',
  });
});
