# Calendar and public booking

Real calendar events, recurrence and a public booking page, backed by the same
SQLite file as mail and auth (`app/data/mail.db`, or `MAIL_DB_PATH`). The two
client screens (`/calendar`, `/booking`) no longer render demo data. Everything
is Node-only because it reads the local store (`node:sqlite`). Events can carry
invitees and email real iTIP invitations (REQUEST/CANCEL with an `.ics`
attachment) through the existing `sendMail` pipeline.

The calendar has **Month, Week and Day** views (Monday-first; Week has an
all-day row and a timed grid with overlap layout, Day is the same grid for one
date). Deleting an event is an explicit, confirmed action that either notifies
attendees (METHOD:CANCEL) or deletes silently, and is clearly separated from
cancelling one occurrence of a recurring series. Event content can be saved as
reusable **content templates** (title, description, location, invitation note,
default duration) and an event's optional **invitation note** is included in
the invitation/cancellation email body. The public booking page's **title,
location and description**, **slot duration** and **per-weekday availability**
are owner-editable from `/calendar`, including a visual week-grid
click/drag-to-paint picker.

```
server/calendar/
  schema.ts       events, event_overrides, event_templates, calendar_settings
                  (DDL, additive migrations, row types)
  store.ts        CRUD, occurrence listing, override CRUD, API DTO mapping
  recurrence.ts   RRULE subset: parse/validate + occurrence expansion + overrides
  time.ts         IANA-zone helpers (UTC <-> wall clock, shared with the client)
  availability.ts pure booking-availability model: clock/weekday parsing, slot
                  stepping, per-day ranges, summaries (shared with the client)
  templates.ts    event content templates CRUD (event_templates table)
  ics.ts          RFC 5545 output (CRLF, folding, occurrence UIDs, escaping)
  invites.ts      iTIP REQUEST/CANCEL email through the mail send pipeline
  settings.ts     per-account booking page: timezone/slug, content, availability
                  (calendar_settings table + repair/migration)
  feed-token.ts   HMAC feed tokens for unauthenticated calendar subscriptions
  routes.ts       /api/calendar (session-guarded, token exception on the feed)
  booking.ts      /api/book (public, slug-gated, timezone-aware, override-aware)
```

`server/app.ts` mounts both routers; the calendar routes were added next to the
auth routes and before `app.notFound`.

## Data model

`events` lives in the shared SQLite database (`mail/db.ts` is still the only
connection owner):

| column | type | notes |
| --- | --- | --- |
| `id` | TEXT PK | UUID; master id for a series |
| `account_id` | TEXT | owning account; bookings use the default install account |
| `title` | TEXT | required |
| `description` | TEXT NULL | free text (bookings: `Booked by Name <email>`) |
| `starts_at` | INTEGER | UTC epoch **milliseconds** |
| `ends_at` | INTEGER | UTC epoch milliseconds, exclusive end |
| `all_day` | INTEGER | 0/1; exposed as `allDay` |
| `timezone` | TEXT | IANA zone the event was authored in (default `Europe/Bucharest`) |
| `location` | TEXT NULL | optional |
| `created_at` | INTEGER | UTC epoch milliseconds |
| `rrule` | TEXT NULL | recurrence master; `NULL` for a single event |
| `exdates` | TEXT NULL | JSON array of `YYYY-MM-DD` EXDATE keys removed from the series |
| `rdates` | TEXT NULL | JSON array of `YYYY-MM-DD` RDATE keys added to the series |
| `attendees` | TEXT NULL | JSON array of lower-case invitee emails; `NULL` = plain event |
| `sequence` | INTEGER | iTIP SEQUENCE published with invitations; 0 on creation, +1 per invited edit |
| `email_note` | TEXT NULL | optional organizer note added to the invitation/cancellation email body only (never to the ICS DESCRIPTION) |

Index: `events(account_id, starts_at)`.

A second table stores detached single-occurrence edits (RFC 5545
`RECURRENCE-ID`), keyed by the series master and the **generated** occurrence
start. A NULL column means "inherit the expanded occurrence"; `cancelled = 1`
removes that instance from the series:

| column | type | notes |
| --- | --- | --- |
| `event_id` | TEXT | series master (`events.id`), part of the PK |
| `occurrence_start_iso` | TEXT | generated occurrence start, canonical ISO-8601 UTC; part of the PK |
| `title` | TEXT NULL | replacement title |
| `description` | TEXT NULL | replacement description (`''` clears it, NULL inherits) |
| `starts_at` | INTEGER NULL | replaced UTC epoch milliseconds start |
| `ends_at` | INTEGER NULL | replaced UTC epoch milliseconds exclusive end |
| `all_day` | INTEGER NULL | replacement all-day flag (0/1) |
| `timezone` | TEXT NULL | replacement display/expansion timezone |
| `cancelled` | INTEGER | `1` = the occurrence is cancelled |
| `updated_at` | INTEGER | UTC epoch milliseconds of the last override write |

Primary key `(event_id, occurrence_start_iso)`, index `event_overrides(event_id)`.
Deleting the master deletes its overrides in the same store call. The table is
created lazily with `CREATE TABLE IF NOT EXISTS` on first import, so an install
written by a build without overrides simply gains an empty table.

A lazy `event_templates` table stores reusable event content presets per
account:

| column | type | notes |
| --- | --- | --- |
| `id` | TEXT PK | UUID |
| `account_id` | TEXT | owning account; templates are scoped to the acting account |
| `name` | TEXT | template name shown in the picker (1–120 chars) |
| `title` | TEXT | event title to apply (1–120 chars) |
| `description` | TEXT NULL | event description (≤ 4000 chars) |
| `location` | TEXT NULL | event location (≤ 120 chars) |
| `email_note` | TEXT NULL | invitation note to apply (≤ 4000 chars) |
| `duration_minutes` | INTEGER NULL | default event length, 5–480 min, or `NULL` |
| `created_at` / `updated_at` | INTEGER | UTC epoch milliseconds |

Index `event_templates(account_id)`. The table is created lazily with
`CREATE TABLE IF NOT EXISTS` on first import; templates never affect existing
events until applied in the editor.

A further table stores the public-booking page per account:

| column | type | notes |
| --- | --- | --- |
| `account_id` | TEXT PK | owning account; the booking route uses the default account |
| `booking_timezone` | TEXT | IANA zone for the public slot grid + created events (default `Europe/Bucharest`) |
| `booking_slug` | TEXT | public booking page slug (seeded from `BOOKING_SLUG`, default `adrian`) |
| `booking_title` | TEXT NULL | public page title (default `Book a call` when NULL/empty; ≤ 120 chars, single line) |
| `booking_description` | TEXT NULL | public page description (empty = no paragraph; ≤ 2000 chars, newlines kept) |
| `booking_location` | TEXT NULL | public page location line (default `Google Meet` when NULL/empty; ≤ 120 chars, single line) |
| `booking_duration_minutes` | INTEGER | slot length in minutes, 10–180 (default `30`) |
| `booking_day_start` | TEXT | canonical earliest start `HH:MM` (default `09:00`; derived from `booking_day_hours`) |
| `booking_day_end` | TEXT | canonical latest end `HH:MM` (default `17:00`; may be `24:00`; derived from `booking_day_hours`) |
| `booking_weekdays` | TEXT | canonical CSV of enabled weekdays, Monday-first `0`…`6` (default `0,1,2,3,4`) |
| `booking_day_hours` | TEXT NULL | **authoritative** JSON array of 7 Monday-first entries: `{start, end}` or `null` (NULL on a pre-availability row → rebuilt from the canonical columns) |
| `updated_at` | INTEGER | UTC epoch milliseconds of the last write |

The row is created lazily on first read with the install defaults; a row written
by an older build with blank/invalid values is repaired in place instead of
taking the booking routes down. The owner edits it from `/calendar` (see
`GET/PATCH /api/calendar/settings`).

**Availability model.** Availability is a per-weekday list of at most one
continuous range, 7 entries Monday-first (matching the month/week grid and
`mondayIndex`): `{start: 'HH:MM', end: 'HH:MM'}` for an open day, `null` for a
closed day; an end may be `24:00`. The visual picker paints 30-minute cells and
derives a day's range as the continuous span from its first to its last painted
cell (a gap between the two is part of the span). Slots step from the day's
start by `booking_duration_minutes` and are only generated when they end at or
before the day's end, so the last slot can start before `dayEnd - duration`
(09:00–17:00 with 30-min slots ends at 16:30; 09:00–17:00 with 45-min slots ends
at 15:45). The canonical `booking_day_start` / `booking_day_end` /
`booking_weekdays` columns are the overall envelope (earliest start, latest end,
enabled days): `PATCH` accepts either them (uniform schedule on the listed days)
or `bookingDayHours` (full per-day list, authoritative), and
`updateCalendarSettings` always rewrites the canonical columns from the per-day
list so both representations agree. Defaults preserve the original grid:
Mon–Fri 09:00–17:00, 30-minute slots (16 slots, last 16:30–17:00).

**Migrations are idempotent.** `schema.ts` creates the tables, then reads
`PRAGMA table_info(events)` and runs `ALTER TABLE events ADD COLUMN …` only for
columns an older build could be missing (`timezone`, then `rrule`, then
`exdates`/`rdates`, then `attendees` and `sequence`, then `email_note`). It does
the same for `calendar_settings` (`booking_title`, `booking_description`,
`booking_location`, `booking_duration_minutes`, `booking_day_start`,
`booking_day_end`, `booking_weekdays`, `booking_day_hours`). `event_overrides`
and `event_templates` need no column migration: they are new tables created with
`CREATE TABLE IF NOT EXISTS` on the first start after the upgrade. An install
created by the previous release keeps every row, gains the empty
overrides/templates tables, and its existing events expand exactly as before: a
legacy row reads as `attendees: []`, `sequence: 0`, `emailNote: null` and never
sends mail until an attendee is added; its old booking row (timezone + slug
only) is repaired in place to the default content + Mon–Fri 09:00–17:00, 30-min
availability.

The instant is stored in UTC; `timezone` is the event's own IANA zone and is
used for display, recurrence expansion and all-day date math, so an event never
moves when DST changes. Read queries expand recurrence and filter by
**occurrence overlap** (`occurrence.startsAt < to AND occurrence.endsAt > from`),
not by start containment, so a long event (or an occurrence) starting before the
window still shows up.

## Recurrence

A row with a non-empty `rrule` is the **series master**; the API never returns
the master directly, it expands it into occurrences for the requested window.
`PATCH`/`DELETE` on the id change/delete the whole series.

Supported RRULE subset (`FREQ` required, parts case-insensitive, any order):

| part | values | notes |
| --- | --- | --- |
| `FREQ` | `DAILY`, `WEEKLY`, `MONTHLY` | other frequencies are `400 invalid_rrule` |
| `INTERVAL` | 1…365 | default 1 |
| `COUNT` | 1…1000 | total occurrences in the series, counted from the master start |
| `UNTIL` | `YYYYMMDDTHHMMSSZ`, `YYYYMMDD`, ISO-8601 | inclusive; mutually exclusive with `COUNT` |
| `BYDAY` | `MO,TU,WE,TH,FR,SA,SU` | DAILY: filter; WEEKLY: weekdays of each interval week; MONTHLY: every such weekday (`BYDAY=MO`) or an ordinal (`BYDAY=1MO`, `BYDAY=-1FR`) |

**Exceptions (EXDATE/RDATE).** Separate from the `rrule` string, a master can
carry two validated date lists:

| field | wire shape | meaning |
| --- | --- | --- |
| `exdates` | array of `YYYY-MM-DD` (or one comma-separated string; also compact `YYYYMMDD` / zoned ISO date-times) | removes those occurrences — "skip this instance" |
| `rdates` | same | adds an instance on that date that the rule did not generate |

The recurrence set is computed exactly as RFC 5545 defines it:

```
recurrence set = (RRULE instances ∪ RDATE instances) − EXDATE instances
```

Consequences:

- `COUNT` counts the **RRULE instances before exclusion**, so
  `FREQ=WEEKLY;COUNT=4` with one EXDATE yields **three** list items and three
  `VEVENT`s (the skipped week still consumes one of the four).
- `UNTIL` bounds the RRULE the same way; RDATE instances are added regardless of
  `UNTIL`.
- An RDATE on a date the RRULE already produced is not duplicated; an EXDATE
  wins over an RDATE on the same date.
- RDATE instances use the master's wall-clock time in the event timezone (for an
  all-day master: whole days), and are marked `recurring: true` with the usual
  occurrence UID.
- Both lists are normalized to `YYYY-MM-DD` in the **event's own timezone** when
  written, validated on create/patch, and malformed values are `400
  invalid_exdates` / `400 invalid_rdates` (max 100 dates each).
- Exceptions require no `rrule` to be meaningful to expansion: EXDATE can hide a
  single event and RDATE can give it extra instances. Clearing `rrule` with
  `PATCH` also clears the exception lists unless the same request sets them.
- The feed re-exports the series as a master `VEVENT` with its `RRULE`, plus
  `EXDATE`/`RDATE` lines for the exception lists (see [ICS output](#ics-output));
  it no longer expands the series into one `VEVENT` per occurrence.

Semantics:

- Occurrences keep the master's **wall-clock time in the event's timezone**, so a
  09:00 Europe/Bucharest weekly meeting stays at 09:00 local across the DST
  switch (the UTC instant shifts by an hour).
- Weeks are Monday-first (`WKST=MO`, matching the month grid). For `WEEKLY` +
  `BYDAY`, the first interval week may only contribute days on/after `DTSTART`;
  those earlier weekdays are not occurrences and do not count toward `COUNT`.
- `MONTHLY` without `BYDAY` uses the master's day-of-month and **skips months
  without that day** (e.g. a 31st series skips February), per RFC 5545.
- Timed occurrences keep the master's duration in milliseconds; all-day
  occurrences keep the master's whole-day span and stay anchored to midnight in
  the event timezone.
- `COUNT`/`UNTIL` are applied in series order from the master start, not from the
  requested window, so the first occurrence is always one of the `COUNT`.
- An unparseable `rrule` (e.g. written by an older build) degrades to a single
  occurrence instead of hiding the row.
- Expansion is capped (20,000 periods / 5,000 occurrences per event) so a
  pathological rule cannot stall a request. Windows are capped too (see feed).

**Occurrence overrides (RECURRENCE-ID).** A single instance can be detached from
its series without touching the master: retitle it, move it (start/end), change
its all-day flag or timezone, or cancel it. Overrides live in `event_overrides`
and are keyed by the **generated** occurrence start, so the instance keeps a
stable identity even when it is retimed.

| field | meaning |
| --- | --- |
| `occurrenceStart` | generated (pre-override) occurrence start; the address of the override |
| inherited fields | a NULL column keeps the generated/master value for that field |
| `cancelled: true` | the occurrence is removed from the recurrence set |
| `modified: true` | the list item carries a stored override (even if it repeats the master values) |

Semantics:

- The effective occurrence set is
  `(RRULE instances ∪ RDATE instances) − EXDATE instances`, then each remaining
  instance is replaced by its override (if any), then the overridden instance is
  filtered by the requested window. A retimed occurrence can therefore move into
  or out of a month/list window; expansion widens the generated range by the
  largest override displacement and filters on the effective times afterwards.
- `occurrenceStart` and the list `uid` are based on the **generated** start: a
  retimed occurrence keeps its UID and is still addressed by its original
  `occurrenceStart`. The effective `startsAt`/`endsAt` in the list item are the
  overridden values.
- An override can only be created for a real occurrence of a parseable series:
  an unknown start, a date removed by `EXDATE`, an event without `rrule` or a
  non-recurring event is `400 invalid_occurrence`. Bad instants are `400
  invalid_occurrence_start`.
- PUT is a partial merge: omitted fields keep the stored override value, and
  fields without an override value stay inherited. That makes "retitle only" and
  "retime only" compose; `DELETE` drops the override, restoring the generated
  occurrence (all fields revert together).
- Bounds keep reads cheap and predictable: an overridden start may move at most
  **366 days** from its generated start and the overridden instance may be at
  most **366 days** long (`400 invalid_override_time`); `endsAt` must stay after
  `startsAt` (`400 invalid_range`). All-day overrides are snapped to
  midnight-to-midnight in the effective timezone exactly like event writes.
- `COUNT` counts the RRULE instances **before** EXDATE and before overrides: an
  override or cancellation does not change the length of the series.
- An `EXDATE` wins: it removes the occurrence before overrides are applied, so
  there is nothing left to override on that date (`400 invalid_occurrence`).
  Cancelling an RDATE-generated instance or an RRULE instance works the same
  way — the generated start is the key.
- Editing the **whole series** (`PATCH /api/calendar/events/:id`, e.g. changing
  its start time or RRULE) does **not** migrate stored overrides: they remain
  keyed to the old generated starts and become inactive (matches no generated
  occurrence), which is the current gap for "move the whole series". The ICS
  feed filters those stale overrides out so a subscriber never sees a detached
  `RECURRENCE-ID` that the master's recurrence set does not contain.
- Overrides are stored per account and deleted with the master (a master
  `DELETE` cascades to its overrides).

Stable UIDs:

| item | list API UID | ICS UID |
| --- | --- | --- |
| single event | `<eventId>@morrow` | `<eventId>@morrow` |
| occurrence generated from an RRULE | `<eventId>-<originalOccurrenceStartISO>@morrow` | series master and detached overrides share `<eventId>@morrow` + `RECURRENCE-ID` |

The `@morrow` suffix (and the `X-MORROW-SERIES` header below) is a **stable
legacy identifier** kept across the DinoMail rename: existing events, stored
list/API UIDs and subscribers' calendar entries keep matching. Product-facing
strings in the documents (PRODID, calendar names, download filename) use
DinoMail.

The list UID is based on the **generated** start, so a retimed occurrence keeps
its identity (`occurrenceStart`). In the feed, a series is one master `VEVENT`
with `UID: <eventId>@morrow` (RRULE/EXDATE/RDATE) plus one detached `VEVENT` with
the same UID and `RECURRENCE-ID:<generated start>` per overridden occurrence, as
RFC 5545 defines detached instances — a re-subscribed client updates the
instance in place instead of duplicating it.

## API

All times are ISO-8601 strings over the wire and UTC milliseconds in the store.
Errors are `{error, message}` with machine-readable codes.

### Calendar — session-guarded

Reading requires `mailboxes.read`, writing `mailboxes.write` (see
`server/roles.ts`). Unauthenticated requests get `401`, a member without write
gets `403`. `AUTH_DISABLED=1` resolves every request as owner.

| Method | Path | Body / query | Result |
| --- | --- | --- | --- |
| GET | `/api/calendar/events?from&to` | optional ISO instants (default: now−365d … now+730d) | `{items: Occurrence[]}` |
| POST | `/api/calendar/events` | `{title, startsAt, endsAt, description?, emailNote?, location?, timezone?, allDay?, rrule?, exdates?, rdates?, attendees?}` | `201` + `Event` (the master, single-occurrence shape) + `invites` when attendees were emailed |
| PATCH | `/api/calendar/events/:id` | any subset of the POST body (`rrule: null` clears recurrence + exceptions; `attendees` replaces the list) | `200` + `Event` (+ `invites` when invitations were emailed), `404` unknown |
| DELETE | `/api/calendar/events/:id` | `?notify=0` (or JSON `{notifyAttendees:false}`) deletes silently | `{ok: true}` (+ `invites` when a cancellation was emailed), `404` unknown; deletes the series and its overrides |
| PUT | `/api/calendar/events/:id/occurrences/:occurrenceStart` | `{title?, description?, startsAt?, endsAt?, allDay?, timezone?, cancelled?}` (partial; `description: null` inherits, `''` clears) | `201` new / `200` updated + `Override`; `400 invalid_occurrence`/`invalid_occurrence_start`/`invalid_override_time`/`invalid_range`; `404` unknown event |
| DELETE | `/api/calendar/events/:id/occurrences/:occurrenceStart` | — | `{ok: true, occurrenceStart}`, `404` unknown event or no override |
| GET | `/api/calendar/templates` | — | `{items: EventTemplate[]}` |
| POST | `/api/calendar/templates` | `{name, title, description?, location?, emailNote?, durationMinutes?}` | `201` + `EventTemplate`; validation errors `400 invalid_template_*` |
| PATCH | `/api/calendar/templates/:id` | any subset of the POST body | `200` + `EventTemplate`, `404` unknown/foreign, `400 invalid_body` when empty |
| DELETE | `/api/calendar/templates/:id` | — | `{ok: true}`, `404` unknown/foreign |
| GET | `/api/calendar/settings` | — | `{accountId, bookingTimezone, bookingSlug, bookingTitle, bookingDescription, bookingLocation, bookingDurationMinutes, bookingDayStart, bookingDayEnd, bookingWeekdays, bookingDayHours, availability, updatedAt}` |
| PATCH | `/api/calendar/settings` | `{bookingTimezone?, bookingSlug?, bookingTitle?, bookingDescription?, bookingLocation?, bookingDurationMinutes?, bookingDayStart?, bookingDayEnd?, bookingWeekdays?, bookingDayHours?}` (or an `availability` object alias) | `200` + settings, `400 invalid_booking_*`/`invalid_booking_hours`/`invalid_booking_weekdays`/`invalid_booking_day_hours` |
| GET | `/api/calendar/feed-token` | — | `{token, path, url, accountId}` |
| GET | `/api/calendar/feed.ics` | `?token=` or session; optional `from`/`to` | `text/calendar; charset=utf-8` |

`rrule` is validated on write; invalid strings are `400 invalid_rrule` with a
readable reason (`invalid_rrule` covers unknown parts, invalid `BYDAY`,
`COUNT`+`UNTIL` together, out-of-range numbers, …). The stored value is
normalized to upper case.

**All-day events.** `POST`/`PATCH` accept `allDay: true` and store date-only
semantics: `starts_at` is snapped to **midnight in the event timezone** and
`ends_at` to the **exclusive midnight after the last covered day**. The client
sends an inclusive end date; the wire end is the next local midnight. An
`allDay` event can span several days, can recur, and can carry exceptions. The
list returns the same UTC instants the store holds; the ICS feed renders
`DTSTART;VALUE=DATE` / `DTEND;VALUE=DATE` (see ICS output). Expanding a PATCH
that only flips `allDay` re-snaps the existing times.

**Exceptions.** `exdates`/`rdates` accept an array of date strings or one
comma-separated string; values are validated (`YYYY-MM-DD`, compact `YYYYMMDD`,
or a zoned ISO-8601 date-time converted with the event timezone). Malformed
values are `400 invalid_exdates` / `invalid_rdates`; the stored value is the
deduplicated `YYYY-MM-DD` list. Max 100 dates per property.

**Occurrence overrides.** `PUT /api/calendar/events/:id/occurrences/:occurrenceStart`
creates or updates a detached occurrence; `:occurrenceStart` is the value the
list returns in `occurrenceStart` (the generated start, an ISO-8601 instant). The
body is a partial edit — omitted fields keep the stored override value, and a
field without an override value inherits from the generated occurrence. At least
one field is required (`400 invalid_body`). `cancelled: true` removes the
instance from the series, `cancelled: false` restores it; `DELETE` on the same
path drops the whole override row, reverting title, time and cancellation
together. The generated start of the occurrence and the 366-day move/duration
bounds are described in the recurrence section.

**Delete vs cancel — two different actions.** `DELETE /api/calendar/events/:id`
is a real delete: the stored row goes away (for a series master, the master and
every override row in `event_overrides`), so the list and the ICS feed stop
returning it and nothing is left behind. Cancelling one occurrence of a series
is a separate call: `PUT /api/calendar/events/:id/occurrences/:occurrenceStart
{cancelled:true}` writes the `cancelled` override and keeps the rest of the
series (and a later `DELETE` on the override restores the instance). The
`/calendar` editor makes the distinction explicit: a single event or a series
can be deleted only through a confirmation dialog, while a recurring occurrence
has a separate **Cancel this occurrence** action and a **Delete entire series**
action with its own dialog copy.

**Delete notifications.** By default `DELETE /events/:id` sends one iTIP CANCEL
to every current attendee (see below). The confirmation dialog has a
**Notify attendees (send cancellation email)** checkbox (checked by default when
the event has invitees); unticking it sends `?notify=0`, which deletes the row
without emailing anyone and returns a plain `{ok:true}` (no `invites` field, no
CANCEL copy in Sent). `?notify=maybe` is `400 invalid_notify` and the event is
kept. The response notice spells out the outcome — `Event deleted — cancellation
sent to N invitees` / `Series deleted — cancellation sent to N invitees` /
`Event deleted` / `Series deleted` (or a warning when the email failed).

**Content templates.** `/api/calendar/templates` is the CRUD surface for
reusable event content (see the `event_templates` table). Reading needs
`mailboxes.read`, writing `mailboxes.write`; every query is scoped to the acting
account, so a member can read only their own (empty) list and gets `403` on
write, while another owner gets `404` for someone else's template id. Validation:

- `name` and `title` are required, trimmed, 1–120 chars
  (`400 invalid_template_name` / `invalid_template_title`);
- `description` ≤ 4000 (`invalid_template_description`), `location` ≤ 120
  (`invalid_template_location`), `emailNote` ≤ 4000
  (`invalid_template_email_note`); empty strings become `null`;
- `durationMinutes` is an integer 5–480 or `null` (`invalid_template_duration`).

`PATCH` accepts any subset; an empty body is `400 invalid_body`. The DTO is
`{id, name, title, description, location, emailNote, durationMinutes, createdAt,
updatedAt}`; the list is sorted by name (case-insensitive). Templates are plain
content — applying one copies fields into an event, it does not link the event
to a template, and editing/deleting a template never changes existing events.

**Attendees and iTIP invitations.** An event can carry an invitee list; when it
does, the server emails real iTIP invitations through the existing `sendMail`
pipeline (Resend in production, `SEND_PROVIDER=local` Sent copies in dev; see
`server/calendar/invites.ts`). `sendMail` is called with the acting account's
identity (`{accountId, fromAddress: account.email}`), so the `From` and
`ORGANIZER` are the signed-in account.

- **Input / DTO.** `attendees` is an array of email strings (a single
  comma/semicolon-separated string is also accepted). Addresses are trimmed,
  lower-cased and deduped; malformed values are `400 invalid_attendees`, more
  than **25** unique addresses is `400 invalid_attendees`, and `null`/`[]`
  clears the list. `PATCH` replaces the whole list (it does not merge). Every
  `Event`/`Occurrence` DTO returns `attendees: string[]` and `sequence: number`.
  The DTO also carries `emailNote: string | null`; input `emailNote` is trimmed
  and capped at 4000 chars (`400 invalid_email_note`), and `null`/empty clears
  it. Changing the note alone is an invitation-relevant edit (bumps `sequence`,
  sends a REQUEST).
- **Create with attendees.** One email to all invitees (To list): subject
  `Invitation: <title>`, a short text body with
  `When: <weekday, date, time–time (IANA zone)>`, organizer and
  location/description/repeats when present — and the organizer's note as
  `Note: <email_note>` after the description — plus `invite.ics`
  (`text/calendar`) with `METHOD:REQUEST` and `SEQUENCE:0`.
  The note is plain text: it is **not** added to the ICS `DESCRIPTION`
  (that stays the event description) so calendar clients do not show it as part
  of the event body; CANCEL emails include the same `Note:` line before the
  attachment hint.
- **Update (`PATCH`).** When an invitation field changes — title, description,
  `emailNote`, start/end, all-day, timezone, location, RRULE/EXDATE/RDATE or
  attendees — the event's `sequence` is bumped by 1 and the server emails:
  - a REQUEST (`invite.ics`, the new SEQUENCE) to the **current** invitee list
    (remaining old invitees + newly added ones), and
  - for every attendee **dropped** by the edit, a CANCEL (`cancel.ics`, same new
    SEQUENCE, `METHOD:CANCEL`, `STATUS:CANCELLED`) addressed only to the removed
    address.

  Adding the first attendees to an existing event is an update (REQUEST,
  `sequence` 0→1); clearing the list to `[]` sends only the CANCEL(s). A `PATCH`
  that changes nothing emails nobody and leaves `sequence` alone.
- **Delete (`DELETE /events/:id`).** One CANCEL to every current attendee
  (`cancel.ics`, `METHOD:CANCEL`, `STATUS:CANCELLED`). The row is already gone,
  so the published SEQUENCE is the last stored one + 1 — a client that saw the
  final REQUEST would otherwise ignore the cancellation as stale. Deleting a
  series master cancels the whole series. With `?notify=0` (or JSON
  `{notifyAttendees:false}`) the delete is silent: no email is attempted and the
  response has no `invites` field.
- **Plain events / booking.** No attendees means no email, no `invites` field on
  the response, no SEQUENCE bump and the pre-invitation response shapes. Booking
  still creates a plain event and returns its downloadable `.ics`; it emails
  nothing.
- **Best-effort.** The event write commits **before** any send and every delivery
  is wrapped (`invites.ts`), so a provider failure never fails the write: it is
  reported in the logs and as `invites: {sent, failed}` on the create/patch/delete
  response. `sent`/`failed` count invitation/cancellation **emails** (one email
  to three invitees is `sent: 1`). There is no retry queue/outbox.
- **ICS document.** Same CRLF/folding/escaping helpers as the feed: the event's
  stable UID (`<id>@morrow`), `SEQUENCE`, `DTSTART`/`DTEND` (UTC instants;
  all-day events as `DTSTART;VALUE=DATE`/`DTEND;VALUE=DATE`), `SUMMARY`, optional
  `DESCRIPTION`/`LOCATION`, `RRULE`/`EXDATE`/`RDATE` for a recurring series,
  `ORGANIZER;CN=<account name>:mailto:<account email>` and one
  `ATTENDEE;CN=<email>;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:<email>`
  per recipient, `STATUS:CONFIRMED` (REQUEST) or `STATUS:CANCELLED` (CANCEL).
  CANCEL keeps the event's UID/SUMMARY/DTSTART so clients match it. Email
  subjects: `Invitation: <title>` (REQUEST) and `Cancelled: <title>` (CANCEL);
  attachment names: `invite.ics` and `cancel.ics`, both `text/calendar`.
- **Resend.** In production the account email is the `From` (it must be on a
  Resend-verified domain); attachments are sent with an explicit `content_type`
  (`text/calendar`) instead of relying on filename inference.

Create request and response:

```bash
curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Intro call","description":"Discuss the Q1 plan","location":"Zoom","startsAt":"2026-12-25T09:00:00.000Z","endsAt":"2026-12-25T09:30:00.000Z","timezone":"Europe/Bucharest","attendees":["Adrian@Tuci.dev ","ana@acme.studio"]}'
```

```json
{
  "id": "24d38c52-1c7a-4cfa-9695-a0fa89367f05",
  "uid": "24d38c52-1c7a-4cfa-9695-a0fa89367f05@morrow",
  "title": "Intro call",
  "description": "Discuss the Q1 plan",
  "location": "Zoom",
  "attendees": ["adrian@tuci.dev", "ana@acme.studio"],
  "sequence": 0,
  "invites": {"sent": 1, "failed": 0}
}
```

The `invite.ics` attachment (unfolded here for readability; the wire document is
CRLF with 75-octet folding):

```
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//DinoMail//Calendar//EN
CALSCALE:GREGORIAN
METHOD:REQUEST
BEGIN:VEVENT
UID:24d38c52-1c7a-4cfa-9695-a0fa89367f05@morrow
DTSTAMP:20261215T190000Z
DTSTART:20261225T090000Z
DTEND:20261225T093000Z
SUMMARY:Intro call
DESCRIPTION:Discuss the Q1 plan
LOCATION:Zoom
ORGANIZER;CN=Adrian:mailto:adrian@tuci.dev
ATTENDEE;CN=adrian@tuci.dev;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:adrian@tuci.dev
ATTENDEE;CN=ana@acme.studio;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ana@acme.studio
CREATED:20261215T190000Z
LAST-MODIFIED:20261215T190000Z
SEQUENCE:0
STATUS:CONFIRMED
END:VEVENT
END:VCALENDAR
```

A time/title `PATCH` resends the same shape as `Invitation: Intro call (moved)`
with `SEQUENCE:1` and the new `DTSTART`/`SUMMARY`. `PATCH
{"attendees":["adrian@tuci.dev","bogdan@example.com"]}` (SEQUENCE 2) emails a
REQUEST to `adrian@tuci.dev` + `bogdan@example.com` and this CANCEL
(`cancel.ics`, To: `ana@acme.studio` only):

```
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//DinoMail//Calendar//EN
CALSCALE:GREGORIAN
METHOD:CANCEL
BEGIN:VEVENT
UID:24d38c52-1c7a-4cfa-9695-a0fa89367f05@morrow
DTSTAMP:20261215T190100Z
DTSTART:20261225T100000Z
DTEND:20261225T103000Z
SUMMARY:Intro call (moved)
ORGANIZER;CN=Adrian:mailto:adrian@tuci.dev
ATTENDEE;CN=ana@acme.studio;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ana@acme.studio
CREATED:20261215T190000Z
LAST-MODIFIED:20261215T190100Z
SEQUENCE:2
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR
```

`DELETE /events/:id` then emails `Cancelled: Intro call (moved)` to the current
invitees with `SEQUENCE:3` (last stored 2 + 1) and `cancel.ics`.

**Settings.** `GET/PATCH /api/calendar/settings` read/write the account's public
booking row (see the data model). Reading needs `mailboxes.read`, writing
`mailboxes.write`. The public booking routes consume the row, so changing the
booking page (content, availability, zone or slug) needs no redeploy.

- `bookingTimezone` must be a valid IANA zone; `bookingSlug` is normalized to
  lower case and must match `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` (1–64
  chars) — `400 invalid_booking_timezone` / `invalid_booking_slug`.
- **Content.** `bookingTitle` and `bookingLocation` are single-line strings,
  trimmed, ≤ 120 chars (`invalid_booking_title` / `invalid_booking_location`);
  `bookingDescription` is trimmed, ≤ 2000 chars, newlines preserved
  (`invalid_booking_description`). Empty/null resets to the built-in default:
  title `Book a call`, location `Google Meet`, description empty. `GET` always
  returns the **effective** values (never null).
- **Availability.** `bookingDurationMinutes` is an integer 10–180
  (`invalid_booking_duration`). `bookingDayStart` is `HH:MM` (00:00–23:59),
  `bookingDayEnd` is `HH:MM` (00:01–24:00) and each open day must start before it
  ends (`invalid_booking_hours`). `bookingWeekdays` is a Monday-first list of
  `0`…`6` (array or comma-separated string, non-empty; `invalid_booking_weekdays`).
  `bookingDayHours` is the full 7-entry Monday-first per-day list (`null` =
  closed) and is authoritative when present (`invalid_booking_day_hours` when a
  range is malformed; `invalid_booking_hours` when no day is open or a day
  starts after it ends). Canonical fields apply a uniform schedule to the listed
  weekdays; when both shapes are sent (e.g. a client round-tripping `GET`) the
  per-day list wins. An `availability: {durationMinutes, dayStart, dayEnd,
  weekdays, dayHours}` object is accepted as an alias for the `booking*`
  schedule fields.
- **Defaults preserved.** A fresh install / unrepaired old row has title
  `Book a call`, location `Google Meet`, empty description, duration 30,
  Mon–Fri 09:00–17:00, 30-min slots — the original grid (09:00, 09:30, … 16:30
  local, 16 slots).

`GET /api/calendar/settings` example:

```json
{
  "accountId": "…",
  "bookingTimezone": "Europe/Bucharest",
  "bookingSlug": "adrian",
  "bookingTitle": "Book a call with Staticlabs",
  "bookingDescription": "A 30-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.",
  "bookingLocation": "Google Meet",
  "bookingDurationMinutes": 30,
  "bookingDayStart": "09:00",
  "bookingDayEnd": "17:00",
  "bookingWeekdays": [0, 1, 2, 3, 4],
  "bookingDayHours": [
    {"start": "09:00", "end": "17:00"},
    {"start": "09:00", "end": "17:00"},
    {"start": "09:00", "end": "17:00"},
    {"start": "09:00", "end": "17:00"},
    {"start": "09:00", "end": "17:00"},
    null,
    null
  ],
  "availability": {
    "durationMinutes": 30,
    "dayStart": "09:00",
    "dayEnd": "17:00",
    "weekdays": [0, 1, 2, 3, 4],
    "dayHours": ["…same 7 entries…"],
    "timezone": "Europe/Bucharest"
  },
  "updatedAt": "2026-12-16T00:00:00.000Z"
}
```

PATCH examples:

```bash
B=http://127.0.0.1:3403
# content + uniform 45-min Mon/Wed/Fri 10:00–13:00
curl -s -X PATCH "$B/api/calendar/settings" -H 'content-type: application/json' -d '{
  "bookingTitle":"Book a call with Staticlabs",
  "bookingDescription":"A 45-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.",
  "bookingLocation":"Google Meet",
  "bookingDurationMinutes":45,
  "bookingDayStart":"10:00","bookingDayEnd":"13:00","bookingWeekdays":[0,2,4]}'
# per-day hours (what the visual picker sends): Mon–Thu 09–17, Fri 09–13, weekend closed
curl -s -X PATCH "$B/api/calendar/settings" -H 'content-type: application/json' -d '{
  "bookingDurationMinutes":45,
  "bookingDayHours":[
    {"start":"09:00","end":"17:00"},{"start":"09:00","end":"17:00"},
    {"start":"09:00","end":"17:00"},{"start":"09:00","end":"17:00"},
    {"start":"09:00","end":"13:00"},null,null]}'
# reset title/location/description to the built-in defaults
curl -s -X PATCH "$B/api/calendar/settings" -H 'content-type: application/json' \
  -d '{"bookingTitle":"","bookingLocation":"","bookingDescription":""}'
```

`Occurrence` (list item):

```json
{
  "id": "0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d",
  "uid": "0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d-2026-12-17T09:00:00.000Z@morrow",
  "title": "Weekly sync",
  "description": null,
  "startsAt": "2026-12-17T09:00:00.000Z",
  "endsAt": "2026-12-17T09:30:00.000Z",
  "allDay": false,
  "timezone": "Europe/Bucharest",
  "location": null,
  "createdAt": "2026-12-09T00:00:00.000Z",
  "rrule": "FREQ=WEEKLY;COUNT=4",
  "exdates": ["2026-12-17"],
  "rdates": [],
  "attendees": ["team@example.com"],
  "sequence": 1,
  "recurring": true,
  "occurrenceStart": "2026-12-17T09:00:00.000Z",
  "modified": false
}
```

An overridden instance keeps its `occurrenceStart`/`uid` but returns the
effective (overridden) fields and `"modified": true`:

```json
{
  "id": "0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d",
  "uid": "0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d-2026-12-17T09:00:00.000Z@morrow",
  "title": "Weekly sync (moved)",
  "startsAt": "2026-12-17T10:00:00.000Z",
  "endsAt": "2026-12-17T10:30:00.000Z",
  "recurring": true,
  "occurrenceStart": "2026-12-17T09:00:00.000Z",
  "modified": true,
  "…": "…"
}
```

`Override` (PUT/DELETE occurrence response):

```json
{
  "id": "0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d",
  "occurrenceStart": "2026-12-17T09:00:00.000Z",
  "title": "Weekly sync (moved)",
  "description": null,
  "startsAt": "2026-12-17T10:00:00.000Z",
  "endsAt": "2026-12-17T10:30:00.000Z",
  "allDay": null,
  "timezone": null,
  "cancelled": false,
  "updatedAt": "2026-12-09T00:00:00.000Z"
}
```

`id` is the series master (for PATCH/DELETE), `uid` identifies the occurrence,
`recurring` is true only for expanded occurrences (and for RDATE instances). The
`POST` response is the master row with `recurring: false` and the single-event
UID — refresh the list to see the expanded series. `exdates`/`rdates` are the
master's exception lists, repeated on every occurrence of that master so a
client can render "skips" without another request. `attendees`/`sequence` are
likewise the master's values repeated on every occurrence.

### Feed — token or session

`GET /api/calendar/feed.ics` is the one route that accepts a **signed capability
token** instead of the session cookie, so external calendar apps (Apple
Calendar, Google Calendar) can subscribe:

```
token = base64url(HMAC-SHA256(SESSION_SECRET, "feed:<accountId>"))
url   = GET /api/calendar/feed.ics?token=<token>
```

- `GET /api/calendar/feed-token` (session-guarded, `mailboxes.read`) returns
  `{token, path, url, accountId}`; `url` is absolute when `APP_URL` is set.
  The `/calendar` screen's **Subscribe** button copies it.
- The token is derived, never stored: rotating `SESSION_SECRET` revokes every
  subscription at once. Without `SESSION_SECRET` the app already runs with an
  ephemeral cookie key; feed tokens then use their own ephemeral key (tokens die
  on restart, a warning is logged once).
- A token resolves to the owning account by checking the `accounts` table; the
  HMAC is compared in constant time.
- An explicitly wrong token is always `401`, even if a valid session cookie is
  also present. No token + no session is `401`; no token + session still works.
- Feed window: occurrences overlapping `now−365d … now+730d` by default;
  `?from=`/`?to=` ISO instants override it (max span 10 years; `400
  invalid_range` otherwise). A series is included when it has at least one
  occurrence in the window; it is then exported as an RRULE master (plus its
  detached overrides), so a client can expand it past the window itself.
- Response headers: `Content-Type: text/calendar; charset=utf-8`,
  `Content-Disposition: inline; filename="dino-mail-calendar.ics"`,
  `Cache-Control: no-store`.

### Booking — public

The booking page is deliberately unauthenticated. The only gate is the slug:
the owning account's `calendar_settings.booking_slug` (seeded from
`BOOKING_SLUG`, default `adrian`); any other slug is `404`. The page timezone and
created events use `calendar_settings.booking_timezone` (default
`Europe/Bucharest`) unless a link pins another zone with `?tz=` / `timezone`.
The page copy (`title`, `description`, `location`), slot duration and
per-weekday availability come from the same row (see Settings above), so the
owner changes them in `/calendar` (or via `PATCH /api/calendar/settings`) and
the public page follows immediately.

| Method | Path | Body / query | Result |
| --- | --- | --- | --- |
| GET | `/api/book` | — | `{slug, timezone, title, description, location, durationMinutes, availability}` — the account's public booking page identity + content + availability |
| GET | `/api/book/:slug?date=YYYY-MM-DD&tz=IANA` | date defaults to today in the zone; `tz` defaults to the account setting | page content + availability + `slots` for that local day (`closed: true` when the weekday has no slots) |
| POST | `/api/book/:slug` | `{name, email, startsAt, timezone?}` | `201` + event, confirmation text, `.ics`, page content + availability |

Availability (`GET /api/book/:slug` — a 45-minute Mon–Thu 09:00–17:00, Fri
09:00–13:00 schedule on a Thursday):

```json
{
  "slug": "adrian",
  "date": "2026-12-10",
  "weekday": 3,
  "closed": false,
  "timezone": "Europe/Bucharest",
  "title": "Book a call with Staticlabs",
  "description": "A 45-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.",
  "location": "Google Meet",
  "durationMinutes": 45,
  "availability": {
    "durationMinutes": 45,
    "dayStart": "09:00",
    "dayEnd": "17:00",
    "weekdays": [0, 1, 2, 3, 4],
    "dayHours": [
      {"start": "09:00", "end": "17:00"},
      {"start": "09:00", "end": "17:00"},
      {"start": "09:00", "end": "17:00"},
      {"start": "09:00", "end": "17:00"},
      {"start": "09:00", "end": "13:00"},
      null,
      null
    ],
    "timezone": "Europe/Bucharest"
  },
  "slots": [
    {"startsAt": "2026-12-10T07:00:00.000Z", "label": "09:00", "available": true},
    {"startsAt": "2026-12-10T07:45:00.000Z", "label": "09:45", "available": true},
    {"startsAt": "2026-12-10T08:30:00.000Z", "label": "10:30", "available": false},
    {"startsAt": "2026-12-10T09:15:00.000Z", "label": "11:15", "available": true}
  ],
  "freeCount": 9
}
```

`GET /api/book` returns the same `{slug, timezone, title, description, location,
durationMinutes, availability}` without a date/slots, which is how `/booking`
bootstraps the copy and picks its first open day.

Rules:

- **Availability drives the grid.** For the requested local date (`weekday` is
  Monday-first, 0=Mon … 6=Sun) its `dayHours[weekday]` range is used: closed
  days yield `slots: []`, `freeCount: 0` and `closed: true`. Slots step from the
  day's `start` by `durationMinutes` and are only emitted when
  `slotStart + duration <= dayEnd`; the default schedule (Mon–Fri 09:00–17:00,
  30 min) therefore yields 09:00, 09:30, … 16:30 (16 slots), and 45-minute slots
  on 09:00–17:00 end at 15:45 (16:30 would end at 17:15 and is skipped). A day
  painted shorter than the slot duration also yields no slots (`closed: true`).
  `label` is the local wall clock; `startsAt` is the UTC instant computed with
  `zonedTimeToUtc` per slot (DST-safe across the switch).
- **Timezone semantics.** The effective timezone is the owner's
  `booking_timezone` by default, or a link's `?tz=` / body `timezone`. The
  availability wall-clock ranges are interpreted **in that effective timezone**
  (so a `?tz=Europe/London` link shows the same 09:00–17:00 schedule in London
  time, and the created event keeps that zone). `availability.timezone` and the
  top-level `timezone` echo it. The owner's default link uses the configured
  zone, so changing `bookingTimezone` shifts the whole grid.
- The grid uses **occurrences**, so a recurring event blocks its slot on every
  occurrence. A slot is unavailable when an occurrence overlaps it
  (`occurrence.startsAt < slotEnd && occurrence.endsAt > slotStart`) over the
  full slot `[start, start + duration)`. Manually created events therefore block
  booking slots, and booked slots disappear from the calendar owner's
  availability immediately. Note an **all-day** event blocks the whole day
  (its occurrence spans midnight→midnight), and an occurrence adjacent to a
  slot does not block it.
- Slots in the past are unavailable. POSTing a past slot is `400 slot_in_past`.
- POST validates: name (1–120 chars), email shape, `startsAt` must be **exactly
  one of the generated slots** for its local date in the request timezone
  (wrong minute / closed day / outside painted hours → `400 invalid_slot` with a
  message naming the duration and schedule, e.g. `Slots are 45-minute blocks:
  Mon, Wed, Fri 10:00–13:00 (Europe/Bucharest).`), not in the past, no
  occurrence overlap over `[start, start + duration)` (`409 slot_taken`). `400`
  codes: `invalid_name`, `invalid_email`, `invalid_starts_at`, `invalid_slot`,
  `invalid_timezone`, `invalid_date`, `invalid_json`.
- The created event stores the effective booking timezone (`timezone` in the
  body, else the owner's `booking_timezone`), so a `?tz=` booking link keeps
  wall-clock time for its audience while the owner sees the same UTC instant.
  The client omits `timezone`/`tz` unless the booker pinned one, making the
  owner setting the single source of truth.
- A successful POST writes one event using the configured page: `title:
  "<bookingTitle> · <name>"` (e.g. `Book a call with Staticlabs · Ana Pop`),
  `description: "Booked by <name> <email>"`, `location: <bookingLocation>`,
  `startsAt`/`endsAt = start` / `start + durationMinutes`, and returns:

```json
{
  "ok": true,
  "event": {
    "id": "…",
    "title": "Book a call with Staticlabs · Ana Pop",
    "location": "Google Meet",
    "startsAt": "2026-12-10T07:00:00.000Z",
    "endsAt": "2026-12-10T07:45:00.000Z",
    "timezone": "Europe/Bucharest",
    "…": "…"
  },
  "confirmation": "You're booked for Thursday, 10 December 2026, 09:00–09:45 (Europe/Bucharest) · 45 min · Google Meet.",
  "filename": "book-a-call-with-staticlabs-ana-pop-2026-12-10.ics",
  "slug": "adrian",
  "timezone": "Europe/Bucharest",
  "title": "Book a call with Staticlabs",
  "description": "A 45-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.",
  "location": "Google Meet",
  "durationMinutes": 45,
  "availability": { "…": "…" },
  "ics": "BEGIN:VCALENDAR\r\n…"
}
```

The `.ics` document is the same `METHOD:PUBLISH` single-event calendar as
before, with `DTEND = start + durationMinutes` (45 minutes above); booking sends
no invitation email and the event has no attendees.

The client turns `ics` into a `Blob` download link on the confirmation screen —
no extra endpoint and no storage of the document.

**Suggested production setup** (for `https://mail.staticlabs.ro/booking`, apply
from `/calendar` → Booking page or via `PATCH /api/calendar/settings`):

```json
{
  "bookingTitle": "Book a call with Staticlabs",
  "bookingDescription": "A 30-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.",
  "bookingLocation": "Google Meet",
  "bookingDurationMinutes": 30,
  "bookingDayStart": "09:00",
  "bookingDayEnd": "17:00",
  "bookingWeekdays": [0, 1, 2, 3, 4]
}
```

(The visual picker produces the equivalent `bookingDayHours` payload. Keeping
the default schedule keeps the original 30-minute slots from 09:00 to 16:30; the
`.ics` filename is derived from the title, e.g.
`book-a-call-with-staticlabs-ana-pop-2026-12-10.ics`.)

## ICS output

`ics.ts` emits RFC 5545 with:

- `DESCRIPTION` = the event's `description` only. The organizer's `email_note`
  and the event's invitee list are never added to an ICS document (the note is
  email-body-only; attendees are iTIP `ATTENDEE` lines only in invitation mail,
  and the subscribed feed / booking `.ics` stay `METHOD:PUBLISH`).
- **CRLF** line endings and lines folded at 75 octets (UTF-8 safe; continuation
  lines start with one space),
- single (non-recurring) events as one concrete `VEVENT` with UID
  `<id>@morrow`; a recurring series as **one master `VEVENT`** with UID
  `<id>@morrow`, its `RRULE`, and `EXDATE`/`RDATE` lines,
- every overridden occurrence as a **detached `VEVENT`**: the same
  `UID: <id>@morrow` plus `RECURRENCE-ID:<generated start>` and the overridden
  `DTSTART`/`DTEND`/`SUMMARY`/`DESCRIPTION`. Cancelled occurrences are folded
  into the master's `EXDATE` (the task also allows `METHOD:CANCEL`; EXDATE is
  used because it is the widest-supported way to skip an instance and keeps a
  single `METHOD:PUBLISH` calendar),
- `EXDATE`/`RDATE`/`RECURRENCE-ID` value types follow the master `DTSTART`:
  UTC `DATE-TIME` (`YYYYMMDDTHHMMSSZ`) for timed series, `VALUE=DATE` for all-day
  ones; `RRULE` is re-serialized to canonical RFC 5545 text (an `UNTIL` stored as
  an ISO-8601 instant is emitted as `YYYYMMDDTHHMMSSZ`),
- escaped TEXT values (`,` `;` `\` and newlines),
- `SUMMARY`, optional `DESCRIPTION`/`LOCATION`, `DTSTAMP`, `CREATED`,
  `LAST-MODIFIED`, `STATUS:CONFIRMED`, and `X-MORROW-SERIES:<master id>` (legacy
  header name kept alongside the `@morrow` UID suffix) on
  series rather than per-occurrence lines,
- all-day events as `DTSTART;VALUE=DATE`/`DTEND;VALUE=DATE` in the event
  timezone, never as midnight-UTC stamps that would land on the wrong day,
- overrides are exported for the **whole series**, not just the feed window: a
  missing detached VEVENT would let a client render the master-generated
  instance instead of the edited one, and a missing `EXDATE` would resurrect a
  cancelled occurrence. A stored override whose generated start no longer
  matches the (possibly edited) master is skipped, so the feed never contains a
  `RECURRENCE-ID` the recurrence set does not have.

The feed and booking exports are `METHOD:PUBLISH` and never carry
`ORGANIZER`/`ATTENDEE`/`SEQUENCE` — those belong to the separate iTIP invitation
documents (`buildInviteIcs`, `METHOD:REQUEST`/`CANCEL`; see **Attendees and iTIP
invitations** above). Both share the same escaping/folding/all-day helpers in
`ics.ts`.

Sample for a `FREQ=WEEKLY;COUNT=4` series where occurrence 2 (2026-12-17) was
retitled `Weekly sync (moved)` and moved +1h, and occurrence 3 (2026-12-24) was
cancelled (`GET /api/calendar/feed.ics?from=2026-12-01T00:00:00Z&to=2027-01-10T00:00:00Z`,
CRLF shown as `\r\n`):

```
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//DinoMail//Calendar//EN
CALSCALE:GREGORIAN
METHOD:PUBLISH
X-WR-CALNAME:DinoMail calendar
X-WR-TIMEZONE:Europe/Bucharest
BEGIN:VEVENT
UID:0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d@morrow
DTSTAMP:20261209T000000Z
DTSTART:20261210T090000Z
DTEND:20261210T093000Z
SUMMARY:Weekly sync
RRULE:FREQ=WEEKLY;COUNT=4
EXDATE:20261224T090000Z
CREATED:20261209T000000Z
LAST-MODIFIED:20261209T000000Z
STATUS:CONFIRMED
X-MORROW-SERIES:0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d
END:VEVENT
BEGIN:VEVENT
UID:0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d@morrow
DTSTAMP:20261209T000000Z
RECURRENCE-ID:20261217T090000Z
DTSTART:20261217T100000Z
DTEND:20261217T103000Z
SUMMARY:Weekly sync (moved)
CREATED:20261209T000000Z
LAST-MODIFIED:20261209T000000Z
STATUS:CONFIRMED
X-MORROW-SERIES:0e6f524e-bfa8-4ad6-a2ca-f5309cd1914d
END:VEVENT
END:VCALENDAR
```

The master expands to four instances (`COUNT=4`), one is removed by `EXDATE`,
so the calendar shows **three instances** and the second one is the detached
override. All-day series use the same shape with `EXDATE;VALUE=DATE:` /
`RECURRENCE-ID;VALUE=DATE:`.

A long title demonstrates folding (75-octet physical lines):

```
SUMMARY:Quarterly planning workshop with the extended product\, design and 
 engineering leadership team
```

## Client screens

`app/src/client/screens/Calendar.tsx` — Month · Week · Day calendar at
`/calendar` (styles for the extra views/overlays live in the new
`app/src/client/calendar-extra.css`, not in the shared `styles.css`):

- the header has a segmented **Month · Week · Day** switcher (`.seg` buttons)
  and a focused day (`focusKey`): switching from Month to Week/Day shows the
  week/day containing that date (today initially, the month anchor after month
  navigation, the clicked day in the month grid). Prev/Next/Today adapt to the
  active view (month ±1, week ±7 days, day ±1; Today always returns to today),
  and the title reads the month (`December 2026`), the week range
  (`14–20 Dec 2026`) or the day (`Wednesday, 16 December 2026`).
- **Week view** (`.tg-shell`): 7 Monday-first day columns, a sticky all-day row
  (all-day events per day + a `+` to create one), and an hour grid (08:00–20:00
  by default, expanded automatically to cover earlier/later events) with 48px
  hour rows. Timed events are positioned by their start/end minutes (clamped to
  the day; events spanning midnight continue in the next day's column), use the
  same colour tones as the month, and overlapping events share the column
  side-by-side via a greedy column layout. The hour axis uses each event's own
  wall clock/timezone (the same rule the month uses to place the day), and the
  grid scrolls horizontally inside its own container at ≤900px (no page
  overflow).
- **Day view**: the same grid for the focused day (1 column, full width),
  reached from the switcher or by clicking a week day header; prev/next step one
  day and the title is the day label.
- clicking an **empty slot** in Week or Day opens **New event** prefilled with
  that day and the clicked time (snapped down to 30 minutes, default duration
  1 hour, clamped to midnight); clicking an event opens the existing occurrence
  editor. This is in addition to the month behaviour below.
- keeps the original lined 7-column month grid (`.calgrid` / `.grid` / `.day`,
  one bordered cell per day, no per-day cards),
- loads `GET /api/calendar/events` for exactly the visible weeks (Monday-first,
  5 or 6 rows depending on the month) and refetches after a create; the API
  returns **occurrences**, so a weekly event shows on every occurrence day,
- places each occurrence on the day its own `timezone` says it happens on and
  shows its start time in that zone (a `↻` marker means it belongs to a series,
  a `✎` marker means this instance carries a RECURRENCE-ID override, and a
  people marker means it has invitees — the tooltip adds `· N invitees`),
- renders up to two occurrences per day plus `+N more` (deterministic colour
  tone per master id), marks today,
- clicking a day (or **+ Event**) opens an inline form: a **Content template**
  selector (optional; see below), **Title**, **Invitați** (comma-separated
  emails for the `attendees` field; validated client-side with the same
  shape/cap as the API and sent only when non-empty), **All day** toggle
  (date-only inputs instead of `datetime-local`), start/end interpreted in the
  selected event timezone, **Location**, **Description**, **Invitation note
  (optional)** (`emailNote`, plain text for the invitation/cancellation email
  body), a full **Repeats** editor — frequency (none/daily/weekly/monthly),
  **Every N** interval, a Monday-first **weekday picker** for weekly (`BYDAY`),
  and **Ends** either *After N occurrences* (`COUNT`) or *On a date*
  (`UNTIL=YYYYMMDD`) — plus a **Timezone** select and a live rule summary. The
  form POSTs UTC ISO (plus `allDay: true` when toggled, `description`,
  `location`, `emailNote` when non-empty) and the built
  `FREQ/INTERVAL/COUNT/UNTIL/BYDAY` rule; API errors show inline, and a
  successful create shows a notice (`Event created. Invitation emailed to N
  invitees.`), turning into a warning if the invitation email failed.
- **Content template selector** (new-event form and event editor): options are
  `Custom (no template)` plus the account's templates. Picking one fills title,
  description, location, invitation note and (when the template has a duration)
  recomputes the end time from the start; selecting `Custom` keeps the current
  values, and editing any templated field switches the selector back to
  `Custom`. **Save as template** opens a small inline name field and POSTs the
  current content (+ derived duration, 5–480 min) to `/api/calendar/templates`.
  For a recurring occurrence the template fills title, description and end time
  only (location and invitation note belong to the series master).
- **clicking an event occurrence** opens the editor (clicking the day cell still
  opens the create form): content template selector + Save as template, title,
  **Invitați** (editable for a single event — pre-filled from `attendees`,
  saving emails the update and a cancellation for removed invitees; a
  read-only list for a series occurrence, whose invitees live on the master),
  start/end (`datetime-local`, or date-only inputs for all-day), and for a
  single event **Location**, **Description** and **Invitation note**; a series
  occurrence edits **Description** only (the override endpoint supports
  title/time/description) with a hint that location/note are series-wide.
  `Save event` / `Save occurrence` saves; `Reset occurrence` (only when the
  instance is modified — sends `DELETE` to drop the override) restores the
  generated instance. A series instance is saved with
  `PUT /api/calendar/events/:id/occurrences/:occurrenceStart` (the stable
  `occurrenceStart` from the list, so a retimed instance keeps its identity) and
  the editor is marked **Modified** when the instance already has an override;
  a single (non-recurring) event is edited with `PATCH /api/calendar/events/:id`.
  After a save/cancel the grid and Upcoming refresh and a short confirmation
  line appears, including what was emailed (`Invitation update emailed…`,
  `Cancellation emailed…`) or that the email failed.
- **Delete vs cancel.** A single event's **Delete event** and a recurring
  occurrence's **Delete entire series** both open a centered confirmation dialog
  (reusing `Modal.tsx`, `data-modal="delete-event"`): it names the event,
  explains that the delete is permanent (for a series: every occurrence,
  including cancelled/modified ones, plus overrides; and points to **Cancel this
  occurrence instead**), and — when there are invitees — shows a **Notify
  attendees (send cancellation email)** checkbox (checked by default). With it
  ticked the UI calls `DELETE /events/:id` and reports
  `Event deleted — cancellation sent to N invitees` / `Series deleted —
  cancellation sent to N invitees`; unticked it calls `DELETE …?notify=0` and
  reports `Event deleted` / `Series deleted` (no email). A recurring
  occurrence's **Cancel this occurrence** writes the `cancelled` override and
  keeps the series (`Occurrence cancelled — the rest of the series stays.`).
  Nothing cancelled/deleted is left in the grid or the feed.
- **Subscribe** copies the tokenized feed URL from `/api/calendar/feed-token`
  (absolute when `APP_URL` is set, otherwise built from the current origin) with
  a short confirmation line,
- all-day occurrences render at the **top of their day cell** (accent left edge,
  no time) and a multi-day all-day event appears on every day it covers; sort
  order inside a cell is all-day first, then timed by start,
- the **Upcoming** rail lists the next occurrences from `now` to `+90 days`,
  keyed by occurrence UID so repeated events do not collide, with a rule summary
  (`Week · every 2 weeks · TU TH · until 2027-03-31`) and a `✎ modified` marker
  for overridden occurrences; events with invitees show an `Invitați: …` line
  (first two addresses plus `+N`, full list in the tooltip),
- a **Content templates** rail section lists the account's templates (name,
  title, duration; empty state when none); clicking a row opens a centered
  editor modal (`data-modal="template-editor"`, reusing `Modal.tsx`) with name,
  title, location, description, invitation note and default duration, plus Save
  and a two-step Delete; **New template** opens the same modal in create mode.
  The rail is scrollable (`.upcoming { overflow-y: auto }` in
  `calendar-extra.css`) because it now carries two more sections.
- a **Booking page** rail section: **Page content** (title, location,
  description → PATCHed with the timezone/slug by **Save booking settings**),
  **Availability** (live summary `Mon–Fri 09:00–17:00 · 30 min slots` + timezone
  + **Edit availability**), and **Link & timezone** (`bookingTimezone`,
  `bookingSlug`, save button, last save note). The calendar header also carries
  a **Booking availability** button, so the picker is reachable even when the
  rail is hidden on narrower screens.
- the **visual availability picker** (`data-modal="booking-availability"`,
  `Modal.tsx`): a Monday-first week grid of 30-minute cells (08:00–20:00 by
  default, dynamically expanded to include painted hours). **Click or drag** to
  paint available time (drag across a day fills the span; starting on a painted
  cell erases it), click a painted cell to erase, and use the keyboard
  arrows + Space (roving tabindex) for accessibility; touch uses pointer events
  (`touch-action: none` on cells). Quick presets (**Mon–Fri 09–17**, **Mon–Fri
  10–18**, **Clear**), slot-duration chips (15/30/45/60/90 min) + a custom
  10–180 min input, a live `Availability:` summary, and a **Slot preview** for
  the selected day (`09:00, 09:45, … · 5 slots of 45 min`). The error/validation
  line sits **below** the grid so painting the first cell cannot shift cells
  under the pointer mid-drag; validation blocks Save when no day is open, the
  duration is invalid, or an open day's painted span is shorter than the slot
  duration. **Save availability** PATCHes `bookingDurationMinutes` +
  `bookingDayHours`; the summary, the public booking page and a reload all
  reflect it immediately.

Screenshots (1440×900, headless Chrome, generated by
`node scripts/calendar-ui-smoke.mjs`, plus a 390×844 mobile sanity shot):
[`calendar-invites.png`](screens/calendar-invites.png) — create form with the
Invitați field filled; [`calendar-invites-sent.png`](screens/calendar-invites-sent.png)
— the confirmation notice and the invitees in the Upcoming rail;
[`calendar-delete-confirm.png`](screens/calendar-delete-confirm.png) — the
delete confirmation with the notify checkbox;
[`calendar-delete-series.png`](screens/calendar-delete-series.png) — the
"Delete entire series" dialog with the cancel-occurrence shortcut;
[`calendar-templates.png`](screens/calendar-templates.png) — the content
template editor; [`calendar-template-applied.png`](screens/calendar-template-applied.png)
— the create form with a template applied;
[`calendar-week.png`](screens/calendar-week.png) and
[`calendar-day.png`](screens/calendar-day.png) — Week and Day views;
[`calendar-availability.png`](screens/calendar-availability.png) — the painted
availability picker; [`calendar-booking-settings.png`](screens/calendar-booking-settings.png)
— the Booking page rail; [`booking-custom.png`](screens/booking-custom.png) —
the public page with custom title/description/duration/hours;
[`booking-confirmed.png`](screens/booking-confirmed.png) — the booking
confirmation; [`calendar-mobile.png`](screens/calendar-mobile.png) — mobile
week view (390×844).

`app/src/client/screens/Booking.tsx` — public page at `/booking`:

- no topbar (existing routing already renders it outside the app shell),
- the next five local days as the date strip; `?date=YYYY-MM-DD` deep-links one
  of them; on mount the page asks `GET /api/book` for the owner's slug,
  timezone, title/description/location and availability (so changing the
  settings in `/calendar` moves this page too); when the URL did not pin a date
  and the first day in the strip is closed, it starts on the first open day.
  Closed days are marked (dashed/`.off`, `aria-label="… — not available"`).
  `?tz=` pins a booking timezone (default: the owner's setting).
- the header renders the owner's **title**, subtitle
  `${durationMinutes} min · ${location} · ${timeZone}`, an availability pill
  (`Bookable Mon–Thu 09:00–17:00 · Fri 09:00–13:00 · Europe/Bucharest`),
  description paragraphs (blank-line separated, line breaks kept) and
  `document.title` / `<meta name="description">` (restored on unmount); the
  "What you get" bullets use the configured duration/location.
- slots, taken/disabled slots and the timezone come from
  `GET /api/book/:slug?date=…[&tz=…]`; labels are shown in the effective
  timezone, which the header states along with a link to the current page. A
  closed weekday shows `Not taking bookings on <Weekday> — pick another day.`;
  an open day with every slot taken/past shows the no-open-slots message.
- name + email fields and a confirm button that POSTs the selected instant (and
  the pinned timezone only when `?tz=` was used); a `409` refreshes availability,
- confirmation screen shows the server's confirmation copy, the event time in
  the booking timezone and a **Download .ics** link (`blob:` URL from the POST
  response).

Both screens share `server/calendar/time.ts` (zone math) and
`server/calendar/availability.ts` (slot stepping, per-day ranges and summaries),
so "today", the slot grid, the picker preview and the displayed times agree with
the server.

## Testing

Disposable server (never reuse the dev instance's DB, and pick free
SMTP/IMAP/submission ports because the dev instance owns 2525/1143/2587):

```bash
cd app
rm -f data/test-rec.db*
PORT=3403 AUTH_DISABLED=1 MAIL_DB_PATH=./data/test-rec.db \
  SMTP_IN_PORT=2740 IMAP_PORT=1250 SUBMISSION_PORT=2599 SESSION_SECRET=test-secret \
  node --import tsx src/server/node.ts
```

Recurrence + token feed smoke:

```bash
B=http://127.0.0.1:3403
# weekly series, four occurrences (Europe/Bucharest wall clock)
curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Weekly sync","startsAt":"2026-12-10T09:00:00.000Z","endsAt":"2026-12-10T09:30:00.000Z","timezone":"Europe/Bucharest","rrule":"FREQ=WEEKLY;COUNT=4"}'
# list: 4 occurrences, distinct UIDs, recurring:true
curl -s "$B/api/calendar/events?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z"
# feed: one master VEVENT with RRULE:FREQ=WEEKLY;COUNT=4 (4 instances)
curl -s "$B/api/calendar/feed.ics" | grep -E '^RRULE|RECURRENCE-ID|BEGIN:VEVENT'
# token + unauthenticated feed
TOKEN=$(curl -s "$B/api/calendar/feed-token" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
curl -s -o /tmp/feed.ics -w '%{http_code}\n' "$B/api/calendar/feed.ics?token=$TOKEN"   # 200, RRULE master
curl -s -o /dev/null -w '%{http_code}\n' "$B/api/calendar/feed.ics?token=wrong"         # 401
# booking availability honours occurrences (09:00 UTC weekly blocks 11:00 local)
curl -s "$B/api/book/adrian?date=2026-12-17"
# booking timezone: slots and the created event are in the requested zone
curl -s "$B/api/book/adrian?date=2026-12-23&tz=Europe/London"
curl -s -X POST "$B/api/book/adrian" -H 'content-type: application/json' \
  -d '{"name":"Ana Pop","email":"ana@acme.studio","startsAt":"2026-12-23T09:00:00.000Z","timezone":"Europe/London"}'
```

Exceptions, all-day and owner booking settings:

```bash
# weekly COUNT=4 with one EXDATE -> 3 list items; feed has 1 master VEVENT + EXDATE
ID=$(curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Weekly sync","startsAt":"2026-12-10T09:00:00.000Z","endsAt":"2026-12-10T09:30:00.000Z","timezone":"Europe/Bucharest","rrule":"FREQ=WEEKLY;COUNT=4","exdates":["2026-12-17"]}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s "$B/api/calendar/events?from=2026-12-01T00:00:00Z&to=2027-01-10T00:00:00Z" | grep -c '"recurring":true'   # 3
curl -s "$B/api/calendar/feed.ics?from=2026-12-01T00:00:00Z&to=2027-01-10T00:00:00Z" | grep -E '^RRULE|^EXDATE'  # RRULE + one EXDATE
# RDATE adds one instance -> 4
curl -s -X PATCH "$B/api/calendar/events/$ID" -H 'content-type: application/json' -d '{"rdates":["2026-12-15"]}'
# malformed exceptions are rejected
curl -s -o /dev/null -w '%{http_code}\n' -X PATCH "$B/api/calendar/events/$ID" \
  -H 'content-type: application/json' -d '{"exdates":["not-a-date"]}'                                          # 400
# all-day event: stored date-only, ICS uses DATE values
curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Team offsite","allDay":true,"startsAt":"2026-12-20T00:00:00.000Z","endsAt":"2026-12-21T00:00:00.000Z","timezone":"Europe/Bucharest"}'
curl -s "$B/api/calendar/feed.ics?from=2026-12-19T00:00:00Z&to=2026-12-22T00:00:00Z" | grep -E 'DTSTART;VALUE=DATE|DTEND;VALUE=DATE'
# owner booking settings + slot-grid shift + slug change
curl -s "$B/api/calendar/settings"
curl -s -X PATCH "$B/api/calendar/settings" -H 'content-type: application/json' \
  -d '{"bookingTimezone":"America/New_York","bookingSlug":"ana"}'
curl -s "$B/api/book/ana?date=2026-12-28" | grep -o '"startsAt":"[^"]*","label":"09:00"'   # 2026-12-28T14:00:00.000Z
curl -s -o /dev/null -w '%{http_code}\n' "$B/api/book/adrian?date=2026-12-28"                 # 404 old slug
curl -s -o /dev/null -w '%{http_code}\n' -X PATCH "$B/api/calendar/settings" \
  -H 'content-type: application/json' -d '{"bookingTimezone":"Mars/Olympus"}'                 # 400
```

Content templates, email note, silent delete and availability:

```bash
B=http://127.0.0.1:3403
# template CRUD
TPL=$(curl -s -X POST "$B/api/calendar/templates" -H 'content-type: application/json' \
  -d '{"name":"Intro call","title":"Intro call","description":"Quick intro.","location":"Google Meet","emailNote":"Bring your domain list.","durationMinutes":45}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s "$B/api/calendar/templates"
curl -s -X PATCH "$B/api/calendar/templates/$TPL" -H 'content-type: application/json' -d '{"durationMinutes":null}'
curl -s -X DELETE "$B/api/calendar/templates/$TPL"
# event with email note -> REQUEST body contains "Note: …" but ICS DESCRIPTION is only the description
AUTH='content-type: application/json'
curl -s -X POST "$B/api/calendar/events" -H "$AUTH" -d '{"title":"Noted call","description":"Agenda","emailNote":"Please prepare.","startsAt":"2026-12-25T09:00:00.000Z","endsAt":"2026-12-25T09:30:00.000Z","attendees":["ana@acme.studio"]}'
# silent delete (no CANCEL email, plain {ok:true})
curl -s -X DELETE "$B/api/calendar/events/$ID?notify=0"
# 45-min availability Mon–Fri 10:00–13:00; then book only a generated slot
curl -s -X PATCH "$B/api/calendar/settings" -H 'content-type: application/json' \
  -d '{"bookingDurationMinutes":45,"bookingDayStart":"10:00","bookingDayEnd":"13:00","bookingWeekdays":[0,1,2,3,4]}'
curl -s "$B/api/book/adrian?date=2026-12-28"    # slots 10:00, 10:45, 11:30, 12:15
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$B/api/book/adrian" -H 'content-type: application/json' \
  -d '{"name":"Ana","email":"ana@acme.studio","startsAt":"2026-12-28T08:30:00.000Z"}'   # 10:30 local -> 400 invalid_slot
```

The `/calendar` form builds `FREQ/WEEKLY+BYDAY/INTERVAL/COUNT/UNTIL` itself, so
the same flow can be exercised through the UI; `allDay` and the exception lists
are also PATCHable from the API.

Occurrence overrides (RECURRENCE-ID):

```bash
# weekly COUNT=4 series; occurrences 2026-12-10/17/24/31 at 09:00Z
ID=$(curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Weekly sync","startsAt":"2026-12-10T09:00:00.000Z","endsAt":"2026-12-10T09:30:00.000Z","timezone":"Europe/Bucharest","rrule":"FREQ=WEEKLY;COUNT=4"}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
# occurrence 2 (Dec 17): +1h and retitle -> 201, override row
curl -s -X PUT "$B/api/calendar/events/$ID/occurrences/2026-12-17T09:00:00.000Z" \
  -H 'content-type: application/json' \
  -d '{"title":"Weekly sync (moved)","startsAt":"2026-12-17T10:00:00.000Z","endsAt":"2026-12-17T10:30:00.000Z"}'
# occurrence 3 (Dec 24): cancel -> 201, cancelled:true
curl -s -X PUT "$B/api/calendar/events/$ID/occurrences/2026-12-24T09:00:00.000Z" \
  -H 'content-type: application/json' -d '{"cancelled":true}'
# list: 3 items, the moved one has startsAt 10:00Z + modified:true, no Dec 24
curl -s "$B/api/calendar/events?from=2026-12-01T00:00:00Z&to=2027-01-10T00:00:00Z"
# feed: RRULE master + EXDATE:20261224T090000Z + detached RECURRENCE-ID VEVENT
curl -s "$B/api/calendar/feed.ics?from=2026-12-01T00:00:00Z&to=2027-01-10T00:00:00Z"
# booking slots follow the override: Dec 17 11:00 local is free, 12:00 local is blocked
curl -s "$B/api/book/adrian?date=2026-12-17"
# occurrence not in the series -> 400 invalid_occurrence; non-recurring -> 400
curl -s -o /dev/null -w '%{http_code}\n' -X PUT "$B/api/calendar/events/$ID/occurrences/2026-12-16T09:00:00.000Z" \
  -H 'content-type: application/json' -d '{"title":"nope"}'
# DELETE removes the override, restoring the generated occurrence (404 if none)
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE "$B/api/calendar/events/$ID/occurrences/2026-12-17T09:00:00.000Z"
```

Attendees + invitation email. The two automated scripts start their own disposable
server on free ports with `SEND_PROVIDER=local` (real sessions, no
`AUTH_DISABLED`), parse the Sent raw MIME with postal-mime, and clean up their
data directory. `calendar-invites-smoke.mjs` also pre-creates an old-schema
`events` + `calendar_settings` tables before boot to exercise the additive
migrations (`attendees`/`sequence`/`email_note`, the booking content/availability
columns, and the new `event_templates` table), and drives a dead-SMTP provider
to prove the write survives a failed send. Besides the invitation flows it
covers: event content-template CRUD + validation + role/account scoping;
`emailNote` in REQUEST/CANCEL bodies (and not in the ICS DESCRIPTION); silent
delete (`?notify=0`, JSON `{notifyAttendees:false}`, invalid `notify`); cancel
one occurrence vs delete the whole series (occurrences, overrides, CANCEL);
booking content/availability defaults, validation, custom 45-min
Mon/Wed/Fri 10:00–13:00, off-grid/closed-day rejection, conflict window,
per-weekday hours and reset-to-defaults. `calendar-ui-smoke.mjs` needs a built
client (`pnpm build`) and drives the real UI through: the create/edit/delete
flows (dialog + notify checkbox), templates (create/apply/save from editor/edit/
two-step delete/silent delete), recurring cancel vs delete series, Month · Week ·
Day switching/navigation/slot-click-create/event-edit, the booking page content
edits, the visual availability picker (clear, drag-paint, preset, drag-erase,
45-min chip, preview, save, reload persistence), the public `/booking` page
(custom content, 45-min slots, booking, closed day) and 390×844 mobile sanity;
it writes the screenshots listed above.

```bash
cd app
node scripts/calendar-invites-smoke.mjs   # API: templates, email_note, delete/cancel, booking availability
node scripts/calendar-ui-smoke.mjs        # headless Chrome: views, dialogs, picker, /booking, screenshots
```

Manual cURL against the disposable server above (with `ADMIN_EMAIL=adrian@tuci.dev`
and `SEND_PROVIDER=local`; `AUTH_DISABLED=1` also resolves the default account for
the organizer/From):

```bash
B=http://127.0.0.1:3403
# create with invitees -> 201 {… attendees, sequence:0, invites:{sent:1,failed:0}}
ID=$(curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Intro call","location":"Zoom","startsAt":"2026-12-25T09:00:00.000Z","endsAt":"2026-12-25T09:30:00.000Z","timezone":"Europe/Bucharest","attendees":["adrian@tuci.dev","ana@acme.studio"]}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
# Sent copy: subject "Invitation: Intro call", attachment invite.ics (text/calendar, METHOD:REQUEST)
curl -s "$B/api/mail/list?folder=sent"
# update time/title -> REQUEST with SEQUENCE 1
curl -s -X PATCH "$B/api/calendar/events/$ID" -H 'content-type: application/json' \
  -d '{"title":"Intro call (moved)","startsAt":"2026-12-25T10:00:00.000Z","endsAt":"2026-12-25T10:30:00.000Z"}'
# remove ana, add bogdan -> REQUEST (SEQUENCE 2) to adrian+bogdan + CANCEL to ana only
curl -s -X PATCH "$B/api/calendar/events/$ID" -H 'content-type: application/json' \
  -d '{"attendees":["adrian@tuci.dev","bogdan@example.com"]}'
# invalid / too many invitees -> 400 invalid_attendees (nothing stored, no mail)
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Bad","startsAt":"2026-12-25T09:00:00.000Z","endsAt":"2026-12-25T09:30:00.000Z","attendees":["not-an-email"]}'
# delete -> CANCEL to current invitees (SEQUENCE last+1)
curl -s -X DELETE "$B/api/calendar/events/$ID"
# plain event: no email, no invites field, sequence stays 0
curl -s -X POST "$B/api/calendar/events" -H 'content-type: application/json' \
  -d '{"title":"Plain","startsAt":"2026-12-25T09:00:00.000Z","endsAt":"2026-12-25T09:30:00.000Z"}'
```

To prove the token works **without any session**, run a real-auth instance
(`AUTH_DISABLED` unset, fresh DB): `POST /api/setup`, create an event with the
session cookie, `GET /api/calendar/feed-token`, then `GET
/api/calendar/feed.ics?token=…` with no cookie (`200`, occurrences) and a wrong
token (`401`). With `AUTH_DISABLED=1` every request resolves as owner, so that
run cannot distinguish token auth from the dev session.

Screenshots (built client, Chrome headless at 1440x900):

```bash
pnpm exec vite build
PORT=3403 AUTH_DISABLED=1 MAIL_DB_PATH=./data/test-rec.db \
  SMTP_IN_PORT=2740 IMAP_PORT=1250 SUBMISSION_PORT=2599 \
  node --import tsx src/server/node.ts
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
  --window-size=1440,900 --virtual-time-budget=10000 \
  --screenshot=/tmp/calendar.png http://127.0.0.1:3403/calendar
```

Clean up: kill the disposable servers and delete `data/test-rec*.db*` when done.

## Gaps

- **RRULE subset only**: no `YEARLY`/`HOURLY`/`SECONDLY`, `BYMONTH`,
  `BYMONTHDAY`, `BYSETPOS`, `WKST`. EXDATE/RDATE and RECURRENCE-ID overrides are
  whole-occurrence edits: you cannot change one *attendee* of an instance, and
  unknown RRULE parts are rejected with `400 invalid_rrule` rather than silently
  ignored (malformed EXDATE/RDATE lists are `400 invalid_exdates`/
  `invalid_rdates`).
- **Whole-series edits do not migrate overrides**: `PATCH /api/calendar/events/:id`
  changing the series start or RRULE leaves stored overrides keyed to the old
  generated starts. They become inactive (expansion ignores them, and the ICS
  feed skips stale `RECURRENCE-ID`s instead of inventing instances), so the
  "move this occurrence" edits silently stop applying after a whole-series move.
  There is no UI/API to migrate or list orphaned overrides, and no "edit this and
  following" scope for series edits.
- **Overrides are not a full detached-copy model**: only
  title/description/start/end/all-day/timezone/cancelled are overrideable; the
  location, exception lists (`exdates`/`rdates`) and the master's RRULE cannot be
  changed per occurrence. The `/calendar` occurrence editor exposes title,
  times and description for one occurrence (plus cancel/reset); location and
  invitation note stay master-level, so a content template applied to a
  recurring occurrence fills title/description/duration only.
- **Cancellations are exported as EXDATE, not METHOD:CANCEL**: the feed is one
  `METHOD:PUBLISH` calendar, so a cancelled instance is a line in the master's
  `EXDATE` rather than a separate iTIP cancel message (both are allowed by the
  task; EXDATE has the widest client support). Invitation mail for a deleted
  event/removed attendee does send `METHOD:CANCEL` (see above). Overrides are also exported for
  the whole series whenever the series appears in the feed window, not filtered
  to the window (needed so a client never renders a master-generated instance in
  place of an edited one).
- **Feed horizon**: the feed includes a series when it has an occurrence in the
  window (now−365d … now+730d by default, `from`/`to` can widen it up to 10
  years); the exported `RRULE` master lets clients expand the series past the
  window, but a series with no occurrence inside the window is omitted until the
  window rolls forward. A detached override whose generated start falls outside
  the window is still exported with its series.
- **Token revocation**: a feed token is one per account and derived from
  `SESSION_SECRET`; there is no per-device token list, so rotating the secret
  revokes all subscriptions at once.
- **Booking availability is one schedule per account**: `calendar_settings`
  stores one `booking_timezone`, one slot duration and one per-weekday range
  list per account, which the slot grid and created events default to; `?tz=`
  still overrides the zone per link (and reinterprets the ranges in that zone).
  Each open day is a single continuous range (a gap painted between two cells is
  part of the span), there is no slot buffer, minimum-notice window, booking
  horizon or holiday/date-specific exception list, and no per-staff/round-robin
  availability. A day whose painted span is shorter than the slot duration
  yields no slots (the picker blocks saving that combination, the API itself
  accepts it). The ICS feed's
  `X-WR-TIMEZONE` remains the app default (`Europe/Bucharest`) even when the
  booking timezone differs; timed VEVENTs are UTC instants, so clients render
  correctly regardless.
- **Invitations are iTIP email only**: the subscribed feed and booking `.ics`
  stay `METHOD:PUBLISH` without `ORGANIZER`/`ATTENDEE`, and booking still emails
  the guest nothing. There is no iTIP `REPLY`/RSVP handling (`PARTSTAT` is always
  `NEEDS-ACTION`; no accept/decline or counter-proposal), no per-recipient
  delivery/bounce tracking (`invites` counts emails accepted by the send
  pipeline), and no retry queue/outbox for a failed send.
- **Series occurrences are not invited individually**: a series invitation
  carries the master VEVENT with `RRULE`/`EXDATE`/`RDATE`, but per-occurrence
  RECURRENCE-ID overrides and cancelled occurrences are not included in the
  invite (the feed exports them; the invite does not). Editing/cancelling one
  occurrence never emails invitees. Attendees are master-level: the occurrence
  editor shows a series' invitees read-only and edits them only for single
  events; series attendees are changed through `PATCH /api/calendar/events/:id`.
  There are no per-occurrence attendees.
- **One To list, no display names**: all invitees of one delivery share a single
  `To` header (invitees see each other; there is no Bcc/individual-copy option)
  and `CN` is the email address; the organizer `CN` is the account display name.
- **Best-effort can lose a revision**: the write commits first and `sequence` is
  bumped before the send, so a provider outage leaves the event saved and the
  failed email un-retried; `invites.failed` (and the UI warning notice) is the
  only signal. Removed attendees get a CANCEL only (no REQUEST); remaining and
  newly added invitees get the REQUEST. Production delivery requires the acting
  account's `From` address to be on a Resend-verified domain.
- **Agent API writes do not invite**: `/api/agent/calendar/**`
  (`server/agent/calendar.ts` + `server/agent/routes.ts`, outside this change's
  write scope) still calls the store directly. It does not accept `attendees`,
  does not accept `emailNote` (it reads/returns it through the shared store/DTO
  but never sets it), does not bump `sequence`, and sends no REQUEST/CANCEL
  when an agent creates, edits or deletes an event — so an agent edit of an
  attended event leaves invitees un-notified, and an agent delete leaves their
  calendars stale (its DTOs do include `attendees`/`sequence`/`emailNote`).
  Wiring `invites.ts` into those routes and accepting
  `attendees`/`emailNote` in `parseEventCreate`/`parseEventPatch` is a
  follow-up.
- **Single tenant**: public bookings are written to the install's default
  account; there is no per-staff/round-robin booking.
- **Partial edit UI**: the client can edit/create single events and
  retitle/retime/describe/cancel one occurrence of a series (the occurrence
  editor, with a `✎` modified marker, reset action and a **Cancel this
  occurrence** vs **Delete entire series** choice), and delete single events or
  whole series from the confirmation dialog. It still cannot edit the whole
  series from the UI (change the master's title/time/location/note/RRULE without
  deleting/recreating), or add/remove EXDATE/RDATE exceptions (API-only), and
  per-occurrence location/note are not editable. The create form covers the full
  recurrence editor (frequency, interval, weekly `BYDAY`, `COUNT`/`UNTIL`) and
  the all-day toggle.
- **Booking hardening**: no rate limiting/CAPTCHA on the public POST, and the
  slot is only reserved once the insert succeeds (two concurrent requests are
  serialized by SQLite's single writer, but there is no explicit transaction
  around check-then-insert).
- **Week/Day views are read/click-create views**: events are positioned by
  start/end but cannot be dragged/resized; there is no current-time indicator
  and no "click a day number to jump" in the month grid (day view is reached
  from the switcher or a week day header). The hour axis uses each event's own
  timezone wall clock (the same rule the month uses to pick the day), so events
  authored in different zones can appear at the same row even though their UTC
  instants differ; there is no multi-day timed-event spanning bar in the
  all-day row (multi-day timed events continue per day in the timed columns).
- **Silent delete / occurrence cancel do not notify**: unticking "Notify
  attendees" (or cancelling a single occurrence) intentionally leaves invitees'
  calendars stale — there is no CANCEL for a per-occurrence cancellation and no
  undo for a delete. Delete is permanent (no trash/restore).
- **Invitation note is email-only**: `email_note` is plain text appended to the
  REQUEST/CANCEL email body (`Note: …`); it is not in the ICS `DESCRIPTION`, so
  calendar clients never show it. Templates are copy-only (no live link, no
  `{{variable}}` substitution — a title like `Intro call with {{name}}` stays
  literal), and there is no per-account default template.
- `BOOKING_SLUG` seeds the slug for installs that never saved settings; once the
  owner saves the **Booking page** card (or PATCHes `/api/calendar/settings`) the
  stored `booking_slug` wins. The public page can still be pointed at another
  slug with `?slug=…`.
