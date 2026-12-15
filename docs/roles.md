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

## Notes

- Actions are enumerated in `app/src/server/roles.ts`; `can(role, action)` is the
  single source of truth and `requireRole(action)` guards `/api/admin/*`.
- `owner` is unique per installation and is the only role that can change billing
  or create another `owner`.
- Downgrading the last `owner` is rejected by the API, not just the UI.
- Mailbox-level permissions (who can read which folder, who may send as an
  address) are configured in the mail store. The app reads them for display but never
  enforces them alone.

## Accounts and the acting mailbox

`Admin → Accounts` is the account lifecycle surface for `owner`/`admin`:

- **Reset** works for every account, including your own row. The one-time 24h
  link is shown in a centered result dialog (`email sent` / `email not sent`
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
- A `?reset=` / `?invite=` link always opens the password form even when the
  browser already has a session (e.g. an admin opening the reset link for
  their own account); redeeming it replaces the password and signs that
  account in.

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
