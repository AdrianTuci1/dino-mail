# Roles

App roles are `owner`, `admin`, `member`, `viewer`. They are assigned in the app
and only control the app: what the UI shows and which `/api/*` routes answer.

> App roles control `/admin` visibility; mailbox permissions live in the mail store so
> IMAP clients cannot bypass them. A viewer who is also an IMAP user can still
> read every mailbox the mail store's ACLs grant — the app cannot take that away.

## Matrix

| Capability | owner | admin | member | viewer |
| --- | --- | --- | --- | --- |
| Admin UI access (`/admin`) | yes | yes | no | no |
| Domains — view | yes | yes | no | no |
| Domains — create/delete | yes | no | no | no |
| Mailboxes — view list | yes | yes | own only | no |
| Mailboxes — create/delete | yes | yes | no | no |
| Mailbox access (read mail) | yes | yes | per mailbox ACL | per mailbox ACL |
| Mailbox access (send as) | yes | yes | own identities | no |
| Roles — assign up to member | yes | yes | no | no |
| Roles — assign admin/owner | yes | no | no | no |
| Billing — view | yes | yes | no | no |
| Billing — change | yes | no | no | no |
| Audit log — view | yes | yes | no | no |
| Accounts — set password / invite / reset | yes | yes, but never the `owner` account | own password only (current password required) | own password only (current password required) |
| Two-factor authentication — enrol / disable / regenerate codes (own account) | yes (current password + code) | yes (current password + code) | yes (current password + code) | yes (current password + code) |
| Accounts — Reset 2FA (lost device) | yes for non-owner accounts (self via Settings; self-reset endpoint refused) | yes for non-owner accounts, never the `owner` account | no | no |
| Owner account — manage / disable / delete | yes (owner account; the last enabled owner cannot be disabled or deleted) | no | no | no |
| Backup export / restore (`GET /api/admin/backup`, `POST /api/admin/restore`) | yes | no | no | no |

## Notes

- Actions are enumerated in `app/src/server/roles.ts`; `can(role, action)` is the
  single source of truth and `requireRole(action)` guards `/api/admin/*`.
- `owner` is unique per installation and is the only role that can change billing
  or create another `owner`.
- Downgrading the last `owner` is rejected by the API, not just the UI. The last
  enabled `owner` also cannot be disabled or deleted (`409 last_owner`), and a
  non-owner (including `admin`) can never change, invite, reset, disable or
  delete the `owner` account (`403 owner_protected`). Only an `owner` may manage
  the owner account.
- **Backup and restore are owner-only.** `GET /api/admin/backup` and
  `POST /api/admin/restore` are guarded by the `backup.manage` action, which the
  matrix grants only to `owner`: a full-install export/import reads or rewrites
  every table (accounts, sessions, credentials), so it is effectively root.
  `admin` keeps the rest of `/api/admin/*`, but gets `403 forbidden` here.
- Mailbox-level permissions (who can read which folder, who may send as an
  address) are configured in the mail store. The app reads them for display but never
  enforces them alone.

## Accounts and the acting mailbox

`Admin → Accounts` is the account lifecycle surface for `owner`/`admin`:

- **Reset** works for every account you may manage (any account for an `owner`;
  non-owner accounts for an `admin`), including your own row. The owner account
  is protected from non-owner admins. The one-time 24h link is shown in a
  centered result dialog (`email sent` / `email not sent`
  badge, clickable link, Copy link, Open link, Dismiss). When an outbound
  provider is configured the same link is emailed to the account (Resend or the
  SMTP relay); the dialog names the provider that accepted it. With no provider
  it says plainly that no email was sent and asks you to share the link. Your
  own row keeps **manage in Settings** for in-app password/signature/profile
  changes.
- **Invite** stays for other accounts (first password); **Disable/Enable**
  covers the lifecycle. The same result dialog is used by the Invite / Reset
  password buttons on each mailbox's separate detail view (**Admin → Mailboxes →
  open a mailbox**, `/admin?mailbox=<id>`).
- **Switch** changes the acting mailbox (`POST /api/mail/account`, the same
  endpoint as the topbar switcher) and opens `/mail`; the acting account carries
  a `current` badge. `owner`/`admin` may switch to any enabled mailbox, a
  member to its own account or a mailbox shared with it. The API validates the
  signed `morrow_account` cookie on every request, so the button is a shortcut,
  not the security boundary.
- **Owner protection** applies to every account-mutating endpoint: an `admin`
  may set a password, invite, reset, disable or delete any non-owner account,
  but gets `403 owner_protected` when the target is the `owner` account. The
  `owner` can manage their own account (self password change, reset link,
  re-enable); disabling or deleting the last enabled `owner` — by anyone,
  including the owner — answers `409 last_owner`.
- **Password changes never bypass 2FA.** A password set, invite redemption or
  reset-link redemption keeps an existing TOTP enrolment; the target's next
  login still needs the second factor (reset/invite redemption returns a
  `twoFactorRequired` challenge instead of starting a session). Recovering a
  user whose authenticator is lost is a separate action: **Reset 2FA** in
  Admin → Accounts (`POST /api/admin/accounts/:id/2fa/reset`).
- **Reset 2FA** requires `admin.access` and honours owner protection: an `admin`
  may reset any non-owner account, the `owner` may reset non-owner accounts, and
  the owner account stays `403 owner_protected` for non-owner admins. There is
  no self-reset through the admin endpoint (`403 self_reset_forbidden`): a
  signed-in owner/admin disables their own 2FA from Settings with the current
  password + a TOTP/recovery code, so a stolen session cookie alone cannot strip
  the second factor. Reset deletes the enrolment + challenges and signs the
  target out everywhere; the password and app passwords are kept. A single
  owner who loses both the authenticator and recovery codes needs the operator
  break-glass in [`security.md`](security.md#lost-device-recovery-reset-2fa).
- **Password changes revoke derived credentials.** A self-service change
  (`POST /api/admin/accounts/:id/password` for your own account) always requires
  the current password (`oldPassword`), for `owner`/`admin` as well as
  `member`/`viewer`; a wrong one answers `401 invalid_credentials`, a missing
  one `400 old_password_required`. Setting a password for someone else (admin)
  does not need their old password, but every password set, reset-link
  redemption and invite-link redemption ends the account's other sessions and
  revokes **all app passwords and all agent tokens** for that account, so a
  leaked IMAP/SMTP or bearer credential cannot outlive the reset. The forced
  "change password" step after an admin-set temporary password asks for that
  temporary password as the current password.
- A `?reset=` / `?invite=` link always opens the password form even when the
  browser already has a session (e.g. an admin opening the reset link for
  their own account); redeeming it replaces the password and signs that
  account in — when the account has 2FA enabled, it signs in only after the
  second step (never a session straight from the link).
- **2FA coverage:** TOTP gates app sign-in only. App passwords (IMAP/SMTP) and
  agent bearer tokens are separate credentials and keep working when 2FA is
  enabled or reset; revoke them separately if a device is lost.

## Mailbox detail view

`Admin → Mailboxes` (`/admin`) is a full-width list; opening a row goes to a
separate view at `/admin?mailbox=<id>` (with **← Back to Mailboxes**), not a
right-hand side panel. The detail view owns every per-mailbox action, so it is
always clear which mailbox an action applies to:

- **Open mailbox / Switch to this mailbox** makes that mailbox the acting
  account and opens `/mail` (same API as the topbar switcher; disabled
  mailboxes cannot be opened).
- **Invite** / **Reset password** generate the one-time link described above;
  they are disabled while the mailbox is disabled.
- **Enable / Disable mailbox** toggles sign-in and delivery without deleting
  anything. **Delete mailbox** opens a confirmation that explains the soft
  delete (disabled, all messages kept, re-enable later); cancelling keeps the
  mailbox, confirming returns to the list with the row marked disabled.
- For **shared** mailboxes, the **Sharing &amp; access** card holds the access
  grants (`GET/POST/DELETE /api/admin/accounts/:id/access`): grant a member or
  viewer `read` / `read + write` / `manage`, account-wide or scoped to one
  folder, change the permission inline, or revoke it. Only `member`/`viewer`
  accounts are offered as candidates — owner/admins already have full access.
- The detail view never points at "manage in Settings": settings for your own
  account (password, profile, signature, appearance) remain in Settings, and the
  Accounts page keeps the `manage in Settings` shortcut for the self row.

## Tests

- `app/scripts/security-authz-smoke.mjs` — disposable server, real auth: folder-only
  thread/attachment/draft access (allowed inside, 404 outside), `owner_protected` /
  `last_owner`, owner-only backup/restore, current-password enforcement for
  owner/admin self changes, and app-password/agent-token revocation on self change,
  admin password set, reset-link redemption and invite-link redemption.
- `app/scripts/security-2fa-smoke.mjs` — disposable server, real auth: setup
  requires session + current password, pending vs enabled enrolments, TOTP
  login challenge/attempts/replay/IP limiter, single-use recovery codes +
  regeneration, disable (password + TOTP or recovery code), Reset 2FA owner
  protection/self-reset refusal/session revocation, and password set/reset/
  invite redemption never bypassing 2FA.
- `app/scripts/security-2fa-ui-smoke.mjs` — headless Chrome: login step-up
  (wrong code, valid TOTP, recovery code, Back), Settings setup/QR/enable/
  disable, Admin → Accounts 2FA badge + Reset 2FA notice and post-reset login.
