/**
 * Public booking API: mounted at /api/book by the shared Hono app.
 *
 * Deliberately unauthenticated — this is the page an outsider opens to book a
 * call. The slug is the only secret: it comes from the account's
 * `calendar_settings.booking_slug` (seeded from BOOKING_SLUG, default 'adrian');
 * anything else answers 404. Bookings are written to the install's default
 * account, so they appear on the owner's calendar immediately.
 *
 *   GET  /api/book/:slug?date=YYYY-MM-DD&tz=<IANA>  free 30-min slots 09:00–17:00
 *   POST /api/book/:slug {name,email,startsAt,timezone?}
 *        -> creates the event, returns it plus an .ics document and copy
 *
 * Availability is derived from the same `events` table the calendar CRUD
 * writes (expanded to occurrences first, so a recurring event blocks every
 * occurrence and EXDATE/RDATE and RECURRENCE-ID overrides are honoured), so a
 * manually created event blocks a slot too and a retimed occurrence blocks its
 * overridden time instead of the generated one. The slot grid and created event default to the owner's configured
 * `booking_timezone` (`GET/PATCH /api/calendar/settings`); a booking link can
 * still pin another IANA zone with `?tz=` / a `timezone` body field.
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import type {AppEnv} from '../env.js';
import type {AppVariables} from '../roles.js';
import {buildEventIcs, icsFilename} from './ics.js';
import {resolveBookingSlug, resolveBookingTimezone} from './settings.js';
import {bookingAccountId, createEvent, listOccurrences, toApiEvent} from './store.js';
import {
  formatTime,
  isValidTimeZone,
  parseDateKey,
  startOfDay,
  startOfNextDay,
  todayKey,
  zonedParts,
  zonedTimeToUtc,
} from './time.js';

export type BookingEnv = {Bindings: AppEnv; Variables: AppVariables};

export const bookingRoutes = new Hono<BookingEnv>();

const SLOT_MINUTES = 30;
const SLOT_MS = SLOT_MINUTES * 60_000;
/** The bookable window: 09:00 through 17:00 local, last slot starts 16:30. */
const DAY_START_MINUTES = 9 * 60;
const DAY_END_MINUTES = 17 * 60;
const SLOTS_PER_DAY = (DAY_END_MINUTES - DAY_START_MINUTES) / SLOT_MINUTES;

const MAX_NAME = 120;
const MAX_TIMEZONE = 64;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface BookingSlot {
  /** UTC ISO instant of the slot start. */
  startsAt: string;
  /** Wall-clock label in the booking timezone, e.g. "14:30". */
  label: string;
  available: boolean;
}

/**
 * The page slug the default account answers on: its `calendar_settings` row
 * (seeded from BOOKING_SLUG on first read). Node-only route, like the calendar.
 */
function configuredSlug(): string {
  return resolveBookingSlug(bookingAccountId());
}

/** The default grid/event timezone for the public booking page. */
function configuredTimezone(): string {
  return resolveBookingTimezone(bookingAccountId());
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

/** The UTC instants of every slot start for a local calendar date in `timeZone`. */
function slotStarts(key: string, timeZone: string): number[] {
  const parts = parseDateKey(key);
  if (!parts) return [];
  const starts: number[] = [];
  for (let i = 0; i < SLOTS_PER_DAY; i += 1) {
    const minutes = DAY_START_MINUTES + i * SLOT_MINUTES;
    starts.push(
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
  return starts;
}

function notFound(c: Context<BookingEnv>) {
  return c.json({error: 'not_found', message: 'No booking page with that slug.'}, 404);
}

/** True when `startsAt` lands exactly on the 09:00–17:00 half-hour grid. */
function onSlotGrid(startsAt: number, timeZone: string): boolean {
  const parts = zonedParts(startsAt, timeZone);
  const minutes = parts.hour * 60 + parts.minute;
  return (
    parts.second === 0 &&
    startsAt % 1000 === 0 &&
    minutes >= DAY_START_MINUTES &&
    minutes + SLOT_MINUTES <= DAY_END_MINUTES &&
    (minutes - DAY_START_MINUTES) % SLOT_MINUTES === 0
  );
}

function listSlots(key: string, now: number, timeZone: string): BookingSlot[] {
  const starts = slotStarts(key, timeZone);
  if (starts.length === 0) return [];
  const dayStart = startOfDay(key, timeZone);
  const dayEnd = startOfNextDay(key, timeZone);
  // Occurrences, not rows: a weekly event blocks its slot on every occurrence.
  const occurrences = listOccurrences(bookingAccountId(), dayStart, dayEnd);
  return starts.map(start => {
    const end = start + SLOT_MS;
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

/**
 * GET /api/book — the default account's public booking identity.
 *
 * Mounted here (not under /api/calendar) because the public page needs it
 * without a session: it is how `/booking` discovers the owner's configured
 * `booking_slug`/`booking_timezone` when the URL does not already pin
 * `?slug=`/`?tz=`. Both values are already public through the slot endpoint.
 */
bookingRoutes.get('/', c => {
  return c.json({slug: configuredSlug(), timezone: configuredTimezone()});
});

/** GET /api/book/:slug?date=YYYY-MM-DD&tz=… — the slots for one local day. */
bookingRoutes.get('/:slug', c => {
  const slug = configuredSlug();
  if (c.req.param('slug') !== slug) return notFound(c);

  const timezone = readTimezone(c.req.query('tz'), configuredTimezone());
  if (!timezone.ok) {
    return c.json({error: 'invalid_timezone', message: timezone.message}, 400);
  }
  const timeZone = timezone.value;

  const date = c.req.query('date') ?? todayKey(timeZone);
  if (!parseDateKey(date)) {
    return c.json({error: 'invalid_date', message: 'date must be YYYY-MM-DD.'}, 400);
  }

  const slots = listSlots(date, Date.now(), timeZone);
  return c.json({
    slug,
    date,
    timezone: timeZone,
    durationMinutes: SLOT_MINUTES,
    slots,
    freeCount: slots.filter(slot => slot.available).length,
  });
});

/** POST /api/book/:slug — book one slot. Public; returns the .ics document. */
bookingRoutes.post('/:slug', async c => {
  const slug = configuredSlug();
  if (c.req.param('slug') !== slug) return notFound(c);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_json', message: 'Expected a JSON object.'}, 400);
  }

  const timezone = readTimezone(body.timezone, configuredTimezone());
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
  if (!onSlotGrid(startsAt, timeZone)) {
    return c.json(
      {
        error: 'invalid_slot',
        message: `Slots are ${SLOT_MINUTES}-minute blocks between 09:00 and 17:00 (${timeZone}).`,
      },
      400,
    );
  }
  if (startsAt <= Date.now()) {
    return c.json({error: 'slot_in_past', message: 'That slot has already passed.'}, 400);
  }
  const conflicts = listOccurrences(bookingAccountId(), startsAt, startsAt + SLOT_MS);
  if (conflicts.length > 0) {
    return c.json(
      {error: 'slot_taken', message: 'That slot is no longer available. Pick another one.'},
      409,
    );
  }

  // The event belongs to the default account, so the owner's calendar sees it.
  const row = createEvent(bookingAccountId(), {
    title: `Booking · ${name}`,
    description: `Booked by ${name} <${email}>`,
    startsAt,
    endsAt: startsAt + SLOT_MS,
    timezone: timeZone,
  });

  const dateLabel = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  }).format(startsAt);
  const confirmation =
    `You're booked for ${dateLabel}, ${formatTime(startsAt, timeZone)}–` +
    `${formatTime(startsAt + SLOT_MS, timeZone)} (${timeZone}).`;

  return c.json(
    {
      ok: true,
      event: toApiEvent(row),
      confirmation,
      filename: icsFilename(row),
      ics: buildEventIcs(row),
    },
    201,
  );
});
