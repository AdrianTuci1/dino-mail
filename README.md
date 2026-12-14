# Morrow

Mail, calendar, booking and admin in one self-contained app. **No external mail
server**: our own code receives SMTP, stores messages in SQLite, serves the API
and renders the UI.

## What runs where

| Mode | What works | Notes |
| --- | --- | --- |
| **VPS / Docker** (`pnpm ship vps`) | everything: SMTP + IMAP in, SQLite store, API, UI | native mail clients (Apple Mail, iPhone) |
| **Workers** (`pnpm ship worker`) | UI + full API, Durable Object SQLite, inbound via Email Routing, outbound via Resend | no IMAP/SMTP listeners; phone uses the web app |

One codebase, two runtime entries: `src/server/node.ts` and
`src/server/worker.ts` both mount the shared `src/server/app.ts`. Details and
step-by-step commands: [`docs/deploy.md`](docs/deploy.md).

## Folder map

```
morrow/
  app/
    src/client/            React 19 + Astryx: shell, Mail, Calendar, Booking, Admin, Domains, Login
    src/server/
      app.ts               shared Hono app (health, auth, admin, calendar, booking, domains)
      node.ts              Node entry: static files, mail routes, SMTP/IMAP/submission listeners
      worker.ts            Workers entry: assets + API in a Durable Object + Email Routing
      worker/              SQLite-over-DO shim, fs/nodemailer stubs
      auth/                setup, login, sessions, roles, app passwords
      mail/
        db.ts              SQLite schema, shared UID allocator
        ingest.ts          MIME parse + store
        api.ts             folders, messages, flags, search, mailbox admin
        routes.ts          /api/mail/* (session-guarded)
        smtp.ts            inbound SMTP (port 25/2525)
        imap.ts + imap/    IMAP server (Apple Mail), ENVELOPE/BODYSTRUCTURE/IDLE
        submission.ts      authenticated SMTP submission (2587/587)
        dkim.ts            DKIM signing for relay sends
        send/              Resend / SMTP / local providers + config + DNS
      calendar/            events, ICS, public booking
      domains/             MX/SPF/DKIM/DMARC, Cloudflare apply, verify
    wrangler.jsonc         Workers config (assets + API + DO SQLite)
    Dockerfile             multi-stage build for the VPS
  docs/                    architecture, roles, screens, send, calendar, domains
  mcp/                     standalone stdio MCP server over the Agent API (Claude Desktop, Cursor, DSH)
  docker-compose.yml       app + Caddy, one data volume
  Caddyfile                TLS + reverse proxy
```

Storage adapters + backup: [`docs/storage.md`](docs/storage.md).
Agent access: [`docs/mcp.md`](docs/mcp.md) and [`mcp/README.md`](mcp/README.md) —
a bundled MCP server that lets Claude Desktop, Cursor or DeepSeek Harness read,
search and answer your mail through the scoped Agent API.

## Run locally

```bash
cd app
pnpm install
pnpm dev            # Vite on 5173, API on 3000, SMTP on 2525
```

Send yourself a test message (no mail server needed):

```bash
node --input-type=module -e "
import nodemailer from 'nodemailer';
const t = nodemailer.createTransport({host:'127.0.0.1', port:2525, secure:false});
await t.sendMail({from:'Ana <ana@example.com>', to:'you@localhost', subject:'Hello', text:'First message'});
"
```

Open <http://127.0.0.1:5173/mail> — the message appears in the inbox.

## Deploy: one command, two targets

From the repository root:

```bash
pnpm ship vps      # build UI + typecheck + docker compose up -d --build
pnpm ship worker   # build UI + wrangler deploy
```

- On a VPS: SMTP `25`, IMAP `143`, submission `587`, app `3000` (Caddy in
  front); data lives in the `mail-data` volume.
- On Workers: `wrangler secret put SESSION_SECRET|INGEST_SECRET|RESEND_API_KEY`,
  then route the mail domain through Email Routing.
- `VPS_HOST=user@host pnpm ship vps` copies the repo over SSH and rebuilds there.
- `--dry-run` validates a target without deploying.

Full matrix, env vars and troubleshooting: [`docs/deploy.md`](docs/deploy.md).

## What works today

| Area | Status |
| --- | --- |
| Mail store + API | folders, counts, list, read, flags, move, trash, search |
| Routing | aliases, catch-all, per-recipient delivery, 550 for unknown |
| Accounts | per-account mailboxes/folders, topbar switcher, isolated APIs and IMAP sessions, invite/reset links |
| Sharing | account- or folder-level grants (read / read_write / manage) enforced in the API |
| Admin mailboxes | list real rows, create, disable, soft delete |
| Sending | local / Resend / SMTP relay, config in Admin, test send, attachments (10 files / 5 MB) |
| Backup | NDJSON.gz export + `pnpm backup` CLI (VACUUM INTO / HTTP); `pnpm restore` (merge/replace/dry-run) |
| Maintenance | `pnpm attachments stats|gc|migrate` (orphan GC, backend migration) |
| Resend + DNS | verify key, create DKIM/SPF records via Cloudflare or manual |
| IMAP | ENVELOPE, BODYSTRUCTURE, APPEND, MOVE, IDLE, SEARCH, SORT/THREAD, CONDSTORE, QRESYNC/VANISHED, keywords, STARTTLS/implicit TLS |
| SMTP submission | authenticated (PLAIN/LOGIN), app passwords, DKIM signing |
| Auth | first-run setup, login, sessions, roles, app passwords |
| Threads | conversation grouping, whole-thread reader, attachments (read/download + send) |
| Drafts | save/autosave in the composer, reopen from Drafts, delete after send |
| Calendar | events + recurrence (EXDATE/RDATE + RECURRENCE-ID overrides), all-day, booking timezone, tokenized ICS |
| Booking | public page, real slots, confirmation + .ics |
| Domains | MX/SPF/DKIM/DMARC, Cloudflare apply, verify |
| Settings | account profile, self password change, app passwords, delivery/booking summary |
| Admin accounts | list accounts, filters, invite/reset links, enable/disable |
| Command palette | ⌘K navigation, compose, folders, account switch, log out |
| UI icons | Lucide icon set (sidebar, toolbar, composer, calendar, admin, settings) |
| Categories | plus-addressing (`you+news@`) + manual tags; sidebar filters, reader chips, IMAP keywords |
| Agent API | scoped bearer tokens (read/send/calendar/calendar.write/delete), attachments, rate limits |
| MCP server | stdio tools for Claude Desktop, Cursor, DeepSeek Harness (mail, attachments, calendar, delete) |

Screenshots: [mail](docs/screens/mail.png) · [calendar](docs/screens/calendar.png) ·
[booking](docs/screens/booking.png) · [admin](docs/screens/admin.png) ·
[domains](docs/screens/domains.png) · [settings](docs/screens/settings.png) ·
[accounts](docs/screens/accounts.png) · [command palette](docs/screens/palette.png) ·
[categories](docs/screens/categories.png) · [agent access](docs/screens/agent-access.png).

## Known gaps

- Shared folder grants are web/API only: IMAP authenticates as an account, so a
  folder grantee cannot read the shared folder from Apple Mail.
- Drafts do not keep attachments; autosave is last-write-wins across tabs.
- Calendar overrides (RECURRENCE-ID) cover title/description/time/all-day/cancel;
  a rule change drops them (a start shift moves them with the series).
- IMAP has no AUTHENTICATE mechanisms (LOGIN only); expunge history is never
  pruned; SEARCH MODSEQ is not implemented.
- No profile-name/email edit endpoint (admin-managed); no Roles or Audit screens,
  no people/events search, no AI assistant — those were removed from the UI
  instead of being shown as dead menus.
- The relational store has no Postgres adapter yet: it is synchronous
  (`node:sqlite` / DO SQL) and needs an async repository layer — the attachment
  store already has the adapter seam and the roadmap is in `docs/storage.md`.
- Orphan attachment GC and backend migration are CLI-only (`pnpm attachments`);
  no scheduled handler, and R2 migration goes through export/restore.
- Restore is full-install ("merge" or "replace"), not point-in-time or partial.
- Calendar/exports: single ICS feed token per account.
- Workers has no IMAP/SMTP listeners: native clients need the VPS target. The
  two targets keep separate stores (no migration tool between SQLite and DO).
