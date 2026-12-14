# Architecture

Morrow is self-contained: mail data, the SMTP listener and the API live in this
repository. There is no external mail server and no protocol proxy.

## Request flow

```
Browser ──HTTP──> Hono app (Node) ──> SQLite (mail.db)
                                        ▲
Sender ──SMTP:25──> smtp-server ──MIME──┘
```

- **Inbound**: `mail/smtp.ts` accepts a message, `mail/ingest.ts` parses it with
  `postal-mime` and inserts a row (UID + thread id).
- **Read**: `mail/api.ts` serves list/detail; the client fetches `/api/mail/*`.
- **Store**: one SQLite file (`node:sqlite`, WAL). No native build step.
- **UI**: React 19 + Astryx; the app never talks to a mail protocol directly.

## Runtime split

- `app.ts` is shared: health, auth, admin, and (later) calendar/booking.
- `node.ts` mounts `mail/routes.ts` and starts the SMTP listener.
- `worker.ts` serves assets + API shell; it must not import `mail/*`, because
  `node:sqlite` and raw TCP do not exist on Workers.

## Data model (first cut)

| Table | Purpose |
| --- | --- |
| `accounts` | local accounts; one seeded from `ADMIN_EMAIL` |
| `mailboxes` | Inbox and future folders, per account |
| `messages` | UID per mailbox, raw MIME, parsed text, flags, `received_at` |

`messages.uid` is monotonic per mailbox — the same invariant IMAP will need.

## Deploy

- **VPS**: one container (app + SMTP) behind Caddy, data in a volume.
- **Workers**: UI/API shell only; mail needs the Node runtime.

## Auth

Accounts live in the same SQLite file (`auth/schema.ts` adds the password/role
columns and the sessions table). Passwords are scrypt hashes; the session cookie
is an opaque token signed with `SESSION_SECRET`, stored only as a SHA-256 hash.
Roles (`owner/admin/member/viewer`) gate `/api/admin/*` and the mail APIs;
`AUTH_DISABLED=1` is a dev-only bypass.

## IMAP

`mail/imap.ts` serves IMAP4rev1 over the same store, including ENVELOPE,
BODYSTRUCTURE, APPEND, MOVE, EXPUNGE, SEARCH and IDLE. Plain TCP in dev, implicit
TLS when `IMAP_TLS_KEY`/`IMAP_TLS_CERT` are set (implicit or STARTTLS, see
`docs/imap.md`), with CONDSTORE, QRESYNC/VANISHED, SORT/THREAD and IDLE.

## Sending

`mail/send/*` sends through Resend or any SMTP relay, or stores locally in dev.
Provider config is stored in SQLite and editable in Admin → Sending; the Resend
key never leaves the server unmasked. DNS records can be created through the
Cloudflare API when a token is configured, otherwise they are shown for manual
setup.

## Known gaps

- Inbound routing: SMTP stores every message for the default account; `domains`,
  aliases and catch-all are not consulted yet.
- Attachments are in the raw MIME but have no metadata/UI.
- Threading is stored (`thread_id`, `in_reply_to`) but not surfaced.
- IMAP: account-scoped (app passwords); shared folder grants are web/API-only.
- Calendar: no recurrence, one timezone (Europe/Bucharest), feed needs a session.
- Workers entry serves assets + health only; mail needs Node.
