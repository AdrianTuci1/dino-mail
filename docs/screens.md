# Screens

Four surfaces, one app shell. Component names below were checked against the
Astryx source in this package version; anything not verified is marked TODO.

## Mail — `/mail`

PURPOSE: read, write and organise mail. State comes from the local mail store; the
app caches nothing.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Inbox | scan unread mail and pick one | `Item` (avatar/sender/subject/time rows), `StatusDot` (unread), `Avatar`, `Text`, `Stack` |
| Reader | read one message, act on it | `Heading`, `Text`, `Avatar`, `Button`, `Badge` (labels), `Divider` |
| Compose | write a message | `TextInput` (to/subject), `TextArea` TODO(api): verify props, `Button` |
| Search | find mail by sender/subject/date | `TextInput` (search field), `Item`, `EmptyState` |
| Labels | group messages into labels | `Badge`, `Item`, `TabList`/`Tab` |
| Drafts | resume unfinished messages | `Item`, `Button`, `EmptyState` |
| Sent | audit what was sent | `Item`, `Table` (when sorted/filtered) |

Theme: the mail surface follows the acting account's theme (Light / Dark / Sand /
Ocean / Midnight) and optional background image; see
[`appearance.md`](appearance.md), [`dark-mail.png`](screens/dark-mail.png),
[`theme-sand.png`](screens/theme-sand.png) and
[`background.png`](screens/background.png).

Layout and list: **Settings → Mail** stores a per-mailbox layout — **Gmail
style** (default: single full-width, Gmail-like list; a conversation opens
full-width with a Back button) or **Split** (list + reading pane) — via
`GET/PUT /api/settings/mail`. Rows support multi-select (checkboxes, Shift-click
ranges, select-all/indeterminate, bulk Mark read/unread, Star/Unstar, Move,
Delete, Clear/Esc), folders paginate with "Showing X of Y messages" + **Load
more**, and phones/tablets get an off-canvas sidebar drawer plus a content-area
reader with Back and a full-screen composer. See [`mail-ui.md`](mail-ui.md);
screenshots [`mail-gmail.png`](screens/mail-gmail.png),
[`mail-load-more.png`](screens/mail-load-more.png),
[`mail-multiselect.png`](screens/mail-multiselect.png),
[`mobile-mail-list.png`](screens/mobile-mail-list.png),
[`mobile-mail-reader.png`](screens/mobile-mail-reader.png),
[`mobile-drawer.png`](screens/mobile-drawer.png),
[`mobile-compose.png`](screens/mobile-compose.png).

## Calendar — `/calendar`

PURPOSE: see and edit availability. Calendars will live in the local store (no
`CalendarEvent`), not app records.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Month | overview of the month | `Calendar` (`mode="single"`, `numberOfMonths`), `Card` |
| Week | Mon–Sun time grid with all-day row; click a slot to create | custom grid (`calendar-extra.css`) |
| Day | single-day hour grid + all-day row | custom grid (`calendar-extra.css`) |
| Event editor | create/edit/cancel/delete, Content template, invitation note | `TextInput`, `TextArea`, `Switch`, `Button`, modal |
| Content templates | reusable title/description/location/duration/invite note | side panel + editor |
| Booking availability | visual week grid (click/drag paint), presets, duration | centered overlay (`Modal`) |

The month/week/day grids, event chips, Upcoming rail and overlays are
theme-token surfaces; see [`calendar.png`](screens/calendar.png),
[`calendar-week.png`](screens/calendar-week.png),
[`calendar-day.png`](screens/calendar-day.png),
[`calendar-availability.png`](screens/calendar-availability.png),
[`calendar-templates.png`](screens/calendar-templates.png),
[`calendar-delete-confirm.png`](screens/calendar-delete-confirm.png),
[`calendar-mobile.png`](screens/calendar-mobile.png) and
[`dark-calendar.png`](screens/dark-calendar.png).

## Booking — `/book`

PURPOSE: let an outsider pick a slot without an account. The public page reads
availability through the app; the confirmation creates a calendar event in the store.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Public page | pick a date and slot; editable title/description/location from owner settings | `Card`, `Button` (date strip), `Stack`, `Heading`, `Text` |
| Availability | show open slots for the chosen day (owner availability: duration/hours/weekdays) | `Item` or `Button` list, `Badge` (timezone), `EmptyState` |
| Confirmation | collect name/email and confirm | `Card`, `TextInput`, `Button`, `Heading`, `Text` |

See [`booking.png`](screens/booking.png) and
[`booking-custom.png`](screens/booking-custom.png).

## Settings — `/settings`

PURPOSE: per-account preferences, split into ten focused views instead of one
long scroll: **Profile** · **Mail** · **Appearance** · **Signature** ·
**Password** · **Two-factor** · **App passwords** · **Agent tokens** ·
**Advanced** · **Backup** (owner-only). Each view
is deep-linkable as `/settings?view=<id>` (default `/settings` = Profile;
unknown → Profile); the view chips are pinned under the header and become a
horizontally scrollable row on phones. Back/Forward, reload and direct links
all work; the left app sidebar, Settings header + Refresh and the `Settings ›
<view>` breadcrumb stay. Full reference: [`settings.md`](settings.md).

| View (`?view=`) | Purpose |
| --- | --- |
| Profile (`profile`, default) | account email/role/mailbox summary (read-only), "Jump to" cards (Mail layout, Appearance, Sender identity, **Change password** highlighted, Two-factor authentication, and Backup for the owner) + More links |
| Mail (`mail`) | per-mailbox mail layout: **Gmail style — single column** (default; full-width list, a message opens full-width with Back) vs **Split — list + reading pane**; Save → `GET/PUT /api/settings/mail` |
| Appearance (`appearance`) | theme cards (Light, Dark, Sand, Ocean, Midnight), optional per-account background image (PNG/JPEG/WebP ≤ 2 MiB), background opacity slider, Save; live preview is scoped to the view (leaving reverts unsaved drafts); saved per mailbox and following the topbar account switch — see [`appearance.md`](appearance.md) |
| Signature (`signature`) | Sender identity & signature: From display name, signature/footer text, profile image (topbar avatar + HTML signature logo) |
| Password (`password`) | **Change password** (self-service; signs out other sessions) + **Session** sign out |
| Two-factor (`two-factor`) | TOTP enrolment: status, QR code + manual setup key, 10 single-use recovery codes (copy/download), confirm code, enable/disable, regenerate recovery codes |
| App passwords (`app-passwords`) | Apple Mail / IMAP + SMTP credentials: create, one-time secret, list, revoke |
| Agent tokens (`agent-tokens`) | Agent access: bearer tokens for MCP servers / HTTP agents with scopes, create/revoke + audit rows |
| Advanced (`advanced`) | read-only Delivery & booking summary (provider, from, booking slug/timezone) + Manage shortcuts to Admin/Domains/Accounts (owner/admin only), Calendar, Booking |
| Backup (`backup`, **owner only**; aliases `backups`, `export`, `restore`, `archives`) | encrypted host daily backups: schedule/retention, latest archive + age/size, archive table with streaming **Download** links, **Create backup now** (host trigger; polls pending → running → done/error), encryption key path + escrow warning, portable NDJSON export, restore hint. Hidden from admin/member/viewer; a deep link shows an owner-only notice. Unavailable state on Workers / missing mounts, still offering the NDJSON export. |

Screenshots: [`settings.png`](screens/settings.png) (Profile),
[`settings-mail.png`](screens/settings-mail.png) (Mail layout),
[`settings-appearance.png`](screens/settings-appearance.png) and
[`appearance.png`](screens/appearance.png) (Appearance),
[`settings-password.png`](screens/settings-password.png) (Password),
[`settings-two-factor.png`](screens/settings-two-factor.png) (Two-factor setup
panel with QR + recovery codes),
[`settings-backup.png`](screens/settings-backup.png) (Backup: schedule/latest,
escrow key path, completed on-demand run, archive table + Download),
[`settings-identity.png`](screens/settings-identity.png) (Signature + topbar
avatar), [`settings-mobile.png`](screens/settings-mobile.png) (Profile at
390×844). Dark/extra themes are shown on Mail/Calendar/Admin
([`dark-mail.png`](screens/dark-mail.png),
[`dark-calendar.png`](screens/dark-calendar.png),
[`dark-admin.png`](screens/dark-admin.png),
[`theme-sand.png`](screens/theme-sand.png),
[`background.png`](screens/background.png)).

The login second step (password accepted, code/recovery-code field) is
[`login-two-factor.png`](screens/login-two-factor.png), captured by
`app/scripts/security-2fa-ui-smoke.mjs`; see
[`security.md`](security.md#two-factor-authentication-totp--recovery-codes).

## Admin — `/admin`

PURPOSE: operate the installation. Visible only to `owner`/`admin`
(`docs/roles.md`); the API enforces the same check, the nav item is gated too.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Domains | list/add mail domains; row opens separate detail view (`/admin/domains?domain=<id>`) with records, apply/verify, setup and delete | `Table`, `Badge`, `Button`, `Dialog` |
| Mailboxes | list mailboxes; row opens separate detail view (`/admin?mailbox=<id>`) with stats, sign-in, settings, access grants and delete | `Table`, `Button`, `Dialog`, `TextInput` |
| Accounts | list accounts, invite, disable | `Table`, `Avatar`, `Badge`, `Button` |
| Roles | assign app roles | `Table`, `TabList`/`Tab`, `Badge`, `Button` |
| Audit | read the admin action log | `Table`, `TextInput` (filter), `EmptyState` |

Mailbox / account profile images: `AccountAvatar` (`app/src/client/AccountAvatar.tsx`,
`GET /api/mail/sender-avatar?email=…&internal=1`) renders the acting mailbox's
uploaded identity image in the Mailboxes list rows and detail header, the
Accounts rows, the topbar mailbox-switcher trigger, each popover row and the
account-menu header; mailboxes without an uploaded image keep initials (the
`internal=1` form never falls back to Gravatar/domain favicons, so internal
accounts stay distinct).

The admin root is deliberately compact: header with subtitle + **Quicklinks**
(Cloudflare DNS, Resend domains, Resend API keys) + action buttons + the
Mailboxes list. Mailboxes and Domains have **no side drawer**: clicking a row
opens a separate detail view with Back, deep-linkable by query string
(`/admin?mailbox=<id>`, `/admin/domains?domain=<id>`), with reload and browser
Back/Forward support. Secondary surfaces open in **centered overlay modals**
(`.overlay.centered` +
`.modal-card`): **Sending** (wide ~1040px, provider form + DNS records + Resend
domains), **App passwords**, **Aliases**, **New mailbox**, **Add domain** (on
Domains, also auto-opened by `/admin/domains?add=1`) and the **Reset/Invite result**
(`email sent` badge, clickable one-time link, Copy link, Open link, Dismiss).
Modals close on Esc, backdrop click and the ✕ button; the compose dialog and
calendar editors keep their bottom-right overlay style. See the screenshots
[`admin.png`](screens/admin.png), [`admin-mailbox-detail.png`](screens/admin-mailbox-detail.png),
[`admin-sending.png`](screens/admin-sending.png),
[`domains.png`](screens/domains.png), [`domain-detail.png`](screens/domain-detail.png),
[`accounts.png`](screens/accounts.png), [`accounts-reset.png`](screens/accounts-reset.png)
and [`admin-mobile.png`](screens/admin-mobile.png).

`app/scripts/admin-ui-smoke.mjs` (headless Chrome, disposable server with a real
SMTP relay sink and a second Cloudflare-less instance) drives all of the above,
including self/other password resets, inbox switching and the fallback
quicklinks, and regenerates those five screenshots after `pnpm build`.

The Admin screen, its centered modals (`.overlay.centered` + `.modal-card`),
forms, tables and inputs use the same theme tokens and are readable in Dark,
Sand, Ocean and Midnight; the required UI smoke covers a centered modal and
Admin → Forms in Dark. See [`dark-admin.png`](screens/dark-admin.png).

`app/scripts/appearance-ui-smoke.mjs` (headless Chrome, disposable server, two
accounts with real logins) drives Settings → Appearance
(`/settings?view=appearance`), Dark/Sand themes, the
background upload/opacity/remove flow and account switching, audits computed
contrast/surfaces across Mail, Calendar, Booking, Admin (+ modal), Forms and
Settings, and regenerates [`appearance.png`](screens/appearance.png),
[`dark-mail.png`](screens/dark-mail.png),
[`dark-calendar.png`](screens/dark-calendar.png),
[`dark-admin.png`](screens/dark-admin.png),
[`theme-sand.png`](screens/theme-sand.png) and
[`background.png`](screens/background.png).

`app/scripts/settings-views-smoke.mjs` (headless Chrome, disposable server, real
auth) covers the split Settings views end-to-end: default Profile-only render,
tab clicks updating `?view=`, deep links/reload/Back/Forward/keyboard arrows,
Mail layout Choose/Save/reload via the real `/api/settings/mail` endpoint,
Appearance preview revert on leaving the view, real password change (old fails,
new works), app-password and agent-token create/reload/revoke, Advanced
shortcuts, dark-theme contrast on every view, mobile 390px overflow + scrollable
chips + stacked cards, and Sign out from Password → Session. It writes
[`settings.png`](screens/settings.png), `settings-mail.png`,
`settings-appearance.png`, `settings-identity.png`, `settings-password.png` and
`settings-mobile.png`; see [`settings.md`](settings.md).

`app/scripts/security-2fa-ui-smoke.mjs` (headless Chrome, disposable server)
covers the 2FA UI end-to-end: password-only login unchanged, Settings
Two-factor setup (QR/manual key/recovery codes, wrong-password and wrong-code
errors, enable), disable with password + TOTP, member login step-up (autofocus,
Enter submit, wrong code with attempts left, valid TOTP, recovery code, Back,
challenge not persisted), Admin → Accounts 2FA badge + Reset 2FA + notice +
session revocation + post-reset password-only login, with zero CSP violations
or page errors; it writes `settings-two-factor.png` and `login-two-factor.png`.

`app/scripts/backup-ui-smoke.mjs` (headless Chrome, disposable server) covers
Settings → Backup end-to-end: the owner's 10th tab + Profile Backup card, the
Backup view's schedule/latest/archives/key path + escrow/export/restore hint,
**Create backup now** against a host-trigger simulator (`request.json` →
running → new archive + `status.json` done, polling pending → running → done,
success notice, button re-enable, no reload), in-view Refresh, reload, the
`backups`/`export`/`restore` aliases, the unavailable-mount empty state (export
kept, no run button), 768×900 + 390×844 overflow, and a member with no Backup
tab and an owner-only notice on deep link; it writes
[`settings-backup.png`](screens/settings-backup.png). The matching API smoke
(`app/scripts/backup-view-smoke.mjs`) covers archive listing rules, exact
download bytes/headers, traversal 404s, 401/403, the atomic request protocol,
429/409, warnings, unavailable mounts and the Workers-runtime branch; see
[`storage.md`](storage.md#settings--backup-encrypted-host-archives-owner-ui).
