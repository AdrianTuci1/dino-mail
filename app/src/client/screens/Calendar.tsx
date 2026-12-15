import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  Rss,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {Modal} from '../Modal';
import {
  APP_TIMEZONE,
  addDays,
  dateKey,
  durationMinutes,
  formatTime,
  mondayIndex,
  parseDateKey,
  startOfDay,
  startOfNextDay,
  todayKey,
  wallTimeToUtc,
  wallTimeValue,
  zonedParts,
  zonedTimeToUtc,
} from '../../server/calendar/time';
import {
  CELLS_PER_DAY,
  DEFAULT_BOOKING_DURATION_MINUTES,
  DEFAULT_BOOKING_LOCATION,
  DEFAULT_BOOKING_TITLE,
  MAX_BOOKING_DURATION_MINUTES,
  MIN_BOOKING_DURATION_MINUTES,
  SLOT_CELL_MINUTES,
  WEEKDAY_LONG,
  WEEKDAY_SHORT,
  clockMinutes,
  daySlotLabels,
  defaultDayHours,
  deriveSchedule,
  describeAvailability,
  describeHours,
  formatClockMinutes,
  toAvailability,
  type BookingAvailability,
  type BookingDayHours,
} from '../../server/calendar/availability';
import '../calendar-extra.css';

/**
 * Calendar screen: Month · Week · Day views.
 *
 * One fetched occurrence list backs all three views (the API expands recurrence,
 * so EXDATE/RDATE and RECURRENCE-ID overrides are already applied): the month
 * grid shows the lined month cells, the week view a Monday-first timed grid with
 * an all-day row, and the day view the same grid for one day.
 *
 * - The segmented Month · Week · Day switcher keeps a focused day (`focusKey`):
 *   month cursor -> the week/day containing that date (today by default);
 *   Prev/Next/Today adapt to the active view. Event tiles open the occurrence
 *   editor; clicking an empty slot in week/day opens "New event" prefilled with
 *   that day and time (1-hour default, snapped to 30 minutes).
 * - Delete vs cancel: the editor's delete action opens a confirmation dialog
 *   (delete vs cancel is explicit). A recurring occurrence can be cancelled
 *   alone ("Cancel this occurrence", series continues) or the whole series can
 *   be deleted ("Delete entire series"); the dialog can notify attendees
 *   (cancellation email) or delete silently.
 * - Content templates: reusable title/description/location/invitation note/
 *   duration presets, selectable in the new-event and occurrence editors, saved
 *   from either editor ("Save as template") and managed in the side panel + a
 *   centered editor modal.
 * - Booking page: title/location/description are editable in the side panel;
 *   "Booking availability" (calendar header and "Edit availability" in the side
 *   panel) opens the visual week-grid picker (paint hours, preset buttons,
 *   duration chips, slot preview) that PATCHes `/api/calendar/settings`.
 *
 * Invitations: the create form's "Invitați" field and the single-event editor
 * send `attendees`; the server emails iTIP invitations (REQUEST on create/edit,
 * CANCEL on delete or removed invitees) and reports `invites: {sent, failed}`,
 * shown as a notice. Series occurrence overrides do not email invitees.
 */

type View = 'month' | 'week' | 'day';

interface ApiEvent {
  /** Series master id (PATCH/DELETE target). */
  id: string;
  /** Stable per-occurrence UID: unique even when one series repeats. */
  uid: string;
  title: string;
  description: string | null;
  /** Optional note included in invitation/cancellation email bodies. */
  emailNote?: string | null;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  timezone: string;
  location: string | null;
  createdAt: string;
  /** Invitee emails (lower-case, deduped); empty for a plain event. */
  attendees?: string[];
  /** iTIP SEQUENCE published with invitations. */
  sequence?: number;
  /** `FREQ=…;COUNT=…` for a series master, null for a single event. */
  rrule: string | null;
  /** True when the API expanded this item from an RRULE. */
  recurring: boolean;
  /**
   * Generated (pre-override) occurrence start: the stable identity used by
   * `/events/:id/occurrences/:occurrenceStart`. It does not change when the
   * occurrence is retimed.
   */
  occurrenceStart?: string;
  /** True when this occurrence carries a RECURRENCE-ID override. */
  modified?: boolean;
}

interface ApiTemplate {
  id: string;
  name: string;
  title: string;
  description: string | null;
  location: string | null;
  emailNote: string | null;
  durationMinutes: number | null;
  createdAt: string;
  updatedAt: string;
}

interface ApiSettings {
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
  availability?: BookingAvailability;
  updatedAt: string;
}

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DOW_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
const VIEW_OPTIONS: ReadonlyArray<{value: View; label: string}> = [
  {value: 'month', label: 'Month'},
  {value: 'week', label: 'Week'},
  {value: 'day', label: 'Day'},
];

/** Pixels per hour in the week/day grid; referenced by inline positioning too. */
const HOUR_PX = 48;
/** Week/day empty-slot clicks snap to this many minutes and default to 1 hour. */
const SNAP_MINUTES = 30;
const DEFAULT_GRID_EVENT_MINUTES = 60;

type Recurrence = 'none' | 'daily' | 'weekly' | 'monthly';
type EndMode = 'count' | 'until';

/**
 * Open occurrence editor state. Series occurrences are saved through the
 * RECURRENCE-ID override endpoint; a single (non-recurring) event is PATCHed.
 */
interface OccurrenceEditor {
  event: ApiEvent;
  title: string;
  description: string;
  location: string;
  emailNote: string;
  /** Comma-separated invitee emails; editable for single events only. */
  invitees: string;
  /** Content template currently selected ('' = Custom). */
  templateId: string;
  templateSaveOpen: boolean;
  templateSaveName: string;
  templateSaveBusy: boolean;
  templateSaveNote: string | null;
  /** `datetime-local` values in the event timezone (timed events). */
  startValue: string;
  endValue: string;
  /** Date-only values (all-day events); the end date is inclusive in the UI. */
  startDate: string;
  endDate: string;
  error: string | null;
  saving: boolean;
}

/** Delete confirmation dialog state (single event or whole series). */
interface DeleteDialogState {
  event: ApiEvent;
  /** True for a recurring occurrence ("Delete entire series"). */
  series: boolean;
  /** Whether to email attendees a cancellation (only relevant with invitees). */
  notify: boolean;
  busy: boolean;
  error: string | null;
}

/** Content template editor modal state ('id: null' = create). */
interface TemplateEditorState {
  id: string | null;
}

interface TemplateFormState {
  name: string;
  title: string;
  description: string;
  location: string;
  emailNote: string;
  durationMinutes: string;
}

/** `invites` field the server adds to create/patch/delete responses. */
interface InviteSummary {
  sent: number;
  failed: number;
}

type NoticeTone = 'ok' | 'warn';
interface Notice {
  text: string;
  tone: NoticeTone;
}

/** Practical address shape the server enforces (see calendar/routes.ts). */
const INVITEE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Server cap on unique invitees per event. */
const MAX_INVITEES = 25;

/**
 * Parses the comma/semicolon-separated "Invitați" field the same way the API
 * does: trimmed, lower-cased, deduped, validated. Returns an error message
 * instead of silently dropping a typo.
 */
function parseInvitees(value: string): {ok: true; emails: string[]} | {ok: false; error: string} {
  const tokens = value
    .split(/[,;\n]/)
    .map(token => token.trim())
    .filter(token => token.length > 0);
  const emails: string[] = [];
  for (const token of tokens) {
    const email = token.toLowerCase();
    if (email.length > 320 || !INVITEE_EMAIL.test(email)) {
      return {ok: false, error: `"${token}" is not a valid email address.`};
    }
    if (!emails.includes(email)) emails.push(email);
  }
  if (emails.length > MAX_INVITEES) {
    return {ok: false, error: `You can invite at most ${MAX_INVITEES} people.`};
  }
  return {ok: true, emails};
}

/** Invitees of an event, normalising older/partial API responses to `[]`. */
function eventInvitees(event: ApiEvent): string[] {
  return Array.isArray(event.attendees) ? event.attendees : [];
}

/** "2 invitees" / "1 invitee". */
function peopleLabel(count: number): string {
  return `${count} invitee${count === 1 ? '' : 's'}`;
}

/**
 * Builds the confirmation notice for a write: the plain outcome plus, when the
 * server reported invitations, what was emailed (or that it failed). A failed
 * invitation is a warning, never an error: the event itself was saved.
 */
function inviteNotice(
  base: string,
  invites: InviteSummary | undefined,
  kind: 'created' | 'updated' | 'deleted',
  attendeesCount: number,
  removedCount = 0,
): Notice {
  if (!invites || (invites.sent === 0 && invites.failed === 0)) {
    return {text: base, tone: 'ok'};
  }
  if (invites.failed > 0) {
    const what = kind === 'deleted' ? 'cancellation' : 'invitation';
    return {text: `${base} The ${what} email could not be sent.`, tone: 'warn'};
  }
  if (kind === 'created') {
    return {text: `${base} Invitation emailed to ${peopleLabel(attendeesCount)}.`, tone: 'ok'};
  }
  if (kind === 'deleted') {
    return {text: `${base} Cancellation emailed to ${peopleLabel(attendeesCount)}.`, tone: 'ok'};
  }
  if (removedCount > 0 && attendeesCount > 0) {
    return {
      text: `${base} Invitation update emailed to ${peopleLabel(attendeesCount)}; cancellation emailed to ${peopleLabel(removedCount)}.`,
      tone: 'ok',
    };
  }
  if (removedCount > 0) {
    return {text: `${base} Cancellation emailed to ${peopleLabel(removedCount)}.`, tone: 'ok'};
  }
  return {
    text: `${base} Invitation update emailed to ${peopleLabel(attendeesCount)}.`,
    tone: 'ok',
  };
}

/**
 * Success notice for a delete. Explicitly says whether a cancellation went out
 * and to how many invitees, so "deleted" never reads as "cancelled".
 */
function deleteOutcome(
  series: boolean,
  notify: boolean,
  invites: InviteSummary | undefined,
  attendeesCount: number,
): Notice {
  const subject = series ? 'Series' : 'Event';
  if (notify && attendeesCount > 0) {
    if (!invites) {
      return {text: `${subject} deleted — cancellation was not sent.`, tone: 'warn'};
    }
    if (invites.failed > 0) {
      return {text: `${subject} deleted — the cancellation email could not be sent.`, tone: 'warn'};
    }
    return {
      text: `${subject} deleted — cancellation sent to ${peopleLabel(attendeesCount)}`,
      tone: 'ok',
    };
  }
  return {text: `${subject} deleted`, tone: 'ok'};
}

/** Recurrence unit label for the interval row. */
const INTERVAL_UNIT: Record<Exclude<Recurrence, 'none'>, string> = {
  daily: 'day(s)',
  weekly: 'week(s)',
  monthly: 'month(s)',
};

/** The create form only offers the honest subset: frequency + a count. */
const RECURRENCE_OPTIONS: ReadonlyArray<{value: Recurrence; label: string}> = [
  {value: 'none', label: 'Does not repeat'},
  {value: 'daily', label: 'Daily'},
  {value: 'weekly', label: 'Weekly'},
  {value: 'monthly', label: 'Monthly'},
];

/**
 * A small curated zone list for the create form. Any IANA zone works through the
 * API; the select keeps the UI honest for the common cases without a dependency.
 */
const TIMEZONE_OPTIONS: readonly string[] = [
  'Europe/Bucharest',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Dubai',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'UTC',
];

/** Human label for the recurrence rule stored on the event. */
function recurrenceLabel(event: ApiEvent): string | null {
  if (!event.recurring || !event.rrule) return null;
  const freq = /FREQ=(DAILY|WEEKLY|MONTHLY)/.exec(event.rrule)?.[1];
  if (freq === 'DAILY') return 'Daily';
  if (freq === 'WEEKLY') return 'Weekly';
  if (freq === 'MONTHLY') return 'Monthly';
  return 'Repeats';
}

/** Short human summary of an RRULE (`Weekly · every 2 weeks · count 8`). */
function describeRrule(rrule: string | null): string | null {
  if (!rrule) return null;
  const freq = /FREQ=(DAILY|WEEKLY|MONTHLY)/.exec(rrule)?.[1];
  if (!freq) return null;
  const unit = freq === 'DAILY' ? 'day' : freq === 'WEEKLY' ? 'week' : 'month';
  const interval = Number(/INTERVAL=(\d+)/.exec(rrule)?.[1] ?? 1);
  const count = /COUNT=(\d+)/.exec(rrule)?.[1];
  const until = /UNTIL=(\d{8})/.exec(rrule)?.[1];
  const byDay = /BYDAY=([A-Z,]+)/.exec(rrule)?.[1];
  const parts = [unit.charAt(0).toUpperCase() + unit.slice(1)];
  if (interval > 1) parts.push(`every ${interval} ${unit}s`);
  if (byDay) parts.push(byDay.split(',').join(' '));
  if (count) parts.push(`${count} times`);
  if (until) parts.push(`until ${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`);
  return parts.join(' · ');
}

const FIELD: CSSProperties = {
  height: 32,
  width: '100%',
  border: '1px solid var(--line)',
  borderRadius: 8,
  padding: '0 9px',
  fontSize: 12.5,
  color: 'var(--ink)',
  background: 'var(--surface)',
  outline: 'none',
  boxSizing: 'border-box',
};

const LABEL: CSSProperties = {
  display: 'block',
  fontSize: 10,
  letterSpacing: '.1em',
  textTransform: 'uppercase',
  color: 'var(--ink3)',
  fontWeight: 700,
  margin: '12px 0 5px',
};

const PANEL: CSSProperties = {
  width: 400,
  maxWidth: '100%',
  maxHeight: '90vh',
  overflowY: 'auto',
  background: 'var(--surface)',
  borderRadius: 16,
  border: '1px solid var(--line)',
  boxShadow: 'var(--shadow-xl)',
  padding: 18,
  boxSizing: 'border-box',
};

const DANGER_BUTTON: CSSProperties = {
  color: 'var(--error)',
};

const DANGER_PRIMARY: CSSProperties = {
  background: 'var(--danger)',
  borderColor: 'var(--danger)',
  color: 'var(--on-danger)',
};

/** Toggle button in the weekly picker. */
function weekdayButtonStyle(on: boolean): CSSProperties {
  return {
    height: 28,
    minWidth: 34,
    borderRadius: 7,
    border: `1px solid ${on ? 'var(--accent)' : 'var(--line)'}`,
    background: on ? 'var(--accent)' : 'var(--surface)',
    color: on ? 'var(--on-accent)' : 'var(--ink2)',
    fontSize: 11,
    fontWeight: 650,
    cursor: 'pointer',
  };
}

function monthLabel(year: number, month: number): string {
  return new Intl.DateTimeFormat('en-US', {month: 'long', year: 'numeric', timeZone: 'UTC'}).format(
    new Date(Date.UTC(year, month - 1, 1)),
  );
}

function formatEventDate(ms: number, timeZone = APP_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(ms);
}

function longDate(key: string): string {
  const parts = parseDateKey(key);
  if (!parts) return key;
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
}

/** Mon–Sun week range label for the week view header, e.g. `8–14 Dec 2026`. */
function weekRangeLabel(startKey: string): string {
  const endKey = addDays(startKey, 6);
  const start = parseDateKey(startKey);
  const end = parseDateKey(endKey);
  if (!start || !end) return startKey;
  const shortMonth = (month: number): string =>
    new Intl.DateTimeFormat('en-US', {month: 'short', timeZone: 'UTC'}).format(
      new Date(Date.UTC(2020, month - 1, 1)),
    );
  if (start.year === end.year && start.month === end.month) {
    return `${start.day}–${end.day} ${shortMonth(start.month)} ${start.year}`;
  }
  if (start.year === end.year) {
    return `${start.day} ${shortMonth(start.month)} – ${end.day} ${shortMonth(end.month)} ${start.year}`;
  }
  return `${start.day} ${shortMonth(start.month)} ${start.year} – ${end.day} ${shortMonth(end.month)} ${end.year}`;
}

/** Deterministic colour tone from the id: the design has three event tones. */
function eventTone(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return ['', 'g', 'w'][hash % 3] ?? '';
}

/* ---------- week/day grid helpers ---------- */

interface TimedSegment {
  event: ApiEvent;
  /** Minutes from local midnight in the event's own timezone. */
  startMin: number;
  endMin: number;
}

interface PositionedSegment extends TimedSegment {
  leftPct: number;
  widthPct: number;
}

/** Wall-clock minutes of an instant in `timeZone`. */
function localMinutes(ms: number, timeZone: string): number {
  const parts = zonedParts(ms, timeZone);
  return parts.hour * 60 + parts.minute;
}

/**
 * Clips one timed event to one calendar day (in the event's own timezone, the
 * same rule the month view uses to pick the day). Returns null when the event
 * does not cover that day. `endMin` may be 1440 (ends at midnight).
 */
function segmentForDay(event: ApiEvent, dayKey: string): {startMin: number; endMin: number} | null {
  if (event.allDay) return null;
  const timeZone = event.timezone || APP_TIMEZONE;
  const startMs = Date.parse(event.startsAt);
  const endMs = Date.parse(event.endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const dayStart = startOfDay(dayKey, timeZone);
  const dayEnd = startOfNextDay(dayKey, timeZone);
  const clippedStart = Math.max(startMs, dayStart);
  const clippedEnd = Math.min(endMs, dayEnd);
  if (clippedEnd <= clippedStart) return null;
  const startMin = clippedStart <= dayStart ? 0 : localMinutes(clippedStart, timeZone);
  const endMin = clippedEnd >= dayEnd ? 24 * 60 : localMinutes(clippedEnd, timeZone);
  if (endMin <= startMin) return null;
  return {startMin, endMin};
}

/** The date keys an all-day event covers, in its own timezone. */
function allDayKeys(event: ApiEvent): string[] {
  const timeZone = event.timezone || APP_TIMEZONE;
  const startMs = Date.parse(event.startsAt);
  const endMs = Date.parse(event.endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return [];
  const startKey = dateKey(startMs, timeZone);
  const lastKey = dateKey(Math.max(startMs, endMs - 1), timeZone);
  const keys: string[] = [];
  let key = startKey;
  for (let guard = 0; guard < 366; guard += 1) {
    keys.push(key);
    if (key >= lastKey) break;
    key = addDays(key, 1);
  }
  return keys;
}

/**
 * Greedy overlap layout for one day's timed events: overlapping events share the
 * day column side-by-side, non-overlapping ones use the full width. Returns each
 * segment with its left/width percentages within the day column.
 */
function layoutSegments(segments: TimedSegment[]): PositionedSegment[] {
  const sorted = [...segments].sort(
    (a, b) =>
      a.startMin - b.startMin ||
      b.endMin - a.endMin ||
      a.event.uid.localeCompare(b.event.uid),
  );
  const result: PositionedSegment[] = [];
  let cluster: Array<{seg: TimedSegment; col: number; end: number}> = [];
  let clusterCols = 0;
  let clusterEnd = -1;
  const flush = () => {
    for (const member of cluster) {
      result.push({
        ...member.seg,
        leftPct: clusterCols > 0 ? (member.col / clusterCols) * 100 : 0,
        widthPct: clusterCols > 0 ? 100 / clusterCols : 100,
      });
    }
    cluster = [];
    clusterCols = 0;
    clusterEnd = -1;
  };
  for (const seg of sorted) {
    if (cluster.length > 0 && seg.startMin >= clusterEnd) flush();
    if (cluster.length === 0) clusterEnd = seg.endMin;
    const used = new Set(cluster.filter(member => member.end > seg.startMin).map(member => member.col));
    let col = 0;
    while (used.has(col)) col += 1;
    cluster.push({seg, col, end: seg.endMin});
    clusterCols = Math.max(clusterCols, col + 1);
    clusterEnd = Math.max(clusterEnd, seg.endMin);
  }
  if (cluster.length > 0) flush();
  return result;
}

/**
 * End `datetime-local` value for `startValue + durationMinutes`, clamped to the
 * end of the local day (midnight) so a click near midnight never creates an
 * end-before-start event.
 */
function endForDuration(startValue: string, minutes: number, timeZone: string): string | null {
  const startMs = wallTimeToUtc(startValue, timeZone);
  if (startMs === null) return null;
  const dayEnd = startOfNextDay(dateKey(startMs, timeZone), timeZone);
  const endMs = Math.min(startMs + minutes * 60_000, dayEnd);
  if (endMs <= startMs) return null;
  return wallTimeValue(endMs, timeZone);
}

async function fetchEvents(
  fromIso: string,
  toIso: string,
): Promise<{items?: ApiEvent[]; error?: string}> {
  try {
    const response = await fetch(
      `/api/calendar/events?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`,
      {credentials: 'include'},
    );
    if (!response.ok) return {error: `Could not load events (HTTP ${response.status}).`};
    const data = (await response.json()) as {items?: ApiEvent[]};
    return {items: data.items ?? []};
  } catch {
    return {error: 'Could not reach the calendar API.'};
  }
}

/* ---------- availability picker helpers ---------- */

/** Turns the persisted per-day ranges into painted 30-minute cells (7 × 48). */
function paintedFromDayHours(dayHours: BookingDayHours): boolean[][] {
  return Array.from({length: 7}, (_, day) => {
    const row = new Array<boolean>(CELLS_PER_DAY).fill(false);
    const range = dayHours[day];
    if (!range) return row;
    const start = clockMinutes(range.start);
    const end = clockMinutes(range.end);
    if (start === null || end === null) return row;
    const from = Math.max(0, Math.floor(start / SLOT_CELL_MINUTES));
    const to = Math.min(CELLS_PER_DAY, Math.ceil(end / SLOT_CELL_MINUTES));
    for (let i = from; i < to; i += 1) row[i] = true;
    return row;
  });
}

/**
 * Turns painted cells back into per-day ranges: a day is the continuous span
 * from its first to its last painted cell (a gap painted between them is part of
 * the span). Days with no painted cell are closed (`null`).
 */
function dayHoursFromPainted(painted: boolean[][]): BookingDayHours {
  return Array.from({length: 7}, (_, day) => {
    const row = painted[day] ?? [];
    let first = -1;
    let last = -1;
    for (let i = 0; i < CELLS_PER_DAY; i += 1) {
      if (row[i]) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) return null;
    return {
      start: formatClockMinutes(first * SLOT_CELL_MINUTES),
      end: formatClockMinutes((last + 1) * SLOT_CELL_MINUTES),
    };
  });
}

/**
 * Visible row window for the picker: 08:00–20:00 by default, expanded to
 * include any painted cell outside it (so an existing 07:00 or 21:30 schedule
 * stays visible and editable).
 */
function pickerWindow(painted: boolean[][]): {startIdx: number; endIdx: number} {
  let start = 16; // 08:00
  let end = 40; // 20:00
  for (let day = 0; day < 7; day += 1) {
    const row = painted[day] ?? [];
    for (let i = 0; i < CELLS_PER_DAY; i += 1) {
      if (!row[i]) continue;
      if (i < start) start = i;
      if (i + 1 > end) end = i + 1;
    }
  }
  start = Math.max(0, Math.min(start, 46));
  end = Math.max(start + 2, Math.min(48, end));
  return {startIdx: start, endIdx: end};
}

/* ---------- availability picker modal ---------- */

interface AvailabilityPickerProps {
  initial: BookingAvailability;
  onClose: () => void;
  onSaved: (settings: ApiSettings) => void;
}

const DURATION_CHIPS = [15, 30, 45, 60, 90] as const;

const AVAILABILITY_PRESETS: ReadonlyArray<{
  label: string;
  days: number[];
  startMin: number;
  endMin: number;
}> = [
  {label: 'Mon–Fri 09–17', days: [0, 1, 2, 3, 4], startMin: 9 * 60, endMin: 17 * 60},
  {label: 'Mon–Fri 10–18', days: [0, 1, 2, 3, 4], startMin: 10 * 60, endMin: 18 * 60},
];

/**
 * Visual booking-availability picker: a Monday-first week grid of 30-minute
 * cells (08:00–20:00 by default, expanded to fit painted hours). Click or drag
 * to paint available time, click a painted cell to erase; presets, duration
 * chips and a live slot preview show exactly what the public booking page will
 * offer. Saving PATCHes `/api/calendar/settings` with the derived per-weekday
 * hours and slot duration, and the parent updates immediately.
 */
function AvailabilityPickerModal({initial, onClose, onSaved}: AvailabilityPickerProps) {
  const [painted, setPainted] = useState<boolean[][]>(() => paintedFromDayHours(initial.dayHours));
  const [durationInput, setDurationInput] = useState(String(initial.durationMinutes));
  const [previewDay, setPreviewDay] = useState(() => {
    const first = initial.dayHours.findIndex(range => range !== null);
    return first >= 0 ? first : 0;
  });
  const [cursor, setCursor] = useState<{day: number; slot: number}>(() => ({
    day: previewDay,
    slot: Math.min(32, 16),
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef({
    active: false,
    value: true,
    day: 0,
    anchor: 0,
    lastDay: -1,
    lastSlot: -1,
  });

  useEffect(() => {
    function stopDrag() {
      dragRef.current.active = false;
    }
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
    return () => {
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
    };
  }, []);

  const parsedDuration = Number(durationInput.trim());
  const durationValid =
    Number.isInteger(parsedDuration) &&
    parsedDuration >= MIN_BOOKING_DURATION_MINUTES &&
    parsedDuration <= MAX_BOOKING_DURATION_MINUTES;
  const duration = durationValid ? parsedDuration : DEFAULT_BOOKING_DURATION_MINUTES;

  const dayHours = useMemo(() => dayHoursFromPainted(painted), [painted]);
  const derived = useMemo(() => deriveSchedule(dayHours), [dayHours]);
  const view = useMemo(() => pickerWindow(painted), [painted]);

  const validation = useMemo(() => {
    if (!durationValid) {
      return `Slot duration must be a whole number between ${MIN_BOOKING_DURATION_MINUTES} and ${MAX_BOOKING_DURATION_MINUTES} minutes.`;
    }
    if (!derived) return 'Paint at least one 30-minute cell to set availability.';
    const shortDay = dayHours.findIndex(
      range => range !== null && daySlotLabels(range, parsedDuration).length === 0,
    );
    if (shortDay >= 0) {
      const range = dayHours[shortDay];
      const label = WEEKDAY_LONG[shortDay] ?? 'That day';
      return `${label}${range ? ` (${range.start}–${range.end})` : ''} is shorter than the ${parsedDuration}-minute slot — paint more time or clear that day.`;
    }
    return null;
  }, [durationValid, parsedDuration, derived, dayHours]);

  const summary = derived
    ? describeAvailability(dayHours, durationValid ? parsedDuration : duration)
    : 'No availability painted';
  const previewSlots = durationValid
    ? daySlotLabels(dayHours[previewDay], parsedDuration)
    : [];
  const shownError = error ?? validation;

  function paintCell(day: number, slot: number, value: boolean) {
    setPainted(prev => {
      const row = prev[day];
      if (!row || row[slot] === value) return prev;
      const next = prev.map(cells => cells.slice());
      const target = next[day];
      if (target) target[slot] = value;
      return next;
    });
  }

  function paintSpan(day: number, from: number, to: number, value: boolean) {
    const lo = Math.max(0, Math.min(from, to));
    const hi = Math.min(CELLS_PER_DAY - 1, Math.max(from, to));
    setPainted(prev => {
      const next = prev.map(cells => cells.slice());
      const row = next[day];
      if (!row) return prev;
      for (let i = lo; i <= hi; i += 1) row[i] = value;
      return next;
    });
  }

  function handleCellPointerDown(
    event: ReactPointerEvent<HTMLButtonElement>,
    day: number,
    slot: number,
  ) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    const current = painted[day]?.[slot] === true;
    const value = !current;
    dragRef.current = {
      active: true,
      value,
      day,
      anchor: slot,
      lastDay: day,
      lastSlot: slot,
    };
    setCursor({day, slot});
    setPreviewDay(day);
    setError(null);
    paintCell(day, slot, value);
  }

  function handleGridPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag.active) return;
    const target = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
    const cell = target?.closest('[data-cell]') as HTMLElement | null;
    if (!cell || !gridRef.current?.contains(cell)) return;
    const day = Number(cell.dataset.day);
    const slot = Number(cell.dataset.slot);
    if (!Number.isInteger(day) || !Number.isInteger(slot)) return;
    if (drag.lastDay === day && drag.lastSlot === slot) return;
    drag.lastDay = day;
    drag.lastSlot = slot;
    setCursor({day, slot});
    if (drag.day === day) paintSpan(day, drag.anchor, slot, drag.value);
    else paintCell(day, slot, drag.value);
  }

  function handleCellClick(event: ReactMouseEvent<HTMLButtonElement>, day: number, slot: number) {
    // Pointer input paints on pointerdown; only keyboard/programmatic activation
    // (`detail === 0`) toggles here, so a click never paints twice.
    if (event.detail !== 0) return;
    const value = !(painted[day]?.[slot] === true);
    setCursor({day, slot});
    setPreviewDay(day);
    setError(null);
    paintCell(day, slot, value);
  }

  function handleGridKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const {day, slot} = cursor;
    let nextDay = day;
    let nextSlot = slot;
    if (event.key === 'ArrowUp') nextSlot = Math.max(view.startIdx, slot - 1);
    else if (event.key === 'ArrowDown') nextSlot = Math.min(view.endIdx - 1, slot + 1);
    else if (event.key === 'ArrowLeft') nextDay = Math.max(0, day - 1);
    else if (event.key === 'ArrowRight') nextDay = Math.min(6, day + 1);
    else return;
    event.preventDefault();
    setCursor({day: nextDay, slot: nextSlot});
    setPreviewDay(nextDay);
    const cell = gridRef.current?.querySelector<HTMLButtonElement>(
      `[data-day="${nextDay}"][data-slot="${nextSlot}"]`,
    );
    cell?.focus();
  }

  function applyPreset(preset: (typeof AVAILABILITY_PRESETS)[number]) {
    const from = preset.startMin / SLOT_CELL_MINUTES;
    const to = preset.endMin / SLOT_CELL_MINUTES;
    const next = Array.from({length: 7}, () => new Array<boolean>(CELLS_PER_DAY).fill(false));
    for (const day of preset.days) {
      const row = next[day];
      if (!row) continue;
      for (let i = from; i < to; i += 1) row[i] = true;
    }
    setPainted(next);
    setPreviewDay(preset.days[0] ?? 0);
    setError(null);
  }

  function clearAll() {
    setPainted(Array.from({length: 7}, () => new Array<boolean>(CELLS_PER_DAY).fill(false)));
    setError(null);
  }

  async function save() {
    if (saving || validation) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch('/api/calendar/settings', {
        method: 'PATCH',
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          bookingDurationMinutes: parsedDuration,
          bookingDayHours: dayHoursFromPainted(painted),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as Partial<ApiSettings> & {
        message?: string;
      };
      if (!response.ok) {
        setError(body.message ?? `Could not save availability (HTTP ${response.status}).`);
        return;
      }
      onSaved(body as ApiSettings);
    } catch {
      setError('Could not reach the calendar API.');
    } finally {
      setSaving(false);
    }
  }

  const handleClose = () => {
    if (!saving) onClose();
  };

  const footer = (
    <>
      <button
        type="button"
        className="btn secondary sm"
        id="avail-cancel"
        disabled={saving}
        onClick={handleClose}>
        Cancel
      </button>
      <div className="spacer" />
      <span style={{fontSize: 11, color: 'var(--ink3)'}}>
        {durationValid ? `${parsedDuration}-minute slots` : 'Set a duration'}
      </span>
      <button
        type="button"
        className="btn primary sm"
        id="avail-save"
        disabled={saving || validation !== null}
        onClick={() => void save()}>
        {saving ? 'Saving…' : 'Save availability'}
      </button>
    </>
  );

  return (
    <Modal
      name="booking-availability"
      title="Booking availability"
      subtitle={`Paint the hours you can take calls — click or drag across the grid. Times are in ${initial.timezone}.`}
      size="lg"
      busy={saving}
      onClose={handleClose}
      footer={footer}>
      <div className="avail-top">
        <div>
          <span className="avail-label">Quick presets</span>
          <div className="avail-presets">
            {AVAILABILITY_PRESETS.map(preset => (
              <button
                key={preset.label}
                type="button"
                className="avail-chip"
                onClick={() => applyPreset(preset)}>
                {preset.label}
              </button>
            ))}
            <button type="button" className="avail-chip" id="avail-clear" onClick={clearAll}>
              Clear
            </button>
          </div>
        </div>
        <div>
          <span className="avail-label">Slot duration</span>
          <div className="avail-duration">
            <div className="avail-chips" role="group" aria-label="Slot duration">
              {DURATION_CHIPS.map(minutes => (
                <button
                  key={minutes}
                  type="button"
                  className={`avail-chip${durationValid && parsedDuration === minutes ? ' on' : ''}`}
                  aria-pressed={durationValid && parsedDuration === minutes}
                  data-duration={minutes}
                  onClick={() => {
                    setDurationInput(String(minutes));
                    setError(null);
                  }}>
                  {minutes} min
                </button>
              ))}
            </div>
            <label className="avail-label" htmlFor="avail-duration-custom" style={{margin: 0}}>
              Custom
            </label>
            <input
              id="avail-duration-custom"
              className="avail-duration-input"
              type="number"
              min={MIN_BOOKING_DURATION_MINUTES}
              max={MAX_BOOKING_DURATION_MINUTES}
              step={5}
              value={durationInput}
              aria-label="Custom slot duration in minutes"
              onChange={event => {
                setDurationInput(event.target.value);
                setError(null);
              }}
            />
            <span className="avail-duration-unit">min</span>
          </div>
        </div>
      </div>

      <div className="avail-summary" id="avail-summary" role="status" aria-live="polite">
        <b>Availability:</b> {summary} · {initial.timezone}
      </div>

      <div className="avail-scroll">
        <div
          className="avail-grid"
          ref={gridRef}
          role="group"
          aria-label={`Weekly availability in ${initial.timezone}`}
          onPointerMove={handleGridPointerMove}
          onKeyDown={handleGridKeyDown}>
          <div className="avail-corner" aria-hidden="true" />
          {WEEKDAY_SHORT.map((name, day) => {
            const labels = daySlotLabels(dayHours[day], duration);
            return (
              <button
                key={name}
                type="button"
                className={`avail-dayhead${previewDay === day ? ' on' : ''}`}
                aria-pressed={previewDay === day}
                aria-label={`Preview ${WEEKDAY_LONG[day] ?? name} (${labels.length} slot${labels.length === 1 ? '' : 's'})`}
                onClick={() => {
                  setPreviewDay(day);
                  setCursor(current => ({...current, day}));
                }}>
                {name}
                <small>{labels.length > 0 ? `${labels.length} slot${labels.length === 1 ? '' : 's'}` : 'closed'}</small>
              </button>
            );
          })}
          {Array.from({length: view.endIdx - view.startIdx}, (_, rowIndex) => {
            const slot = view.startIdx + rowIndex;
            const timeLabel =
              slot % 2 === 0 ? formatClockMinutes(slot * SLOT_CELL_MINUTES) : '';
            return (
              <div key={`row-${slot}`} style={{display: 'contents'}}>
                <div className="avail-time" aria-hidden="true">
                  {timeLabel}
                </div>
                {WEEKDAY_SHORT.map((name, day) => {
                  const on = painted[day]?.[slot] === true;
                  const from = formatClockMinutes(slot * SLOT_CELL_MINUTES);
                  const to = formatClockMinutes((slot + 1) * SLOT_CELL_MINUTES);
                  return (
                    <button
                      key={`${day}-${slot}`}
                      type="button"
                      data-cell=""
                      data-day={day}
                      data-slot={slot}
                      className={`avail-cell${on ? ' on' : ''}`}
                      aria-label={`${WEEKDAY_LONG[day] ?? name} ${from}–${to}`}
                      aria-pressed={on}
                      tabIndex={cursor.day === day && cursor.slot === slot ? 0 : -1}
                      onPointerDown={event => handleCellPointerDown(event, day, slot)}
                      onClick={event => handleCellClick(event, day, slot)}
                      onFocus={() => setCursor({day, slot})}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
      <div className="avail-legend">
        <span>
          <span className="swatch on" aria-hidden="true" />
          Available
        </span>
        <span>
          <span className="swatch off" aria-hidden="true" />
          Unavailable
        </span>
        <span>Click or drag to paint · click a painted cell to erase · arrows move, Space toggles</span>
      </div>

      <div className="avail-preview" id="avail-preview">
        <b>Slot preview — {WEEKDAY_LONG[previewDay] ?? 'day'}:</b>{' '}
        {previewSlots.length === 0
          ? 'no slots — paint hours for this day or pick a longer availability range.'
          : `${previewSlots.slice(0, 8).join(', ')}${
              previewSlots.length > 8 ? ` … +${previewSlots.length - 8} more` : ''
            } · ${previewSlots.length} slot${previewSlots.length === 1 ? '' : 's'} of ${durationValid ? parsedDuration : duration} min`}
      </div>
      {/* The validation/error line sits BELOW the grid on purpose: showing or
          clearing a message above it would shift the cells mid-drag. */}
      {shownError ? (
        <div className="avail-error" id="avail-error" role="alert" style={{marginTop: 8}}>
          {shownError}
        </div>
      ) : null}
    </Modal>
  );
}

/* ---------- calendar screen ---------- */

export function CalendarScreen() {
  const [today] = useState(() => todayKey(APP_TIMEZONE));
  const [cursor, setCursor] = useState(() => {
    const now = zonedParts(Date.now(), APP_TIMEZONE);
    return {year: now.year, month: now.month};
  });
  const [view, setView] = useState<View>('month');
  // Focused day shared by Week/Day and used when switching from Month: today
  // initially, the month anchor/today after month navigation, a clicked day in
  // the month grid.
  const [focusKey, setFocusKey] = useState(today);
  const [gridEvents, setGridEvents] = useState<ApiEvent[]>([]);
  const [upcoming, setUpcoming] = useState<ApiEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  // Create form state. `formDay` doubles as the open/closed flag.
  const [formDay, setFormDay] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [location, setLocation] = useState('');
  const [emailNote, setEmailNote] = useState('');
  const [startValue, setStartValue] = useState('');
  const [endValue, setEndValue] = useState('');
  const [allDay, setAllDay] = useState(false);
  // All-day dates are date-only (`YYYY-MM-DD`); `endDate` is inclusive in the UI
  // and becomes the exclusive DTEND midnight when the event is saved.
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [recurrence, setRecurrence] = useState<Recurrence>('none');
  const [repeatInterval, setRepeatInterval] = useState(1);
  const [repeatCount, setRepeatCount] = useState(8);
  const [endMode, setEndMode] = useState<EndMode>('count');
  const [untilDate, setUntilDate] = useState('');
  // Monday-first weekday indices for WEEKLY + BYDAY (empty = same weekday as DTSTART).
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [eventTimezone, setEventTimezone] = useState(APP_TIMEZONE);
  // Comma-separated invitee emails for the event being created ("Invitați").
  const [invitees, setInvitees] = useState('');
  // Content template state for the create form.
  const [templateId, setTemplateId] = useState('');
  const [appliedDuration, setAppliedDuration] = useState<number | null>(null);
  const [templateSaveOpen, setTemplateSaveOpen] = useState(false);
  const [templateSaveName, setTemplateSaveName] = useState('');
  const [templateSaving, setTemplateSaving] = useState(false);
  const [templateSaveNote, setTemplateSaveNote] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Occurrence editor: clicking an event tile opens one occurrence (a series
  // instance is saved as a RECURRENCE-ID override; a single event is PATCHed).
  const [occurrence, setOccurrence] = useState<OccurrenceEditor | null>(null);
  // Delete confirmation dialog (single event or whole series).
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(null);
  // Content templates: fetched list + editor modal.
  const [templates, setTemplates] = useState<ApiTemplate[]>([]);
  const [templateEditor, setTemplateEditor] = useState<TemplateEditorState | null>(null);
  const [templateForm, setTemplateForm] = useState<TemplateFormState>({
    name: '',
    title: '',
    description: '',
    location: '',
    emailNote: '',
    durationMinutes: '',
  });
  const [templateBusy, setTemplateBusy] = useState(false);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [confirmDeleteTemplate, setConfirmDeleteTemplate] = useState(false);
  // One confirmation line for creates, edits, deletes and invitation outcomes.
  const [notice, setNotice] = useState<Notice | null>(null);
  // Week/Day scroll container: reset to the top when the view or day changes so
  // a scrolled week never leaves Day view starting halfway down the hours.
  const tgScrollRef = useRef<HTMLDivElement>(null);

  // Tokenized feed URL for external calendar apps (Apple Calendar etc.).
  const [feedUrl, setFeedUrl] = useState<string | null>(null);
  const [subscribeNote, setSubscribeNote] = useState<string | null>(null);

  // Owner booking settings: content, availability, timezone + slug.
  const [settingsTz, setSettingsTz] = useState(APP_TIMEZONE);
  const [settingsSlug, setSettingsSlug] = useState('adrian');
  const [settingsTitle, setSettingsTitle] = useState(DEFAULT_BOOKING_TITLE);
  const [settingsLocation, setSettingsLocation] = useState(DEFAULT_BOOKING_LOCATION);
  const [settingsDescription, setSettingsDescription] = useState('');
  const [availability, setAvailability] = useState<BookingAvailability>(() =>
    toAvailability(defaultDayHours(), DEFAULT_BOOKING_DURATION_MINUTES, APP_TIMEZONE),
  );
  const [availabilityOpen, setAvailabilityOpen] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsNote, setSettingsNote] = useState<string | null>(null);

  /** Shows a confirmation and clears it after a while (without clobbering a newer one). */
  function showNotice(text: string, tone: NoticeTone = 'ok', ms = 9000) {
    setNotice({text, tone});
    window.setTimeout(() => {
      setNotice(current => (current && current.text === text ? null : current));
    }, ms);
  }

  function applySettingsResponse(data: Partial<ApiSettings>, fallbackTimezone?: string) {
    if (data.bookingTimezone) setSettingsTz(data.bookingTimezone);
    if (data.bookingSlug) setSettingsSlug(data.bookingSlug);
    if (typeof data.bookingTitle === 'string') setSettingsTitle(data.bookingTitle);
    if (typeof data.bookingLocation === 'string') setSettingsLocation(data.bookingLocation);
    if (typeof data.bookingDescription === 'string') setSettingsDescription(data.bookingDescription);
    if (data.availability) {
      setAvailability(data.availability);
    } else if (data.bookingDayHours && typeof data.bookingDurationMinutes === 'number') {
      setAvailability(
        toAvailability(
          data.bookingDayHours,
          data.bookingDurationMinutes,
          data.bookingTimezone ?? fallbackTimezone ?? APP_TIMEZONE,
        ),
      );
    }
  }

  async function refreshTemplates() {
    try {
      const response = await fetch('/api/calendar/templates', {credentials: 'include'});
      if (!response.ok) return;
      const data = (await response.json()) as {items?: ApiTemplate[]};
      setTemplates(Array.isArray(data.items) ? data.items : []);
    } catch {
      // keep the current list
    }
  }

  useEffect(() => {
    void refreshTemplates();
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/calendar/feed-token', {credentials: 'include'})
      .then(async response => {
        if (!response.ok) return null;
        return (await response.json()) as {url?: string};
      })
      .then(data => {
        if (!cancelled && data?.url) setFeedUrl(data.url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/calendar/settings', {credentials: 'include'})
      .then(async response => {
        if (!response.ok) return null;
        return (await response.json()) as Partial<ApiSettings>;
      })
      .then(data => {
        if (cancelled || !data) return;
        applySettingsResponse(data, APP_TIMEZONE);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  async function saveBookingSettings() {
    if (settingsSaving) return;
    setSettingsSaving(true);
    setSettingsNote(null);
    try {
      const response = await fetch('/api/calendar/settings', {
        method: 'PATCH',
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          bookingTimezone: settingsTz,
          bookingSlug: settingsSlug,
          bookingTitle: settingsTitle,
          bookingDescription: settingsDescription,
          bookingLocation: settingsLocation,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as Partial<ApiSettings> & {
        message?: string;
      };
      if (!response.ok) {
        setSettingsNote(body.message ?? `Could not save booking settings (HTTP ${response.status}).`);
        return;
      }
      applySettingsResponse(body, settingsTz);
      setSettingsNote(
        `Booking page saved: /booking?slug=${body.bookingSlug ?? settingsSlug} · ${body.bookingTimezone ?? settingsTz}`,
      );
      window.setTimeout(() => setSettingsNote(null), 8000);
    } catch {
      setSettingsNote('Could not reach the calendar API.');
    } finally {
      setSettingsSaving(false);
    }
  }

  function openAvailability() {
    setAvailabilityOpen(true);
  }

  async function subscribe() {
    if (!feedUrl) {
      setSubscribeNote('Feed URL is not available yet.');
      return;
    }
    // A relative URL is enough server-side; calendar apps need the full origin.
    const copy =
      feedUrl.startsWith('http') || typeof window === 'undefined'
        ? feedUrl
        : `${window.location.origin}${feedUrl}`;
    try {
      await navigator.clipboard.writeText(copy);
      setSubscribeNote(
        'Feed URL copied — paste it into Apple Calendar › File › New Calendar Subscription.',
      );
    } catch {
      setSubscribeNote(copy);
    }
    window.setTimeout(() => setSubscribeNote(null), 6000);
  }

  /* ---------- navigation / view switching ---------- */

  function gotoDay(key: string) {
    setFocusKey(key);
    const parts = parseDateKey(key);
    if (parts) setCursor({year: parts.year, month: parts.month});
  }

  function shiftMonth(delta: number) {
    const index = cursor.year * 12 + (cursor.month - 1) + delta;
    const next = {year: Math.floor(index / 12), month: (index % 12) + 1};
    setCursor(next);
    // Keep the focused day inside the month being viewed so switching to
    // Week/Day shows that month's week (today wins when it is the current month).
    const todayParts = parseDateKey(today);
    if (todayParts && todayParts.year === next.year && todayParts.month === next.month) {
      setFocusKey(today);
    } else {
      setFocusKey(`${next.year}-${String(next.month).padStart(2, '0')}-01`);
    }
  }

  function goToday() {
    const now = zonedParts(Date.now(), APP_TIMEZONE);
    setCursor({year: now.year, month: now.month});
    setFocusKey(today);
  }

  function step(direction: -1 | 1) {
    if (view === 'month') {
      shiftMonth(direction);
      return;
    }
    gotoDay(addDays(focusKey, view === 'week' ? 7 * direction : direction));
  }

  function switchView(next: View) {
    setView(next);
    if (next === 'month') {
      const parts = parseDateKey(focusKey);
      if (parts) setCursor({year: parts.year, month: parts.month});
    }
  }

  /* ---------- occurrence editor ---------- */

  /** Opens the small occurrence editor for a clicked event tile. */
  function openOccurrence(selected: ApiEvent) {
    const startMs = Date.parse(selected.startsAt);
    const endMs = Date.parse(selected.endsAt);
    setOccurrence({
      event: selected,
      title: selected.title,
      description: selected.description ?? '',
      location: selected.location ?? '',
      emailNote: selected.emailNote ?? '',
      invitees: eventInvitees(selected).join(', '),
      templateId: '',
      templateSaveOpen: false,
      templateSaveName: '',
      templateSaveBusy: false,
      templateSaveNote: null,
      startValue: wallTimeValue(startMs, selected.timezone),
      endValue: wallTimeValue(endMs, selected.timezone),
      startDate: dateKey(startMs, selected.timezone),
      endDate: dateKey(Math.max(startMs, endMs - 1), selected.timezone),
      error: null,
      saving: false,
    });
  }

  function patchOccurrence(patch: Partial<OccurrenceEditor>) {
    setOccurrence(current => (current ? {...current, ...patch} : current));
  }

  /**
   * Series occurrences are addressed by their generated start (so a retimed
   * occurrence keeps its identity); a single event is edited at `/events/:id`.
   */
  function occurrenceUrl(event: ApiEvent): string {
    const base = `/api/calendar/events/${encodeURIComponent(event.id)}`;
    return event.recurring
      ? `${base}/occurrences/${encodeURIComponent(event.occurrenceStart ?? event.startsAt)}`
      : base;
  }

  /** Applies a content template to the open occurrence (single event: all fields). */
  function applyTemplateToOccurrence(id: string) {
    if (!occurrence) return;
    if (id === '' || !templates.some(template => template.id === id)) {
      patchOccurrence({templateId: '', error: null});
      return;
    }
    const template = templates.find(candidate => candidate.id === id);
    if (!template) return;
    const patch: Partial<OccurrenceEditor> = {
      templateId: id,
      title: template.title,
      description: template.description ?? '',
      error: null,
    };
    if (!occurrence.event.recurring) {
      patch.location = template.location ?? '';
      patch.emailNote = template.emailNote ?? '';
    }
    if (template.durationMinutes && !occurrence.event.allDay) {
      const computed = endForDuration(
        occurrence.startValue,
        template.durationMinutes,
        occurrence.event.timezone,
      );
      if (computed) patch.endValue = computed;
    }
    patchOccurrence(patch);
  }

  /** Saves the open editor's content as a new reusable template. */
  async function saveTemplateFromOccurrence() {
    if (!occurrence || occurrence.saving || occurrence.templateSaveBusy) return;
    const name = occurrence.templateSaveName.trim();
    if (name.length === 0) {
      patchOccurrence({error: 'Give the template a name.'});
      return;
    }
    const cleanTitle = occurrence.title.trim();
    if (cleanTitle.length === 0) {
      patchOccurrence({error: 'Give the event a title before saving it as a template.'});
      return;
    }
    const event = occurrence.event;
    let durationMinutesValue: number | null = null;
    if (!event.allDay) {
      const startMs = wallTimeToUtc(occurrence.startValue, event.timezone);
      const endMs = wallTimeToUtc(occurrence.endValue, event.timezone);
      if (startMs !== null && endMs !== null && endMs > startMs) {
        const minutes = Math.round((endMs - startMs) / 60_000);
        if (minutes >= 5 && minutes <= 480) durationMinutesValue = minutes;
      }
    }
    const resolvedLocation = event.recurring ? event.location : occurrence.location;
    const resolvedNote = event.recurring ? event.emailNote : occurrence.emailNote;
    patchOccurrence({templateSaveBusy: true, error: null});
    try {
      const response = await fetch('/api/calendar/templates', {
        method: 'POST',
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          name,
          title: cleanTitle,
          description: occurrence.description.trim().length > 0 ? occurrence.description : null,
          location: resolvedLocation && resolvedLocation.trim().length > 0 ? resolvedLocation.trim() : null,
          emailNote: resolvedNote && resolvedNote.trim().length > 0 ? resolvedNote.trim() : null,
          durationMinutes: durationMinutesValue,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {id?: string; message?: string};
      if (!response.ok) {
        patchOccurrence({
          templateSaveBusy: false,
          error: body.message ?? `Could not save the template (HTTP ${response.status}).`,
        });
        return;
      }
      await refreshTemplates();
      patchOccurrence({
        templateSaveBusy: false,
        templateSaveOpen: false,
        templateSaveName: '',
        templateId: body.id ?? '',
        templateSaveNote: `Template saved: ${name}`,
      });
      showNotice(`Template saved: ${name}`);
    } catch {
      patchOccurrence({templateSaveBusy: false, error: 'Could not reach the calendar API.'});
    }
  }

  /** Saves the open occurrence (single event PATCH; series occurrence override PUT). */
  async function saveOccurrence() {
    if (!occurrence || occurrence.saving) return;
    const event = occurrence.event;
    const cleanTitle = occurrence.title.trim();
    if (cleanTitle.length === 0) {
      patchOccurrence({error: 'Give the occurrence a title.'});
      return;
    }
    let body: Record<string, unknown>;
    let method = event.recurring ? 'PUT' : 'PATCH';
    let nextInvitees = eventInvitees(event);
    let removedInvitees = 0;

    if (!event.recurring) {
      const parsedInvitees = parseInvitees(occurrence.invitees);
      if (!parsedInvitees.ok) {
        patchOccurrence({error: parsedInvitees.error});
        return;
      }
      nextInvitees = parsedInvitees.emails;
      removedInvitees = eventInvitees(event).filter(email => !nextInvitees.includes(email)).length;
    }

    if (event.allDay) {
      if (!parseDateKey(occurrence.startDate) || !parseDateKey(occurrence.endDate)) {
        patchOccurrence({error: 'Pick a valid start and end date.'});
        return;
      }
      if (occurrence.endDate < occurrence.startDate) {
        patchOccurrence({error: 'The end date must be on or after the start date.'});
        return;
      }
      body = {
        title: cleanTitle,
        allDay: true,
        timezone: event.timezone,
        startsAt: new Date(startOfDay(occurrence.startDate, event.timezone)).toISOString(),
        endsAt: new Date(startOfNextDay(occurrence.endDate, event.timezone)).toISOString(),
      };
    } else {
      const startsAt = wallTimeToUtc(occurrence.startValue, event.timezone);
      const endsAt = wallTimeToUtc(occurrence.endValue, event.timezone);
      if (startsAt === null || endsAt === null) {
        patchOccurrence({error: 'Pick a valid start and end time.'});
        return;
      }
      if (endsAt <= startsAt) {
        patchOccurrence({error: 'The end time must be after the start time.'});
        return;
      }
      body = {
        title: cleanTitle,
        timezone: event.timezone,
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
      };
    }

    if (event.recurring) {
      // Occurrence overrides change title, time and description. Description is
      // only sent when it differs from the master: `''` clears it, NULL inherits.
      const baseDescription = event.description ?? '';
      if (occurrence.description !== baseDescription) {
        body.description = occurrence.description;
      }
    } else {
      body.description = occurrence.description;
      body.location = occurrence.location;
      body.emailNote = occurrence.emailNote;
      body.attendees = nextInvitees;
    }

    patchOccurrence({saving: true, error: null});
    try {
      const response = await fetch(occurrenceUrl(event), {
        method,
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
        invites?: InviteSummary;
      };
      if (!response.ok) {
        patchOccurrence({
          saving: false,
          error: payload.message ?? `Could not update the occurrence (HTTP ${response.status}).`,
        });
        return;
      }
      const base = event.recurring
        ? 'Occurrence updated — only this instance changed.'
        : 'Event updated.';
      // Series occurrence overrides never email invitees (see server/calendar/invites.ts).
      const outcome = event.recurring
        ? {text: base, tone: 'ok' as NoticeTone}
        : inviteNotice(base, payload.invites, 'updated', nextInvitees.length, removedInvitees);
      setOccurrence(null);
      showNotice(outcome.text, outcome.tone);
      setVersion(current => current + 1);
    } catch {
      patchOccurrence({saving: false, error: 'Could not reach the calendar API.'});
    }
  }

  /**
   * Cancels ONE occurrence of a recurring series: writes the `cancelled`
   * override, so the series continues and only this instance is hidden.
   */
  async function cancelOccurrence() {
    if (!occurrence || occurrence.saving) return;
    const event = occurrence.event;
    if (!event.recurring) return;
    patchOccurrence({saving: true, error: null});
    try {
      const response = await fetch(occurrenceUrl(event), {
        method: 'PUT',
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({cancelled: true}),
      });
      const payload = (await response.json().catch(() => ({}))) as {message?: string};
      if (!response.ok) {
        patchOccurrence({
          saving: false,
          error: payload.message ?? `Could not cancel the occurrence (HTTP ${response.status}).`,
        });
        return;
      }
      setOccurrence(null);
      showNotice('Occurrence cancelled — the rest of the series stays.');
      setVersion(current => current + 1);
    } catch {
      patchOccurrence({saving: false, error: 'Could not reach the calendar API.'});
    }
  }

  /** Removes the RECURRENCE-ID override, restoring the generated occurrence. */
  async function revertOccurrence() {
    if (!occurrence || occurrence.saving) return;
    const event = occurrence.event;
    if (!event.recurring) return;
    patchOccurrence({saving: true, error: null});
    try {
      const response = await fetch(occurrenceUrl(event), {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as {message?: string};
        patchOccurrence({
          saving: false,
          error: payload.message ?? `Could not reset the occurrence (HTTP ${response.status}).`,
        });
        return;
      }
      setOccurrence(null);
      showNotice('Occurrence reset to the series default.');
      setVersion(current => current + 1);
    } catch {
      patchOccurrence({saving: false, error: 'Could not reach the calendar API.'});
    }
  }

  /* ---------- delete dialog ---------- */

  function openDeleteDialog() {
    if (!occurrence) return;
    const event = occurrence.event;
    const attendeesCount = eventInvitees(event).length;
    setDeleteDialog({
      event,
      series: event.recurring,
      notify: attendeesCount > 0,
      busy: false,
      error: null,
    });
  }

  async function confirmDelete() {
    if (!deleteDialog || deleteDialog.busy) return;
    const dialog = deleteDialog;
    const attendeesCount = eventInvitees(dialog.event).length;
    const notify = dialog.notify && attendeesCount > 0;
    setDeleteDialog({...dialog, busy: true, error: null});
    try {
      const response = await fetch(
        `/api/calendar/events/${encodeURIComponent(dialog.event.id)}${notify ? '' : '?notify=0'}`,
        {method: 'DELETE', credentials: 'include'},
      );
      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
        invites?: InviteSummary;
      };
      if (!response.ok) {
        setDeleteDialog(current =>
          current
            ? {
                ...current,
                busy: false,
                error: payload.message ?? `Could not delete the event (HTTP ${response.status}).`,
              }
            : current,
        );
        return;
      }
      setDeleteDialog(null);
      setOccurrence(null);
      const outcome = deleteOutcome(dialog.series, notify, payload.invites, attendeesCount);
      showNotice(outcome.text, outcome.tone);
      setVersion(current => current + 1);
    } catch {
      setDeleteDialog(current =>
        current ? {...current, busy: false, error: 'Could not reach the calendar API.'} : current,
      );
    }
  }

  /* ---------- content templates management ---------- */

  function openTemplateEditor(id: string | null) {
    const template = id ? templates.find(candidate => candidate.id === id) : undefined;
    setTemplateEditor({id: template?.id ?? null});
    setTemplateForm({
      name: template?.name ?? '',
      title: template?.title ?? '',
      description: template?.description ?? '',
      location: template?.location ?? '',
      emailNote: template?.emailNote ?? '',
      durationMinutes: template?.durationMinutes != null ? String(template.durationMinutes) : '',
    });
    setTemplateError(null);
    setConfirmDeleteTemplate(false);
  }

  function closeTemplateEditor() {
    setTemplateEditor(null);
    setTemplateError(null);
    setConfirmDeleteTemplate(false);
  }

  async function saveTemplateEditor() {
    if (!templateEditor || templateBusy) return;
    const name = templateForm.name.trim();
    const cleanTitle = templateForm.title.trim();
    if (name.length === 0) {
      setTemplateError('Give the template a name.');
      return;
    }
    if (cleanTitle.length === 0) {
      setTemplateError('Give the template an event title.');
      return;
    }
    let durationMinutesValue: number | null = null;
    const rawDuration = templateForm.durationMinutes.trim();
    if (rawDuration.length > 0) {
      const parsed = Number(rawDuration);
      if (!Number.isInteger(parsed) || parsed < 5 || parsed > 480) {
        setTemplateError('Default duration must be a whole number of minutes between 5 and 480, or empty.');
        return;
      }
      durationMinutesValue = parsed;
    }
    setTemplateBusy(true);
    setTemplateError(null);
    try {
      const editing = templateEditor.id;
      const response = await fetch(
        editing
          ? `/api/calendar/templates/${encodeURIComponent(editing)}`
          : '/api/calendar/templates',
        {
          method: editing ? 'PATCH' : 'POST',
          credentials: 'include',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({
            name,
            title: cleanTitle,
            description: templateForm.description.trim().length > 0 ? templateForm.description : null,
            location: templateForm.location.trim().length > 0 ? templateForm.location.trim() : null,
            emailNote: templateForm.emailNote.trim().length > 0 ? templateForm.emailNote.trim() : null,
            durationMinutes: durationMinutesValue,
          }),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {message?: string};
      if (!response.ok) {
        setTemplateError(body.message ?? `Could not save the template (HTTP ${response.status}).`);
        return;
      }
      await refreshTemplates();
      closeTemplateEditor();
      showNotice(editing ? 'Template updated.' : 'Template saved.');
    } catch {
      setTemplateError('Could not reach the calendar API.');
    } finally {
      setTemplateBusy(false);
    }
  }

  async function deleteTemplateFromEditor() {
    if (!templateEditor?.id || templateBusy) return;
    const deletingId = templateEditor.id;
    setTemplateBusy(true);
    setTemplateError(null);
    try {
      const response = await fetch(`/api/calendar/templates/${encodeURIComponent(deletingId)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const body = (await response.json().catch(() => ({}))) as {message?: string};
      if (!response.ok) {
        setTemplateError(body.message ?? `Could not delete the template (HTTP ${response.status}).`);
        return;
      }
      await refreshTemplates();
      closeTemplateEditor();
      showNotice('Template deleted.');
    } catch {
      setTemplateError('Could not reach the calendar API.');
    } finally {
      setTemplateBusy(false);
    }
  }

  /* ---------- month grid + visible window ---------- */

  // The visible month grid: Monday-first weeks covering the whole month.
  const grid = useMemo(() => {
    const first = `${cursor.year}-${String(cursor.month).padStart(2, '0')}-01`;
    const lead = mondayIndex(first);
    const monthPart = first.slice(0, 7);
    const daysInMonth = new Date(Date.UTC(cursor.year, cursor.month, 0)).getUTCDate();
    const weeks = Math.ceil((lead + daysInMonth) / 7);
    const start = addDays(first, -lead);
    const endExclusive = addDays(start, weeks * 7);
    const cells = Array.from({length: weeks * 7}, (_, index) => {
      const key = addDays(start, index);
      return {key, day: Number(key.slice(8, 10)), muted: key.slice(0, 7) !== monthPart};
    });
    return {start, endExclusive, cells, weeks};
  }, [cursor]);

  const weekStart = useMemo(() => addDays(focusKey, -mondayIndex(focusKey)), [focusKey]);
  const weekDays = useMemo(
    () => Array.from({length: 7}, (_, index) => addDays(weekStart, index)),
    [weekStart],
  );
  const visibleDays = useMemo(
    () => (view === 'week' ? weekDays : view === 'day' ? [focusKey] : []),
    [view, weekDays, focusKey],
  );
  const headerTitle =
    view === 'month' ? monthLabel(cursor.year, cursor.month) : view === 'week' ? weekRangeLabel(weekStart) : longDate(focusKey);
  const range = useMemo(() => {
    if (view === 'month') return {startKey: grid.start, endExclusiveKey: grid.endExclusive};
    if (view === 'week') return {startKey: weekStart, endExclusiveKey: addDays(weekStart, 7)};
    return {startKey: focusKey, endExclusiveKey: addDays(focusKey, 1)};
  }, [view, grid.start, grid.endExclusive, weekStart, focusKey]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const from = new Date(startOfDay(range.startKey, APP_TIMEZONE)).toISOString();
    const to = new Date(startOfDay(range.endExclusiveKey, APP_TIMEZONE)).toISOString();
    void fetchEvents(from, to).then(result => {
      if (cancelled) return;
      setLoading(false);
      if (result.error) {
        setError(result.error);
        return;
      }
      setError(null);
      setGridEvents(result.items ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [range.startKey, range.endExclusiveKey, version]);

  useEffect(() => {
    let cancelled = false;
    const from = new Date().toISOString();
    const to = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    void fetchEvents(from, to).then(result => {
      if (cancelled || result.error) return;
      setUpcoming(result.items ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [version]);

  const eventsByDay = useMemo(() => {
    const map = new Map<string, ApiEvent[]>();
    // All-day occurrences are placed on every day they cover (an all-day event
    // is one occurrence spanning whole days), timed ones on their start day.
    for (const event of gridEvents) {
      const startKey = dateKey(Date.parse(event.startsAt), event.timezone);
      if (!event.allDay) {
        const list = map.get(startKey);
        if (list) list.push(event);
        else map.set(startKey, [event]);
        continue;
      }
      // `endsAt` is exclusive midnight; -1ms lands on the last covered day.
      const lastKey = dateKey(Date.parse(event.endsAt) - 1, event.timezone);
      let key = startKey;
      for (let guard = 0; guard < 366; guard += 1) {
        const list = map.get(key);
        if (list) list.push(event);
        else map.set(key, [event]);
        if (key >= lastKey) break;
        key = addDays(key, 1);
      }
    }
    for (const list of map.values()) {
      // All-day events render at the top of the cell, then timed ones by start.
      list.sort((a, b) => {
        if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
        return Date.parse(a.startsAt) - Date.parse(b.startsAt);
      });
    }
    return map;
  }, [gridEvents]);

  /* ---------- week/day data ---------- */

  const timedByDay = useMemo(() => {
    const map = new Map<string, TimedSegment[]>();
    for (const key of visibleDays) map.set(key, []);
    for (const event of gridEvents) {
      if (event.allDay) continue;
      for (const key of visibleDays) {
        const segment = segmentForDay(event, key);
        if (!segment) continue;
        const list = map.get(key);
        if (list) list.push({event, ...segment});
      }
    }
    return map;
  }, [gridEvents, visibleDays]);

  const allDayByDay = useMemo(() => {
    const map = new Map<string, ApiEvent[]>();
    for (const key of visibleDays) map.set(key, []);
    for (const event of gridEvents) {
      if (!event.allDay) continue;
      const keys = allDayKeys(event);
      for (const key of visibleDays) {
        if (!keys.includes(key)) continue;
        const list = map.get(key);
        if (list) list.push(event);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    }
    return map;
  }, [gridEvents, visibleDays]);

  const gridBounds = useMemo(() => {
    let minMin = 8 * 60;
    let maxMin = 20 * 60;
    for (const list of timedByDay.values()) {
      for (const segment of list) {
        if (segment.startMin < minMin) minMin = segment.startMin;
        if (segment.endMin > maxMin) maxMin = segment.endMin;
      }
    }
    let startHour = Math.max(0, Math.min(23, Math.floor(minMin / 60)));
    let endHour = Math.min(24, Math.max(startHour + 1, Math.ceil(maxMin / 60)));
    if (endHour <= startHour) endHour = Math.min(24, startHour + 1);
    return {startHour, endHour, hourCount: endHour - startHour};
  }, [timedByDay]);

  const positionedByDay = useMemo(() => {
    const map = new Map<string, PositionedSegment[]>();
    for (const [key, list] of timedByDay) map.set(key, layoutSegments(list));
    return map;
  }, [timedByDay]);

  useEffect(() => {
    tgScrollRef.current?.scrollTo({top: 0, left: 0});
  }, [view, focusKey]);

  /* ---------- create form ---------- */

  function openCreate(
    day: string,
    options: {startMinutes?: number; durationMinutes?: number; allDay?: boolean} = {},
  ) {
    setFormDay(day);
    setTitle('');
    setDescription('');
    setLocation('');
    setEmailNote('');
    setTemplateId('');
    setAppliedDuration(null);
    setTemplateSaveOpen(false);
    setTemplateSaveName('');
    setTemplateSaveNote(null);
    setInvitees('');
    setFormError(null);
    const makeAllDay = options.allDay === true;
    setAllDay(makeAllDay);
    setStartDate(day);
    setEndDate(day);
    setRecurrence('none');
    setRepeatInterval(1);
    setRepeatCount(8);
    setEndMode('count');
    setUntilDate(addDays(day, 30));
    setWeekdays([mondayIndex(day)]);
    setEventTimezone(APP_TIMEZONE);

    // Default: the next half-hour slot at or after 09:00 for the month/header
    // entry points; week/day slot clicks pass the clicked (snapped) time.
    let slotMinutes = 9 * 60;
    if (options.startMinutes !== undefined) {
      slotMinutes = Math.max(
        0,
        Math.min(23 * 60 + 30, Math.floor(options.startMinutes / SNAP_MINUTES) * SNAP_MINUTES),
      );
    } else if (day === today) {
      const now = zonedParts(Date.now(), APP_TIMEZONE);
      const minutes = now.hour * 60 + now.minute;
      if (minutes >= 9 * 60) {
        const nextBoundary = Math.ceil((minutes + 5) / 30) * 30;
        slotMinutes = Math.min(Math.max(nextBoundary, 9 * 60), 16 * 60 + 30);
      }
    }
    const parts = parseDateKey(day);
    if (!parts) return;
    const startMs = zonedTimeToUtc(
      parts.year,
      parts.month,
      parts.day,
      Math.floor(slotMinutes / 60),
      slotMinutes % 60,
      APP_TIMEZONE,
    );
    const dayEndMs = startOfNextDay(day, APP_TIMEZONE);
    const duration = options.durationMinutes ?? 30;
    const endMs = Math.min(startMs + duration * 60_000, dayEndMs);
    setStartValue(wallTimeValue(startMs, APP_TIMEZONE));
    setEndValue(wallTimeValue(endMs, APP_TIMEZONE));
  }

  /**
   * Changing the event timezone keeps the instant the user picked: the
   * `datetime-local` inputs are re-rendered as wall clock in the new zone.
   * All-day dates are date-only, so they stay exactly as picked.
   */
  function changeTimezone(next: string) {
    const previousStart = wallTimeToUtc(startValue, eventTimezone);
    const previousEnd = wallTimeToUtc(endValue, eventTimezone);
    setEventTimezone(next);
    if (previousStart !== null) setStartValue(wallTimeValue(previousStart, next));
    if (previousEnd !== null) setEndValue(wallTimeValue(previousEnd, next));
  }

  /** All-day toggle: dates stay; a timed form gets a sensible 09:00 slot. */
  function toggleAllDay(next: boolean) {
    if (next) {
      const day = startDate || startValue.slice(0, 10) || formDay || '';
      setStartDate(day);
      setEndDate(day);
    } else if (startDate) {
      const startsAt = startOfDay(startDate, eventTimezone);
      const dayEnd = startOfNextDay(startDate, eventTimezone);
      const duration = appliedDuration ?? 30;
      const endMs = Math.min(startsAt + duration * 60_000, dayEnd);
      setStartValue(wallTimeValue(startsAt, eventTimezone));
      setEndValue(wallTimeValue(endMs, eventTimezone));
    }
    setAllDay(next);
  }

  function toggleWeekday(index: number) {
    setWeekdays(current =>
      current.includes(index)
        ? current.filter(value => value !== index)
        : [...current, index].sort((a, b) => a - b),
    );
  }

  /** Builds the RRULE the form describes; null = single event. */
  function buildRrule(): string | null {
    if (recurrence === 'none') return null;
    const parts = [`FREQ=${recurrence.toUpperCase()}`];
    const interval = Math.min(Math.max(1, Math.trunc(repeatInterval) || 1), 365);
    if (interval > 1) parts.push(`INTERVAL=${interval}`);
    if (recurrence === 'weekly' && weekdays.length > 0) {
      parts.push(`BYDAY=${weekdays.map(index => DOW_CODES[index]).join(',')}`);
    }
    if (endMode === 'count') {
      const count = Math.min(Math.max(1, Math.trunc(repeatCount) || 8), 1000);
      parts.push(`COUNT=${count}`);
    } else {
      parts.push(`UNTIL=${untilDate.replace(/-/g, '')}`);
    }
    return parts.join(';');
  }

  /** Applies a content template to the new-event form (Custom keeps current values). */
  function applyTemplateToForm(id: string) {
    setTemplateId(id);
    setTemplateSaveNote(null);
    if (id === '') return;
    const template = templates.find(candidate => candidate.id === id);
    if (!template) return;
    setTitle(template.title);
    setDescription(template.description ?? '');
    setLocation(template.location ?? '');
    setEmailNote(template.emailNote ?? '');
    setFormError(null);
    setAppliedDuration(template.durationMinutes ?? null);
    if (template.durationMinutes && !allDay) {
      const computed = endForDuration(startValue, template.durationMinutes, eventTimezone);
      if (computed) setEndValue(computed);
    }
  }

  /** Saves the new-event form's content as a reusable template. */
  async function saveTemplateFromForm() {
    if (templateSaving) return;
    const name = templateSaveName.trim();
    if (name.length === 0) {
      setFormError('Give the template a name.');
      return;
    }
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0) {
      setFormError('Give the event a title before saving it as a template.');
      return;
    }
    let durationMinutesValue: number | null = null;
    if (!allDay) {
      const startMs = wallTimeToUtc(startValue, eventTimezone);
      const endMs = wallTimeToUtc(endValue, eventTimezone);
      if (startMs !== null && endMs !== null && endMs > startMs) {
        const minutes = Math.round((endMs - startMs) / 60_000);
        if (minutes >= 5 && minutes <= 480) durationMinutesValue = minutes;
      }
    }
    setTemplateSaving(true);
    try {
      const response = await fetch('/api/calendar/templates', {
        method: 'POST',
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          name,
          title: cleanTitle,
          description: description.trim().length > 0 ? description : null,
          location: location.trim().length > 0 ? location.trim() : null,
          emailNote: emailNote.trim().length > 0 ? emailNote.trim() : null,
          durationMinutes: durationMinutesValue,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {id?: string; message?: string};
      if (!response.ok) {
        setFormError(body.message ?? `Could not save the template (HTTP ${response.status}).`);
        return;
      }
      await refreshTemplates();
      setTemplateId(body.id ?? '');
      setTemplateSaveOpen(false);
      setTemplateSaveName('');
      setTemplateSaveNote(`Template saved: ${name}`);
      showNotice(`Template saved: ${name}`);
    } catch {
      setFormError('Could not reach the calendar API.');
    } finally {
      setTemplateSaving(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!formDay || saving) return;
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0) {
      setFormError('Give the event a title.');
      return;
    }
    let startsAt: number;
    let endsAt: number;
    if (allDay) {
      // Date-only: the API stores midnight-to-midnight in the event timezone;
      // the UI end date is inclusive, the wire end is the next midnight.
      const startParts = parseDateKey(startDate);
      const endParts = parseDateKey(endDate);
      if (!startParts || !endParts) {
        setFormError('Pick a valid start and end date.');
        return;
      }
      if (endDate < startDate) {
        setFormError('The end date must be on or after the start date.');
        return;
      }
      startsAt = startOfDay(startDate, eventTimezone);
      endsAt = startOfNextDay(endDate, eventTimezone);
    } else {
      // `datetime-local` values are wall clock in the chosen event timezone.
      const parsedStart = wallTimeToUtc(startValue, eventTimezone);
      const parsedEnd = wallTimeToUtc(endValue, eventTimezone);
      if (parsedStart === null || parsedEnd === null) {
        setFormError('Pick a valid start and end time.');
        return;
      }
      if (parsedEnd <= parsedStart) {
        setFormError('The end time must be after the start time.');
        return;
      }
      startsAt = parsedStart;
      endsAt = parsedEnd;
    }

    if (recurrence !== 'none' && endMode === 'until') {
      if (!parseDateKey(untilDate)) {
        setFormError('Pick a valid date for "Ends on".');
        return;
      }
      if (untilDate < (allDay ? startDate : dateKey(startsAt, eventTimezone))) {
        setFormError('The recurrence end date must be on or after the start date.');
        return;
      }
    }

    const rrule = buildRrule();
    const parsedInvitees = parseInvitees(invitees);
    if (!parsedInvitees.ok) {
      setFormError(parsedInvitees.error);
      return;
    }
    const attendeeEmails = parsedInvitees.emails;
    const cleanDescription = description.trim().length > 0 ? description : '';
    const cleanLocation = location.trim();
    const cleanEmailNote = emailNote.trim();

    setSaving(true);
    try {
      const response = await fetch('/api/calendar/events', {
        method: 'POST',
        credentials: 'include',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          title: cleanTitle,
          startsAt: new Date(startsAt).toISOString(),
          endsAt: new Date(endsAt).toISOString(),
          timezone: eventTimezone,
          ...(allDay ? {allDay: true} : {}),
          ...(cleanDescription.length > 0 ? {description: cleanDescription} : {}),
          ...(cleanLocation.length > 0 ? {location: cleanLocation} : {}),
          ...(cleanEmailNote.length > 0 ? {emailNote: cleanEmailNote} : {}),
          ...(rrule ? {rrule} : {}),
          ...(attendeeEmails.length > 0 ? {attendees: attendeeEmails} : {}),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        message?: string;
        invites?: InviteSummary;
      };
      if (!response.ok) {
        setFormError(body.message ?? `Could not create the event (HTTP ${response.status}).`);
        return;
      }
      setFormDay(null);
      const outcome = inviteNotice('Event created.', body.invites, 'created', attendeeEmails.length);
      showNotice(outcome.text, outcome.tone);
      setVersion(current => current + 1);
    } catch {
      setFormError('Could not reach the calendar API.');
    } finally {
      setSaving(false);
    }
  }

  /* ---------- week/day click handlers ---------- */

  function handleSlotClick(event: ReactMouseEvent<HTMLDivElement>, dayKey: string) {
    const rect = event.currentTarget.getBoundingClientRect();
    const y = event.clientY - rect.top;
    const raw = gridBounds.startHour * 60 + (y / HOUR_PX) * 60;
    const snapped = Math.floor(raw / SNAP_MINUTES) * SNAP_MINUTES;
    const minutes = Math.max(
      gridBounds.startHour * 60,
      Math.min(23 * 60 + 30, snapped),
    );
    openCreate(dayKey, {startMinutes: minutes, durationMinutes: DEFAULT_GRID_EVENT_MINUTES});
  }

  function handleAllDayClick(event: ReactMouseEvent<HTMLDivElement>, dayKey: string) {
    if (event.target !== event.currentTarget) return;
    openCreate(dayKey, {allDay: true});
  }

  const activeDays = visibleDays;
  const timeColumns =
    activeDays.length === 1
      ? '56px minmax(0, 1fr)'
      : `56px repeat(${activeDays.length}, minmax(104px, 1fr))`;
  const deleteCount = deleteDialog ? eventInvitees(deleteDialog.event).length : 0;

  return (
    <>
      <div className="calwrap">
        <div className="calhead">
          <button
            className="iconbtn"
            id="cal-prev"
            aria-label={
              view === 'month' ? 'Previous month' : view === 'week' ? 'Previous week' : 'Previous day'
            }
            onClick={() => step(-1)}>
            <ChevronLeft size={16} strokeWidth={1.7} aria-hidden />
          </button>
          <button className="btn secondary sm" id="cal-today" onClick={goToday}>
            Today
          </button>
          <button
            className="iconbtn"
            id="cal-next"
            aria-label={view === 'month' ? 'Next month' : view === 'week' ? 'Next week' : 'Next day'}
            onClick={() => step(1)}>
            <ChevronRight size={16} strokeWidth={1.7} aria-hidden />
          </button>
          <div className="calmonth" id="cal-title-label">
            {headerTitle}
          </div>
          {loading ? (
            <span style={{fontSize: 11, color: 'var(--ink3)'}}>Loading…</span>
          ) : null}
          <div className="seg" role="group" aria-label="Calendar view">
            {VIEW_OPTIONS.map(option => (
              <button
                key={option.value}
                type="button"
                id={`view-${option.value}`}
                className={view === option.value ? 'on' : ''}
                aria-pressed={view === option.value}
                onClick={() => switchView(option.value)}>
                {option.label}
              </button>
            ))}
          </div>
          <button
            className="btn ghost sm"
            onClick={subscribe}
            title="Copy a tokenized .ics URL for Apple Calendar / Google Calendar">
            <Rss size={14} strokeWidth={1.7} aria-hidden />
            Subscribe
          </button>
          <button
            className="btn secondary sm"
            id="booking-availability-button"
            onClick={openAvailability}
            title="Set the hours, weekdays and slot duration for the public booking page">
            <CalendarClock size={14} strokeWidth={1.7} aria-hidden />
            Booking availability
          </button>
          <button
            className="btn primary sm"
            id="cal-new-event"
            onClick={() => openCreate(view === 'month' ? today : focusKey)}>
            <Plus size={14} strokeWidth={1.7} aria-hidden />
            Event
          </button>
        </div>
        {subscribeNote ? (
          <div
            style={{
              fontSize: 11.5,
              color: 'var(--ink3)',
              background: 'var(--surface)',
              border: '1px solid var(--line)',
              borderRadius: 8,
              padding: '6px 9px',
              overflowWrap: 'anywhere',
            }}>
            {subscribeNote}
          </div>
        ) : null}
        {error ? (
          <div style={{fontSize: 11.5, color: 'var(--error)'}}>{error}</div>
        ) : null}
        {notice ? (
          <div
            role="status"
            aria-live="polite"
            style={{
              fontSize: 11.5,
              color: notice.tone === 'warn' ? 'var(--error)' : 'var(--ink2)',
              background: 'var(--surface)',
              border: `1px solid ${notice.tone === 'warn' ? 'var(--error)' : 'var(--line)'}`,
              borderRadius: 8,
              padding: '6px 9px',
            }}>
            {notice.text}
          </div>
        ) : null}

        {view === 'month' ? (
          <div className="calgrid">
            <div className="dowrow">
              {DOW.map(day => (
                <div className="dow" key={day}>
                  {day}
                </div>
              ))}
            </div>
            <div className="grid">
              {grid.cells.map(cell => {
                const dayEvents = eventsByDay.get(cell.key) ?? [];
                // Two events per cell keeps the lined grid readable; the rest
                // collapse into "+N more" (the full list stays in Upcoming).
                const visible = dayEvents.slice(0, 2);
                return (
                  <div
                    className={`day${cell.muted ? ' muted' : ''}${cell.key === today ? ' today' : ''}`}
                    key={cell.key}
                    onClick={() => {
                      setFocusKey(cell.key);
                      openCreate(cell.key);
                    }}
                    // min-width/overflow keep the 7 columns even: without them a
                    // long event title (white-space:nowrap) sets the column's
                    // min-content width and stretches the whole grid.
                    style={{cursor: 'pointer', minWidth: 0, overflow: 'hidden'}}
                    title={`Add an event on ${cell.key}`}>
                    <div className="n">{cell.day}</div>
                    {visible.map(event => {
                      const start = Date.parse(event.startsAt);
                      const time = event.allDay ? 'All day' : formatTime(start, event.timezone);
                      const repeat = recurrenceLabel(event);
                      const inviteesOfEvent = eventInvitees(event);
                      return (
                        <div
                          className={`ev ${eventTone(event.id)}`}
                          key={event.uid}
                          onClick={click => {
                            click.stopPropagation();
                            openOccurrence(event);
                          }}
                          title={`${time} ${event.title}${repeat ? ` · repeats ${repeat.toLowerCase()}` : ''}${
                            event.modified ? ' · modified occurrence' : ''
                          }${inviteesOfEvent.length > 0 ? ` · ${peopleLabel(inviteesOfEvent.length)}` : ''} — click to edit`}
                          style={{
                            padding: '3px 5px',
                            cursor: 'pointer',
                            ...(event.allDay ? {borderLeft: '3px solid var(--accent)'} : {}),
                          }}>
                          <div style={{fontSize: 9, fontWeight: 700, opacity: 0.72, lineHeight: 1.2}}>
                            {time}
                            {repeat ? (
                              <span
                                style={{display: 'inline-flex', marginLeft: 3, verticalAlign: '-1px'}}
                                title={`Repeats ${repeat.toLowerCase()}`}>
                                <Repeat size={9} strokeWidth={2} aria-hidden />
                              </span>
                            ) : null}
                            {event.modified ? (
                              <span
                                style={{display: 'inline-flex', marginLeft: 3, verticalAlign: '-1px'}}
                                title="Modified occurrence">
                                <Pencil size={9} strokeWidth={2} aria-hidden />
                              </span>
                            ) : null}
                            {inviteesOfEvent.length > 0 ? (
                              <span
                                style={{display: 'inline-flex', marginLeft: 3, verticalAlign: '-1px'}}
                                title={`${peopleLabel(inviteesOfEvent.length)}: ${inviteesOfEvent.join(', ')}`}>
                                <Users size={9} strokeWidth={2} aria-hidden />
                              </span>
                            ) : null}
                          </div>
                          <div
                            style={{
                              fontWeight: 600,
                              lineHeight: 1.3,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}>
                            {event.title}
                          </div>
                        </div>
                      );
                    })}
                    {dayEvents.length > visible.length ? (
                      <div style={{fontSize: 10, color: 'var(--ink3)', marginTop: 3}}>
                        +{dayEvents.length - visible.length} more
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="tg-shell" id="time-grid">
            <div className="tg-scroll" ref={tgScrollRef}>
              <div
                className="tg-inner"
                style={{minWidth: activeDays.length === 7 ? 784 : undefined}}>
                <div
                  className="tg-head"
                  style={{gridTemplateColumns: timeColumns}}>
                  <div className="tg-corner" aria-hidden="true" />
                  {activeDays.map(key => {
                    const weekday = mondayIndex(key);
                    const dayNumber = Number(key.slice(8, 10));
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`tg-dayhead${key === today ? ' today' : ''}`}
                        title={
                          view === 'week'
                            ? `Open ${longDate(key)}`
                            : longDate(key)
                        }
                        aria-label={`${longDate(key)}${view === 'week' ? ' — open day view' : ''}`}
                        onClick={() => {
                          if (view === 'week') {
                            gotoDay(key);
                            setView('day');
                          }
                        }}>
                        <span className="tg-dow">{DOW[weekday] ?? ''}</span>
                        <span className="tg-date">{dayNumber}</span>
                      </button>
                    );
                  })}
                </div>
                <div
                  className="tg-allday"
                  style={{gridTemplateColumns: timeColumns}}>
                  <div className="tg-allday-label">All day</div>
                  {activeDays.map(key => {
                    const items = allDayByDay.get(key) ?? [];
                    return (
                      <div
                        className="tg-allday-col"
                        key={key}
                        data-allday={key}
                        title={`Add an all-day event on ${key}`}
                        onClick={event => handleAllDayClick(event, key)}>
                        {items.map(event => (
                          <button
                            type="button"
                            key={`${event.uid}-${key}`}
                            className={`tg-allday-ev ${eventTone(event.id)}`}
                            onClick={click => {
                              click.stopPropagation();
                              openOccurrence(event);
                            }}
                            title={`All day · ${event.title} — click to edit`}>
                            {event.title}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="tg-allday-add"
                          aria-label={`Add an all-day event on ${longDate(key)}`}
                          title="Add an all-day event"
                          onClick={click => {
                            click.stopPropagation();
                            openCreate(key, {allDay: true});
                          }}>
                          +
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="tg-body" style={{gridTemplateColumns: timeColumns}}>
                  <div className="tg-times">
                    {Array.from({length: gridBounds.hourCount}, (_, index) => {
                      const hour = gridBounds.startHour + index;
                      return (
                        <div className="tg-time" key={hour} style={{height: HOUR_PX}}>
                          {formatClockMinutes(hour * 60)}
                        </div>
                      );
                    })}
                  </div>
                  {activeDays.map(key => {
                    const positioned = positionedByDay.get(key) ?? [];
                    return (
                      <div
                        className={`tg-col${key === today ? ' today' : ''}`}
                        key={key}
                        data-day={key}
                        style={{
                          height: gridBounds.hourCount * HOUR_PX,
                          backgroundSize: `100% ${HOUR_PX}px`,
                        }}
                        onClick={event => handleSlotClick(event, key)}
                        title={`Click an empty slot to add an event on ${key}`}>
                        {positioned.map(positionedSegment => {
                          const {event} = positionedSegment;
                          const startMs = Date.parse(event.startsAt);
                          const endMs = Date.parse(event.endsAt);
                          const topPx =
                            ((positionedSegment.startMin - gridBounds.startHour * 60) / 60) * HOUR_PX;
                          const heightPx = Math.max(
                            18,
                            ((positionedSegment.endMin - positionedSegment.startMin) / 60) * HOUR_PX - 2,
                          );
                          const startLabel = formatTime(startMs, event.timezone);
                          const endLabel = formatTime(endMs, event.timezone);
                          const short = heightPx < 40;
                          const repeat = recurrenceLabel(event);
                          const inviteesOfEvent = eventInvitees(event);
                          return (
                            <button
                              type="button"
                              key={`${event.uid}-${key}`}
                              className={`tg-ev ${eventTone(event.id)}${short ? ' short' : ''}`}
                              style={{
                                top: topPx,
                                height: heightPx,
                                left: `calc(${positionedSegment.leftPct}% + 2px)`,
                                width: `calc(${positionedSegment.widthPct}% - 4px)`,
                              }}
                              onClick={click => {
                                click.stopPropagation();
                                openOccurrence(event);
                              }}
                              title={`${startLabel}–${endLabel} ${event.title}${
                                repeat ? ` · repeats ${repeat.toLowerCase()}` : ''
                              }${event.modified ? ' · modified occurrence' : ''}${
                                inviteesOfEvent.length > 0
                                  ? ` · ${peopleLabel(inviteesOfEvent.length)}`
                                  : ''
                              } — click to edit`}>
                              <div className="tg-ev-time">
                                <span>{short ? startLabel : `${startLabel}–${endLabel}`}</span>
                                {repeat ? <Repeat size={8} strokeWidth={2} aria-hidden /> : null}
                                {event.modified ? (
                                  <Pencil size={8} strokeWidth={2} aria-hidden />
                                ) : null}
                                {inviteesOfEvent.length > 0 ? (
                                  <Users size={8} strokeWidth={2} aria-hidden />
                                ) : null}
                              </div>
                              <div className="tg-ev-title">{event.title}</div>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="tg-hint">
              {view === 'week'
                ? 'Click an empty slot to create an event (1 h default, snapped to 30 min) · click a day header to open Day view · times shown in each event’s own timezone.'
                : 'Click an empty slot to create an event (1 h default, snapped to 30 min) · times shown in each event’s own timezone.'}
            </div>
          </div>
        )}
      </div>

      <aside className="upcoming">
        <h3>Upcoming</h3>
        {upcoming.length === 0 ? (
          <div className="upcard">
            <div className="s">Nothing scheduled in the next 90 days.</div>
          </div>
        ) : (
          upcoming.slice(0, 6).map(event => {
            const detail = describeRrule(event.rrule);
            const inviteesOfEvent = eventInvitees(event);
            return (
              <div className="upcard" key={event.uid}>
                <div className="t">
                  {event.title}
                  {detail ? (
                    <span
                      style={{
                        fontWeight: 600,
                        fontSize: 10.5,
                        color: 'var(--ink3)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                        marginLeft: 3,
                      }}>
                      <Repeat size={11} strokeWidth={1.7} aria-hidden />
                      {detail}
                    </span>
                  ) : null}
                  {event.modified ? (
                    <span
                      title="Modified occurrence (RECURRENCE-ID override)"
                      style={{
                        fontWeight: 600,
                        fontSize: 10.5,
                        color: 'var(--ink3)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                        marginLeft: 3,
                      }}>
                      <Pencil size={11} strokeWidth={1.7} aria-hidden />
                      modified
                    </span>
                  ) : null}
                </div>
                <div className="s">
                  {formatEventDate(Date.parse(event.startsAt), event.timezone)} ·{' '}
                  {event.allDay
                    ? 'All day'
                    : formatTime(Date.parse(event.startsAt), event.timezone)}{' '}
                  ·{' '}
                  {event.allDay
                    ? 'All-day event'
                    : `${durationMinutes(Date.parse(event.startsAt), Date.parse(event.endsAt))} min`}{' '}
                  · {event.timezone}
                </div>
                {inviteesOfEvent.length > 0 ? (
                  <div
                    className="s"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      overflowWrap: 'anywhere',
                    }}
                    title={`Invitați: ${inviteesOfEvent.join(', ')}`}>
                    <Users size={11} strokeWidth={1.7} aria-hidden style={{flexShrink: 0}} />
                    <span>
                      Invitați: {inviteesOfEvent.slice(0, 2).join(', ')}
                      {inviteesOfEvent.length > 2 ? ` +${inviteesOfEvent.length - 2}` : ''}
                    </span>
                  </div>
                ) : null}
              </div>
            );
          })
        )}

        <h3 style={{marginTop: 18}}>Content templates</h3>
        <div className="upcard" id="templates-card">
          {templates.length === 0 ? (
            <div className="tpl-empty">
              No content templates yet — save one from the event editor or create one here.
            </div>
          ) : (
            templates.map(template => (
              <button
                type="button"
                className="tpl-row"
                key={template.id}
                data-template-id={template.id}
                onClick={() => openTemplateEditor(template.id)}
                title={`Edit template: ${template.name}`}>
                <span className="tpl-name">{template.name}</span>
                <span className="tpl-meta">
                  {template.title}
                  {template.durationMinutes != null ? ` · ${template.durationMinutes} min` : ''}
                </span>
              </button>
            ))
          )}
          <button
            type="button"
            className="btn secondary sm"
            id="new-template"
            style={{marginTop: 8, width: '100%', justifyContent: 'center'}}
            onClick={() => openTemplateEditor(null)}>
            <Plus size={13} strokeWidth={1.7} aria-hidden />
            New template
          </button>
        </div>

        <h3 style={{marginTop: 18}}>Booking page</h3>
        <div className="upcard">
          <div className="t">Page content</div>
          <label style={LABEL} htmlFor="booking-title">
            Title
          </label>
          <input
            id="booking-title"
            style={FIELD}
            value={settingsTitle}
            onChange={event => setSettingsTitle(event.target.value)}
            placeholder={DEFAULT_BOOKING_TITLE}
          />
          <label style={LABEL} htmlFor="booking-location">
            Location
          </label>
          <input
            id="booking-location"
            style={FIELD}
            value={settingsLocation}
            onChange={event => setSettingsLocation(event.target.value)}
            placeholder={DEFAULT_BOOKING_LOCATION}
          />
          <label style={LABEL} htmlFor="booking-description">
            Description
          </label>
          <textarea
            id="booking-description"
            className="field-area"
            rows={3}
            value={settingsDescription}
            onChange={event => setSettingsDescription(event.target.value)}
            placeholder="What the call is about, what to prepare, who it is for…"
          />
          <div className="field-hint">
            Shown on the public booking page. Leave title/location empty to use the defaults
            ({DEFAULT_BOOKING_TITLE} / {DEFAULT_BOOKING_LOCATION}).
          </div>
        </div>
        <div className="upcard">
          <div className="t">Availability</div>
          <div className="s" id="booking-availability-summary">
            {describeAvailability(availability.dayHours, availability.durationMinutes)}
          </div>
          <div className="s">
            {availability.timezone} · {WEEKDAY_SHORT.join(', ')} grid
          </div>
          <button
            type="button"
            className="btn secondary sm"
            id="edit-availability"
            style={{marginTop: 8, width: '100%', justifyContent: 'center'}}
            onClick={openAvailability}>
            <CalendarClock size={13} strokeWidth={1.7} aria-hidden />
            Edit availability
          </button>
        </div>
        <div className="upcard">
          <div className="t">Link &amp; timezone</div>
          <label style={LABEL} htmlFor="booking-tz">
            Booking timezone
          </label>
          <select
            id="booking-tz"
            style={FIELD}
            value={settingsTz}
            onChange={event => setSettingsTz(event.target.value)}>
            {(TIMEZONE_OPTIONS.includes(settingsTz)
              ? TIMEZONE_OPTIONS
              : [...TIMEZONE_OPTIONS, settingsTz]
            ).map(zone => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
          <label style={LABEL} htmlFor="booking-slug">
            Booking slug
          </label>
          <input
            id="booking-slug"
            style={FIELD}
            value={settingsSlug}
            onChange={event => setSettingsSlug(event.target.value)}
            placeholder="adrian"
          />
          <button
            type="button"
            className="btn secondary sm"
            id="save-booking-settings"
            style={{marginTop: 10, width: '100%', justifyContent: 'center'}}
            disabled={settingsSaving}
            onClick={() => void saveBookingSettings()}>
            {settingsSaving ? 'Saving…' : 'Save booking settings'}
          </button>
          <div className="s" id="booking-settings-note" style={{overflowWrap: 'anywhere'}}>
            {settingsNote ?? `Public page: /booking?slug=${settingsSlug} · ${settingsTz}`}
          </div>
        </div>
      </aside>

      {/* ---------- new event form ---------- */}
      {formDay ? (
        <div
          className="overlay on"
          onClick={event => event.target === event.currentTarget && setFormDay(null)}>
          <form style={PANEL} onSubmit={submit}>
            <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
              <div style={{fontSize: 13.5, fontWeight: 750}}>New event</div>
              <div className="spacer" />
              <button
                type="button"
                className="iconbtn"
                aria-label="Close"
                onClick={() => setFormDay(null)}>
                <X size={15} strokeWidth={1.7} aria-hidden />
              </button>
            </div>
            <div style={{fontSize: 11.5, color: 'var(--ink3)', marginTop: 2}}>
              {longDate(formDay)} · {eventTimezone}
            </div>
            <label style={LABEL} htmlFor="cal-template">
              Content template
            </label>
            <select
              id="cal-template"
              style={FIELD}
              value={templateId}
              onChange={event => applyTemplateToForm(event.target.value)}>
              <option value="">Custom (no template)</option>
              {templates.map(template => (
                <option key={template.id} value={template.id}>
                  {template.name}
                  {template.durationMinutes != null ? ` · ${template.durationMinutes} min` : ''}
                </option>
              ))}
            </select>
            <div className="field-hint">
              Applies the template’s title, description, location, invitation note and default
              duration. Editing any field switches back to Custom.
            </div>
            <label style={LABEL} htmlFor="cal-title">
              Title
            </label>
            <input
              id="cal-title"
              style={FIELD}
              value={title}
              onChange={event => {
                setTitle(event.target.value);
                setTemplateId('');
              }}
              placeholder="Intro call with Ana"
              autoFocus
            />
            <label style={LABEL} htmlFor="cal-invitees">
              Invitați
            </label>
            <input
              id="cal-invitees"
              style={FIELD}
              value={invitees}
              onChange={event => setInvitees(event.target.value)}
              placeholder="ana@acme.studio, adrian@tuci.dev"
              autoComplete="off"
              spellCheck={false}
            />
            <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 5}}>
              Comma-separated emails — each invitee gets an .ics invitation (METHOD:REQUEST) by
              email. Leave empty for a plain event.
            </div>
            <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 12}}>
              <input
                id="cal-allday"
                type="checkbox"
                checked={allDay}
                onChange={event => toggleAllDay(event.target.checked)}
                style={{width: 16, height: 16, accentColor: 'var(--accent)'}}
              />
              <label
                htmlFor="cal-allday"
                style={{fontSize: 12.5, color: 'var(--ink2)', cursor: 'pointer'}}>
                All day
              </label>
            </div>
            <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8}}>
              {allDay ? (
                <>
                  <div>
                    <label style={LABEL} htmlFor="cal-start-date">
                      Starts
                    </label>
                    <input
                      id="cal-start-date"
                      type="date"
                      style={FIELD}
                      value={startDate}
                      onChange={event => {
                        setStartDate(event.target.value);
                        if (endDate < event.target.value) setEndDate(event.target.value);
                      }}
                    />
                  </div>
                  <div>
                    <label style={LABEL} htmlFor="cal-end-date">
                      Ends
                    </label>
                    <input
                      id="cal-end-date"
                      type="date"
                      min={startDate}
                      style={FIELD}
                      value={endDate}
                      onChange={event => setEndDate(event.target.value)}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label style={LABEL} htmlFor="cal-start">
                      Start
                    </label>
                    <input
                      id="cal-start"
                      type="datetime-local"
                      style={FIELD}
                      value={startValue}
                      onChange={event => {
                        const next = event.target.value;
                        setStartValue(next);
                        if (appliedDuration && !allDay) {
                          const computed = endForDuration(next, appliedDuration, eventTimezone);
                          if (computed) setEndValue(computed);
                        }
                      }}
                    />
                  </div>
                  <div>
                    <label style={LABEL} htmlFor="cal-end">
                      End
                    </label>
                    <input
                      id="cal-end"
                      type="datetime-local"
                      style={FIELD}
                      value={endValue}
                      onChange={event => {
                        setEndValue(event.target.value);
                        setAppliedDuration(null);
                      }}
                    />
                  </div>
                </>
              )}
            </div>
            <label style={LABEL} htmlFor="cal-location">
              Location
            </label>
            <input
              id="cal-location"
              style={FIELD}
              value={location}
              onChange={event => {
                setLocation(event.target.value);
                setTemplateId('');
              }}
              placeholder="Google Meet"
            />
            <label style={LABEL} htmlFor="cal-description">
              Description
            </label>
            <textarea
              id="cal-description"
              className="field-area"
              rows={3}
              value={description}
              onChange={event => {
                setDescription(event.target.value);
                setTemplateId('');
              }}
              placeholder="Agenda, prep notes, dial-in…"
            />
            <label style={LABEL} htmlFor="cal-email-note">
              Invitation note (optional)
            </label>
            <textarea
              id="cal-email-note"
              className="field-area"
              rows={2}
              value={emailNote}
              onChange={event => {
                setEmailNote(event.target.value);
                setTemplateId('');
              }}
              placeholder="A short note added to the invitation and cancellation emails"
            />
            <div className="field-hint">
              Included in the invitation/cancellation email body only — not in the calendar
              attachment description.
            </div>
            <label style={LABEL} htmlFor="cal-repeats">
              Repeats
            </label>
            <select
              id="cal-repeats"
              style={FIELD}
              value={recurrence}
              onChange={event => {
                const next = event.target.value as Recurrence;
                setRecurrence(next);
                if (next === 'weekly' && weekdays.length === 0 && formDay) {
                  setWeekdays([mondayIndex(formDay)]);
                }
              }}>
              {RECURRENCE_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {recurrence !== 'none' ? (
              <>
                <div style={{display: 'grid', gridTemplateColumns: '120px 1fr', gap: 8}}>
                  <div>
                    <label style={LABEL} htmlFor="cal-repeat-interval">
                      Every
                    </label>
                    <input
                      id="cal-repeat-interval"
                      type="number"
                      min={1}
                      max={365}
                      style={FIELD}
                      value={repeatInterval}
                      onChange={event => setRepeatInterval(Number(event.target.value))}
                    />
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--ink3)',
                      alignSelf: 'end',
                      paddingBottom: 8,
                    }}>
                    {INTERVAL_UNIT[recurrence]}
                  </div>
                </div>
                {recurrence === 'weekly' ? (
                  <div>
                    <label style={LABEL} htmlFor="cal-weekday-monday">
                      On days
                    </label>
                    <div
                      id="cal-weekday-monday"
                      style={{display: 'flex', gap: 4, flexWrap: 'wrap'}}
                      role="group"
                      aria-label="Weekdays">
                      {DOW.map((day, index) => (
                        <button
                          key={day}
                          type="button"
                          aria-pressed={weekdays.includes(index)}
                          onClick={() => toggleWeekday(index)}
                          style={weekdayButtonStyle(weekdays.includes(index))}>
                          {day}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8}}>
                  <div>
                    <label style={LABEL} htmlFor="cal-end-mode">
                      Ends
                    </label>
                    <select
                      id="cal-end-mode"
                      style={FIELD}
                      value={endMode}
                      onChange={event => setEndMode(event.target.value as EndMode)}>
                      <option value="count">After N occurrences</option>
                      <option value="until">On a date</option>
                    </select>
                  </div>
                  {endMode === 'count' ? (
                    <div>
                      <label style={LABEL} htmlFor="cal-repeat-count">
                        Occurrences
                      </label>
                      <input
                        id="cal-repeat-count"
                        type="number"
                        min={1}
                        max={1000}
                        style={FIELD}
                        value={repeatCount}
                        onChange={event => setRepeatCount(Number(event.target.value))}
                      />
                    </div>
                  ) : (
                    <div>
                      <label style={LABEL} htmlFor="cal-until-date">
                        Until
                      </label>
                      <input
                        id="cal-until-date"
                        type="date"
                        style={FIELD}
                        value={untilDate}
                        min={allDay ? startDate : (startValue.slice(0, 10) || undefined)}
                        onChange={event => setUntilDate(event.target.value)}
                      />
                    </div>
                  )}
                </div>
                <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 7}}>
                  {describeRrule(buildRrule()) ?? 'Custom recurrence'}
                </div>
              </>
            ) : null}
            <label style={LABEL} htmlFor="cal-timezone">
              Timezone
            </label>
            <select
              id="cal-timezone"
              style={FIELD}
              value={eventTimezone}
              onChange={event => changeTimezone(event.target.value)}>
              {TIMEZONE_OPTIONS.map(zone => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
            <div style={{marginTop: 12}}>
              {templateSaveOpen ? (
                <div className="tpl-inline">
                  <input
                    id="cal-template-name"
                    style={FIELD}
                    value={templateSaveName}
                    onChange={event => setTemplateSaveName(event.target.value)}
                    placeholder="Template name (e.g. Intro call — 30 min)"
                    aria-label="Template name"
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void saveTemplateFromForm();
                      }
                    }}
                  />
                  <button
                    type="button"
                    id="cal-template-save"
                    className="btn secondary sm"
                    disabled={templateSaving}
                    onClick={() => void saveTemplateFromForm()}>
                    {templateSaving ? 'Saving…' : 'Save template'}
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={templateSaving}
                    onClick={() => {
                      setTemplateSaveOpen(false);
                      setTemplateSaveName('');
                    }}>
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  id="cal-save-template"
                  className="btn ghost sm"
                  onClick={() => {
                    setTemplateSaveOpen(true);
                    setTemplateSaveName((current: string) =>
                      current.length > 0 ? current : title.trim() || 'New template',
                    );
                  }}>
                  Save as template
                </button>
              )}
              {templateSaveNote ? <div className="tpl-note">{templateSaveNote}</div> : null}
            </div>
            {formError ? (
              <div style={{fontSize: 11.5, color: 'var(--error)', marginTop: 10}}>{formError}</div>
            ) : null}
            <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 16}}>
              <button type="submit" className="btn primary sm" disabled={saving}>
                {saving ? 'Saving…' : 'Create event'}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setFormDay(null)}>
                Cancel
              </button>
              <div className="spacer" />
              <span style={{fontSize: 11, color: 'var(--ink3)'}}>
                Times in {eventTimezone}
              </span>
            </div>
          </form>
        </div>
      ) : null}

      {/* ---------- occurrence / event editor ---------- */}
      {occurrence ? (
        <div
          className="overlay on"
          onClick={event => event.target === event.currentTarget && setOccurrence(null)}>
          <form
            style={PANEL}
            onSubmit={event => {
              event.preventDefault();
              void saveOccurrence();
            }}>
            <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
              <div style={{fontSize: 13.5, fontWeight: 750}}>
                {occurrence.event.recurring ? 'Edit occurrence' : 'Edit event'}
              </div>
              {occurrence.event.modified ? (
                <span
                  title="This instance carries a RECURRENCE-ID override"
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '.06em',
                    textTransform: 'uppercase',
                    color: 'var(--accent)',
                    border: '1px solid var(--accent)',
                    borderRadius: 999,
                    padding: '2px 7px',
                  }}>
                  Modified
                </span>
              ) : null}
              <div className="spacer" />
              <button
                type="button"
                className="iconbtn"
                aria-label="Close"
                onClick={() => setOccurrence(null)}>
                <X size={15} strokeWidth={1.7} aria-hidden />
              </button>
            </div>
            <div style={{fontSize: 11.5, color: 'var(--ink3)', marginTop: 2}}>
              {formatEventDate(Date.parse(occurrence.event.startsAt), occurrence.event.timezone)} ·{' '}
              {occurrence.event.timezone}
              {occurrence.event.recurring ? ' · only this occurrence changes' : ''}
            </div>
            <label style={LABEL} htmlFor="occ-template">
              Content template
            </label>
            <select
              id="occ-template"
              style={FIELD}
              value={occurrence.templateId}
              onChange={event => applyTemplateToOccurrence(event.target.value)}>
              <option value="">Custom (no template)</option>
              {templates.map(template => (
                <option key={template.id} value={template.id}>
                  {template.name}
                  {template.durationMinutes != null ? ` · ${template.durationMinutes} min` : ''}
                </option>
              ))}
            </select>
            <div className="field-hint">
              {occurrence.event.recurring
                ? 'Applies the template’s title, description and duration to this occurrence only.'
                : 'Applies the template’s title, description, location, invitation note and duration.'}
            </div>
            <label style={LABEL} htmlFor="occ-title">
              Title
            </label>
            <input
              id="occ-title"
              style={FIELD}
              value={occurrence.title}
              onChange={event =>
                patchOccurrence({title: event.target.value, templateId: ''})
              }
              placeholder="Intro call with Ana"
              autoFocus
            />
            {occurrence.event.recurring ? (
              eventInvitees(occurrence.event).length > 0 ? (
                <>
                  <div style={LABEL}>Invitați</div>
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--ink2)',
                      border: '1px solid var(--line)',
                      borderRadius: 8,
                      padding: '7px 9px',
                      overflowWrap: 'anywhere',
                    }}>
                    {eventInvitees(occurrence.event).join(', ')}
                  </div>
                  <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 5}}>
                    Invitees belong to the whole series; occurrence overrides do not email them.
                  </div>
                </>
              ) : null
            ) : (
              <>
                <label style={LABEL} htmlFor="occ-invitees">
                  Invitați
                </label>
                <input
                  id="occ-invitees"
                  style={FIELD}
                  value={occurrence.invitees}
                  onChange={event => patchOccurrence({invitees: event.target.value})}
                  placeholder="ana@acme.studio, adrian@tuci.dev"
                  autoComplete="off"
                  spellCheck={false}
                />
                <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 5}}>
                  Comma-separated emails. Saving emails updated invitations; removed invitees get
                  a cancellation.
                </div>
              </>
            )}
            {occurrence.event.allDay ? (
              <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8}}>
                <div>
                  <label style={LABEL} htmlFor="occ-start-date">
                    Starts
                  </label>
                  <input
                    id="occ-start-date"
                    type="date"
                    style={FIELD}
                    value={occurrence.startDate}
                    onChange={event => {
                      const startDate = event.target.value;
                      patchOccurrence({
                        startDate,
                        ...(parseDateKey(startDate) && occurrence.endDate < startDate
                          ? {endDate: startDate}
                          : {}),
                      });
                    }}
                  />
                </div>
                <div>
                  <label style={LABEL} htmlFor="occ-end-date">
                    Ends
                  </label>
                  <input
                    id="occ-end-date"
                    type="date"
                    min={occurrence.startDate}
                    style={FIELD}
                    value={occurrence.endDate}
                    onChange={event => patchOccurrence({endDate: event.target.value})}
                  />
                </div>
              </div>
            ) : (
              <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8}}>
                <div>
                  <label style={LABEL} htmlFor="occ-start">
                    Start
                  </label>
                  <input
                    id="occ-start"
                    type="datetime-local"
                    style={FIELD}
                    value={occurrence.startValue}
                    onChange={event => patchOccurrence({startValue: event.target.value})}
                  />
                </div>
                <div>
                  <label style={LABEL} htmlFor="occ-end">
                    End
                  </label>
                  <input
                    id="occ-end"
                    type="datetime-local"
                    style={FIELD}
                    value={occurrence.endValue}
                    onChange={event => patchOccurrence({endValue: event.target.value})}
                  />
                </div>
              </div>
            )}
            {occurrence.event.recurring ? (
              <>
                <label style={LABEL} htmlFor="occ-description">
                  Description (this occurrence)
                </label>
                <textarea
                  id="occ-description"
                  className="field-area"
                  rows={3}
                  value={occurrence.description}
                  onChange={event =>
                    patchOccurrence({description: event.target.value, templateId: ''})
                  }
                  placeholder="Agenda, prep notes, dial-in…"
                />
                <div className="field-hint">
                  Location and the invitation note belong to the whole series — this editor only
                  overrides title, time and description for one occurrence.
                </div>
              </>
            ) : (
              <>
                <label style={LABEL} htmlFor="occ-location">
                  Location
                </label>
                <input
                  id="occ-location"
                  style={FIELD}
                  value={occurrence.location}
                  onChange={event =>
                    patchOccurrence({location: event.target.value, templateId: ''})
                  }
                  placeholder="Google Meet"
                />
                <label style={LABEL} htmlFor="occ-description">
                  Description
                </label>
                <textarea
                  id="occ-description"
                  className="field-area"
                  rows={3}
                  value={occurrence.description}
                  onChange={event =>
                    patchOccurrence({description: event.target.value, templateId: ''})
                  }
                  placeholder="Agenda, prep notes, dial-in…"
                />
                <label style={LABEL} htmlFor="occ-email-note">
                  Invitation note (optional)
                </label>
                <textarea
                  id="occ-email-note"
                  className="field-area"
                  rows={2}
                  value={occurrence.emailNote}
                  onChange={event =>
                    patchOccurrence({emailNote: event.target.value, templateId: ''})
                  }
                  placeholder="A short note added to the invitation and cancellation emails"
                />
                <div className="field-hint">
                  Included in the invitation/cancellation email body only — not in the calendar
                  attachment description.
                </div>
              </>
            )}
            <div style={{marginTop: 12}}>
              {occurrence.templateSaveOpen ? (
                <div className="tpl-inline">
                  <input
                    id="occ-template-name"
                    style={FIELD}
                    value={occurrence.templateSaveName}
                    onChange={event => patchOccurrence({templateSaveName: event.target.value})}
                    placeholder="Template name (e.g. Intro call — 30 min)"
                    aria-label="Template name"
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void saveTemplateFromOccurrence();
                      }
                    }}
                  />
                  <button
                    type="button"
                    id="occ-template-save"
                    className="btn secondary sm"
                    disabled={occurrence.templateSaveBusy || occurrence.saving}
                    onClick={() => void saveTemplateFromOccurrence()}>
                    {occurrence.templateSaveBusy ? 'Saving…' : 'Save template'}
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={occurrence.templateSaveBusy || occurrence.saving}
                    onClick={() => patchOccurrence({templateSaveOpen: false, templateSaveName: ''})}>
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  id="occ-save-template"
                  className="btn ghost sm"
                  onClick={() =>
                    patchOccurrence({
                      templateSaveOpen: true,
                      templateSaveName: occurrence.title.trim() || 'New template',
                    })
                  }>
                  Save as template
                </button>
              )}
              {occurrence.templateSaveNote ? (
                <div className="tpl-note">{occurrence.templateSaveNote}</div>
              ) : null}
            </div>
            {occurrence.error ? (
              <div style={{fontSize: 11.5, color: 'var(--error)', marginTop: 10}}>
                {occurrence.error}
              </div>
            ) : null}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginTop: 16,
                flexWrap: 'wrap',
              }}>
              <button type="submit" className="btn primary sm" disabled={occurrence.saving}>
                {occurrence.saving
                  ? 'Saving…'
                  : occurrence.event.recurring
                    ? 'Save occurrence'
                    : 'Save event'}
              </button>
              {occurrence.event.recurring && occurrence.event.modified ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={occurrence.saving}
                  onClick={() => void revertOccurrence()}>
                  <RotateCcw size={13} strokeWidth={1.7} aria-hidden />
                  Reset occurrence
                </button>
              ) : null}
              <div className="spacer" />
              {occurrence.event.recurring ? (
                <>
                  <button
                    type="button"
                    className="btn secondary sm"
                    id="occ-cancel-instance"
                    disabled={occurrence.saving}
                    onClick={() => void cancelOccurrence()}
                    title="Hide only this occurrence; the rest of the series continues">
                    Cancel this occurrence
                  </button>
                  <button
                    type="button"
                    className="btn secondary sm"
                    id="occ-delete-series"
                    disabled={occurrence.saving}
                    style={DANGER_BUTTON}
                    onClick={openDeleteDialog}>
                    <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                    Delete entire series
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn secondary sm"
                  id="occ-delete-event"
                  disabled={occurrence.saving}
                  style={DANGER_BUTTON}
                  onClick={openDeleteDialog}>
                  <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                  Delete event
                </button>
              )}
            </div>
            <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 8, lineHeight: 1.5}}>
              {occurrence.event.recurring
                ? '“Cancel this occurrence” hides only this date and keeps the series. “Delete entire series” permanently removes every occurrence and override. Saving changes only this occurrence (RECURRENCE-ID override).'
                : 'Delete opens a confirmation step. This event does not repeat.'}
            </div>
          </form>
        </div>
      ) : null}

      {/* ---------- delete confirmation dialog ---------- */}
      {deleteDialog ? (
        <Modal
          name="delete-event"
          title={deleteDialog.series ? 'Delete entire series' : 'Delete event'}
          subtitle={`${formatEventDate(Date.parse(deleteDialog.event.startsAt), deleteDialog.event.timezone)} · ${deleteDialog.event.timezone}`}
          size="md"
          busy={deleteDialog.busy}
          onClose={() => {
            if (!deleteDialog.busy) setDeleteDialog(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn secondary sm"
                id="delete-cancel"
                disabled={deleteDialog.busy}
                onClick={() => setDeleteDialog(null)}>
                {deleteDialog.series ? 'Keep series' : 'Keep event'}
              </button>
              <div className="spacer" />
              {deleteDialog.series ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  id="delete-cancel-occurrence"
                  disabled={deleteDialog.busy}
                  onClick={() => {
                    setDeleteDialog(null);
                    void cancelOccurrence();
                  }}>
                  Cancel this occurrence instead
                </button>
              ) : null}
              <button
                type="button"
                className="btn primary sm"
                id="delete-confirm"
                style={DANGER_PRIMARY}
                disabled={deleteDialog.busy}
                onClick={() => void confirmDelete()}>
                <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                {deleteDialog.busy
                  ? 'Deleting…'
                  : deleteDialog.series
                    ? 'Delete entire series'
                    : 'Delete event'}
              </button>
            </>
          }>
          <div className="del-body">
            <div className="del-title">{deleteDialog.event.title}</div>
            {deleteDialog.series ? (
              <>
                <div>
                  This permanently deletes the <strong>whole series</strong> — every occurrence,
                  including cancelled or modified ones — from your calendar and the public ICS
                  feed. It cannot be undone.
                </div>
                <div className="del-warn">
                  Want to keep the series and only skip this date? Close this dialog and choose{' '}
                  <strong>Cancel this occurrence</strong> instead.
                </div>
              </>
            ) : (
              <div>
                This permanently deletes the event from your calendar and from the public ICS
                feed. It cannot be undone.
              </div>
            )}
            {deleteCount > 0 ? (
              <label className="del-option" htmlFor="delete-notify">
                <input
                  id="delete-notify"
                  type="checkbox"
                  checked={deleteDialog.notify}
                  onChange={event =>
                    setDeleteDialog(current =>
                      current ? {...current, notify: event.target.checked} : current,
                    )
                  }
                />
                <span className="del-option-text">
                  <span className="del-option-title">
                    Notify attendees (send cancellation email)
                  </span>
                  <span className="del-option-hint">
                    {peopleLabel(deleteCount)} will receive a{' '}
                    {deleteDialog.series ? 'series cancellation' : 'cancellation'} email (iTIP
                    METHOD:CANCEL with cancel.ics). Untick to delete silently — their calendars
                    will keep the event.
                  </span>
                </span>
              </label>
            ) : (
              <div className="del-option-hint">
                No invitees on this event, so no cancellation email is needed.
              </div>
            )}
            {deleteDialog.error ? <div className="del-error">{deleteDialog.error}</div> : null}
          </div>
        </Modal>
      ) : null}

      {/* ---------- content template editor modal ---------- */}
      {templateEditor ? (
        <Modal
          name="template-editor"
          title={templateEditor.id ? 'Edit content template' : 'New content template'}
          subtitle="Reusable content you can apply when creating or editing an event."
          size="md"
          busy={templateBusy}
          onClose={() => {
            if (!templateBusy) closeTemplateEditor();
          }}
          footer={
            <>
              {templateEditor.id ? (
                confirmDeleteTemplate ? (
                  <>
                    <button
                      type="button"
                      className="btn primary sm"
                      id="tpl-delete-confirm"
                      style={DANGER_PRIMARY}
                      disabled={templateBusy}
                      onClick={() => void deleteTemplateFromEditor()}>
                      Delete template
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={templateBusy}
                      onClick={() => setConfirmDeleteTemplate(false)}>
                      Keep
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn ghost sm"
                    id="tpl-delete"
                    style={DANGER_BUTTON}
                    disabled={templateBusy}
                    onClick={() => setConfirmDeleteTemplate(true)}>
                    <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                    Delete
                  </button>
                )
              ) : null}
              <div className="spacer" />
              <button
                type="button"
                className="btn secondary sm"
                id="tpl-cancel"
                disabled={templateBusy}
                onClick={closeTemplateEditor}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary sm"
                id="tpl-save"
                disabled={templateBusy}
                onClick={() => void saveTemplateEditor()}>
                {templateBusy ? 'Saving…' : 'Save template'}
              </button>
            </>
          }>
          <div className="tpl-editor">
            <label style={LABEL} htmlFor="tpl-name">
              Template name
            </label>
            <input
              id="tpl-name"
              style={FIELD}
              value={templateForm.name}
              onChange={event => setTemplateForm(current => ({...current, name: event.target.value}))}
              placeholder="Intro call — 30 min"
              autoFocus
            />
            <label style={LABEL} htmlFor="tpl-title">
              Event title
            </label>
            <input
              id="tpl-title"
              style={FIELD}
              value={templateForm.title}
              onChange={event => setTemplateForm(current => ({...current, title: event.target.value}))}
              placeholder="Intro call with {{name}}"
            />
            <label style={LABEL} htmlFor="tpl-location">
              Location
            </label>
            <input
              id="tpl-location"
              style={FIELD}
              value={templateForm.location}
              onChange={event =>
                setTemplateForm(current => ({...current, location: event.target.value}))
              }
              placeholder="Google Meet"
            />
            <label style={LABEL} htmlFor="tpl-description">
              Description
            </label>
            <textarea
              id="tpl-description"
              className="field-area"
              rows={3}
              value={templateForm.description}
              onChange={event =>
                setTemplateForm(current => ({...current, description: event.target.value}))
              }
              placeholder="Agenda, prep notes, dial-in…"
            />
            <label style={LABEL} htmlFor="tpl-email-note">
              Invitation note (optional)
            </label>
            <textarea
              id="tpl-email-note"
              className="field-area"
              rows={2}
              value={templateForm.emailNote}
              onChange={event =>
                setTemplateForm(current => ({...current, emailNote: event.target.value}))
              }
              placeholder="A short note added to the invitation and cancellation emails"
            />
            <label style={LABEL} htmlFor="tpl-duration">
              Default duration (minutes)
            </label>
            <input
              id="tpl-duration"
              type="number"
              min={5}
              max={480}
              step={5}
              style={{...FIELD, width: 120}}
              value={templateForm.durationMinutes}
              onChange={event =>
                setTemplateForm(current => ({...current, durationMinutes: event.target.value}))
              }
              placeholder="No default"
            />
            <div className="field-hint">
              Applied as the event length when the template is used (5–480 minutes; leave empty
              to keep the current end time).
            </div>
            {confirmDeleteTemplate ? (
              <div className="del-warn" style={{marginTop: 10}}>
                Delete “{templateForm.name || 'this template'}”? Events already created with it
                are not changed.
              </div>
            ) : null}
            {templateError ? (
              <div style={{fontSize: 11.5, color: 'var(--error)', marginTop: 10}}>
                {templateError}
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {/* ---------- booking availability picker ---------- */}
      {availabilityOpen ? (
        <AvailabilityPickerModal
          initial={availability}
          onClose={() => setAvailabilityOpen(false)}
          onSaved={settings => {
            applySettingsResponse(settings, availability.timezone);
            setAvailabilityOpen(false);
            const next = settings.availability;
            showNotice(
              next
                ? `Booking availability saved: ${describeAvailability(next.dayHours, next.durationMinutes)} · ${next.timezone}`
                : 'Booking availability saved.',
            );
          }}
        />
      ) : null}
    </>
  );
}
