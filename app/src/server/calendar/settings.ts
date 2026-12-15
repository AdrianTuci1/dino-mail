/**
 * Per-account calendar settings: the public booking page (slug, timezone,
 * content, availability).
 *
 * One row per account in `calendar_settings` (see schema.ts), created lazily on
 * first read with the install defaults (`APP_TIMEZONE` for the grid, the
 * `BOOKING_SLUG` env var or `adrian` for the page; title "Book a call", location
 * "Google Meet", description empty; Mon–Fri 09:00–17:00, 30-minute slots). The
 * owner changes them from `/calendar` (`GET`/`PATCH /api/calendar/settings`,
 * including the visual availability picker); the public booking routes read the
 * owning account's row when a link does not pin `?tz=`/`?slug=`.
 *
 * Availability is stored twice for compatibility: the per-weekday JSON list
 * (`booking_day_hours`, authoritative) and the canonical envelope
 * (`booking_day_start`, `booking_day_end`, `booking_weekdays`), which the old
 * owner settings and simple API clients use. `resolveSchedule` applies a
 * partial schedule patch to the per-day list, and `updateCalendarSettings`
 * always rewrites the derived canonical columns, so both representations agree.
 * Defaults preserve the original 30-minute 09:00–17:00 Mon–Fri grid.
 *
 * The row is the source of truth once written, so an install can move its
 * booking page to another IANA zone, duration or weekly schedule without editing
 * env vars or redeploying. Node-only (node:sqlite), like the rest of the
 * calendar store.
 */

import {db} from '../mail/db.js';
import './schema.js';
import {APP_TIMEZONE, isValidTimeZone} from './time.js';
import {
  DEFAULT_BOOKING_DESCRIPTION,
  DEFAULT_BOOKING_DURATION_MINUTES,
  DEFAULT_BOOKING_LOCATION,
  DEFAULT_BOOKING_TITLE,
  DEFAULT_BOOKING_WEEKDAYS,
  MAX_BOOKING_DESCRIPTION,
  MAX_BOOKING_DURATION_MINUTES,
  MAX_BOOKING_LOCATION,
  MAX_BOOKING_TITLE,
  MIN_BOOKING_DURATION_MINUTES,
  clockMinutes,
  defaultDayHours,
  deriveSchedule,
  normalizeClock,
  parseDayHoursInput,
  parseWeekdayList,
  toAvailability,
  uniformDayHours,
  type BookingAvailability,
  type BookingDayHours,
} from './availability.js';

export {
  DEFAULT_BOOKING_DESCRIPTION,
  DEFAULT_BOOKING_DURATION_MINUTES,
  DEFAULT_BOOKING_LOCATION,
  DEFAULT_BOOKING_TITLE,
  MAX_BOOKING_DESCRIPTION,
  MAX_BOOKING_DURATION_MINUTES,
  MAX_BOOKING_LOCATION,
  MAX_BOOKING_TITLE,
  MIN_BOOKING_DURATION_MINUTES,
};
export type {BookingAvailability, BookingDayHours, BookingDayRange} from './availability.js';

/** Default public booking slug when neither the row nor the env sets one. */
export const DEFAULT_BOOKING_SLUG = 'adrian';
const MAX_SLUG = 64;

/** `booking_slug` shape: lower-case letters/digits, single interior hyphens. */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export interface CalendarSettings {
  accountId: string;
  /** IANA zone the public booking grid and created booking events use. */
  bookingTimezone: string;
  /** URL slug of the public booking page/API. */
  bookingSlug: string;
  /** Public booking page title (effective: falls back to "Book a call"). */
  bookingTitle: string;
  /** Public booking page description (effective: '' when unset). */
  bookingDescription: string;
  /** Public booking page location line (effective: falls back to "Google Meet"). */
  bookingLocation: string;
  /** Slot length in minutes, 10..180 (default 30). */
  bookingDurationMinutes: number;
  /** Earliest start among enabled days (`HH:MM`, derived from dayHours). */
  bookingDayStart: string;
  /** Latest end among enabled days (`HH:MM`, derived from dayHours). */
  bookingDayEnd: string;
  /** Enabled weekdays, Monday-first indices 0=Mon…6=Sun (derived from dayHours). */
  bookingWeekdays: number[];
  /** Authoritative per-weekday ranges, 7 entries Monday-first (`null` = closed). */
  bookingDayHours: BookingDayHours;
  /** Last write, UTC epoch milliseconds. */
  updatedAt: number;
}

/** Raw row shape of the `calendar_settings` table (after additive migrations). */
interface SettingsRow {
  account_id: string;
  booking_timezone: string;
  booking_slug: string;
  booking_title: string | null;
  booking_description: string | null;
  booking_location: string | null;
  booking_duration_minutes: number | null;
  booking_day_start: string | null;
  booking_day_end: string | null;
  booking_weekdays: string | null;
  booking_day_hours: string | null;
  updated_at: number;
}

/** `BOOKING_SLUG` (trimmed, non-empty), else the built-in default. Node-only. */
export function envBookingSlug(): string {
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.BOOKING_SLUG?.trim();
  return value && value.length > 0 ? value : DEFAULT_BOOKING_SLUG;
}

/** True when `slug` is acceptable for the public booking path. */
export function isValidBookingSlug(slug: string): boolean {
  return slug.length <= MAX_SLUG && SLUG_PATTERN.test(slug);
}

/** Reads the stored per-day JSON; `null` when missing/corrupt/all-closed. */
function readDayHoursJson(raw: string | null): BookingDayHours | null {
  if (!raw) return null;
  try {
    const parsed = parseDayHoursInput(JSON.parse(raw));
    return parsed && parsed.some(Boolean) ? parsed : null;
  } catch {
    return null;
  }
}

function toSettings(row: SettingsRow): CalendarSettings {
  const dayHours = readDayHoursJson(row.booking_day_hours) ?? defaultDayHours();
  const derived = deriveSchedule(dayHours) ?? deriveSchedule(defaultDayHours())!;
  return {
    accountId: row.account_id,
    bookingTimezone: row.booking_timezone,
    bookingSlug: row.booking_slug,
    bookingTitle: row.booking_title ?? DEFAULT_BOOKING_TITLE,
    bookingDescription: row.booking_description ?? DEFAULT_BOOKING_DESCRIPTION,
    bookingLocation: row.booking_location ?? DEFAULT_BOOKING_LOCATION,
    bookingDurationMinutes: row.booking_duration_minutes ?? DEFAULT_BOOKING_DURATION_MINUTES,
    bookingDayStart: derived.dayStart,
    bookingDayEnd: derived.dayEnd,
    bookingWeekdays: derived.weekdays,
    bookingDayHours: dayHours,
    updatedAt: row.updated_at,
  };
}

function defaultSettingsRow(accountId: string, now = Date.now()): SettingsRow {
  return {
    account_id: accountId,
    booking_timezone: APP_TIMEZONE,
    booking_slug: envBookingSlug(),
    booking_title: null,
    booking_description: null,
    booking_location: null,
    booking_duration_minutes: DEFAULT_BOOKING_DURATION_MINUTES,
    booking_day_start: '09:00',
    booking_day_end: '17:00',
    booking_weekdays: '0,1,2,3,4',
    booking_day_hours: JSON.stringify(defaultDayHours()),
    updated_at: now,
  };
}

/**
 * Sanitizes a stored row and reports whether anything had to be repaired (an
 * older build, a manual DB edit or a blank value). Repaired rows are written
 * back once, so a bad value can never take the public booking routes down.
 */
function sanitizeRow(row: SettingsRow): {row: SettingsRow; repaired: boolean} {
  let repaired = false;

  let timezone = row.booking_timezone;
  if (!isValidTimeZone(timezone)) {
    timezone = APP_TIMEZONE;
    repaired = true;
  }
  let slug = row.booking_slug;
  if (!isValidBookingSlug(slug)) {
    slug = envBookingSlug();
    repaired = true;
  }

  let duration = row.booking_duration_minutes;
  if (
    typeof duration !== 'number' ||
    !Number.isInteger(duration) ||
    duration < MIN_BOOKING_DURATION_MINUTES ||
    duration > MAX_BOOKING_DURATION_MINUTES
  ) {
    duration = DEFAULT_BOOKING_DURATION_MINUTES;
    repaired = true;
  }

  let title = row.booking_title;
  if (title !== null) {
    const trimmed = typeof title === 'string' ? title.trim() : '';
    title = trimmed.length > 0 && trimmed.length <= MAX_BOOKING_TITLE ? trimmed : null;
    if (title !== row.booking_title) repaired = true;
  }
  let location = row.booking_location;
  if (location !== null) {
    const trimmed = typeof location === 'string' ? location.trim() : '';
    location = trimmed.length > 0 && trimmed.length <= MAX_BOOKING_LOCATION ? trimmed : null;
    if (location !== row.booking_location) repaired = true;
  }
  let description = row.booking_description;
  if (description !== null) {
    const trimmed = typeof description === 'string' ? description.trim() : '';
    description = trimmed.length > 0 && trimmed.length <= MAX_BOOKING_DESCRIPTION ? trimmed : null;
    if (description !== row.booking_description) repaired = true;
  }

  // Per-day ranges are authoritative; fall back to the canonical columns for a
  // row written before per-day hours existed.
  let dayHours = readDayHoursJson(row.booking_day_hours);
  if (!dayHours) {
    if (row.booking_day_hours) repaired = true;
    let dayStart = normalizeClock(row.booking_day_start);
    let dayEnd = normalizeClock(row.booking_day_end, {allow24: true});
    const startMin = dayStart === null ? null : clockMinutes(dayStart);
    const endMin = dayEnd === null ? null : clockMinutes(dayEnd);
    if (startMin === null || endMin === null || startMin >= endMin) {
      dayStart = '09:00';
      dayEnd = '17:00';
      repaired = true;
    }
    let weekdays = parseWeekdayList(row.booking_weekdays);
    if (!weekdays || weekdays.length === 0) {
      weekdays = [...DEFAULT_BOOKING_WEEKDAYS];
      repaired = true;
    }
    dayHours = uniformDayHours(weekdays, dayStart as string, dayEnd as string);
  }
  const derived = deriveSchedule(dayHours) ?? deriveSchedule(defaultDayHours())!;
  const weekdaysCsv = derived.weekdays.join(',');
  if (
    row.booking_day_start !== derived.dayStart ||
    row.booking_day_end !== derived.dayEnd ||
    row.booking_weekdays !== weekdaysCsv ||
    row.booking_day_hours !== JSON.stringify(dayHours)
  ) {
    repaired = true;
  }

  return {
    repaired,
    row: {
      account_id: row.account_id,
      booking_timezone: timezone,
      booking_slug: slug,
      booking_title: title,
      booking_description: description,
      booking_location: location,
      booking_duration_minutes: duration,
      booking_day_start: derived.dayStart,
      booking_day_end: derived.dayEnd,
      booking_weekdays: weekdaysCsv,
      booking_day_hours: JSON.stringify(dayHours),
      updated_at: row.updated_at,
    },
  };
}

function readRow(accountId: string): SettingsRow | undefined {
  return db
    .prepare(
      `SELECT account_id, booking_timezone, booking_slug, booking_title, booking_description,
              booking_location, booking_duration_minutes, booking_day_start, booking_day_end,
              booking_weekdays, booking_day_hours, updated_at
         FROM calendar_settings WHERE account_id = ?`,
    )
    .get(accountId) as unknown as SettingsRow | undefined;
}

function writeRow(row: SettingsRow): void {
  db.prepare(
    `UPDATE calendar_settings
        SET booking_timezone = ?, booking_slug = ?, booking_title = ?, booking_description = ?,
            booking_location = ?, booking_duration_minutes = ?, booking_day_start = ?,
            booking_day_end = ?, booking_weekdays = ?, booking_day_hours = ?, updated_at = ?
      WHERE account_id = ?`,
  ).run(
    row.booking_timezone,
    row.booking_slug,
    row.booking_title,
    row.booking_description,
    row.booking_location,
    row.booking_duration_minutes,
    row.booking_day_start,
    row.booking_day_end,
    row.booking_weekdays,
    row.booking_day_hours,
    row.updated_at,
    row.account_id,
  );
}

/**
 * The account's settings, creating the row with install defaults on first use
 * and repairing any blank/invalid stored value in place.
 */
export function getCalendarSettings(accountId: string): CalendarSettings {
  const existing = readRow(accountId);
  if (existing) {
    const sanitized = sanitizeRow(existing);
    if (sanitized.repaired) {
      writeRow(sanitized.row);
      return toSettings(sanitized.row);
    }
    return toSettings(existing);
  }

  const created = defaultSettingsRow(accountId);
  db.prepare(
    `INSERT INTO calendar_settings
       (account_id, booking_timezone, booking_slug, booking_title, booking_description,
        booking_location, booking_duration_minutes, booking_day_start, booking_day_end,
        booking_weekdays, booking_day_hours, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO NOTHING`,
  ).run(
    created.account_id,
    created.booking_timezone,
    created.booking_slug,
    created.booking_title,
    created.booking_description,
    created.booking_location,
    created.booking_duration_minutes,
    created.booking_day_start,
    created.booking_day_end,
    created.booking_weekdays,
    created.booking_day_hours,
    created.updated_at,
  );
  // A concurrent request may have inserted first; re-read so both see one row.
  const row = readRow(accountId);
  if (row) {
    const sanitized = sanitizeRow(row);
    if (sanitized.repaired) {
      writeRow(sanitized.row);
      return toSettings(sanitized.row);
    }
    return toSettings(row);
  }
  return toSettings(created);
}

/** The public booking timezone an account advertises unless a link pins `?tz=`. */
export function resolveBookingTimezone(accountId: string): string {
  return getCalendarSettings(accountId).bookingTimezone;
}

/** The public booking slug an account answers on. */
export function resolveBookingSlug(accountId: string): string {
  return getCalendarSettings(accountId).bookingSlug;
}

export interface CalendarSettingsPatch {
  bookingTimezone?: string;
  bookingSlug?: string;
  /** `null` resets the title to the built-in default. */
  bookingTitle?: string | null;
  /** `null` resets the description to empty. */
  bookingDescription?: string | null;
  /** `null` resets the location to the built-in default. */
  bookingLocation?: string | null;
  bookingDurationMinutes?: number;
  bookingWeekdays?: number[];
  bookingDayStart?: string;
  bookingDayEnd?: string;
  /** Full 7-entry Monday-first schedule (authoritative when provided). */
  bookingDayHours?: BookingDayHours;
}

type ScheduleFields = Pick<
  CalendarSettings,
  'bookingWeekdays' | 'bookingDayStart' | 'bookingDayEnd' | 'bookingDayHours'
>;

/**
 * Resolves the next per-weekday schedule for a partial patch without writing.
 *
 * - `bookingWeekdays` / `bookingDayStart` / `bookingDayEnd` apply a uniform
 *   schedule: the listed weekdays (default: the currently enabled ones) take the
 *   provided start/end, or each day's existing hours for whichever bound was
 *   not provided; newly enabled days inherit the overall envelope.
 * - `bookingDayHours` (when provided) then replaces the whole per-day schedule
 *   (the visual picker sends it; a full round-trip of both shapes is safe
 *   because per-day hours are authoritative).
 *
 * Returns a clear validation message when any day would end at/before its start
 * or when no day would remain open.
 */
export function resolveSchedule(
  current: ScheduleFields,
  patch: Pick<CalendarSettingsPatch, 'bookingWeekdays' | 'bookingDayStart' | 'bookingDayEnd' | 'bookingDayHours'>,
): {ok: true; dayHours: BookingDayHours} | {ok: false; message: string} {
  let dayHours: BookingDayHours = current.bookingDayHours.map(range => (range ? {...range} : null));

  const canonicalTouched =
    patch.bookingWeekdays !== undefined ||
    patch.bookingDayStart !== undefined ||
    patch.bookingDayEnd !== undefined;

  if (canonicalTouched) {
    const targetDays = patch.bookingWeekdays ?? current.bookingWeekdays;
    if (targetDays.length === 0) {
      return {ok: false, message: 'bookingWeekdays must contain at least one weekday (0=Mon … 6=Sun).'};
    }
    const fallbackStart = patch.bookingDayStart ?? current.bookingDayStart;
    const fallbackEnd = patch.bookingDayEnd ?? current.bookingDayEnd;
    const next: BookingDayHours = [null, null, null, null, null, null, null];
    for (const day of targetDays) {
      const existing = dayHours[day];
      next[day] = {
        start: patch.bookingDayStart ?? existing?.start ?? fallbackStart,
        end: patch.bookingDayEnd ?? existing?.end ?? fallbackEnd,
      };
    }
    dayHours = next;
  }

  if (patch.bookingDayHours !== undefined) {
    dayHours = patch.bookingDayHours.map(range => (range ? {...range} : null));
  }

  for (let day = 0; day < 7; day += 1) {
    const range = dayHours[day];
    if (!range) continue;
    const start = clockMinutes(range.start);
    const end = clockMinutes(range.end);
    if (start === null || end === null || start >= end) {
      return {ok: false, message: 'Each open day must start before it ends (HH:MM).'};
    }
  }
  if (!dayHours.some(Boolean)) {
    return {ok: false, message: 'At least one weekday must have available hours.'};
  }
  return {ok: true, dayHours};
}

/**
 * Validates + writes a partial update. Assumes scalar fields were already
 * parsed and validated by the route and that `bookingDayHours` (when present)
 * came from `resolveSchedule`.
 */
export function updateCalendarSettings(
  accountId: string,
  patch: CalendarSettingsPatch,
): CalendarSettings {
  // Ensure the row exists and is repaired before reading the raw columns.
  getCalendarSettings(accountId);
  const raw = readRow(accountId);
  if (!raw) throw new Error('calendar_settings row missing after ensure');

  const duration = patch.bookingDurationMinutes ?? raw.booking_duration_minutes ?? DEFAULT_BOOKING_DURATION_MINUTES;
  const dayHours =
    patch.bookingDayHours ?? readDayHoursJson(raw.booking_day_hours) ?? defaultDayHours();
  const derived = deriveSchedule(dayHours) ?? deriveSchedule(defaultDayHours())!;

  const next: SettingsRow = {
    account_id: accountId,
    booking_timezone: patch.bookingTimezone ?? raw.booking_timezone,
    booking_slug: patch.bookingSlug ?? raw.booking_slug,
    booking_title: patch.bookingTitle === undefined ? raw.booking_title : patch.bookingTitle,
    booking_description:
      patch.bookingDescription === undefined ? raw.booking_description : patch.bookingDescription,
    booking_location:
      patch.bookingLocation === undefined ? raw.booking_location : patch.bookingLocation,
    booking_duration_minutes: duration,
    booking_day_start: derived.dayStart,
    booking_day_end: derived.dayEnd,
    booking_weekdays: derived.weekdays.join(','),
    booking_day_hours: JSON.stringify(dayHours),
    updated_at: Date.now(),
  };
  writeRow(next);
  return toSettings(next);
}

/** JSON shape of the settings endpoint. */
export function toApiSettings(settings: CalendarSettings): {
  accountId: string;
  bookingTimezone: string;
  bookingSlug: string;
  bookingTitle: string;
  bookingDescription: string;
  bookingLocation: string;
  bookingDurationMinutes: number;
  bookingDayStart: string;
  bookingDayEnd: string;
  bookingWeekdays: number[];
  bookingDayHours: BookingDayHours;
  availability: BookingAvailability;
  updatedAt: string;
} {
  return {
    accountId: settings.accountId,
    bookingTimezone: settings.bookingTimezone,
    bookingSlug: settings.bookingSlug,
    bookingTitle: settings.bookingTitle,
    bookingDescription: settings.bookingDescription,
    bookingLocation: settings.bookingLocation,
    bookingDurationMinutes: settings.bookingDurationMinutes,
    bookingDayStart: settings.bookingDayStart,
    bookingDayEnd: settings.bookingDayEnd,
    bookingWeekdays: settings.bookingWeekdays,
    bookingDayHours: settings.bookingDayHours,
    availability: toAvailability(
      settings.bookingDayHours,
      settings.bookingDurationMinutes,
      settings.bookingTimezone,
    ),
    updatedAt: new Date(settings.updatedAt).toISOString(),
  };
}
