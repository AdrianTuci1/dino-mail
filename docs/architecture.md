# Architecture

DinoMail is self-contained: mail data, the SMTP listener and the API live in this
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
- `worker.ts` serves assets + the full API inside a Durable Object (SQLite via
  `node:sqlite` and raw TCP do not exist on Workers.

## Data model (first cut)

| Table | Purpose |
| --- | --- |
| `accounts` | local accounts; one seeded from `ADMIN_EMAIL` |
| `mailboxes` | Inbox and future folders, per account |
| `messages` | UID per mailbox, raw MIME, parsed text, flags, `received_at` |

`messages.uid` is monotonic per mailbox — the same invariant IMAP will need.

## Attachments storage

Raw MIME stays canonical in `messages.raw`; decoded parts are copied into a
content-addressed store (`server/storage/**`) selected by `ATTACHMENTS_STORE`:
`sqlite` (chunked, default on VPS and Workers), `fs` (sharded directory) or `r2`
(Worker binding). `message_attachments` links a message to a payload; reads
prefer the store and fall back to raw parsing. Maintenance: `pnpm attachments
stats|gc|migrate` (orphan GC, copy-then-flip backend migration).

## Categories and keywords

`you+news@host` resolves to `you@host` and stores the `news` category in
`message_tags`; the reader can add/remove categories manually
(`POST/DELETE /api/mail/messages/:id/tags`). The same rows are exposed as IMAP
keywords (FETCH FLAGS, SEARCH KEYWORD/UNKEYWORD, STORE +FLAGS). See
[`imap.md`](imap.md#keywords-message-categories).

## Mail API (categories of one message)

Tags are normalised (trim, lowercase, `[a-z0-9._-]`, max 32) and need
`read_write` on the message's folder (folder-scoped grants respected):

* `POST /api/mail/messages/:id/tags` body `{"tag":"Projects"}` →
  `200 {ok, tag:"projects", created:true, item}` (idempotent).
* `DELETE /api/mail/messages/:id/tags/:tag` →
  `200 {ok, tag, removed:true, item}`.

Errors: `400 invalid_tag`, `404 not_found`, `403 folder_read_only|read_only`.
List/search/thread/message payloads keep `tags[]`; `GET /api/mail/tags` counts
manual and plus-address categories alike.

## Agent access and MCP

Scoped bearer tokens (`agent_tokens`) expose `/api/agent/*` (read, send,
attachments, calendar read/write, delete) with DB-backed per-token rate limits;
`docs/appearance.md` covers per-account themes and backgrounds; `docs/mail-view.md` covers HTML rendering and sender avatars. `docs/agent-api.md` documents the contract. `mcp/` is a stdio MCP server over
that API (15 tools) for Claude Desktop, Cursor and DeepSeek Harness.

## Backup and restore

`GET /api/admin/backup` exports NDJSON.gz (tables + attachment chunks);
`POST /api/admin/restore` imports it (merge / replace / dry-run, SHA-256
verified). CLIs: `pnpm backup`, `pnpm restore` — see
[`storage.md`](storage.md).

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
setup. `Outgoing.replyTo` is an optional additive field passed to Resend
(`reply_to`), nodemailer (`replyTo`) and the stored raw MIME (`Reply-To`);
existing senders are unchanged when it is omitted.

## Sender identity and signatures

`server/branding/**` owns a per-account sender identity in a lazily created
`account_identity` table (display name, signature text, ≤512 KiB profile image,
`updated_at`), with `MAIL_FROM_NAME` / `MAIL_SIGNATURE_TEXT` as env fallbacks.
`GET/PUT /api/settings/identity` edit the acting account; the public,
session-less `GET /api/branding/avatar` serves the profile image that email
signatures embed (`ETag`/`Last-Modified`, long `Cache-Control`).

`mail/send/identity.ts` resolves the sending account's identity and applies it
at send time: the From display name (RFC 2047-safe in raw MIME; UTF-8 in
Resend/nodemailer payloads), the plain-text signature (`\n\n-- \n…`) and the
inline-styled HTML `<div data-dino-mail-signature>` (44×44 avatar + bold display
name + escaped signature lines). `sendMail()` applies it for every path that
funnels through it (composer, Agent API send, SMTP submission, calendar
invites, test sends), and the Agent API reply — which builds its own provider
call for threading headers — calls the same helpers. With no identity
configured, outbound mail is byte-for-byte unchanged. Full behaviour and the
BIMI/VMC caveat: [`send.md`](send.md#sender-identity-signature-and-avatar).

## Forms

`server/forms/**` adds public form endpoints, stored submissions and Reply via
email (Admin → Forms). Two lazily created tables (`forms`, `form_submissions`)
hold definitions (owning account, name, `public_token`, recipient, allowed
origins, redirect, email field, active/store flags) and submissions (flat
`data_json`, visitor email/name, IP, user agent, read/replied state).

- **Public API**: `OPTIONS`/`POST /api/forms/:token` (no session). The token is
  the credential — random 32-char default, or an operator-chosen slug such as
  `contact`. Per-form `allowed_origins` drive the **only CORS in the app**
  (`Access-Control-Allow-Origin` echo + `Vary: Origin`; disallowed origins get
  403 with no CORS headers; no global CORS middleware). A `_gotcha` honeypot
  fakes success, an in-memory per form+IP sliding window (5/min, 20/hour)
  answers 429 + `Retry-After`, bodies are capped at 64 KB/50 fields/5000 chars,
  and a valid visitor email is required.
- **Notification**: sent via `sendMail` with the form owner's identity (From
  display name + branding footer), To = recipient, **Reply-To = visitor**,
  subject `New form submission: <name> — <email>`; text + HTML bodies list all
  fields. `success_redirect` only applies to browser form posts (urlencoded +
  non-JSON `Accept`); JSON requests and `Accept: application/json` always get
  200 JSON.
- **Admin API**: `/api/admin/forms` CRUD + `rotate-token`, `/recipients`
  suggestions (accounts/aliases selectable, catch-all markers not), and
  `/submissions` list/detail/read/reply, all `admin.access` + acting-account
  scoped. Replying sends from the acting account (`Re: <form name>`) with the
  quoted original appended once, stores a Sent copy, and marks the submission
  read/replied.
- **UI**: `client/screens/Forms.tsx` at `/admin/forms` (Admin → Forms nav +
  palette) with Forms and Submissions tabs, endpoint copy and embed snippet.

Contract, CORS/error matrix, embed snippet, live `staticlabs.ro` integration and
gaps: [`forms.md`](forms.md).

## Known gaps

- Inbound routing: SMTP stores every message for the default account; `domains`,
  aliases and catch-all are not consulted yet.
- Attachments are in the raw MIME but have no metadata/UI.
- Threading is stored (`thread_id`, `in_reply_to`) but not surfaced.
- IMAP: account-scoped (app passwords); shared folder grants are web/API-only.
- Calendar: no recurrence, one timezone (Europe/Bucharest), feed needs a session.
- Workers entry serves assets + health only; mail needs Node.
