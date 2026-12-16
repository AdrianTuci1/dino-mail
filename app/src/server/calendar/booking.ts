/**
 * Public booking API: mounted at /api/book by the shared Hono app.
 *
 * Deliberately unauthenticated — this is the page an outsider opens to book a
 * call. The slug is the only secret: it comes from the account's
 * `calendar_settings.booking_slug` (seeded from BOOKING_SLUG, default 'adrian');
 * anything else answers 404. Bookings are written to the install's default
 * account, so they appear on the owner's calendar immediately.
 *
 *   GET  /api/book/:slug?date=YYYY-MM-DD&tz=<IANA>  free slots for that local day
 *   POST /api/book/:slug {name,email,startsAt,timezone?}
 *        -> creates the event, returns it plus an .ics document and copy
 *
 * Content and availability are owner-configured in `calendar_settings` (see
 * settings.ts / availability.ts):
 *
 *   - title / description / location are the public page copy and the created
 *     event's title ("<title> · <name>") and location;
 *   - duration (10..180 min), per-weekday hours and timezone drive the slot grid
 *     in the effective timezone. Defaults preserve the original behaviour:
 *     Mon–Fri 09:00–17:00, 30-minute slots, last slot 16:30–17:00;
 *   - a closed weekday (or a day whose painted span is shorter than the slot
 *     duration) yields no slots and cannot be booked (`400 invalid_slot`).
 *
 * Availability is derived from the same `events` table the calendar CRUD
 * writes (expanded to occurrences first, so a recurring event blocks every
 * occurrence and EXDATE/RDATE and RECURRENCE-ID overrides are honoured), so a
 * manually created event blocks a slot too and a retimed occurrence blocks its
 * overridden time instead of the generated one. The slot grid and created event default to the owner's configured
 * `booking_timezone` (`GET/PATCH /api/calendar/settings`); a booking link can
 * still pin another IANA zone with `?tz=` / a `timezone` body field.
 *
 * Anti-abuse on the public write endpoint:
 *   - `POST /api/book/:slug` is rate limited per client IP + slug (5 per 10
 *     minutes, 20 per hour, in-memory like the forms/login limiters) and
 *     answers 429 + `Retry-After`;
 *   - bookings are capped at `BOOKING_HORIZON_DAYS` (180) days ahead (`400
 *     beyond_horizon`) on both GET and POST;
 *   - the conflicting-slot check and the insert run in one SQLite transaction
 *     (`BEGIN IMMEDIATE` on Node; the Durable Object serializes requests and
 *     treats BEGIN/COMMIT as no-ops), so two concurrent requests for the same
 *     slot cannot both succeed.
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import type {AppEnv} from '../env.js';
import type {AppVariables} from '../roles.js';
import {clientIp} from '../auth/session.js';
import {checkBookingRateLimit} from '../booking-rate-limit.js';
import {db} from '../mail/db.js';
import {buildEventIcs, icsFilename} from './ics.js';
import {
  clockMinutes,
  describeHours,
  slotStartMinutes,
  toAvailability,
  weekdayOfKey,
} from './availability.js';
import {getCalendarSettings, type CalendarSettings} from './settings.js';
import {bookingAccountId, createEvent, listOccurrences, toApiEvent} from './store.js';
import {
  dateKey,
  formatTime,
  isValidTimeZone,
  parseDateKey,
  startOfDay,
  startOfNextDay,
  todayKey,
  zonedTimeToUtc,
} from './time.js';

export type BookingEnv = {Bindings: AppEnv; Variables: AppVariables};

export const bookingRoutes = new Hono<BookingEnv>();

const MAX_NAME = 120;
const MAX_TIMEZONE = 64;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Bookings may be made at most this many days ahead of today (booking timezone). */
export const BOOKING_HORIZON_DAYS = 180;
const HORIZON_MESSAGE = `Bookings can be made at most ${BOOKING_HORIZON_DAYS} days ahead.`;

interface BookingSlot {
  /** UTC ISO instant of the slot start. */
  startsAt: string;
  /** Wall-clock label in the booking timezone, e.g. "14:30". */
  label: string;
  available: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseInstant(value: unknown): number | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/**
 * Resolves an optional IANA zone to the booking grid's timezone. No value means
 * the owner's configured `booking_timezone` (Europe/Bucharest until changed),
 * which is also what the public page uses unless it is deep-linked with `?tz=`.
 */
function readTimezone(
  raw: unknown,
  fallback: string,
): {ok: true; value: string} | {ok: false; message: string} {
  if (raw === undefined || raw === null) return {ok: true, value: fallback};
  if (typeof raw !== 'string') return {ok: false, message: 'timezone must be an IANA zone id.'};
  const timezone = raw.trim();
  if (timezone.length === 0) return {ok: true, value: fallback};
  if (timezone.length > MAX_TIMEZONE || !isValidTimeZone(timezone)) {
    return {ok: false, message: 'timezone must be a valid IANA zone id.'};
  }
  return {ok: true, value: timezone};
}

/**
 * The UTC instants of every slot start for a local calendar date in `timeZone`,
 * using the account's configured per-weekday hours + slot duration. A closed
 * weekday (or a painted span shorter than the slot duration) yields `[]`.
 */
function slotStarts(key: string, timeZone: string, settings: CalendarSettings): number[] {
  const parts = parseDateKey(key);
  if (!parts) return [];
  const weekday = weekdayOfKey(key);
  if (weekday === null) return [];
  const range = settings.bookingDayHours[weekday];
  if (!range) return [];
  const startMin = clockMinutes(range.start);
  const endMin = clockMinutes(range.end);
  if (startMin === null || endMin === null) return [];
  return slotStartMinutes(startMin, endMin, settings.bookingDurationMinutes).map(minutes =>
    zonedTimeToUtc(
      parts.year,
      parts.month,
      parts.day,
      Math.floor(minutes / 60),
      minutes % 60,
      timeZone,
    ),
  );
}

function notFound(c: Context<BookingEnv>) {
  return c.json({error: 'not_found', message: 'No booking page with that slug.'}, 404);
}

/** Last local date (`YYYY-MM-DD`) that can still be booked, in `timeZone`. */
function horizonDateKey(now: number, timeZone: string): string {
  return dateKey(now + BOOKING_HORIZON_DAYS * DAY_MS, timeZone);
}

type BookingRow = ReturnType<typeof createEvent>;

/**
 * Atomically checks the slot window and inserts the booking event.
 *
 * `BEGIN IMMEDIATE` takes SQLite's write lock before the conflict read, so on
 * the Node runtime two overlapping requests cannot both pass the check. On the
 * Workers target Durable Object requests are serialized and BEGIN/COMMIT are
 * no-ops (see worker/sqlite.ts); the same single-writer guarantee holds.
 */
function createBookingIfFree(
  accountId: string,
  startsAt: number,
  durationMs: number,
  input: Parameters<typeof createEvent>[1],
): {ok: true; row: BookingRow} | {ok: false} {
  db.exec('BEGIN IMMEDIATE');
  try {
    const conflicts = listOccurrences(accountId, startsAt, startsAt + durationMs);
    if (conflicts.length > 0) {
      db.exec('ROLLBACK');
      return {ok: false};
    }
    const row = createEvent(accountId, input);
    db.exec('COMMIT');
    return {ok: true, row};
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Already rolled back/aborted; rethrow the original error.
    }
    throw error;
  }
}

/** True when `startsAt` is exactly one of the configured slots on its local day. */
function onSlotGrid(startsAt: number, timeZone: string, settings: CalendarSettings): boolean {
  const key = dateKey(startsAt, timeZone);
  return slotStarts(key, timeZone, settings).includes(startsAt);
}

function listSlots(
  key: string,
  now: number,
  timeZone: string,
  settings: CalendarSettings,
): BookingSlot[] {
  const starts = slotStarts(key, timeZone, settings);
  if (starts.length === 0) return [];
  const durationMs = settings.bookingDurationMinutes * 60_000;
  const dayStart = startOfDay(key, timeZone);
  const dayEnd = startOfNextDay(key, timeZone);
  // Occurrences, not rows: a weekly event blocks its slot on every occurrence.
  const occurrences = listOccurrences(bookingAccountId(), dayStart, dayEnd);
  return starts.map(start => {
    const end = start + durationMs;
    const blocked = occurrences.some(
      occurrence => occurrence.startsAt < end && occurrence.endsAt > start,
    );
    return {
      startsAt: new Date(start).toISOString(),
      label: formatTime(start, timeZone),
      available: !blocked && start > now,
    };
  });
}

/** The public page content + effective availability, pinned to `timeZone`. */
function publicPage(settings: CalendarSettings, timeZone: string) {
  return {
    title: settings.bookingTitle,
    description: settings.bookingDescription,
    location: settings.bookingLocation,
    durationMinutes: settings.bookingDurationMinutes,
    availability: toAvailability(
      settings.bookingDayHours,
      settings.bookingDurationMinutes,
      timeZone,
    ),
  };
}

/**
 * GET /api/book — the default account's public booking identity + page content.
 *
 * Mounted here (not under /api/calendar) because the public page needs it
 * without a session: it is how `/booking` discovers the owner's slug, timezone,
 * title/description/location and availability when the URL does not already pin
 * `?slug=`/`?tz=`.
 */
bookingRoutes.get('/', c => {
  const settings = getCalendarSettings(bookingAccountId());
  return c.json({
    slug: settings.bookingSlug,
    timezone: settings.bookingTimezone,
    ...publicPage(settings, settings.bookingTimezone),
  });
});

/** GET /api/book/:slug?date=YYYY-MM-DD&tz=… — slots + page content for one local day. */
bookingRoutes.get('/:slug', c => {
  const settings = getCalendarSettings(bookingAccountId());
  if (c.req.param('slug') !== settings.bookingSlug) return notFound(c);

  const timezone = readTimezone(c.req.query('tz'), settings.bookingTimezone);
  if (!timezone.ok) {
    return c.json({error: 'invalid_timezone', message: timezone.message}, 400);
  }
  const timeZone = timezone.value;

  const date = c.req.query('date') ?? todayKey(timeZone);
  if (!parseDateKey(date)) {
    return c.json({error: 'invalid_date', message: 'date must be YYYY-MM-DD.'}, 400);
  }
  if (date > horizonDateKey(Date.now(), timeZone)) {
    return c.json({error: 'beyond_horizon', message: HORIZON_MESSAGE}, 400);
  }

  const weekday = weekdayOfKey(date);
  const slots = listSlots(date, Date.now(), timeZone, settings);
  const closed =
    weekday === null || settings.bookingDayHours[weekday] === null || slots.length === 0;
  return c.json({
    slug: settings.bookingSlug,
    date,
    weekday,
    closed,
    timezone: timeZone,
    ...publicPage(settings, timeZone),
    slots,
    freeCount: slots.filter(slot => slot.available).length,
  });
});

/** POST /api/book/:slug — book one slot. Public; returns the .ics document. */
bookingRoutes.post('/:slug', async c => {
  const settings = getCalendarSettings(bookingAccountId());
  if (c.req.param('slug') !== settings.bookingSlug) return notFound(c);

  // Per-client-IP + slug rate limit before any parsing/storage work. Every
  // attempt that reaches the public write endpoint counts, so a script cannot
  // hammer it; denied attempts are not recorded (see booking-rate-limit.ts).
  const limit = checkBookingRateLimit(settings.bookingSlug, clientIp(c));
  if (!limit.allowed) {
    return c.json(
      {
        error: 'rate_limited',
        message: 'Too many booking attempts. Please try again in a little while.',
        retryAfterSeconds: limit.retryAfterSeconds,
      },
      429,
      {'Retry-After': String(limit.retryAfterSeconds)},
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);
  }

  const timezone = readTimezone(body.timezone, settings.bookingTimezone);
  if (!timezone.ok) {
    return c.json({error: 'invalid_timezone', message: timezone.message}, 400);
  }
  const timeZone = timezone.value;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length === 0 || name.length > MAX_NAME) {
    return c.json(
      {error: 'invalid_name', message: `name is required (max ${MAX_NAME} characters).`},
      400,
    );
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (email.length === 0 || email.length > 320 || !EMAIL_PATTERN.test(email)) {
    return c.json({error: 'invalid_email', message: 'A valid email is required.'}, 400);
  }
  const startsAt = parseInstant(body.startsAt);
  if (startsAt === null) {
    return c.json(
      {error: 'invalid_starts_at', message: 'startsAt must be an ISO-8601 instant.'},
      400,
    );
  }
  const now = Date.now();
  if (dateKey(startsAt, timeZone) > horizonDateKey(now, timeZone)) {
    return c.json({error: 'beyond_horizon', message: HORIZON_MESSAGE}, 400);
  }
  const duration = settings.bookingDurationMinutes;
  if (!onSlotGrid(startsAt, timeZone, settings)) {
    return c.json(
      {
        error: 'invalid_slot',
        message: `Slots are ${duration}-minute blocks: ${describeHours(settings.bookingDayHours)} (${timeZone}).`,
      },
      400,
    );
  }
  if (startsAt <= now) {
    return c.json({error: 'slot_in_past', message: 'That slot has already passed.'}, 400);
  }
  const durationMs = duration * 60_000;
  // The event belongs to the default account, so the owner's calendar sees it.
  // Conflict check + insert are one transaction: a race for the same slot has
  // exactly one winner, the other gets 409 slot_taken.
  const booking = createBookingIfFree(bookingAccountId(), startsAt, durationMs, {
    title: `${settings.bookingTitle} · ${name}`,
    description: `Booked by ${name} <${email}>`,
    location: settings.bookingLocation,
    startsAt,
    endsAt: startsAt + durationMs,
    timezone: timeZone,
  });
  if (!booking.ok) {
    return c.json(
      {error: 'slot_taken', message: 'That slot is no longer available. Pick another one.'},
      409,
    );
  }
  const row = booking.row;

  const dateLabel = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  }).format(startsAt);
  const confirmation =
    `You're booked for ${dateLabel}, ${formatTime(startsAt, timeZone)}–` +
    `${formatTime(startsAt + durationMs, timeZone)} (${timeZone}) · ` +
    `${duration} min · ${settings.bookingLocation}.`;

  return c.json(
    {
      ok: true,
      event: toApiEvent(row),
      confirmation,
      filename: icsFilename(row),
      ics: buildEventIcs(row),
      slug: settings.bookingSlug,
      timezone: timeZone,
      ...publicPage(settings, timeZone),
    },
    201,
  );
});
