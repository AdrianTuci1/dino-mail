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

## Calendar — `/calendar`

PURPOSE: see and edit availability. Calendars will live in the local store (no
`CalendarEvent`), not app records.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Month | overview of the month | `Calendar` (`mode="single"`, `numberOfMonths`), `Card` |
| Week | time-grid of one week | `Calendar` + TODO(api): no time-grid component; compose with `Stack`/`Divider` |
| Day | agenda for one day | `Item`, `Text`, `Button` |
| Event | create/edit an event | `TextInput`, `TextArea` TODO(api), `Switch` TODO(api), `Button`, `Dialog` |

## Booking — `/book`

PURPOSE: let an outsider pick a slot without an account. The public page reads
availability through the app; the confirmation creates a calendar event in the store.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Public page | pick a date and slot | `Card`, `Button` (date strip), `Stack`, `Heading`, `Text` |
| Availability | show open slots for the chosen day | `Item` or `Button` list, `Badge` (timezone), `EmptyState` |
| Confirmation | collect name/email and confirm | `Card`, `TextInput`, `Button`, `Heading`, `Text` |

## Admin — `/admin`

PURPOSE: operate the installation. Visible only to `owner`/`admin`
(`docs/roles.md`); the API enforces the same check, the nav item is gated too.

| Screen | Purpose | Astryx components |
| --- | --- | --- |
| Domains | list/add mail domains, show DNS status | `Table`, `Badge`, `Button`, `Dialog` |
| Mailboxes | list mailboxes and quota, create one | `Table`, `Button`, `Dialog`, `TextInput` |
| Accounts | list accounts, invite, disable | `Table`, `Avatar`, `Badge`, `Button` |
| Roles | assign app roles | `Table`, `TabList`/`Tab`, `Badge`, `Button` |
| Audit | read the admin action log | `Table`, `TextInput` (filter), `EmptyState` |

The admin root is deliberately compact: header + **Quicklinks** (Cloudflare DNS,
Resend domains, Resend API keys) + action buttons + the Mailboxes table/drawer.
Secondary surfaces open in **centered overlay modals** (`.overlay.centered` +
`.modal-card`): **Sending** (wide ~1040px, provider form + DNS records + Resend
domains), **App passwords**, **Aliases**, **New mailbox**, **Add domain** (on
Domains, also auto-opened by `/admin/domains?add=1`) and the **Reset/Invite result**
(`email sent` badge, clickable one-time link, Copy link, Open link, Dismiss).
Modals close on Esc, backdrop click and the ✕ button; the compose dialog and
calendar editors keep their bottom-right overlay style. See the screenshots
[`admin.png`](screens/admin.png), [`admin-sending.png`](screens/admin-sending.png),
[`domains.png`](screens/domains.png), [`accounts.png`](screens/accounts.png) and
[`accounts-reset.png`](screens/accounts-reset.png).

`app/scripts/admin-ui-smoke.mjs` (headless Chrome, disposable server with a real
SMTP relay sink and a second Cloudflare-less instance) drives all of the above,
including self/other password resets, inbox switching and the fallback
quicklinks, and regenerates those five screenshots after `pnpm build`.
