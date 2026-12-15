/**
 * Booking availability rules, shared by the server (settings validation, slot
 * generation, booking POST) and the client (the visual availability picker and
 * the public booking page).
 *
 * Deliberately **pure**: no node:sqlite / db import, so both sides of the app use
 * the exact same clock parsing, weekday ordering, slot stepping and summary
 * wording. `settings.ts` persists these values in `calendar_settings`;
 * `booking.ts` turns them into UTC slot instants in the effective timezone.
 *
 * Model: availability is a per-weekday list of at most one continuous range,
 * `BookingDayHours` = 7 entries (Monday-first, matching the month grid and
 * `time.ts`'s mondayIndex): `{start: 'HH:MM', end: 'HH:MM'}` for an open day or
 * `null` for a closed day. A range may end at `24:00` (end of day). Slots step
 * from the day's start by the configured `durationMinutes`; a slot is only
 * generated when it ends at or before the day's end, so the last slot may start
 * before `dayEnd - duration` (e.g. 09:00–17:00 with 45-minute slots ends at
 * 15:45, which ends exactly at 16:30; 16:30 would end at 17:15 and is skipped).
 *
 * The canonical `dayStart` / `dayEnd` / `weekdays` fields are the overall
 * envelope + enabled days derived from the per-day ranges; they are kept for
 * simple clients/settings and describe the common default (Mon–Fri 09:00–17:00,
 * 30-minute slots). A day painted on the visual grid is the continuous span from
 * its first to its last painted 30-minute cell.
 */

/** Short weekday labels, Monday-first (matches the calendar grid). */
export const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
/** Long weekday labels, Monday-first. */
export const WEEKDAY_LONG = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

/** One open day: wall-clock range in the booking timezone, inclusive start, exclusive end. */
export interface BookingDayRange {
  /** `HH:MM` (00:00–23:59). */
  start: string;
  /** `HH:MM` (00:01–24:00). */
  end: string;
}

/** Per-weekday availability, Monday-first; `null` = closed that weekday. */
export type BookingDayHours = Array<BookingDayRange | null>;

/** The booking availability shape exposed by the settings + public booking APIs. */
export interface BookingAvailability {
  durationMinutes: number;
  /** Overall earliest start among enabled days (`HH:MM`). */
  dayStart: string;
  /** Overall latest end among enabled days (`HH:MM`, may be `24:00`). */
  dayEnd: string;
  /** Enabled weekdays, Monday-first indices (0=Mon … 6=Sun), ascending. */
  weekdays: number[];
  /** Authoritative per-weekday ranges, 7 entries Monday-first. */
  dayHours: BookingDayHours;
  /** IANA zone the ranges are expressed in. */
  timezone: string;
}

/** Defaults that preserve the original 30-minute Mon–Fri 09:00–17:00 grid. */
export const DEFAULT_BOOKING_TITLE = 'Book a call';
export const DEFAULT_BOOKING_LOCATION = 'Google Meet';
export const DEFAULT_BOOKING_DESCRIPTION = '';
export const DEFAULT_BOOKING_DURATION_MINUTES = 30;
export const DEFAULT_BOOKING_DAY_START = '09:00';
export const DEFAULT_BOOKING_DAY_END = '17:00';
export const DEFAULT_BOOKING_WEEKDAYS: readonly number[] = [0, 1, 2, 3, 4];
export const MIN_BOOKING_DURATION_MINUTES = 10;
export const MAX_BOOKING_DURATION_MINUTES = 180;
export const MAX_BOOKING_TITLE = 120;
export const MAX_BOOKING_LOCATION = 120;
export const MAX_BOOKING_DESCRIPTION = 2000;

/** The 30-minute visual picker grid: local wall-clock cells per day (00:00–24:00). */
export const SLOT_CELL_MINUTES = 30;
/** Number of 30-minute cells in a full day. */
export const CELLS_PER_DAY = (24 * 60) / SLOT_CELL_MINUTES;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Normalizes a wall-clock `HH:MM` string: 1–2 digit hour, two-digit minute,
 * trimmed. `24:00` is accepted only when `allow24` (an end-of-day bound), and
 * so is the convenience `24:00`/`24` only as `24:00`. Returns `null` when the
 * value is not a valid clock time.
 */
export function normalizeClock(value: unknown, options: {allow24?: boolean} = {}): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (minute > 59) return null;
  if (hour === 24 && minute === 0) return options.allow24 ? '24:00' : null;
  if (hour > 23) return null;
  return `${pad2(hour)}:${pad2(minute)}`;
}

/** Minutes since local midnight of a normalized clock string (`24:00` → 1440). */
export function clockMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (minute > 59 || hour > 24 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}

/** `HH:MM` label of a minute offset from midnight (`1440` → `24:00`). */
export function formatClockMinutes(minutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(minutes)));
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

/** Maps a weekday token (`0`…`6`, `MO`/`Mon`/`Monday`, case-insensitive) to 0=Mon…6=Sun. */
function weekdayToken(token: unknown): number | null {
  if (typeof token === 'number') {
    return Number.isInteger(token) && token >= 0 && token <= 6 ? token : null;
  }
  if (typeof token !== 'string') return null;
  const text = token.trim().toLowerCase();
  if (/^[0-6]$/.test(text)) return Number(text);
  const codes: Record<string, number> = {
    mo: 0,
    mon: 0,
    monday: 0,
    tu: 1,
    tue: 1,
    tues: 1,
    tuesday: 1,
    we: 2,
    wed: 2,
    wednesday: 2,
    th: 3,
    thu: 3,
    thur: 3,
    thurs: 3,
    thursday: 3,
    fr: 4,
    fri: 4,
    friday: 4,
    sa: 5,
    sat: 5,
    saturday: 5,
    su: 6,
    sun: 6,
    sunday: 6,
  };
  return codes[text] ?? null;
}

/**
 * Parses a weekday selection: an array of 0..6 / day codes, a comma-separated
 * string, or a JSON array string. Returns sorted, deduped Monday-first indices
 * ([] when empty); `null` when any token is invalid.
 */
export function parseWeekdayList(value: unknown): number[] | null {
  let tokens: unknown[];
  if (Array.isArray(value)) {
    tokens = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return [];
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        tokens = parsed;
      } else {
        return null;
      }
    } catch {
      tokens = text.split(/[,;\s]+/);
    }
  } else {
    return null;
  }
  const days = new Set<number>();
  for (const token of tokens) {
    if (typeof token === 'string' && token.trim().length === 0) continue;
    const day = weekdayToken(token);
    if (day === null) return null;
    days.add(day);
  }
  return [...days].sort((a, b) => a - b);
}

/** Parses one range object `{start, end}`; `null` = closed; `undefined` = invalid. */
function parseRange(value: unknown): BookingDayRange | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const start = normalizeClock(record.start);
  const end = normalizeClock(record.end, {allow24: true});
  if (start === null || end === null) return undefined;
  const startMin = clockMinutes(start);
  const endMin = clockMinutes(end);
  if (startMin === null || endMin === null || startMin >= endMin) return undefined;
  return {start, end};
}

/**
 * Parses a per-weekday hours payload into the canonical 7-entry Monday-first
 * array. Accepted shapes:
 *
 *   - an array of 7 positional entries (`null` or `{start, end}`),
 *   - an array of `{weekday, start, end}` entries (`weekday` 0..6 or day code),
 *   - an object keyed by weekday (`"0"`..`"6"` or `"mon"`..`"sun"`/`"MO"`..`"SU"`).
 *
 * A missing day is closed. Returns `null` when the shape or any range is
 * invalid (start must be before end; `24:00` only as an end).
 */
export function parseDayHoursInput(value: unknown): BookingDayHours | null {
  const empty = (): BookingDayHours => [null, null, null, null, null, null, null];
  const hours = empty();
  if (Array.isArray(value)) {
    const looksPositional =
      value.length === 7 &&
      value.every(
        entry =>
          entry === null ||
          (typeof entry === 'object' &&
            (entry as Record<string, unknown>).weekday === undefined),
      );
    if (looksPositional) {
      for (let day = 0; day < 7; day += 1) {
        const range = parseRange(value[day]);
        if (range === undefined) return null;
        hours[day] = range;
      }
      return hours;
    }
    for (const entry of value) {
      if (entry === null || entry === undefined) continue;
      if (typeof entry !== 'object' || Array.isArray(entry)) return null;
      const record = entry as Record<string, unknown>;
      const day = weekdayToken(record.weekday);
      if (day === null) return null;
      const range = parseRange(record);
      if (range === undefined) return null;
      hours[day] = range;
    }
    return hours;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      const day = weekdayToken(key);
      if (day === null) return null;
      const range = parseRange(entry);
      if (range === undefined) return null;
      hours[day] = range;
    }
    return hours;
  }
  return null;
}

/** Uniform availability: the same range on every listed weekday, closed elsewhere. */
export function uniformDayHours(
  weekdays: readonly number[],
  start: string,
  end: string,
): BookingDayHours {
  const hours: BookingDayHours = [null, null, null, null, null, null, null];
  for (const day of weekdays) {
    if (Number.isInteger(day) && day >= 0 && day <= 6) hours[day] = {start, end};
  }
  return hours;
}

/**
 * Envelope + enabled days derived from the per-day ranges: earliest start,
 * latest end and sorted enabled weekday indices. `null` when no day is open.
 */
export function deriveSchedule(
  dayHours: BookingDayHours,
): {dayStart: string; dayEnd: string; weekdays: number[]} | null {
  const weekdays: number[] = [];
  let startMin = Number.POSITIVE_INFINITY;
  let endMin = Number.NEGATIVE_INFINITY;
  for (let day = 0; day < 7; day += 1) {
    const range = dayHours[day];
    if (!range) continue;
    const start = clockMinutes(range.start);
    const end = clockMinutes(range.end);
    if (start === null || end === null || start >= end) continue;
    weekdays.push(day);
    if (start < startMin) startMin = start;
    if (end > endMin) endMin = end;
  }
  if (weekdays.length === 0) return null;
  return {
    dayStart: formatClockMinutes(startMin),
    dayEnd: formatClockMinutes(endMin),
    weekdays,
  };
}

/** Slot start offsets (minutes after local midnight) for one day. */
export function slotStartMinutes(
  dayStartMinutes: number,
  dayEndMinutes: number,
  durationMinutes: number,
): number[] {
  const starts: number[] = [];
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return starts;
  if (dayEndMinutes <= dayStartMinutes) return starts;
  for (let minute = dayStartMinutes; minute + durationMinutes <= dayEndMinutes; minute += durationMinutes) {
    starts.push(minute);
  }
  return starts;
}

/** Local `HH:MM` labels of the slots a day's painted range yields. */
export function daySlotLabels(
  range: BookingDayRange | null | undefined,
  durationMinutes: number,
): string[] {
  if (!range) return [];
  const start = clockMinutes(range.start);
  const end = clockMinutes(range.end);
  if (start === null || end === null) return [];
  return slotStartMinutes(start, end, durationMinutes).map(formatClockMinutes);
}

/** `Mon–Fri` / `Mon, Wed, Fri` style label for a list of weekday indices. */
export function weekdaysLabel(weekdays: readonly number[]): string {
  const sorted = [...new Set(weekdays)].sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const short = (day: number): string => WEEKDAY_SHORT[day] ?? '';
  const runs: string[] = [];
  let runStart = sorted[0] ?? 0;
  let previous = runStart;
  const flush = () => {
    if (runStart === previous) runs.push(short(runStart));
    else if (previous === runStart + 1) runs.push(`${short(runStart)}, ${short(previous)}`);
    else runs.push(`${short(runStart)}–${short(previous)}`);
  };
  for (const day of sorted.slice(1)) {
    if (day === previous + 1) {
      previous = day;
      continue;
    }
    flush();
    runStart = day;
    previous = day;
  }
  flush();
  return runs.join(', ');
}

/**
 * Compact human schedule: groups days that share the same hours, e.g.
 * `Mon–Fri 09:00–17:00`, or `Mon–Thu 09:00–17:00 · Fri 09:00–13:00`.
 */
export function describeHours(dayHours: BookingDayHours): string {
  const groups = new Map<string, number[]>();
  for (let day = 0; day < 7; day += 1) {
    const range = dayHours[day];
    if (!range) continue;
    const key = `${range.start}-${range.end}`;
    const list = groups.get(key);
    if (list) list.push(day);
    else groups.set(key, [day]);
  }
  if (groups.size === 0) return 'No availability';
  const parts: string[] = [];
  for (const [key, days] of groups) {
    const [start, end] = key.split('-');
    parts.push(`${weekdaysLabel(days)} ${start}–${end}`);
  }
  return parts.join(' · ');
}

/** Full summary: `Mon–Fri 09:00–17:00 · 30 min slots`. */
export function describeAvailability(dayHours: BookingDayHours, durationMinutes: number): string {
  return `${describeHours(dayHours)} · ${durationMinutes} min slots`;
}

/**
 * Builds the `BookingAvailability` API shape from persisted settings values.
 * `timezone` is the effective zone for the response (owner setting or a link's
 * pinned `?tz=`).
 */
export function toAvailability(
  dayHours: BookingDayHours,
  durationMinutes: number,
  timezone: string,
): BookingAvailability {
  const derived = deriveSchedule(dayHours) ?? {
    dayStart: DEFAULT_BOOKING_DAY_START,
    dayEnd: DEFAULT_BOOKING_DAY_END,
    weekdays: [...DEFAULT_BOOKING_WEEKDAYS],
  };
  return {
    durationMinutes,
    dayStart: derived.dayStart,
    dayEnd: derived.dayEnd,
    weekdays: derived.weekdays,
    dayHours: dayHours.map(range => (range ? {...range} : null)),
    timezone,
  };
}

/** Default Mon–Fri 09:00–17:00 schedule (fresh installs / repair fallback). */
export function defaultDayHours(): BookingDayHours {
  return uniformDayHours(
    DEFAULT_BOOKING_WEEKDAYS,
    DEFAULT_BOOKING_DAY_START,
    DEFAULT_BOOKING_DAY_END,
  );
}

/** Monday-first weekday index of a `YYYY-MM-DD` key (0=Mon … 6=Sun). */
export function weekdayOfKey(key: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return (date.getUTCDay() + 6) % 7;
}

/** True when the key falls on an open weekday and has at least one slot. */
export function isDayOpen(dayHours: BookingDayHours, key: string, durationMinutes: number): boolean {
  const weekday = weekdayOfKey(key);
  if (weekday === null) return false;
  return daySlotLabels(dayHours[weekday] ?? null, durationMinutes).length > 0;
}
