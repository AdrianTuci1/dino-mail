import {useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent} from 'react';
import {ArrowLeft, CalendarCheck, Check, Clock, Download} from 'lucide-react';
import {APP_TIMEZONE, addDays, parseDateKey, todayKey} from '../../server/calendar/time';
import {
  DEFAULT_BOOKING_DESCRIPTION,
  DEFAULT_BOOKING_DURATION_MINUTES,
  DEFAULT_BOOKING_LOCATION,
  DEFAULT_BOOKING_TITLE,
  WEEKDAY_LONG,
  daySlotLabels,
  describeHours,
  weekdayOfKey,
  type BookingAvailability,
} from '../../server/calendar/availability';
import {BrandMark} from '../BrandMark';
import '../calendar-extra.css';

/**
 * Public booking page (no topbar, no session needed).
 *
 * The owner configures everything this page shows in Calendar → Booking page:
 * title, location, description, availability (per-weekday hours + slot duration)
 * and timezone. `GET /api/book` bootstraps that content/availability so the
 * page renders the right copy and starts on the first open day; each selected
 * day fetches its real slots from `GET /api/book/:slug?date=…`. A `?slug=` pins
 * the page and `?tz=` re-expresses its slots in another IANA zone (the server
 * remains the source of truth for the owner's configured zone).
 *
 * Confirming POSTs name + email + the chosen instant; the server writes a real
 * calendar event (configured duration, title and location), returns the .ics
 * document and confirmation copy, and this screen turns the .ics into a download
 * link on the success card. Closed weekdays show "Not taking bookings on …";
 * enabled days with every slot taken/past show the no-open-slots message.
 */

interface Slot {
  startsAt: string;
  label: string;
  available: boolean;
}

interface PageContent {
  title: string;
  description: string;
  location: string;
  durationMinutes: number;
  timezone: string;
  slug: string;
  availability: BookingAvailability | null;
}

interface DayAvailability extends PageContent {
  date: string;
  weekday: number | null;
  closed: boolean;
  slots: Slot[];
  freeCount: number;
}

interface BookingEvent {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
}

interface BookingSuccess {
  confirmation: string;
  filename: string;
  icsUrl: string;
  event: BookingEvent;
}

interface BookingBootstrap {
  slug?: string;
  timezone?: string;
  title?: string;
  description?: string;
  location?: string;
  durationMinutes?: number;
  availability?: BookingAvailability;
}

interface DayOption {
  key: string;
  month: string;
  day: number;
  weekday: string;
}

const FIELD: CSSProperties = {
  height: 34,
  width: '100%',
  border: '1px solid var(--line)',
  borderRadius: 8,
  padding: '0 10px',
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
  marginBottom: 5,
};

function nextDays(count: number): DayOption[] {
  const start = todayKey(APP_TIMEZONE);
  return Array.from({length: count}, (_, index) => {
    const key = addDays(start, index);
    const parts = parseDateKey(key);
    if (!parts) return {key, month: '', day: 0, weekday: ''};
    const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
    return {
      key,
      month: new Intl.DateTimeFormat('en-US', {month: 'short', timeZone: 'UTC'}).format(date),
      day: parts.day,
      weekday: new Intl.DateTimeFormat('en-US', {weekday: 'short', timeZone: 'UTC'}).format(date),
    };
  });
}

function dayHeading(key: string): string {
  const parts = parseDateKey(key);
  if (!parts) return key;
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
}

function bookedTimeLabel(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(new Date(iso));
}

/** True when the booked weekday has at least one generated slot. */
function dayIsOpen(availability: BookingAvailability | null, key: string): boolean {
  if (!availability) return true;
  const weekday = weekdayOfKey(key);
  if (weekday === null) return false;
  return daySlotLabels(availability.dayHours[weekday], availability.durationMinutes).length > 0;
}

export function BookingScreen({onBack}: {onBack: () => void}) {
  const [slug, setSlug] = useState<string | null>(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('slug');
    return fromUrl && fromUrl.trim().length > 0 ? fromUrl.trim() : null;
  });
  // Configured owner page content/availability from GET /api/book; the day
  // response refreshes the same fields for the effective (?tz=) timezone.
  const [page, setPage] = useState<BookingBootstrap | null>(null);
  const [defaultTimezone, setDefaultTimezone] = useState<string | null>(null);
  // The day strip covers the next five local days; ?date=… deep-links one of
  // them (useful for "book a slot on Thursday" links).
  const [initial] = useState(() => {
    const options = nextDays(5);
    const requested = new URLSearchParams(window.location.search).get('date');
    const pinned = requested !== null && options.some(option => option.key === requested);
    return {
      options,
      selected: pinned && requested ? requested : (options[0]?.key ?? todayKey(APP_TIMEZONE)),
      pinned,
    };
  });
  // Optional per-page timezone: booking slots default to the owner's configured
  // booking timezone (calendar settings), but a booker can pin another IANA zone
  // with ?tz=Europe/London. When none is pinned the request omits `tz` so the
  // server-side owner setting is the single source of truth.
  const [requestedTimezone] = useState<string | null>(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('tz');
    return fromUrl && fromUrl.trim().length > 0 ? fromUrl.trim() : null;
  });
  const [days] = useState(initial.options);
  const [day, setDay] = useState(initial.selected);
  const userPickedDayRef = useRef(false);
  const [availability, setAvailability] = useState<DayAvailability | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<BookingSuccess | null>(null);

  // Bootstrap the owner's page content + availability (and slug, when the URL
  // did not pin one). A failed lookup falls back to the historical 'adrian'
  // default and built-in copy so the page still renders.
  useEffect(() => {
    let cancelled = false;
    void fetch('/api/book', {credentials: 'omit'})
      .then(async response => {
        if (!response.ok) return null;
        return (await response.json()) as BookingBootstrap;
      })
      .then(data => {
        if (cancelled) return;
        if (data) {
          setPage(data);
          if (data.timezone) setDefaultTimezone(data.timezone);
        }
        const nextSlug = data?.slug && data.slug.trim().length > 0 ? data.slug : 'adrian';
        setSlug(current => current ?? nextSlug);
        // If the URL did not pin a date and the first day in the strip is not
        // bookable (e.g. a weekend with Mon–Fri availability), start on the
        // first open day instead of an empty one.
        if (data?.availability && !initial.pinned && !userPickedDayRef.current) {
          const firstOpen = initial.options.find(option => dayIsOpen(data.availability ?? null, option.key));
          if (firstOpen && firstOpen.key !== initial.selected) setDay(firstOpen.key);
        }
      })
      .catch(() => {
        if (!cancelled) setSlug(current => current ?? 'adrian');
      });
    return () => {
      cancelled = true;
    };
  }, [initial]);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSelected(null);
    void (async () => {
      try {
        const query = `date=${encodeURIComponent(day)}${
          requestedTimezone ? `&tz=${encodeURIComponent(requestedTimezone)}` : ''
        }`;
        const response = await fetch(
          `/api/book/${encodeURIComponent(slug)}?${query}`,
          {credentials: 'omit'},
        );
        const body = (await response.json().catch(() => ({}))) as Partial<DayAvailability> & {
          error?: string;
          message?: string;
        };
        if (cancelled) return;
        if (!response.ok) {
          setAvailability(null);
          setError(
            'message' in body && typeof body.message === 'string'
              ? body.message
              : `Could not load availability (HTTP ${response.status}).`,
          );
          return;
        }
        const data = body as DayAvailability;
        setAvailability(data);
        const firstFree = (data.slots ?? []).find(slot => slot.available);
        setSelected(firstFree?.startsAt ?? null);
      } catch {
        if (!cancelled) setError('Could not reach the booking API.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, day, reload, requestedTimezone]);

  const effectiveAvailability = availability?.availability ?? page?.availability ?? null;
  const timeZone =
    availability?.timezone ?? requestedTimezone ?? defaultTimezone ?? page?.timezone ?? APP_TIMEZONE;
  const content = {
    title: availability?.title ?? page?.title ?? DEFAULT_BOOKING_TITLE,
    description: availability?.description ?? page?.description ?? DEFAULT_BOOKING_DESCRIPTION,
    location: availability?.location ?? page?.location ?? DEFAULT_BOOKING_LOCATION,
    durationMinutes:
      availability?.durationMinutes ?? page?.durationMinutes ?? DEFAULT_BOOKING_DURATION_MINUTES,
  };

  // Keep the document title/meta in sync with the owner's booking page content;
  // restore the previous values when leaving /booking.
  useEffect(() => {
    const previousTitle = document.title;
    document.title = content.title;
    const meta = document.querySelector('meta[name="description"]');
    const previousMeta = meta?.getAttribute('content') ?? null;
    const metaText =
      content.description.trim().length > 0
        ? content.description.replace(/\s+/g, ' ').trim()
        : `${content.durationMinutes}-minute ${content.location} call — pick a slot that works for you.`;
    if (meta) meta.setAttribute('content', metaText);
    return () => {
      document.title = previousTitle;
      if (meta) {
        if (previousMeta === null) meta.removeAttribute('content');
        else meta.setAttribute('content', previousMeta);
      }
    };
  }, [content.title, content.description, content.durationMinutes, content.location]);

  const selectedSlot = useMemo(
    () => availability?.slots.find(slot => slot.startsAt === selected) ?? null,
    [availability, selected],
  );

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !slug || submitting) return;
    if (name.trim().length === 0) {
      setError('Add your name so the booking has an owner.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Add a valid email address.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(`/api/book/${encodeURIComponent(slug)}`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          startsAt: selected,
          // Omit when the booker did not pin ?tz=: the server uses the owner's
          // configured booking timezone.
          ...(requestedTimezone ? {timezone: requestedTimezone} : {}),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        confirmation?: string;
        filename?: string;
        ics?: string;
        event?: BookingEvent;
        message?: string;
      };
      if (!response.ok || !body.ics || !body.confirmation || !body.event || !body.filename) {
        setError(body.message ?? `Could not confirm the booking (HTTP ${response.status}).`);
        if (response.status === 409) {
          setSelected(null);
          setReload(current => current + 1);
        }
        return;
      }
      const blob = new Blob([body.ics], {type: 'text/calendar;charset=utf-8'});
      setSuccess({
        confirmation: body.confirmation,
        filename: body.filename,
        icsUrl: URL.createObjectURL(blob),
        event: body.event,
      });
    } catch {
      setError('Could not reach the booking API.');
    } finally {
      setSubmitting(false);
    }
  }

  function bookAnother() {
    setSuccess(null);
    setName('');
    setEmail('');
    setSelected(null);
    setReload(current => current + 1);
  }

  const slots = availability?.slots ?? [];
  const freeCount = availability?.freeCount ?? 0;
  const dayIndex = weekdayOfKey(day);
  const dayClosed = availability ? (availability.closed ?? !dayIsOpen(effectiveAvailability, day)) : false;
  const bookingPath = `?slug=${encodeURIComponent(
    availability?.slug ?? page?.slug ?? slug ?? 'adrian',
  )}${requestedTimezone ? `&tz=${encodeURIComponent(requestedTimezone)}` : ''}`;

  return (
    <div className="booking">
      <div className="bwrap">
        <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
          <div className="brand">
            <BrandMark size={26} />
            <span>DinoMail</span>
          </div>
          <div className="spacer" />
          <button className="btn ghost sm" onClick={onBack}>
            <ArrowLeft size={14} strokeWidth={1.7} aria-hidden />
            Back to app
          </button>
        </div>
        <div className="brow">
          <div>
            <div className="btitle" id="booking-title">
              {content.title}
            </div>
            <div className="bsub" id="booking-subtitle">
              {content.durationMinutes} min · {content.location} · {timeZone}
            </div>
            {effectiveAvailability ? (
              <div className="bavail" id="booking-hours">
                <Clock size={13} strokeWidth={1.7} aria-hidden />
                <span>
                  Bookable {describeHours(effectiveAvailability.dayHours)} · {timeZone}
                </span>
              </div>
            ) : null}
            {content.description.trim().length > 0 ? (
              <div className="bdesc" id="booking-description">
                {content.description.split(/\n\s*\n/).map((paragraph, index) => (
                  <p key={index}>{paragraph}</p>
                ))}
              </div>
            ) : null}
            <div style={{fontSize: 11, color: 'var(--ink3)', marginTop: 10}}>
              Times shown in {timeZone} · <a href={bookingPath}>link to this booking page</a>
            </div>
            <div className="bsec">Pick a day</div>
            <div className="days">
              {days.map(option => {
                const open = effectiveAvailability ? dayIsOpen(effectiveAvailability, option.key) : true;
                return (
                  <button
                    key={option.key}
                    className={`${day === option.key ? 'on' : ''}${open ? '' : ' off'}`}
                    aria-label={`${dayHeading(option.key)}${open ? '' : ' — not available'}`}
                    title={open ? dayHeading(option.key) : `${dayHeading(option.key)} — not available`}
                    onClick={() => {
                      userPickedDayRef.current = true;
                      setDay(option.key);
                      setSuccess(null);
                    }}>
                    <span>{option.month}</span>
                    <b>{option.day}</b>
                  </button>
                );
              })}
            </div>
            <div className="bsec">What you get</div>
            <ul
              style={{
                margin: '8px 0 0',
                paddingLeft: 0,
                listStyle: 'none',
                fontSize: 13,
                color: 'var(--ink2)',
                lineHeight: 1.8,
              }}>
              <li style={{display: 'flex', alignItems: 'center', gap: 8}}>
                <Clock size={15} strokeWidth={1.7} aria-hidden />
                {content.durationMinutes}-minute call on {content.location}
              </li>
              <li style={{display: 'flex', alignItems: 'center', gap: 8}}>
                <CalendarCheck size={15} strokeWidth={1.7} aria-hidden />
                Calendar invite as an .ics download
              </li>
              <li style={{display: 'flex', alignItems: 'center', gap: 8}}>
                <CalendarCheck size={15} strokeWidth={1.7} aria-hidden />
                The slot is blocked on the calendar right away
              </li>
            </ul>
          </div>

          <div className="bcard">
            {success ? (
              <div>
                <div className="badge ok">
                  <Check size={11} strokeWidth={1.7} aria-hidden />
                  Confirmed
                </div>
                <div style={{fontSize: 15, fontWeight: 750, marginTop: 10}}>
                  {dayHeading(day)} · {bookedTimeLabel(success.event.startsAt, timeZone)}–
                  {bookedTimeLabel(success.event.endsAt, timeZone)}
                </div>
                <div style={{fontSize: 12.5, color: 'var(--ink2)', marginTop: 8, lineHeight: 1.6}}>
                  {success.confirmation}
                </div>
                <div style={{fontSize: 11.5, color: 'var(--ink3)', marginTop: 8, lineHeight: 1.6}}>
                  {name.trim() || 'You'} · {email.trim()}
                </div>
                <a
                  className="btn primary sm"
                  style={{marginTop: 16, width: '100%', justifyContent: 'center', textDecoration: 'none'}}
                  href={success.icsUrl}
                  download={success.filename}>
                  <Download size={14} strokeWidth={1.7} aria-hidden />
                  Download .ics
                </a>
                <div className="small" style={{marginBottom: 10}}>
                  {success.filename}
                </div>
                <button
                  className="btn secondary sm"
                  style={{width: '100%', justifyContent: 'center'}}
                  onClick={bookAnother}>
                  Book another slot
                </button>
              </div>
            ) : (
              <form onSubmit={confirm}>
                <div style={{fontSize: 13, fontWeight: 700}}>{dayHeading(day)}</div>
                {loading ? (
                  <div style={{fontSize: 12, color: 'var(--ink3)', marginTop: 10}}>Loading slots…</div>
                ) : dayClosed ? (
                  <div className="bclosed" id="booking-closed">
                    Not taking bookings on{' '}
                    {(dayIndex !== null ? WEEKDAY_LONG[dayIndex] : undefined) ?? 'this day'} — pick
                    another day.
                  </div>
                ) : freeCount === 0 ? (
                  <div style={{fontSize: 12, color: 'var(--ink2)', marginTop: 10, lineHeight: 1.6}}>
                    No open slots left on this day — pick another day.
                  </div>
                ) : (
                  <div className="slots">
                    {slots.map(slot => (
                      <button
                        type="button"
                        key={slot.startsAt}
                        className={`slot${selected === slot.startsAt ? ' on' : ''}${
                          slot.available ? '' : ' off'
                        }`}
                        disabled={!slot.available}
                        onClick={() => {
                          setSelected(slot.startsAt);
                          setError(null);
                        }}>
                        {slot.label}
                      </button>
                    ))}
                  </div>
                )}

                <label style={{...LABEL, marginTop: 16}} htmlFor="booking-name">
                  Your name
                </label>
                <input
                  id="booking-name"
                  style={FIELD}
                  value={name}
                  onChange={event => setName(event.target.value)}
                  placeholder="Ana Pop"
                  autoComplete="name"
                />
                <label style={{...LABEL, marginTop: 10}} htmlFor="booking-email">
                  Email
                </label>
                <input
                  id="booking-email"
                  type="email"
                  style={FIELD}
                  value={email}
                  onChange={event => setEmail(event.target.value)}
                  placeholder="ana@acme.studio"
                  autoComplete="email"
                />

                {error ? (
                  <div style={{fontSize: 11.5, color: 'var(--error)', marginTop: 10}}>{error}</div>
                ) : null}

                <button
                  type="submit"
                  className="btn primary confirm"
                  disabled={submitting || !selectedSlot}>
                  {submitting ? (
                    'Booking…'
                  ) : selectedSlot ? (
                    <>
                      <Check size={14} strokeWidth={1.7} aria-hidden />
                      Confirm · {selectedSlot.label}
                    </>
                  ) : (
                    'Pick a slot'
                  )}
                </button>
                <div className="small">Free cancellation up to 24h</div>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
