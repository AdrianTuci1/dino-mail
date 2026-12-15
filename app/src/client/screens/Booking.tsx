import {useEffect, useMemo, useState, type CSSProperties, type FormEvent} from 'react';
import {ArrowLeft, CalendarCheck, Check, Clock, Download} from 'lucide-react';
import {APP_TIMEZONE, addDays, parseDateKey, todayKey} from '../../server/calendar/time';
import {BrandMark} from '../BrandMark';

/**
 * Public booking page (no topbar, no session needed).
 *
 * Availability is real: the day strip lists the next five local days, each
 * fetch reads the free 30-minute slots from /api/book/:slug, and confirming
 * POSTs name + email + the chosen instant. The server writes a real calendar
 * event and returns an .ics document; this screen turns it into a download and
 * shows the confirmation copy. The owner's booking slug and timezone are
 * discovered from `GET /api/book` (so a configured slug/timezone is honoured
 * without a hardcoded 'adrian'), and a booking link can pin its own zone with
 * ?tz=… (the view then labels times in it).
 */

interface Slot {
  startsAt: string;
  label: string;
  available: boolean;
}

interface DayAvailability {
  slug: string;
  date: string;
  timezone: string;
  durationMinutes: number;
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

export function BookingScreen({onBack}: {onBack: () => void}) {
  // Configured slug + timezone for the install's booking account, from
  // GET /api/book; used until the first availability response arrives (or when
  // the URL did not pin a slug).
  const [defaultSlug, setDefaultSlug] = useState<string | null>(null);
  const [defaultTimezone, setDefaultTimezone] = useState<string | null>(null);
  const [slug, setSlug] = useState<string | null>(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('slug');
    return fromUrl && fromUrl.trim().length > 0 ? fromUrl.trim() : null;
  });
  // The day strip covers the next five local days; ?date=… deep-links one of
  // them (useful for "book a slot on Thursday" links).
  const [initial] = useState(() => {
    const options = nextDays(5);
    const requested = new URLSearchParams(window.location.search).get('date');
    const selected =
      requested && options.some(option => option.key === requested)
        ? requested
        : (options[0]?.key ?? todayKey(APP_TIMEZONE));
    return {options, selected};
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
  const [availability, setAvailability] = useState<DayAvailability | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<BookingSuccess | null>(null);

  // Discover the owner's configured slug/timezone when the URL does not pin a
  // slug. A failed lookup falls back to the historical 'adrian' default.
  useEffect(() => {
    if (slug !== null) return;
    let cancelled = false;
    void fetch('/api/book', {credentials: 'omit'})
      .then(async response => {
        if (!response.ok) return null;
        return (await response.json()) as {slug?: string; timezone?: string};
      })
      .then(data => {
        if (cancelled) return;
        setDefaultSlug(data?.slug ?? 'adrian');
        if (data?.timezone) setDefaultTimezone(data.timezone);
        setSlug(data?.slug ?? 'adrian');
      })
      .catch(() => {
        if (!cancelled) setSlug('adrian');
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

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
        const body = (await response.json().catch(() => ({}))) as
          | DayAvailability
          | {error?: string; message?: string};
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
        const firstFree = data.slots.find(slot => slot.available);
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
  // The timezone the grid is actually rendered in: the owner's setting as the
  // API reported it, or the link's pinned zone before the first response.
  const timeZone =
    availability?.timezone ?? requestedTimezone ?? defaultTimezone ?? APP_TIMEZONE;
  const bookingPath = `?slug=${encodeURIComponent(availability?.slug ?? slug ?? defaultSlug ?? 'adrian')}${
    requestedTimezone ? `&tz=${encodeURIComponent(requestedTimezone)}` : ''
  }`;

  return (
    <div className="booking">
      <div className="bwrap">
        <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
          <div className="brand">
            <BrandMark size={26} />
            <span>Dino-Mail</span>
          </div>
          <div className="spacer" />
          <button className="btn ghost sm" onClick={onBack}>
            <ArrowLeft size={14} strokeWidth={1.7} aria-hidden />
            Back to app
          </button>
        </div>
        <div className="brow">
          <div>
            <div className="btitle">Book a call with Adrian</div>
            <div className="bsub">30 min · Google Meet · {timeZone}</div>
            <div style={{fontSize: 11, color: 'var(--ink3)', marginTop: 4}}>
              Times shown in {timeZone} · <a href={bookingPath}>link to this booking page</a>
            </div>
            <div className="bsec">Pick a day</div>
            <div className="days">
              {days.map(option => (
                <button
                  key={option.key}
                  className={day === option.key ? 'on' : ''}
                  aria-label={dayHeading(option.key)}
                  onClick={() => {
                    setDay(option.key);
                    setSuccess(null);
                  }}>
                  <span>{option.month}</span>
                  <b>{option.day}</b>
                </button>
              ))}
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
                30-minute intro call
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
