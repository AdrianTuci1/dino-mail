# Settings — focused views and deep links

Settings used to be one long scrolling page (Profile, Appearance, Sender
identity, Change password, App passwords, Agent access, Delivery & booking,
Manage, Session). It is now split into **ten focused views** with their own
deep links, so changing a password (or the mail layout, theme, signature, …)
is one click away instead of a scroll hunt. The tenth view, **Backup**, is
owner-only: it shows the host's encrypted daily backups, makes them
downloadable and can request an on-demand backup (see [Backup](#backup)).

- Screen: `app/src/client/screens/Settings.tsx`
- Styles: `app/src/client/settings-extra.css` (imported from `Settings.tsx`;
  the shared `styles.css` was not modified)
- URL: `/settings?view=<id>` (default `/settings` = **Profile**)
- Tests: `app/scripts/settings-views-smoke.mjs` (headless Chrome, disposable
  server, real auth), `app/scripts/security-2fa-ui-smoke.mjs` (the Two-factor
  view + login step-up + Admin Reset 2FA), `app/scripts/backup-ui-smoke.mjs`
  and `app/scripts/backup-view-smoke.mjs` (the Backup view + API), plus the updated
  `appearance-ui-smoke.mjs` and `branding-ui-smoke.mjs` (only their Settings
  URLs changed — see [Tests](#tests))
- Screenshots: `docs/screens/settings.png`, `settings-mail.png`,
  `settings-appearance.png`, `settings-password.png`,
  `settings-two-factor.png`, `settings-identity.png`, `settings-backup.png`,
  `settings-mobile.png`
  (see [Screenshots](#screenshots)); the login second step is
  `docs/screens/login-two-factor.png` (captured by `security-2fa-ui-smoke.mjs`)

## Views and URL mapping

The left app sidebar (Settings → Account settings), the topbar and the page
header (**Settings** + role badge + **Refresh**) stay exactly as before; the
view chips sit in a pinned strip under the header, followed by a
`Settings › <View>` breadcrumb and the focused view.

| `?view=` | Tab label | Default URL | What lives there |
| --- | --- | --- | --- |
| `profile` | Profile | `/settings` (and `/settings?view=profile`) | Account summary (email, name, role, mailbox type, messages, created, read-only note), **Jump to** cards (Mail layout, Appearance, Sender identity, **Change password** highlighted, Two-factor authentication, and Backup for the owner) and **More** links (App passwords, Agent tokens, Advanced) |
| `mail` | Mail | `/settings?view=mail` | Mail layout: **Gmail style — single column** (recommended default: full-width list, message opens full-width with Back) vs **Split — list + reading pane** (classic two columns); Save, saved line + badge, per-mailbox note, inline notice |
| `appearance` | Appearance | `/settings?view=appearance` | Theme cards (Light, Dark, Sand, Ocean, Midnight), background image upload/preview/remove, background opacity, Save — see [`appearance.md`](appearance.md) |
| `signature` | Signature | `/settings?view=signature` | Sender identity & signature: display name, signature/footer text, profile image (topbar avatar + HTML signature logo), env defaults, Save |
| `password` | Password | `/settings?view=password` | **Change password** (current / new / confirm; the current password is required for every role; client + server validation, errors, success notice) and **Session** (Sign out) |
| `two-factor` | Two-factor | `/settings?view=two-factor` | **Two-factor authentication**: status, QR/setup-key enrolment, 10 single-use recovery codes (copy/download), confirm code, disable (password + code), regenerate recovery codes — see [Two-factor authentication](#two-factor-authentication) |
| `app-passwords` | App passwords | `/settings?view=app-passwords` | Apple Mail / IMAP + SMTP credentials: create, one-time secret, list, revoke |
| `agent-tokens` | Agent tokens | `/settings?view=agent-tokens` | Agent access: bearer tokens for MCP servers / HTTP agents, scopes, one-time token, list, revoke, audit rows |
| `advanced` | Advanced | `/settings?view=advanced` | Read-only **Delivery & booking** summary (sending provider, from address, provider detail, booking slug, booking timezone) and **Manage** shortcuts (Domains, Mailboxes, Accounts — owner/admin only; Calendar, Booking page for everyone), plus a link to Password for sign-out |
| `backup` | Backup (owner only) | `/settings?view=backup` | Encrypted host daily backups: schedule/retention, latest archive + relative age/size, archive table with streaming downloads, **Create backup now** (on-demand host trigger), escrow key path + warning, portable NDJSON export, restore hint — see [Backup](#backup) |

Every existing section and action is still reachable; only its location
changed. **Change password** is its own view (`?view=password`), highlighted on
the Profile view, and **Session → Sign out** lives in that same view. The
former "Delivery & booking" + "Manage" sections are grouped under **Advanced**.
**Backup** is hidden from the nav for `admin`/`member`/`viewer` (the server
enforces `backup.manage` with 403; a deep link shows an in-app notice instead of
the controls).

### Aliases, legacy links and canonicalisation

`?view=` is case-insensitive and accepts a few friendly aliases; unknown
values fall back to Profile and the URL is rewritten in place
(`history.replaceState`), so no bogus value stays in the address bar:

| Input | Opens |
| --- | --- |
| `?view=identity`, `?view=sender-identity`, `?view=sender` | Signature |
| `?view=apps`, `?view=app-password` | App passwords |
| `?view=agents`, `?view=agent`, `?view=agent-access`, `?view=tokens` | Agent tokens |
| `?view=security`, `?view=change-password` | Password |
| `?view=2fa`, `?view=totp`, `?view=mfa`, `?view=twofactor`, `?view=two-factor-authentication` | Two-factor |
| `?view=admin`, `?view=delivery`, `?view=shortcuts` | Advanced |
| `?view=backups`, `?view=export`, `?view=restore`, `?view=archives` | Backup (owner only) |
| `?view=account` | Profile |
| `?view=bogus` (anything unknown) | Profile, URL canonicalised to `?view=profile` |

The old `#section` bookmarks keep working: `/settings#appearance`,
`#sender-identity`, `#password`, `#change-password`, `#two-factor`, `#2fa`,
`#app-passwords`, `#agent-access`, `#agent-tokens`, `#advanced`, `#backup`,
`#backups`, `#export`, `#restore` and `#profile` open the matching view and are
canonicalised to `/settings?view=<id>`.

A plain `/settings` load keeps the clean URL (no `?view=` is forced on first
paint); clicking the Profile tab canonicalises it to `?view=profile`.

### Navigation behaviour

- **Real links**: each chip is an `<a href="/settings?view=<id>">` (so
  middle-click / "open in new tab" works). A plain left click calls
  `history.pushState` and switches the React view without a page load;
  modified clicks are left to the browser.
- **Back / Forward**: a `popstate` (and `hashchange`) listener re-reads the URL
  and switches the view, so browser history works as expected.
- **Reload / deep links**: the active view is derived from the URL on mount;
  reloading `/settings?view=password` stays on Password.
- **Scroll**: switching views scrolls the settings pane back to the top. Each
  view is a `.settings-view` with `scroll-margin-top` equal to the pinned chip
  strip height so anchor/`scrollIntoView` targets stay clear of it.
- **Keyboard / ARIA**: the strip is a `role="tablist"` (`aria-label="Settings
  views"`), each chip is `role="tab"` with `aria-selected`, `aria-controls` and
  roving `tabindex`; the panel is `role="tabpanel"` labelled by the active tab.
  Arrow keys (←/→/↑/↓), Home and End move selection and focus across the tabs
  the current role can see (Backup is skipped for non-owners); Enter/Space on a
  focused chip follows its link.
- **Owner-only views**: a view marked `ownerOnly` (only Backup today) is
  filtered out of the nav and the Profile Jump-to cards for
  `admin`/`member`/`viewer`; a deep link still sets `data-settings-view="backup"`
  but renders an owner-only notice (`[data-backup-owner-only]`) with no Backup
  controls and no API call. The server returns 403 on the backup API regardless.
- **Pinned on scroll**: the chip strip is `position: sticky` inside the
  settings scroll container (below the app topbar) and stays visible while a
  view scrolls. In background-image mode it uses the same translucent
  surface + blur tokens as the topbar.
- **Mobile**: the strip becomes a single horizontally scrollable row of chips
  (hidden scrollbar, touch scrolling, `overscroll-behavior-x: contain`); it
  never wraps into a tall block or widens the page. At ≤ 820px data tables
  stack into cards and the password form / mail-layout cards / Profile cards
  become one column.
- **Themes**: all new surfaces use the existing tokens (`--surface`, `--muted`,
  `--line`, `--ink*`, `--accent`, `--on-accent`, `--hover`, `--chip-accent-*`,
  `--info`, `--link`, `--err-*`), so Light, Dark, Sand, Ocean, Midnight and an
  optional workspace background all stay readable. The smoke audits contrast
  and dark surfaces on every view in Dark.

## What each view keeps from the old page

| Old section | New view | Notes |
| --- | --- | --- |
| Profile | Profile | Same rows/avatar/note; adds the Jump-to cards + More links |
| Appearance | Appearance | Same cards, background upload/preview/Remove/opacity/Save and notices; **live preview is now scoped to the view** (see below) |
| Sender identity & signature | Signature | Same fields/limits/profile image/env defaults/Save; `#sender-identity` and all `mm-identity-*` ids preserved |
| Change password | Password | Same `POST /api/admin/accounts/:id/password` self-service flow, validation and notices; inputs gained `mm-password-*` ids; current password required for owner/admin too |
| Two-factor authentication | Two-factor | New view: status, QR/manual setup key/otpauth link, 10 recovery codes, enable/disable/regenerate (see below) |
| Session / Sign out | Password (Session) | Sign out is under Change password in the same view |
| App passwords | App passwords | Same create/one-time secret/list/revoke; ids `mm-app-label`, `mm-app-create`, `mm-app-revoke` added for tests |
| Agent access | Agent tokens | Same scopes/one-time token/list/revoke/audit rows; ids `mm-agent-label`, `mm-agent-create`, `mm-agent-revoke` added |
| Delivery & booking + Manage | Advanced | Same read-only summary and shortcuts; admin-only shortcuts are filtered by the app role (`owner`/`admin`, matching the shell's `/admin` gate) and non-admins see the "Admin shortcuts need owner/admin." note |

### Appearance preview is scoped to the Appearance view

Before the split, leaving Settings (unmounting the screen) restored the saved
appearance. Now leaving the **Appearance view** for another Settings view does
the same thing:

- Selecting a theme or moving the background opacity slider still previews
  immediately through the shell (`onAppearancePreview`), without saving.
- Navigating to another view (or unmounting Settings) clears the preview
  (`onAppearancePreview(null)`), resets the theme/opacity/background drafts to
  the saved values and drops Appearance-only notices. Returning to Appearance
  starts from the saved state, so nothing unsaved leaks into other views.
- **Save appearance** persists through `PUT /api/settings/appearance` exactly
  as before (see [`appearance.md`](appearance.md)); nothing is persisted until
  Save.

### Change password

Same endpoint (`POST /api/admin/accounts/:id/password` with
`{oldPassword, newPassword}`), now in its own view with a short explanation
and a hint about the admin reset link for forgotten passwords. The form
validates client-side (current required, ≥ 8 characters, new ≠ current,
confirmation must match) and maps server errors (`invalid_credentials`,
`weak_password`, `old_password_required`) back onto the fields. A successful
change signs out every *other* browser session while this browser stays signed
in, and **revokes all app passwords and all agent tokens for the account**
(a password set, reset-link redemption or invite-link redemption does the same,
including a change made through the admin reset link). The current password is
required for every role, `owner` and `admin` included; a missing one answers
`400 old_password_required` and a wrong one `401 invalid_credentials`. The
forced "change password" step after an admin-set temporary password sends that
temporary password as the current password.

## Two-factor authentication

The **Two-factor** view (`/settings?view=two-factor`, nav label `Two-factor`)
lets any signed-in account enrol, inspect, disable or regenerate recovery codes
for TOTP two-factor authentication. The full security model (TOTP parameters,
replay protection, challenge/rate-limit rules, Reset 2FA, limitations) lives in
[`security.md`](security.md#two-factor-authentication-totp--recovery-codes);
this section is the UI/API contract.

### API contract

| Method | Path | Auth | Body | Response |
| --- | --- | --- | --- | --- |
| `GET` | `/api/auth/2fa/status` | Session | — | `{enabled, pending, recoveryCodesRemaining, confirmedAt}` |
| `POST` | `/api/auth/2fa/setup` | Session + current password | `{password}` | `{secret, otpauthUri, recoveryCodes}` (pending, not armed) |
| `POST` | `/api/auth/2fa/enable` | Session | `{code}` (TOTP) | `{ok: true}` |
| `POST` | `/api/auth/2fa/disable` | Session + password + code | `{password, code}` (TOTP or unused recovery code) | `{ok: true}`; other sessions revoked, this browser gets a fresh session |
| `POST` | `/api/auth/2fa/recovery-codes` | Session + password + code | `{password, code}` (TOTP or unused recovery code) | `{ok: true, recoveryCodes}` |
| `POST` | `/api/auth/2fa/verify` | Challenge (login only) | `{challenge, code}` | Login payload + session cookie |
| `POST` | `/api/admin/accounts/:id/2fa/reset` | `admin.access` (Admin → Accounts) | `{}` | `{ok: true, id, email, hadTwoFactor, wasEnabled, sessionsRevoked}` |

`otpauthUri` is `otpauth://totp/DinoMail:<email>?secret=<base32>&issuer=DinoMail&algorithm=SHA1&digits=6&period=30`.
Errors are mapped onto inline fields/notices: `invalid_password` → current
password field, `invalid_code` → code field, `invalid_request` → missing field,
`already_enabled` / `not_enabled` / `setup_required` → warning notice + status
refresh, everything else → error notice with the server `message`.

### Settings UI behaviour

- **Status line** (`[data-two-factor-status]`): `disabled`, `setup not finished`
  (pending) or `enabled`, plus recovery codes left and the enabled timestamp
  when on. A failed status load shows an inline retry hint and leaves the view
  usable.
- **Disabled / pending:** a **Current password** field and **Set up 2FA**
  (`#mm-2fa-setup`, `[data-two-factor-setup]`). The password is required for
  every role (`owner`/`admin` included) and a wrong one shows an inline field
  error. A pending enrolment that was never confirmed shows a hint; starting
  again replaces the pending secret and codes.
- **Setup panel** (after setup succeeds, nothing is armed yet):
  1. **Scan the QR code** — the browser renders the otpauth URI locally with the
     `qrcode` package into a `data:image/png` image (`[data-two-factor-qr]`,
     CSP `img-src data:`). A manual setup key (`[data-two-factor-secret]`, with
     Copy) and the `otpauth://` link (`[data-two-factor-uri]`) stay available if
     the canvas/QR cannot be drawn; the QR failure fallback is shown in place.
  2. **Save your recovery codes** — ten `XXXXX-XXXXX` codes
     (`[data-two-factor-codes]`, `.settings-recovery-code`) with **Copy codes**
     and **Download .txt** (`dinomail-recovery-codes.txt`). The server stores
     only salted hashes; the codes are never shown again after enabling.
  3. **Confirm with a code** — the 6-digit TOTP field (`#mm-2fa-enable-code`)
     and **Enable 2FA** (`#mm-2fa-enable`), plus **Cancel setup**. A wrong code
     shows an inline error and keeps the enrolment pending; the valid code
     flips the status to enabled, removes the secret/QR/codes from the DOM and
     shows an ok notice.
- **Enabled:** **Current password** + **Authenticator code or recovery code**
  (`#mm-2fa-password` / `#mm-2fa-code`) with two actions: **Disable 2FA**
  (`#mm-2fa-disable`, form submit) and **Generate new recovery codes**
  (`#mm-2fa-regenerate`). Wrong password/code errors land on the matching
  field. A successful disable refreshes the status, keeps this browser signed
  in with a fresh session and shows an ok notice; a regeneration replaces the
  on-screen codes (`data-two-factor-codes-kind="regenerated"`) and warns that
  the old set no longer works.
- Leaving the Two-factor view clears the password/code fields, the pending
  setup, the QR and any plaintext recovery codes from component state.
- Inline hints point at **Admin → Accounts → Reset 2FA** for a lost device and
  at App passwords for IMAP/SMTP credentials, which are not covered by TOTP.
- The Profile view's **Jump to** cards include **Two-factor authentication**
  (`[data-settings-link="two-factor"]`).

### Login and Admin UI

- **Login** (`Login.tsx`): when `POST /api/auth/login` answers
  `{twoFactorRequired: true, challenge}`, the form switches to a second step
  (`data-login-step="two-factor"`, title “Autentificare în doi pași”) with one
  autofocused field (`#mm-login-code`) labelled “Cod de autentificare sau cod
  de recuperare” that accepts a 6-digit TOTP code or a recovery code. Enter
  submits; a **Back** button (`[data-action="login-back"]`) returns to the
  password form. Wrong codes show the localized error plus `Încercări rămase:
  N`; expired/retired challenges and the shared rate limit return to the
  password step with the corresponding message. The challenge is kept only in
  React state (no web storage). A `mustChangePassword` payload after the second
  step continues to the existing forced-change screen. Password-only login is
  visually and behaviourally unchanged when 2FA is off. Reset/invite link
  redemption with 2FA enabled continues to the same code step instead of
  entering the app.
- **Admin → Accounts** (`AccountsAdmin.tsx`): rows carry
  `data-two-factor="true|false"` and an inline **2FA** badge
  (`[data-two-factor-badge]`) when enrolled; eligible rows (enrolled, not
  yourself) show **Reset 2FA** (`[data-action="reset-2fa"]`). The owner row is
  hidden/disabled for a non-owner admin (`owner_protected` on the server) and
  self-reset is not offered (disable via Settings). Success shows the in-app ok
  notice and reloads the list, clearing the badge; `/api/accounts` includes
  `twoFactorEnabled` for this. Reset removes 2FA + challenges and revokes the
  target's sessions while keeping the password and app passwords.

## Backup

The **Backup** view (`/settings?view=backup`, nav label `Backup`, owner-only)
makes the host's encrypted daily backups visible, downloadable and triggerable
on demand. It is the UI over the host backup scripts and archives described in
[`storage.md`](storage.md#settings--backup-encrypted-host-archives-owner-ui);
the full env/API/protocol reference lives there. This section is the
UI contract.

### Visibility and permissions

- The nav chip and the Profile **Jump to** card (`[data-settings-link="backup"]`)
  are rendered only when `me.role === 'owner'`. `admin`, `member` and `viewer`
  see neither.
- A non-owner deep link (`/settings?view=backup`) renders the panel with an
  in-app owner-only notice (`[data-backup-owner-only]`, `data-backup-forbidden`):
  no run button, archives, export link, key path or status request. It never
  crashes and the crumb still reads `Settings › Backup`.
- The API is the boundary: every backup route uses
  `requireRole('backup.manage')` → owner only; an owner session is required
  (401 anonymous, 403 admin/member/viewer).

### API contract (implemented in `app/src/server/storage/backup-view-routes.ts`)

| Method | Path | Auth | Response |
| --- | --- | --- | --- |
| `GET` | `/api/admin/backup/status` | owner (`backup.manage`) | `{available, runtime, dir, keyPath, schedule, keep, triggerAvailable, latest, archives, count, totalBytes, request, warnings}`; `Cache-Control: private, no-store` |
| `POST` | `/api/admin/backup/run` | owner (`backup.manage`), JSON body `{}` | `202 {queued:true, id, message}`; `429` + `Retry-After` (one per account per 30 s); `409 backup_already_pending` when a request already waits; `503 backup_trigger_unavailable` when the control dir is unavailable |
| `GET` | `/api/admin/backup/archives/:name` | owner (`backup.manage`) | Archive bytes: `application/octet-stream`, `Content-Disposition: attachment; filename="<name>"`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Content-Length`, streamed; `404 not_found` for invalid/junk/missing/non-regular names; `503 backup_unavailable` when `BACKUP_DIR` is unavailable |
| `GET` | `/api/admin/backup` | owner (`backup.manage`) | Existing portable NDJSON export (unchanged; Node **and** Workers) |
| `POST` | `/api/admin/restore` | owner (`backup.manage`) | Existing restore/import endpoint (unchanged) |

Only archives matching `^(morrow|dino-mail)-backup-\d{8}T\d{6}Z\.tar\.gz\.enc$`
are listed/downloadable; `createdAt` is the UTC stamp in the name, sizes are
exact, newest first, at most 20 rows returned with `count`/`totalBytes` for all,
and `latest` mirrors the newest row.

`request` follows the host trigger protocol: `pending` while `request.json`
waits, `running`/`done`/`error` when `status.json` matches, otherwise the last
`status.json` run or `idle`. Host `file` values (currently the full archive
path) are normalised to the bare archive name. Warnings include
`No automatic backups found yet.`, `Latest backup is older than 26 hours.`,
unavailable-mount explanations and the Workers notice. On Cloudflare Workers
`GET status` returns `{available:false, runtime:'workers', dir:null,
triggerAvailable:false, archives:[], request:{state:'idle'}, warnings:[…]}`
without touching `node:fs`; download and run answer 503.

### Settings UI behaviour

Root section: `#backup[data-backup-view]`, with
`data-backup-available`, `data-backup-runtime` and
`data-backup-trigger-available` reflecting the last status.

1. **Automatic encrypted backups** (`[data-backup-auto]`): schedule +
   retention (`daily at 03:17 server time · keep 14 archives`), latest backup
   (name · relative age · size), archive count/total, backup directory, and the
   encryption key **path** with an **escrow** warning
   (`[data-backup-escrow]`): the key is not in the archive, copy it offline and
   keep archives offsite. Only the path is displayed; the app never reads or
   returns key contents. `warnings` from the API render as
   `[data-backup-warning]` rows.
   - When `available=false` (Workers or a missing/unreadable `BACKUP_DIR`) an
     explanatory empty state appears (`[data-backup-empty="unavailable"]`) and
     the NDJSON export card stays available.
   - When `triggerAvailable=true`: **Create backup now** (`#mm-backup-run`,
     `[data-backup-run]`). Clicking it sends `POST /api/admin/backup/run` (202),
     shows the ok notice “Backup requested — it starts within a minute.”, sets
     the request to `pending`, disables the button and polls
     `GET /api/admin/backup/status` every ~3 s for up to ~75 s, stopping when
     the host reports `done`/`error` or a new archive appears. Success/error
     notices (`[data-backup-notice]`) name the archive or the host error; the
     list refreshes in place; polling stops on leaving the view or unmounting,
     and resumes on return/Refresh if a request is still in flight. While a
     request is `pending`/`running` the button stays disabled
     (“Backup in progress…”).
   - When `triggerAvailable=false` the button is replaced by an
     `on-demand unavailable` badge (`[data-backup-trigger-unavailable]`) plus a
     note explaining the missing trigger control directory.
   - A **Refresh** button (`[data-backup-refresh]`) reloads the status; the
     header Refresh also reloads it while the view is open.
   - Request state renders in `[data-backup-request]` with
     `data-backup-request-state="pending|running|done|error"`: queued message,
     “host is running…”, last completed archive + timestamp, or the host error.
2. **Archives** (`[data-backup-archives-card]`): `[data-backup-archive="<name>"]`
   rows newest first — archive name, created date/time + relative age, size,
   and a **Download** anchor (`[data-backup-download="<name>"]`, `<a download>`
   to `/api/admin/backup/archives/<url-encoded name>`; the browser downloads
   through the session cookie). Empty state (`[data-backup-empty="archives"]`)
   when there are none or the directory is unavailable. When `count > 20`, a
   note says the newest 20 of N are shown.
3. **Portable export (NDJSON)** (`[data-backup-export-card]`): explanation +
   **Download NDJSON export** anchor (`[data-backup-export]`, `href`
   `/api/admin/backup`) and a note that restore/import is done with
   `POST /api/admin/restore` or `node scripts/restore.mjs`. Works on Node and
   Workers; the full-install export is owner-only.
4. **How restore works** (`[data-backup-restore-hint]`): no destructive restore
   button in the UI. Decrypt an encrypted archive on the host with the escrowed
   key and run `scripts/restore.mjs`, or post an NDJSON export to
   `/api/admin/restore?mode=merge|replace&dryRun=1`; details link to
   `docs/storage.md` on GitHub.

Attributes for tests: `data-backup-view`, `data-backup-run`,
`data-backup-refresh`, `data-backup-archive`, `data-backup-empty`,
`data-backup-request`, `data-backup-notice`, `data-backup-warning`,
`data-backup-export`, `data-backup-escrow`, `data-backup-owner-only`.

`app/scripts/backup-ui-smoke.mjs` covers the owner/member UI end-to-end with a
host-trigger simulator (`request.json` → `running` → archive + `done`), and
`app/scripts/backup-view-smoke.mjs` covers the API (including the Workers
runtime branch). `app/scripts/settings-views-smoke.mjs` includes the Backup
view in its 10-tab owner checks, dark contrast audit and tablet overflow loop,
and verifies the member gets 9 tabs (no Backup).

## Mail layout preference

The Mail view controls how the Mail screen presents messages. The preference
is **per mailbox** (acting account, like themes and sender identity), so
switching accounts in the topbar switches the layout with it.

### API contract

| Method | Path | Auth / acting account | Body | Response |
| --- | --- | --- | --- | --- |
| `GET` | `/api/settings/mail` | Session + `mailboxes.read`; acting account | — | `{layout: 'gmail' \| 'split', defaults: {layout: 'gmail'}, updatedAt}` |
| `PUT` | `/api/settings/mail` | Session + `mailboxes.read`, own account / owner/admin / effective write; acting account | `{layout: 'gmail' \| 'split'}` | Same shape; `updatedAt` is epoch ms after a save, `null` before the first save |

- `gmail` is the default for accounts with no saved row: one full-width
  list; opening a message shows it full-width with a **Back** button.
- `split` is the classic list + reading pane on wide screens; phones/tablets
  still open a message full-width.
- Invalid JSON/body/layout → `400 {error, message}`; a read-only grant (or a
  non-owner switching to another account) → `403 {error, message}`.
- Server implementation: `app/src/server/mail/prefs.ts` and
  `app/src/server/mail/routes.ts` (`account_mail_prefs` table, lazy schema).

### Settings UI behaviour

- Two radio cards (`role="radiogroup"`, `aria-label="Mail layout"`) with a tiny
  layout swatch: **Gmail style — single column** (tag `recommended · default`)
  and **Split — list + reading pane** (tag `classic`). `#mm-mail-layout-gmail`,
  `#mm-mail-layout-split`, `[data-mail-layout]`.
- The saved state is shown twice: a `saved` badge on the card matching the
  server value (`data-mail-layout-saved="true"`) and a
  **Saved for this mailbox: …** line (`[data-mail-layout-current]`, includes
  `· updated <date>` after a save or `· default` before one).
- Selecting a card only changes the draft. **Save layout**
  (`#mm-mail-layout-save` / `[data-mail-layout-save]`) sends `PUT` and then:
  - shows an inline ok notice (`Mail layout saved: … for <email> …`,
    `[data-mail-layout-notice]`), updates the saved line/badges;
  - emits `window` event **`dino-mail:mail-prefs-changed`** with
    `detail: {layout}` so a mounted Mail screen applies the layout immediately
    (the Mail screen also refetches `GET /api/settings/mail` on mount, account
    switch and focus, so navigating to Mail after Save works without the
    event);
  - on failure shows the server `message` with an error badge and leaves the
    saved layout and badges untouched (the draft selection stays where you put
    it; reload discards it).
- If `GET /api/settings/mail` fails (e.g. an older server without the
  endpoint), the view falls back to Gmail style with a muted hint
  (`[data-mail-layout-fallback]`) and only surfaces an error when **Save** is
  pressed — Settings never breaks because of a missing endpoint.
- The Gmail/Split rendering itself lives in `Mail.tsx` (owned by the Mail
  layout work) — Settings only stores and reports the preference.

## Responsive layout

- **1440px / 768px**: header + pinned chip strip + breadcrumb + readable
  column (`max-width: 980px`). All ten owner chips fit at 1440; the strip scrolls
  horizontally when narrower. Tables stay tables above 820px.
- **≤ 820px**: app-password and agent-token rows stack into cards (column
  headers hidden, label + action on the first row, metadata lines with
  `Protocol · …` / `Created · …` / `Last used · …` labels); the password form
  becomes one column; Mail layout cards and Profile Jump-to cards stack; the
  Backup archive rows stack into 2-column cards (archive name + Download on
  top, Created/Size lines underneath) and Backup cards lose their side padding;
  long tokens/archive names wrap (`overflow-wrap: anywhere`).
- **768×900**: covered by the smoke's overflow report on every view, chip
  strip scrolling, one-column password form, stacked mail-layout cards and
  card-style table rows.
- **390×844**: no horizontal page/settings-pane scroll on any view; the chip
  strip is the only horizontal scroller (10 owner chips wider than the viewport,
  `overflow-x: auto`, scrolled to reveal Advanced/Backup). Covered by the
  smoke's overflow report (page, body and `.admin` scroll widths + per-element
  bounding-box offenders, ignoring the intentional chip scroller); the Backup
  view is separately checked at 768×900 and 390×844 by `backup-ui-smoke.mjs`.

## Tests

Run from `app/` after `pnpm build`:

```bash
node scripts/settings-views-smoke.mjs
node scripts/backup-view-smoke.mjs     # Backup API (Node server + Workers branch)
node scripts/backup-ui-smoke.mjs       # Settings → Backup UI (owner + member)
node scripts/appearance-ui-smoke.mjs   # updated: ?view=appearance + Signature view
node scripts/branding-ui-smoke.mjs     # updated: ?view=signature
```

`settings-views-smoke.mjs` starts a disposable server (free ports + its own
SQLite DB, real auth via `/api/setup` + `/api/auth/login`) and drives headless
Chrome through:

1. default `/settings` = Profile only (no Appearance/Signature/Password/
   Two-factor/App password/Agent token/Mail/Advanced/Backup nodes in the DOM),
   10 tabs with ARIA wiring and `?view=` hrefs, Profile content + Jump-to cards
   (including the owner-only Backup card);
2. tab clicks update `?view=`, breadcrumb and active panel, scroll resets to
   top, ArrowRight/ArrowLeft move selection + focus, Back/Forward across
   profile → appearance → password;
3. deep links: `/settings?view=password` + reload, `/settings?view=two-factor`
   (disabled status + setup form only), unknown view → profile canonicalised,
   `?view=identity` alias → signature, `?view=2fa` alias → two-factor, legacy
   `#appearance` → appearance + canonical URL;
4. Mail view against the real `GET/PUT /api/settings/mail`: default gmail,
   Split draft not saved until Save, Save persists + ok notice + saved
   badge/line + `dino-mail:mail-prefs-changed` event, reload restores Split,
   switch back to Gmail + persist, simulated failing Save shows the inline
   error and leaves the server preference untouched, reload discards the
   failed draft, and header **Refresh** re-reads server state in place (Split
   then Gmail) without a page reload;
5. Appearance: 5 cards + Light/35%, preview Dark + 60% then leaving the view
   reverts to saved Light and discards drafts, returning starts clean, Save
   Light persists (`updatedAt` set) — then §11 saves Dark for the audit;
6. Signature view content + screenshot;
7. Password view: empty/short/mismatch client errors, wrong current password
   server error on the Current field, real change (old login 401, new login
   200, this browser stays signed in, navigation still works);
8. App passwords: create → one-time secret → row → dismiss → reload persists
   → revoke → server list empty;
9. Agent tokens: create (mm_ token, scopes) → row → reload persists → revoke →
   row stays with `revoked` + API `active:false`;
10. Advanced: delivery/booking summary + owner's five Manage shortcuts, link to
    Password, no Sign out in Advanced;
11. Dark theme on every view: contrast audit (primary ≥ 7, secondary ≥ 4.5,
    muted ≥ 4) and sampled surfaces stay dark — now including Backup
    (card heading, archive names, metadata, escrow, export button); then
    restores Light;
12. Tablet 768×900: no horizontal overflow on any of the 10 views, chip strip
    scrolls horizontally, password form/cards/tables are one column/cards;
13. Mobile 390×844: no overflow on Profile/Mail/Password/App passwords/Agent
    tokens/Appearance, chip strip scrollable + Advanced reachable, one-column
    cards/forms, stacked table rows, sticky chip strip while scrolling,
    `settings-mobile.png`;
14. Sign out from Password → Session returns to the login screen; reload stays
    logged out;
15. a non-admin member signs in through the login form, gets the 9 non-backup
    views (no Backup tab), and Advanced shows only Calendar + Booking page with
    the "Admin shortcuts need owner/admin." note (admin shortcuts hidden); the
    member can open Password;
16. no uncaught page exceptions.

`backup-view-smoke.mjs` (server, disposable) covers the Backup API: archive
listing rules (regular files only, junk/dirs/symlinks ignored, newest first,
name-derived UTC createdAt + age, exact sizes, count/total), env-driven display
fields, the key path without key contents (canary), exact download bytes and
headers, traversal/junk/missing 404s, 401/403, NDJSON export unchanged,
`request.json` atomic write + 202, 429 + `Retry-After`, 409 for a second owner,
pending → running → done / error with a new archive and normalised full-path
`file`, missing trigger/backup dirs, warnings, and a Workers-runtime child call
answering `available:false` / 503 without touching the filesystem.

`backup-ui-smoke.mjs` (headless Chrome, disposable server) covers the owner-only
Backup view end-to-end: 10 tabs + Profile Backup card → deep link, schedule /
latest / archives / key path + escrow / export / restore hint, archive rows and
download hrefs, **Create backup now** against a host-trigger simulator
(`request.json` → running → new archive + done, polling pending → running →
done, success notice, button re-enable, no reload), in-view Refresh picking up
an archive added/removed on disk, the unavailable-mount empty state (warning +
export kept, no run button) and recovery after remount, reload,
`backups`/`export`/`restore` aliases, 768×900 + 390×844 overflow, and a member
with no Backup tab and an owner-only notice on deep link (+ 403 API); zero CSP
violations/page errors; it writes `settings-backup.png`.

`appearance-ui-smoke.mjs` was adapted minimally for the split:

- it opens `/settings?view=appearance` (and `go()` now preserves `?query`), so
  the Appearance section is still the active view;
- the screenshot geometry check now expects the section just below the pinned
  chips (the focused view is shorter than the old long page);
- dark Settings checks sample Appearance + the new tab chips, then visit
  `/settings?view=signature` for `#sender-identity` contrast before returning
  to Appearance;
- the logout flow opens `/settings?view=password` before clicking **Sign out**
  (Session now lives in the Password view).

`branding-ui-smoke.mjs` only changed its Settings URL to
`/settings?view=signature`; all identity selectors, IDs and the
`settings-identity.png` screenshot are unchanged.

`security-2fa-ui-smoke.mjs` is the end-to-end 2FA UI test (disposable server +
headless Chrome, built client): password-only login, the full Settings
Two-factor setup flow (QR data URL, manual secret, 10 codes, wrong-password and
wrong-code errors, enable), disable with password + TOTP, member login step-up
(autofocus, Enter submit, wrong code + attempts left, valid TOTP, recovery code,
Back, no challenge in web storage, challenge not a session), Admin → Accounts
2FA badge + Reset 2FA + notice + target-session revocation + post-reset
password-only login, with zero CSP violations/page errors. The API side
(challenges, attempts, replay, rate limits, owner protection, reset/invite not
bypassing 2FA, worker build) is covered by `security-2fa-smoke.mjs`. It also
writes the `login-two-factor.png` screenshot into `docs/screens/`.

## Screenshots

| File | View |
| --- | --- |
| [`screens/settings.png`](screens/settings.png) | Profile (light): header, pinned view chips, breadcrumb, account rows, Jump-to cards with **Change password** highlighted |
| [`screens/settings-mail.png`](screens/settings-mail.png) | Mail layout (light): Gmail single column vs Split cards, saved line/badges, Save |
| [`screens/settings-appearance.png`](screens/settings-appearance.png) | Appearance (light): 5 theme cards, background controls, opacity, Save |
| [`screens/settings-identity.png`](screens/settings-identity.png) | Signature (light, regenerated by `branding-ui-smoke.mjs`): identity form + topbar avatar |
| [`screens/settings-password.png`](screens/settings-password.png) | Password (light): Change password + Session/Sign out |
| [`screens/settings-two-factor.png`](screens/settings-two-factor.png) | Two-factor (light): setup panel with QR code, manual key, recovery codes and confirm-code form |
| [`screens/settings-backup.png`](screens/settings-backup.png) | Backup (light, owner): schedule/latest/archives, escrow key path warning, Create backup now with completed request, archive table with Download |
| [`screens/settings-mobile.png`](screens/settings-mobile.png) | Profile at 390×844: horizontally scrollable chips, stacked Jump-to cards |
| [`screens/login-two-factor.png`](screens/login-two-factor.png) | Login second step (code / recovery-code field, Back) |
| [`screens/appearance.png`](screens/appearance.png) | Appearance view (light, regenerated by `appearance-ui-smoke.mjs`; same view as `settings-appearance.png`) |

Dark/extra themes are shown on Mail/Calendar/Admin in
[`dark-mail.png`](screens/dark-mail.png),
[`dark-calendar.png`](screens/dark-calendar.png),
[`dark-admin.png`](screens/dark-admin.png),
[`theme-sand.png`](screens/theme-sand.png) and
[`background.png`](screens/background.png).

## Files and ownership

| File | Role |
| --- | --- |
| `app/src/client/screens/Settings.tsx` | All views (including Two-factor: status, QR setup, recovery codes, enable/disable/regenerate), URL sync, navigation, Mail/Password/App-password/Agent-token handlers, Appearance preview scoping |
| `app/src/client/settings-extra.css` | Settings-only styles: pinned chip strip, Jump-to cards, mail layout cards/swatches, 2FA setup/QR/recovery-code panels, responsive tables/forms, breadcrumb |
| `app/src/client/settings-api.ts` | Settings API helpers, including `/api/auth/2fa/*` and `/api/admin/accounts/:id/2fa/reset` |
| `app/src/server/storage/backup-view-routes.ts` | Owner-only Backup API: `GET /api/admin/backup/status`, `GET /api/admin/backup/archives/:name`, `POST /api/admin/backup/run`; host archive listing + request/status protocol; Workers branch |
| `app/src/server/env.ts`, `app/src/server/app.ts`, `app/src/server/worker/fs.ts` | `BACKUP_*` AppEnv bindings, route mount, Workers `node:fs` shim exports used by the Backup module |
| `app/src/client/Login.tsx`, `app/src/client/auth-api.ts` | Two-step login (challenge in component state, single code/recovery input, Back, attempts/rate-limit errors); link redemption with 2FA |
| `app/src/client/screens/AccountsAdmin.tsx` | 2FA badge + Reset 2FA action (owner protection/self rules mirrored) |
| `app/src/server/auth/two-factor.ts`, `two-factor-routes.ts`, `routes.ts`, `account-routes.ts`, `schema.ts` | TOTP/recovery/challenge store + routes; login step-up; reset/invite never bypassing 2FA; boot migration |
| `app/src/server/mail/prefs.ts`, `app/src/server/mail/routes.ts` | `GET/PUT /api/settings/mail` (Mail layout work) |
| `app/src/client/screens/Mail.tsx` | Gmail/Split rendering + `dino-mail:mail-prefs-changed` listener (Mail layout work) |
| `app/scripts/settings-views-smoke.mjs` | Headless UI smoke + screenshots |
| `app/scripts/backup-view-smoke.mjs`, `app/scripts/backup-ui-smoke.mjs` | Backup API and Backup UI smokes (see [Backup](#backup)) |
| `app/scripts/security-2fa-smoke.mjs`, `security-2fa-ui-smoke.mjs` | 2FA API and UI smokes (see [`security.md`](security.md)) |
| `app/scripts/appearance-ui-smoke.mjs`, `app/scripts/branding-ui-smoke.mjs` | Minimally adapted Settings URLs |
| `docs/settings.md` | This document |
| `docs/screens.md` | Screens index (Settings section updated) |

## Known limitations / notes

- Name/email are still admin-managed; there is no self-service profile-edit
  endpoint, so Profile stays read-only.
- Mail layout rendering is owned by `Mail.tsx`; if the server lacks
  `/api/settings/mail`, the Settings Mail view degrades to the Gmail default
  and saves report the server error inline.
- Admin shortcuts in Advanced are now filtered strictly by the app role
  (`owner`/`admin`) — the same rule the shell uses to show `/admin`. Previously
  the Member's own-account mailbox permission (`manage`) also passed, which
  could show `/admin*` shortcuts that `/admin` then refused; the smoke now
  covers a member seeing only Calendar + Booking page with the
  "Admin shortcuts need owner/admin." note. The server APIs remain the security
  boundary.
- `docs/appearance.md` still describes the flow as "Settings → Appearance
  (`/settings`)"; the direct link is now `/settings?view=appearance`
  (the old path still reaches it via the Appearance tab). README links are
  updated by the lead.
- **2FA protects app sign-in only**: app passwords (IMAP/SMTP) and agent bearer
  tokens are not gated by TOTP and survive Reset 2FA; revoke them separately
  when a device is lost. The QR is generated locally in the browser (`qrcode`
  package → `data:` image); no external QR service is involved.
- **Backup is owner-only and host-dependent**: the view lists/downloads the
  host's encrypted archives and requests a run; it cannot decrypt archives,
  read the key, or restore them (restore stays an operator action, see
  [`storage.md`](storage.md#settings--backup-encrypted-host-archives-owner-ui)).
  On Cloudflare Workers (or a Node deploy without the `BACKUP_DIR` /
  `BACKUP_CONTROL_DIR` mounts) the view shows an explanatory unavailable state
  and keeps the NDJSON export; the on-demand rate limit is in-memory per
  account (30 s) and resets on restart.
