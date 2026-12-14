/**
 * Timezone helpers for calendar + booking.
 *
 * The app has one calendar timezone (Europe/Bucharest). Every stored instant is
 * UTC epoch milliseconds; these helpers convert between UTC and the wall-clock
 * time of a chosen IANA zone using Intl only. That keeps the module free of
 * Node-only imports so the two client screens can share the exact same rules
 * (slot grid, "today" highlight, datetime-local values).
 */

/** The timezone all events and booking slots are expressed in. */
export const APP_TIMEZONE = 'Europe/Bucharest';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Calendar date + wall-clock time in some IANA zone. Month is 1-based. */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** True when Intl accepts the zone id (e.g. 'Europe/Bucharest'). */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    partsFormatter(timeZone).format(0);
    return true;
  } catch {
    return false;
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Whole-second truncation, so epoch milliseconds never leak into an offset. */
function wholeSeconds(ms: number): number {
  return ms - (((ms % 1000) + 1000) % 1000);
}

/** Wall-clock parts of an instant in `timeZone`. */
export function zonedParts(ms: number, timeZone = APP_TIMEZONE): ZonedParts {
  const values = new Map<string, string>();
  for (const part of partsFormatter(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') values.set(part.type, part.value);
  }
  return {
    year: Number(values.get('year')),
    month: Number(values.get('month')),
    day: Number(values.get('day')),
    hour: Number(values.get('hour')),
    minute: Number(values.get('minute')),
    second: Number(values.get('second')),
  };
}

/** Offset of `timeZone` at `ms`, in milliseconds east of UTC. */
export function zoneOffsetMs(ms: number, timeZone = APP_TIMEZONE): number {
  const whole = wholeSeconds(ms);
  const parts = zonedParts(whole, timeZone);
  return (
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    ) - whole
  );
}

/**
 * The UTC instant of a wall-clock time in `timeZone`.
 *
 * Two passes: the first guess can land on the other side of a DST change, the
 * second corrects it. Times skipped by a spring-forward transition resolve to
 * the next valid instant, which is harmless here (the slot grid never uses them).
 */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone = APP_TIMEZONE,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const first = wall - zoneOffsetMs(wall, timeZone);
  return wall - zoneOffsetMs(first, timeZone);
}

/** `YYYY-MM-DD` of an instant in `timeZone`. */
export function dateKey(ms: number, timeZone = APP_TIMEZONE): string {
  const parts = zonedParts(ms, timeZone);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

/** A parsed `YYYY-MM-DD` key, or null when malformed/not a real date. */
export function parseDateKey(key: string): {year: number; month: number; day: number} | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return {year, month, day};
}

/** Calendar arithmetic on a date key (DST-safe: pure UTC date math). */
export function addDays(key: string, days: number): string {
  const parts = parseDateKey(key);
  if (!parts) throw new Error(`invalid date key: ${key}`);
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day) + days * DAY_MS);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/** First instant of a date in `timeZone`. */
export function startOfDay(key: string, timeZone = APP_TIMEZONE): number {
  const parts = parseDateKey(key);
  if (!parts) throw new Error(`invalid date key: ${key}`);
  return zonedTimeToUtc(parts.year, parts.month, parts.day, 0, 0, timeZone);
}

/** First instant of the following day — the exclusive end of `key`. */
export function startOfNextDay(key: string, timeZone = APP_TIMEZONE): number {
  return startOfDay(addDays(key, 1), timeZone);
}

/** Today in `timeZone` (option: an instant to anchor on, for tests). */
export function todayKey(timeZone = APP_TIMEZONE, now = Date.now()): string {
  return dateKey(now, timeZone);
}

/** Monday-first weekday index: Mon=0 … Sun=6. */
export function mondayIndex(key: string): number {
  const parts = parseDateKey(key);
  if (!parts) throw new Error(`invalid date key: ${key}`);
  return (new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay() + 6) % 7;
}

/** `HH:MM` wall-clock time of an instant in `timeZone`. */
export function formatTime(ms: number, timeZone = APP_TIMEZONE): string {
  const parts = zonedParts(ms, timeZone);
  return `${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/** `YYYY-MM-DDTHH:MM` — the value format of `<input type="datetime-local">`. */
export function wallTimeValue(ms: number, timeZone = APP_TIMEZONE): string {
  const parts = zonedParts(ms, timeZone);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * Parses a `datetime-local` value as wall-clock time in `timeZone`.
 * Returns null when the string is not `YYYY-MM-DDTHH:MM`.
 */
export function wallTimeToUtc(value: string, timeZone = APP_TIMEZONE): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const check = parseDateKey(`${match[1]}-${match[2]}-${match[3]}`);
  if (!check || hour > 23 || minute > 59) return null;
  return zonedTimeToUtc(year, month, day, hour, minute, timeZone);
}

/** Minutes between two instants, rounded (calendar/booking durations). */
export function durationMinutes(startsAt: number, endsAt: number): number {
  return Math.max(0, Math.round((endsAt - startsAt) / MINUTE_MS));
}
