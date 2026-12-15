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
 *   DELETE /api/calendar/events/:id         delete (a master deletes the series);
 *                                           `?notify=0` / `{notifyAttendees:false}`
 *                                           deletes silently (no CANCEL email)
 *   PUT    /api/calendar/events/:id/occurrences/:occurrenceStart
 *                                           create/update one occurrence override
 *                                           (RECURRENCE-ID; retitle/retime/cancel)
 *   DELETE /api/calendar/events/:id/occurrences/:occurrenceStart
 *                                           drop the override (restore generated)
 *   GET    /api/calendar/templates          event content templates (list)
 *   POST   /api/calendar/templates          create a content template
 *   PATCH  /api/calendar/templates/:id      update a content template
 *   DELETE /api/calendar/templates/:id      delete a content template
 *   GET    /api/calendar/settings           owner booking page (slug/timezone/
 *                                           content/availability)
 *   PATCH  /api/calendar/settings           change booking page content,
 *                                           availability, timezone and/or slug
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
 *
 * Invitations: `POST`/`PATCH` accept `attendees: string[]` (validated, lower-case,
 * deduped, max 25). When an event has attendees, the server emails iTIP
 * invitations through the existing `sendMail` pipeline (see invites.ts): a
 * REQUEST with an `invite.ics` attachment on create and on every
 * invitation-relevant edit (which also bumps `sequence`), a CANCEL with
 * `cancel.ics` to attendees dropped by an edit and to all attendees on delete
 * (unless the owner unticks "Notify attendees" / sends `?notify=0`).
 * Sending is best-effort: the write has already succeeded and errors only show
 * up as `invites: {sent, failed}` on the response; a plain event (empty
 * `attendees`) sends nothing and keeps the old response shape.
 *
 * Delete vs cancel: `DELETE /events/:id` always deletes the stored row (for a
 * series master: the master and every override), and the list/feed stop
 * returning it. Cancelling one occurrence of a recurrence is a separate action:
 * `PUT /events/:id/occurrences/:occurrenceStart {cancelled:true}` keeps the
 * series and hides just that instance.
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
  sendCreateInvites,
  sendDeleteInvites,
  sendUpdateInvites,
  type InviteSummary,
} from './invites.js';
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
  MAX_BOOKING_DESCRIPTION,
  MAX_BOOKING_DURATION_MINUTES,
  MAX_BOOKING_LOCATION,
  MAX_BOOKING_TITLE,
  MIN_BOOKING_DURATION_MINUTES,
  normalizeClock,
  parseDayHoursInput,
  parseWeekdayList,
} from './availability.js';
import {
  getCalendarSettings,
  isValidBookingSlug,
  resolveSchedule,
  toApiSettings,
  updateCalendarSettings,
  type CalendarSettingsPatch,
} from './settings.js';
import {
  createEvent,
  deleteEvent,
  deleteOverride,
  getEvent,
  getOverride,
  listOccurrences,
  readAttendees,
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
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  toApiTemplate,
  updateTemplate,
  type TemplateInput,
  type TemplatePatch,
} from './templates.js';
import type {EventRow} from './schema.js';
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
/** Invitation note: plain text for the email body only. */
const MAX_EMAIL_NOTE = 4000;
/** Event content templates have tighter title/location bounds than events. */
const MAX_TEMPLATE_NAME = 120;
const MAX_TEMPLATE_TITLE = 120;
const MAX_TEMPLATE_LOCATION = 120;
const MAX_TEMPLATE_DESCRIPTION = 4000;
const MAX_TEMPLATE_EMAIL_NOTE = 4000;
const MIN_TEMPLATE_DURATION = 5;
const MAX_TEMPLATE_DURATION = 480;
const MAX_TIMEZONE = 64;
/** Most invitees one event may carry. */
const MAX_ATTENDEES = 25;
/** Raw input tokens accepted before validation (protects against huge payloads). */
const MAX_ATTENDEE_TOKENS = 200;
/** Practical address shape: one `@`, a dotted domain, no spaces or list separators. */
const ATTENDEE_EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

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
 * Attendees input: an array of email strings, or one comma/semicolon separated
 * string (the convenience form the create/edit UI sends after splitting). Every
 * address is trimmed, lower-cased and deduped; malformed values are
 * `400 invalid_attendees`, and more than 25 unique addresses is rejected too.
 * `null` clears the list. An empty string / empty array / trailing comma (string
 * form only) means "no attendees".
 */
function attendeesField(value: unknown): Field<string[]> {
  if (value === null) return {ok: true, value: []};
  let tokens: string[];
  let strict = false;
  if (typeof value === 'string') {
    tokens = value.split(/[,;\n]/);
  } else if (Array.isArray(value)) {
    strict = true;
    tokens = [];
    for (const entry of value) {
      if (typeof entry !== 'string') {
        return fail('invalid_attendees', 'attendees must be a list of email addresses.');
      }
      tokens.push(entry);
    }
  } else {
    return fail('invalid_attendees', 'attendees must be a list of email addresses.');
  }
  if (tokens.length > MAX_ATTENDEE_TOKENS) {
    return fail('invalid_attendees', `attendees accepts at most ${MAX_ATTENDEES} email addresses.`);
  }

  const emails: string[] = [];
  for (const token of tokens) {
    const email = token.trim().toLowerCase();
    if (email.length === 0) {
      if (strict) {
        return fail('invalid_attendees', 'attendees must not contain empty email addresses.');
      }
      continue; // tolerate a trailing comma / blank line in the string form
    }
    if (email.length > 320 || !ATTENDEE_EMAIL.test(email)) {
      return fail('invalid_attendees', `"${token.trim()}" is not a valid email address.`);
    }
    if (!emails.includes(email)) emails.push(email);
  }
  if (emails.length > MAX_ATTENDEES) {
    return fail('invalid_attendees', `attendees accepts at most ${MAX_ATTENDEES} email addresses.`);
  }
  return {ok: true, value: emails};
}

/** True when two stored attendee lists hold the same addresses (order-insensitive). */
function sameAttendees(before: string | null, after: string | null): boolean {
  const left = readAttendees(before).sort();
  const right = readAttendees(after).sort();
  return left.length === right.length && left.every((email, index) => email === right[index]);
}

/**
 * True when an edit changed anything an invitation describes (or who is invited).
 * The iTIP SEQUENCE is bumped and a REQUEST/CANCEL is sent only in that case, so
 * a no-op PATCH never emails anyone. Attendee order alone is not a change.
 */
function inviteRelevantChanged(before: EventRow, after: EventRow): boolean {
  return (
    before.title !== after.title ||
    before.description !== after.description ||
    before.email_note !== after.email_note ||
    before.starts_at !== after.starts_at ||
    before.ends_at !== after.ends_at ||
    before.all_day !== after.all_day ||
    before.timezone !== after.timezone ||
    before.location !== after.location ||
    before.rrule !== after.rrule ||
    before.exdates !== after.exdates ||
    before.rdates !== after.rdates ||
    !sameAttendees(before.attendees, after.attendees)
  );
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
 * Single-line booking-page text (title/location): trimmed; empty means "reset to
 * the built-in default" (stored as NULL, exposed as the default). Newlines are
 * rejected so a title can never break the public page header.
 */
function bookingLineField(
  value: unknown,
  wireName: string,
  code: string,
  max: number,
): Field<string | null> {
  if (value === null) return {ok: true, value: null};
  if (typeof value !== 'string') {
    return fail(code, `${wireName} must be a single-line string or null.`);
  }
  if (/[\r\n]/.test(value)) {
    return fail(code, `${wireName} must be a single line.`);
  }
  const text = value.trim();
  if (text.length > max) {
    return fail(code, `${wireName} must be at most ${max} characters.`);
  }
  return {ok: true, value: text.length === 0 ? null : text};
}

/** Multi-line booking-page description: trimmed; empty resets to no description. */
function bookingDescriptionField(value: unknown): Field<string | null> {
  if (value === null) return {ok: true, value: null};
  if (typeof value !== 'string') {
    return fail('invalid_booking_description', 'bookingDescription must be a string or null.');
  }
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text.length > MAX_BOOKING_DESCRIPTION) {
    return fail(
      'invalid_booking_description',
      `bookingDescription must be at most ${MAX_BOOKING_DESCRIPTION} characters.`,
    );
  }
  return {ok: true, value: text.length === 0 ? null : text};
}

/** Slot duration: integer 10..180 minutes. */
function bookingDurationField(value: unknown): Field<number> {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_BOOKING_DURATION_MINUTES ||
    value > MAX_BOOKING_DURATION_MINUTES
  ) {
    return fail(
      'invalid_booking_duration',
      `bookingDurationMinutes must be an integer between ${MIN_BOOKING_DURATION_MINUTES} and ${MAX_BOOKING_DURATION_MINUTES}.`,
    );
  }
  return {ok: true, value};
}

/** Required template text field: trimmed, non-empty, max characters. */
function templateRequiredField(
  value: unknown,
  wireName: string,
  code: string,
  max: number,
): Field<string> {
  if (typeof value !== 'string') return fail(code, `${wireName} is required.`);
  const text = value.trim();
  if (text.length === 0) return fail(code, `${wireName} must not be empty.`);
  if (text.length > max) return fail(code, `${wireName} must be at most ${max} characters.`);
  return {ok: true, value: text};
}

/** Optional template text field: null/empty clears; trimmed or raw per `trim`. */
function templateTextField(
  value: unknown,
  wireName: string,
  code: string,
  max: number,
  trim: boolean,
): Field<string | null> {
  if (value === null) return {ok: true, value: null};
  if (typeof value !== 'string') return fail(code, `${wireName} must be a string or null.`);
  const text = trim ? value.trim() : value.replace(/\r\n?/g, '\n');
  if (text.length > max) return fail(code, `${wireName} must be at most ${max} characters.`);
  return {ok: true, value: text.length === 0 ? null : text};
}

/** Template default duration: null, or integer 5..480 minutes. */
function templateDurationField(value: unknown): Field<number | null> {
  if (value === null) return {ok: true, value: null};
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_TEMPLATE_DURATION ||
    value > MAX_TEMPLATE_DURATION
  ) {
    return fail(
      'invalid_template_duration',
      `durationMinutes must be an integer between ${MIN_TEMPLATE_DURATION} and ${MAX_TEMPLATE_DURATION}, or null.`,
    );
  }
  return {ok: true, value};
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
  const accountId = calendarAccountId(c);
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
  if (body.emailNote !== undefined) {
    const emailNote = nullableTextField(body.emailNote, 'email_note', MAX_EMAIL_NOTE, true);
    if (!emailNote.ok) return bad(c, emailNote);
    input.emailNote = emailNote.value;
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
  if (body.attendees !== undefined) {
    const attendees = attendeesField(body.attendees);
    if (!attendees.ok) return bad(c, attendees);
    input.attendees = attendees.value;
  }

  const row = createEvent(accountId, input);
  // Best-effort: the event is already stored; invite failures only show in
  // `invites` and the logs (see invites.ts).
  const attendees = readAttendees(row.attendees);
  let invites: InviteSummary | undefined;
  if (attendees.length > 0) {
    invites = await sendCreateInvites(accountId, row);
  }
  return c.json(invites ? {...toApiEvent(row), invites} : toApiEvent(row), 201);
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
  if (body.emailNote !== undefined) {
    const emailNote = nullableTextField(body.emailNote, 'email_note', MAX_EMAIL_NOTE, true);
    if (!emailNote.ok) return bad(c, emailNote);
    patch.emailNote = emailNote.value;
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
  if (body.attendees !== undefined) {
    const attendees = attendeesField(body.attendees);
    if (!attendees.ok) return bad(c, attendees);
    patch.attendees = attendees.value;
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

  // Invitations: only an invitation-relevant change on an event that has (or
  // gains) attendees bumps SEQUENCE and emails anyone. The second write is the
  // post-edit row carrying the new sequence; `previousAttendees` decides who is
  // still invited (REQUEST) and who was dropped (CANCEL).
  const previousAttendees = readAttendees(existing.attendees);
  let row = updated;
  let invites: InviteSummary | undefined;
  if (
    inviteRelevantChanged(existing, updated) &&
    (previousAttendees.length > 0 || readAttendees(updated.attendees).length > 0)
  ) {
    const bumped = updateEvent(accountId, id, {sequence: existing.sequence + 1});
    if (bumped) row = bumped;
    invites = await sendUpdateInvites(accountId, row, previousAttendees);
  }
  return c.json(invites ? {...toApiEvent(row), invites} : toApiEvent(row));
});

/**
 * Event content templates: `GET/POST /api/calendar/templates` and
 * `PATCH/DELETE /api/calendar/templates/:id`. Scoped to the acting account;
 * reading needs `mailboxes.read`, writing `mailboxes.write` (owner/admin, the
 * same rule as calendar writes). A template stores the reusable content of an
 * event — name, title, description, location, invitation note and an optional
 * default duration (5..480 min).
 */
calendarRoutes.get('/templates', requireRole('mailboxes.read'), c => {
  return c.json({items: listTemplates(calendarAccountId(c)).map(toApiTemplate)});
});

calendarRoutes.post('/templates', requireRole('mailboxes.write'), async c => {
  const accountId = calendarAccountId(c);
  const body = await readJsonBody(c);
  if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

  const name = templateRequiredField(body.name, 'name', 'invalid_template_name', MAX_TEMPLATE_NAME);
  if (!name.ok) return bad(c, name);
  const title = templateRequiredField(
    body.title,
    'title',
    'invalid_template_title',
    MAX_TEMPLATE_TITLE,
  );
  if (!title.ok) return bad(c, title);

  const input: TemplateInput = {name: name.value, title: title.value};
  if (body.description !== undefined) {
    const description = templateTextField(
      body.description,
      'description',
      'invalid_template_description',
      MAX_TEMPLATE_DESCRIPTION,
      false,
    );
    if (!description.ok) return bad(c, description);
    input.description = description.value;
  }
  if (body.location !== undefined) {
    const location = templateTextField(
      body.location,
      'location',
      'invalid_template_location',
      MAX_TEMPLATE_LOCATION,
      true,
    );
    if (!location.ok) return bad(c, location);
    input.location = location.value;
  }
  if (body.emailNote !== undefined) {
    const emailNote = templateTextField(
      body.emailNote,
      'emailNote',
      'invalid_template_email_note',
      MAX_TEMPLATE_EMAIL_NOTE,
      true,
    );
    if (!emailNote.ok) return bad(c, emailNote);
    input.emailNote = emailNote.value;
  }
  if (body.durationMinutes !== undefined) {
    const duration = templateDurationField(body.durationMinutes);
    if (!duration.ok) return bad(c, duration);
    input.durationMinutes = duration.value;
  }

  return c.json(toApiTemplate(createTemplate(accountId, input)), 201);
});

calendarRoutes.patch('/templates/:id', requireRole('mailboxes.write'), async c => {
  const accountId = calendarAccountId(c);
  const id = c.req.param('id');
  if (!getTemplate(accountId, id)) {
    return c.json({error: 'not_found', message: 'Template not found.'}, 404);
  }
  const body = await readJsonBody(c);
  if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

  const patch: TemplatePatch = {};
  if (body.name !== undefined) {
    const name = templateRequiredField(body.name, 'name', 'invalid_template_name', MAX_TEMPLATE_NAME);
    if (!name.ok) return bad(c, name);
    patch.name = name.value;
  }
  if (body.title !== undefined) {
    const title = templateRequiredField(
      body.title,
      'title',
      'invalid_template_title',
      MAX_TEMPLATE_TITLE,
    );
    if (!title.ok) return bad(c, title);
    patch.title = title.value;
  }
  if (body.description !== undefined) {
    const description = templateTextField(
      body.description,
      'description',
      'invalid_template_description',
      MAX_TEMPLATE_DESCRIPTION,
      false,
    );
    if (!description.ok) return bad(c, description);
    patch.description = description.value;
  }
  if (body.location !== undefined) {
    const location = templateTextField(
      body.location,
      'location',
      'invalid_template_location',
      MAX_TEMPLATE_LOCATION,
      true,
    );
    if (!location.ok) return bad(c, location);
    patch.location = location.value;
  }
  if (body.emailNote !== undefined) {
    const emailNote = templateTextField(
      body.emailNote,
      'emailNote',
      'invalid_template_email_note',
      MAX_TEMPLATE_EMAIL_NOTE,
      true,
    );
    if (!emailNote.ok) return bad(c, emailNote);
    patch.emailNote = emailNote.value;
  }
  if (body.durationMinutes !== undefined) {
    const duration = templateDurationField(body.durationMinutes);
    if (!duration.ok) return bad(c, duration);
    patch.durationMinutes = duration.value;
  }
  if (Object.keys(patch).length === 0) {
    return c.json({error: 'invalid_body', message: 'No updatable fields provided.'}, 400);
  }

  const row = updateTemplate(accountId, id, patch);
  if (!row) return c.json({error: 'not_found', message: 'Template not found.'}, 404);
  return c.json(toApiTemplate(row));
});

calendarRoutes.delete('/templates/:id', requireRole('mailboxes.write'), c => {
  const accountId = calendarAccountId(c);
  const id = c.req.param('id');
  if (!deleteTemplate(accountId, id)) {
    return c.json({error: 'not_found', message: 'Template not found.'}, 404);
  }
  return c.json({ok: true});
});

/**
 * GET /api/calendar/settings — the signed-in account's booking page: slug,
 * timezone, content (title/description/location) and availability (duration,
 * per-weekday hours). The public booking routes use these when a link does not
 * pin `?tz=`/`?slug=`.
 */
calendarRoutes.get('/settings', requireRole('mailboxes.read'), c => {
  return c.json(toApiSettings(getCalendarSettings(calendarAccountId(c))));
});

/**
 * PATCH /api/calendar/settings — change any subset of the booking page.
 *
 * Scalar content: `bookingTitle`, `bookingDescription`, `bookingLocation`
 * (empty/null resets to the built-in default). Schedule: either the canonical
 * `bookingDurationMinutes` / `bookingDayStart` / `bookingDayEnd` /
 * `bookingWeekdays` (uniform schedule) and/or `bookingDayHours` (the full
 * 7-entry Monday-first per-day list the visual picker sends; authoritative).
 * An `availability: {durationMinutes, dayStart, dayEnd, weekdays, dayHours}`
 * alias is accepted for convenience. Existing `bookingTimezone` / `bookingSlug`
 * behave as before.
 */
calendarRoutes.patch('/settings', requireRole('mailboxes.write'), async c => {
  const body = await readJsonBody(c);
  if (!body) return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);

  let nested: Record<string, unknown> | null = null;
  if (body.availability !== undefined) {
    if (!isRecord(body.availability)) {
      return c.json({error: 'invalid_body', message: 'availability must be an object.'}, 400);
    }
    nested = body.availability;
  }
  const value = (flat: string, nestedKey: string): unknown =>
    body[flat] !== undefined ? body[flat] : nested?.[nestedKey];

  const patch: CalendarSettingsPatch = {};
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
  if (body.bookingTitle !== undefined) {
    const title = bookingLineField(
      body.bookingTitle,
      'bookingTitle',
      'invalid_booking_title',
      MAX_BOOKING_TITLE,
    );
    if (!title.ok) return bad(c, title);
    patch.bookingTitle = title.value;
  }
  if (body.bookingDescription !== undefined) {
    const description = bookingDescriptionField(body.bookingDescription);
    if (!description.ok) return bad(c, description);
    patch.bookingDescription = description.value;
  }
  if (body.bookingLocation !== undefined) {
    const location = bookingLineField(
      body.bookingLocation,
      'bookingLocation',
      'invalid_booking_location',
      MAX_BOOKING_LOCATION,
    );
    if (!location.ok) return bad(c, location);
    patch.bookingLocation = location.value;
  }

  const durationRaw = value('bookingDurationMinutes', 'durationMinutes');
  if (durationRaw !== undefined) {
    const duration = bookingDurationField(durationRaw);
    if (!duration.ok) return bad(c, duration);
    patch.bookingDurationMinutes = duration.value;
  }
  const dayStartRaw = value('bookingDayStart', 'dayStart');
  if (dayStartRaw !== undefined) {
    const dayStart = normalizeClock(dayStartRaw);
    if (dayStart === null) {
      return c.json(
        {
          error: 'invalid_booking_hours',
          message: 'bookingDayStart must be a time in HH:MM (00:00–23:59).',
        },
        400,
      );
    }
    patch.bookingDayStart = dayStart;
  }
  const dayEndRaw = value('bookingDayEnd', 'dayEnd');
  if (dayEndRaw !== undefined) {
    const dayEnd = normalizeClock(dayEndRaw, {allow24: true});
    if (dayEnd === null) {
      return c.json(
        {
          error: 'invalid_booking_hours',
          message: 'bookingDayEnd must be a time in HH:MM (00:01–24:00).',
        },
        400,
      );
    }
    patch.bookingDayEnd = dayEnd;
  }
  const weekdaysRaw = value('bookingWeekdays', 'weekdays');
  if (weekdaysRaw !== undefined) {
    const weekdays = parseWeekdayList(weekdaysRaw);
    if (!weekdays || weekdays.length === 0) {
      return c.json(
        {
          error: 'invalid_booking_weekdays',
          message:
            'bookingWeekdays must list at least one weekday (0=Mon … 6=Sun), as an array or comma-separated list.',
        },
        400,
      );
    }
    patch.bookingWeekdays = weekdays;
  }
  const dayHoursRaw = value('bookingDayHours', 'dayHours');
  if (dayHoursRaw !== undefined) {
    const dayHours = parseDayHoursInput(dayHoursRaw);
    if (!dayHours) {
      return c.json(
        {
          error: 'invalid_booking_day_hours',
          message:
            'bookingDayHours must be 7 per-weekday ranges (Mon–Sun, null for closed) with HH:MM start/end and start before end.',
        },
        400,
      );
    }
    patch.bookingDayHours = dayHours;
  }
  if (Object.keys(patch).length === 0) {
    return c.json({error: 'invalid_body', message: 'No updatable fields provided.'}, 400);
  }

  const accountId = calendarAccountId(c);
  const scheduleTouched =
    patch.bookingWeekdays !== undefined ||
    patch.bookingDayStart !== undefined ||
    patch.bookingDayEnd !== undefined ||
    patch.bookingDayHours !== undefined;
  if (scheduleTouched) {
    // Merge a partial schedule patch into the current per-day list and reject a
    // combination that would leave a day ending before it starts (or no day).
    const resolved = resolveSchedule(getCalendarSettings(accountId), patch);
    if (!resolved.ok) {
      return c.json({error: 'invalid_booking_hours', message: resolved.message}, 400);
    }
    patch.bookingDayHours = resolved.dayHours;
  }

  const settings = updateCalendarSettings(accountId, patch);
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

/**
 * DELETE /api/calendar/events/:id — deletes the event (a series master deletes
 * the whole series plus its overrides). This is a real delete: the list and the
 * ICS feed no longer return the event or any occurrence.
 *
 * By default every current invitee gets a CANCEL email (best-effort, reported as
 * `invites`). The owner can un-tick "Notify attendees" in the delete dialog,
 * which the UI sends as `?notify=0` (or `{notifyAttendees:false}`); the delete
 * then happens silently and the response is a plain `{ok:true}`. No attendees
 * means no email either way. Cancelling a single occurrence of a series is a
 * different call (`PUT /occurrences/:occurrenceStart {cancelled:true}`) and
 * keeps the rest of the series.
 */
calendarRoutes.delete('/events/:id', requireRole('mailboxes.write'), async c => {
  const accountId = calendarAccountId(c);
  const id = c.req.param('id');

  // `?notify=0` (primary) or a JSON body `{notifyAttendees: false}` opt out of
  // the cancellation email. Anything else keeps the historical notify behaviour.
  let notify = true;
  const notifyQuery = c.req.query('notify');
  if (notifyQuery !== undefined) {
    const normalized = notifyQuery.trim().toLowerCase();
    if (['0', 'false', 'no', 'off'].includes(normalized)) notify = false;
    else if (!['1', 'true', 'yes', 'on', ''].includes(normalized)) {
      return c.json({error: 'invalid_notify', message: 'notify must be true or false.'}, 400);
    }
  } else if ((c.req.header('content-type') ?? '').toLowerCase().includes('application/json')) {
    const body = await readJsonBody(c);
    if (body && body.notifyAttendees !== undefined) {
      if (typeof body.notifyAttendees !== 'boolean') {
        return c.json(
          {error: 'invalid_notify', message: 'notifyAttendees must be a boolean.'},
          400,
        );
      }
      notify = body.notifyAttendees;
    }
  }

  // Read the row first: after the delete its attendees/fields are needed for the
  // best-effort CANCEL email (invites.ts).
  const existing = getEvent(accountId, id);
  if (!existing) return c.json({error: 'not_found'}, 404);
  const deleted = deleteEvent(accountId, id);
  if (!deleted) return c.json({error: 'not_found'}, 404);
  const attendees = readAttendees(existing.attendees);
  let invites: InviteSummary | undefined;
  if (notify && attendees.length > 0) {
    invites = await sendDeleteInvites(accountId, existing);
  }
  return c.json(invites ? {ok: true, invites} : {ok: true});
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
    'content-disposition': 'inline; filename="dino-mail-calendar.ics"',
    'cache-control': 'no-store',
  });
});
