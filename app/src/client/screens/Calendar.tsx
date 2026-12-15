import {useEffect, useMemo, useState, type CSSProperties, type FormEvent} from 'react';
import {ChevronLeft, ChevronRight, Pencil, Plus, Repeat, Rss, Users, X} from 'lucide-react';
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

/**
 * Calendar month view.
 *
 * The grid keeps the original lined month design (one `.grid` of `.day` cells,
 * no per-day cards). Events come from /api/calendar/events for exactly the
 * visible six/five-week window; clicking a day — or "+ Event" — opens a small
 * inline form that POSTs the new event and refreshes both the grid and the
 * "Upcoming" rail. All wall-clock times are Europe/Bucharest (see
 * server/calendar/time.ts, shared with the server).
 *
 * Invitations: the create form's "Invitați" field (comma-separated emails) and
 * the single-event editor send `attendees`; the server emails iTIP invitations
 * (REQUEST on create/edit, CANCEL on delete or removed invitees) through the
 * mail pipeline and reports `invites: {sent, failed}` on the response. The UI
 * shows that outcome as a notice; invitees are listed in the Upcoming rail, on
 * the event tile (tooltip + icon) and in the occurrence editor. Series
 * occurrences are single-instance overrides, so their invitees stay read-only
 * there (attendees belong to the series master).
 */

interface ApiEvent {
  /** Series master id (PATCH/DELETE target). */
  id: string;
  /** Stable per-occurrence UID: unique even when one series repeats. */
  uid: string;
  title: string;
  description: string | null;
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

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DOW_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

type Recurrence = 'none' | 'daily' | 'weekly' | 'monthly';
type EndMode = 'count' | 'until';

/**
 * Open occurrence editor state. Series occurrences are saved through the
 * RECURRENCE-ID override endpoint; a single (non-recurring) event is PATCHed.
 */
interface OccurrenceEditor {
  event: ApiEvent;
  title: string;
  /** Comma-separated invitee emails; editable for single events only. */
  invitees: string;
  /** `datetime-local` values in the event timezone (timed events). */
  startValue: string;
  endValue: string;
  /** Date-only values (all-day events); the end date is inclusive in the UI. */
  startDate: string;
  endDate: string;
  error: string | null;
  saving: boolean;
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
const INVITEE_EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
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
  boxShadow: '0 24px 60px rgba(0,0,0,.22)',
  padding: 18,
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

/** Deterministic colour tone from the id: the design has three event tones. */
function eventTone(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return ['', 'g', 'w'][hash % 3] ?? '';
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

export function CalendarScreen() {
  const [today] = useState(() => todayKey(APP_TIMEZONE));
  const [cursor, setCursor] = useState(() => {
    const now = zonedParts(Date.now(), APP_TIMEZONE);
    return {year: now.year, month: now.month};
  });
  const [gridEvents, setGridEvents] = useState<ApiEvent[]>([]);
  const [upcoming, setUpcoming] = useState<ApiEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  // Create form state. `formDay` doubles as the open/closed flag.
  const [formDay, setFormDay] = useState<string | null>(null);
  const [title, setTitle] = useState('');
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
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Occurrence editor: clicking an event tile opens one occurrence (a series
  // instance is saved as a RECURRENCE-ID override; a single event is PATCHed).
  const [occurrence, setOccurrence] = useState<OccurrenceEditor | null>(null);
  // One confirmation line for creates, edits, deletes and invitation outcomes.
  const [notice, setNotice] = useState<Notice | null>(null);

  // Tokenized feed URL for external calendar apps (Apple Calendar etc.).
  const [feedUrl, setFeedUrl] = useState<string | null>(null);
  const [subscribeNote, setSubscribeNote] = useState<string | null>(null);

  // Owner booking settings (public page timezone + slug).
  const [settingsTz, setSettingsTz] = useState(APP_TIMEZONE);
  const [settingsSlug, setSettingsSlug] = useState('adrian');
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsNote, setSettingsNote] = useState<string | null>(null);

  /** Shows a confirmation and clears it after a while (without clobbering a newer one). */
  function showNotice(text: string, tone: NoticeTone = 'ok', ms = 9000) {
    setNotice({text, tone});
    window.setTimeout(() => {
      setNotice(current => (current && current.text === text ? null : current));
    }, ms);
  }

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
        return (await response.json()) as {bookingTimezone?: string; bookingSlug?: string};
      })
      .then(data => {
        if (cancelled || !data) return;
        if (data.bookingTimezone) setSettingsTz(data.bookingTimezone);
        if (data.bookingSlug) setSettingsSlug(data.bookingSlug);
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
        body: JSON.stringify({bookingTimezone: settingsTz, bookingSlug: settingsSlug}),
      });
      const body = (await response.json().catch(() => ({}))) as {
        bookingTimezone?: string;
        bookingSlug?: string;
        message?: string;
      };
      if (!response.ok) {
        setSettingsNote(body.message ?? `Could not save booking settings (HTTP ${response.status}).`);
        return;
      }
      if (body.bookingTimezone) setSettingsTz(body.bookingTimezone);
      if (body.bookingSlug) setSettingsSlug(body.bookingSlug);
      setSettingsNote(`Booking page saved: /booking?slug=${body.bookingSlug ?? settingsSlug} · ${body.bookingTimezone ?? settingsTz}`);
      window.setTimeout(() => setSettingsNote(null), 8000);
    } catch {
      setSettingsNote('Could not reach the calendar API.');
    } finally {
      setSettingsSaving(false);
    }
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
      setSubscribeNote('Feed URL copied — paste it into Apple Calendar › File › New Calendar Subscription.');
    } catch {
      setSubscribeNote(copy);
    }
    window.setTimeout(() => setSubscribeNote(null), 6000);
  }

  /** Opens the small occurrence editor for a clicked event tile. */
  function openOccurrence(selected: ApiEvent) {
    const startMs = Date.parse(selected.startsAt);
    const endMs = Date.parse(selected.endsAt);
    setOccurrence({
      event: selected,
      title: selected.title,
      invitees: eventInvitees(selected).join(', '),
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

  /** Saves the open occurrence; `cancelInstance` cancels it (or deletes the event). */
  async function saveOccurrence(cancelInstance: boolean) {
    if (!occurrence || occurrence.saving) return;
    const event = occurrence.event;
    let body: Record<string, unknown> | null = null;
    let method = event.recurring ? 'PUT' : 'PATCH';
    // A single event edits its invitee list here; a series occurrence is only a
    // RECURRENCE-ID override, so its invitees stay on the master (read-only).
    let nextInvitees = eventInvitees(event);
    let removedInvitees = 0;

    if (cancelInstance) {
      if (!event.recurring) method = 'DELETE';
      else body = {cancelled: true};
    } else {
      const cleanTitle = occurrence.title.trim();
      if (cleanTitle.length === 0) {
        patchOccurrence({error: 'Give the occurrence a title.'});
        return;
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
      if (!event.recurring) {
        const parsedInvitees = parseInvitees(occurrence.invitees);
        if (!parsedInvitees.ok) {
          patchOccurrence({error: parsedInvitees.error});
          return;
        }
        nextInvitees = parsedInvitees.emails;
        removedInvitees = eventInvitees(event).filter(email => !nextInvitees.includes(email)).length;
        body = {...body, attendees: nextInvitees};
      }
    }

    patchOccurrence({saving: true, error: null});
    try {
      const response = await fetch(occurrenceUrl(event), {
        method,
        credentials: 'include',
        headers: body ? {'content-type': 'application/json'} : undefined,
        body: body ? JSON.stringify(body) : undefined,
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
      const base = cancelInstance
        ? event.recurring
          ? 'Occurrence cancelled.'
          : 'Event deleted.'
        : event.recurring
          ? 'Occurrence updated — only this instance changed.'
          : 'Event updated.';
      // Series occurrence overrides never email invitees (see server/calendar/invites.ts).
      const outcome = cancelInstance
        ? inviteNotice(
            base,
            payload.invites,
            event.recurring ? 'updated' : 'deleted',
            eventInvitees(event).length,
          )
        : event.recurring
          ? {text: base, tone: 'ok' as NoticeTone}
          : inviteNotice(base, payload.invites, 'updated', nextInvitees.length, removedInvitees);
      setOccurrence(null);
      showNotice(outcome.text, outcome.tone);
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

  // The visible grid: Monday-first weeks covering the whole month.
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

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const from = new Date(startOfDay(grid.start, APP_TIMEZONE)).toISOString();
    const to = new Date(startOfDay(grid.endExclusive, APP_TIMEZONE)).toISOString();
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
  }, [grid.start, grid.endExclusive, version]);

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

  function shiftMonth(delta: number) {
    setCursor(current => {
      const index = current.year * 12 + (current.month - 1) + delta;
      return {year: Math.floor(index / 12), month: (index % 12) + 1};
    });
  }

  function goToday() {
    const now = zonedParts(Date.now(), APP_TIMEZONE);
    setCursor({year: now.year, month: now.month});
  }

  function openCreate(day: string) {
    setFormDay(day);
    setTitle('');
    setInvitees('');
    setFormError(null);
    setAllDay(false);
    setStartDate(day);
    setEndDate(day);
    setRecurrence('none');
    setRepeatInterval(1);
    setRepeatCount(8);
    setEndMode('count');
    setUntilDate(addDays(day, 30));
    setWeekdays([mondayIndex(day)]);
    setEventTimezone(APP_TIMEZONE);

    // Default: the next half-hour slot at or after 09:00 (16:30 is the last
    // one that still ends by 17:00). Past days simply open at 09:00.
    let slotMinutes = 9 * 60;
    if (day === todayWorkdayKey()) {
      const now = zonedParts(Date.now(), APP_TIMEZONE);
      const minutes = now.hour * 60 + now.minute;
      if (minutes >= 9 * 60) {
        const nextBoundary = Math.ceil((minutes + 5) / 30) * 30;
        slotMinutes = Math.min(Math.max(nextBoundary, 9 * 60), 16 * 60 + 30);
      }
    }
    const parts = parseDateKey(day);
    if (!parts) return;
    const startsAt = zonedTimeToUtc(
      parts.year,
      parts.month,
      parts.day,
      Math.floor(slotMinutes / 60),
      slotMinutes % 60,
      APP_TIMEZONE,
    );
    setStartValue(wallTimeValue(startsAt, APP_TIMEZONE));
    setEndValue(wallTimeValue(startsAt + 30 * 60_000, APP_TIMEZONE));
  }

  function todayWorkdayKey(): string {
    return dateKey(Date.now(), APP_TIMEZONE);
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

  /** All-day toggle: dates stay; a timed form gets a sensible 09:00-09:30 slot. */
  function toggleAllDay(next: boolean) {
    if (next) {
      const day = startDate || startValue.slice(0, 10) || formDay || '';
      setStartDate(day);
      setEndDate(day);
    } else if (startDate) {
      const startsAt = startOfDay(startDate, eventTimezone);
      setStartValue(wallTimeValue(startsAt, eventTimezone));
      setEndValue(wallTimeValue(startsAt + 30 * 60_000, eventTimezone));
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

  return (
    <>
      <div className="calwrap">
        <div className="calhead">
          <button className="iconbtn" aria-label="Previous month" onClick={() => shiftMonth(-1)}>
            <ChevronLeft size={16} strokeWidth={1.7} aria-hidden />
          </button>
          <button className="btn secondary sm" onClick={goToday}>
            Today
          </button>
          <button className="iconbtn" aria-label="Next month" onClick={() => shiftMonth(1)}>
            <ChevronRight size={16} strokeWidth={1.7} aria-hidden />
          </button>
          <div className="calmonth">{monthLabel(cursor.year, cursor.month)}</div>
          {loading ? (
            <span style={{fontSize: 11, color: 'var(--ink3)'}}>Loading…</span>
          ) : null}
          <div className="seg">
            <span className="on">Month</span>
            <span title="Not implemented yet">Week</span>
            <span title="Not implemented yet">Day</span>
          </div>
          <button
            className="btn ghost sm"
            onClick={subscribe}
            title="Copy a tokenized .ics URL for Apple Calendar / Google Calendar">
            <Rss size={14} strokeWidth={1.7} aria-hidden />
            Subscribe
          </button>
          <button className="btn primary sm" onClick={() => openCreate(today)}>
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
                  onClick={() => openCreate(cell.key)}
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

        <h3 style={{marginTop: 18}}>Booking page</h3>
        <div className="upcard">
          <div className="t">Owner settings</div>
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
            style={{marginTop: 10, width: '100%', justifyContent: 'center'}}
            disabled={settingsSaving}
            onClick={saveBookingSettings}>
            {settingsSaving ? 'Saving…' : 'Save booking settings'}
          </button>
          <div className="s" style={{overflowWrap: 'anywhere'}}>
            {settingsNote ?? `Public page: /booking?slug=${settingsSlug} · ${settingsTz}`}
          </div>
        </div>
      </aside>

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
            <label style={LABEL} htmlFor="cal-title">
              Title
            </label>
            <input
              id="cal-title"
              style={FIELD}
              value={title}
              onChange={event => setTitle(event.target.value)}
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
                      onChange={event => setStartValue(event.target.value)}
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
                      onChange={event => setEndValue(event.target.value)}
                    />
                  </div>
                </>
              )}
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

      {occurrence ? (
        <div
          className="overlay on"
          onClick={event => event.target === event.currentTarget && setOccurrence(null)}>
          <form
            style={PANEL}
            onSubmit={event => {
              event.preventDefault();
              void saveOccurrence(false);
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
            <label style={LABEL} htmlFor="occ-title">
              Title
            </label>
            <input
              id="occ-title"
              style={FIELD}
              value={occurrence.title}
              onChange={event => patchOccurrence({title: event.target.value})}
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
                  Reset occurrence
                </button>
              ) : null}
              <div className="spacer" />
              <button
                type="button"
                className="btn secondary sm"
                disabled={occurrence.saving}
                style={{color: 'var(--error)'}}
                onClick={() => void saveOccurrence(true)}>
                {occurrence.event.recurring ? 'Cancel occurrence' : 'Delete event'}
              </button>
            </div>
            <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 8}}>
              {occurrence.event.recurring
                ? 'Only this occurrence changes; the rest of the series stays as is (RECURRENCE-ID override).'
                : 'This event does not repeat.'}
            </div>
          </form>
        </div>
      ) : null}
    </>
  );
}
