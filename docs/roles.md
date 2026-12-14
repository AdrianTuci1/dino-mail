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
