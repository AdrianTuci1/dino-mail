# Workers runtime

The Cloudflare Worker now serves the **whole app**: the React SPA, and the Hono
API with the existing SQLite-backed store inside a Durable Object. It was
verified with local `wrangler dev` (workerd) and `curl`; the sections below say
what was actually exercised and what cannot run on Workers.

The Node/VPS deployment (`src/server/node.ts`) is unchanged and remains the way
to get IMAP/SMTP clients.

## Architecture

```
Browser ──HTTP──> Worker (edge) ──/api/*──> MailStore Durable Object
                      │                       │  shared Hono app (app.ts)
                      │                       │  node:sqlite → ctx.storage.sql
                      └─ everything else: ASSETS (dist/client SPA)

Email Routing ──email()──> Worker ──raw MIME + envelope──> MailStore (ingest)
```

- **One Worker** (`src/server/worker.ts`): forwards `/api/*` and the internal
  mail-ingest hook to the Durable Object, serves `dist/client` for everything
  else (SPA fallback for client routes), and exports the `email()` handler.
- **One Durable Object** (`MailStore`, id `store`): owns the app's private
  SQLite database via `ctx.storage.sql`. It runs the *shared* `app.ts` Hono
  instance inside its `fetch`, with `mail/routes.ts` mounted exactly like
  `node.ts` does. Because it is a single named instance, module state (the SQL
  adapter, Hono route table, rate limiter) is coherent.
- **No store code changed.** `wrangler.jsonc` `alias` maps the Node modules the
  shared graph imports onto small shims under `src/server/worker/`.

| Specifier | Shim | Behaviour |
| --- | --- | --- |
| `node:sqlite` | `worker/sqlite.ts` | `DatabaseSync`/`StatementSync` over `ctx.storage.sql` |
| `node:fs` | `worker/fs.ts` | `mkdirSync` no-op; `existsSync` false; reads throw (no filesystem) |
| `nodemailer` | `worker/nodemailer.ts` | `createTransport()` throws a clear 502 for `SEND_PROVIDER=smtp` |
| `nodemailer/lib/dkim` | `worker/nodemailer-dkim.ts` | DKIM signer throws if used |

`node:crypto`, `node:path`, `node:dns/promises` and `process.env` work natively
under `nodejs_compat` — see [Node compatibility](#node-compatibility-in-workerd).

## What runs on Workers

Verified with `wrangler dev` and `curl` (46/46 checks on a clean first boot; see
[Verify locally](#verify-locally)).

| Area | Status on Workers | Notes |
| --- | --- | --- |
| SPA assets (`/`, `/mail`, `/calendar`, `/admin`, `/booking`, hashed JS/CSS) | ✅ | from the `ASSETS` binding, SPA fallback for unknown paths |
| `/api/health`, `/api/setup`, login/logout, session cookie, `/api/me` | ✅ | scrypt hashing and HMAC-signed cookies ran in workerd |
| 2FA: `/api/auth/2fa/*`, login step-up challenge, Admin Reset 2FA | ✅ | `node:crypto` HMAC-SHA1/SHA-256 + DO SQLite; same tables/store as Node. Setup, enable, wrong-code/valid-TOTP login, recovery code, replay rejection and disable were exercised under `wrangler dev` on the local Durable Object storage. No new secret/binding. |
| Mail folders, lists, search, read, flags, move, delete, drafts | ✅ | same store code as Node; `changes` maps to DO `rowsWritten` |
| Attachments metadata/read, send-with-attachments | ✅ | stored as text in SQLite |
| Outbound `local` provider | ✅ | Sent copy written to the store |
| Outbound `resend` provider | ✅ path / needs key | no key → 502 before any network call (verified); real delivery needs a valid key |
| Outbound `smtp` provider | ❌ | nodemailer needs raw TCP; shim throws a clear error |
| Inbound mail (Email Routing) | ✅ wired, hook tested | `email()` → DO internal ingest (routing + `postal-mime` + store). Locally exercised through the same internal endpoint with the shared secret. |
| Calendar CRUD, ICS feed token, public booking | ✅ | |
| Auth admin: app passwords, invites/resets, roles | ✅ | scrypt + same sessions |
| Aliases / catch-all routing | ✅ | |
| Domains: add (RSA DKIM keygen), records, verify | ✅ | `generateKeyPairSync` and `resolveMx` work in workerd |
| Domains: Cloudflare apply / Resend verify | ⚠️ HTTP only | uses `fetch`; needs `CLOUDFLARE_API_TOKEN`/`RESEND_API_KEY` secrets |
| State across `wrangler dev` restart | ✅ | serialized state in `.wrangler/state`, identical before/after |
| Inbound SMTP :25 / :2525 listener | ❌ | replaced by Email Routing |
| IMAP server (Apple Mail) and submission :587 | ❌ | raw TCP; Workers cannot listen on sockets |
| File-path `DKIM_PRIVATE_KEY` + nodemailer signing | ❌ | no filesystem; Resend signs outbound mail |
| Scheduled jobs / background timers | ❌ | not implemented; use `triggers.crons` + a `scheduled` handler later |

## Node compatibility in workerd

Measured on workerd `2026-12-03` with `compatibility_date = 2026-05-20` and
`nodejs_compat`:

- **`node:crypto` works** for everything auth needs: `scrypt`
  (N=16384 took ~19 ms), `createHash`/`createHmac` (SHA-256, SHA-1),
  `randomBytes`, `randomUUID`, `timingSafeEqual`, and `generateKeyPairSync('rsa')`
  for domain DKIM keys. No crypto shim is needed; existing `scrypt$...` hashes
  verify unchanged. Two-factor authentication uses only these primitives
  (`createHmac('sha1')` for RFC 6238 TOTP, `createHash('sha256')` for recovery
  code hashes / challenge ids / reset uses, `randomBytes`, `timingSafeEqual`)
  plus the same Durable Object SQLite tables (`account_totp`,
  `totp_challenges`); `pnpm build:worker` bundles it and the server smoke runs
  the worker dry-run build.
- **`process.env` is populated from bindings** when `nodejs_compat` is on and
  `compatibility_date >= 2025-04-01`. This is required: `mail/db.ts`,
  `mail/send/config-store.ts`, `mail/dkim.ts`, `mail/send/dns.ts` read
  `process.env.X` directly. Keep the compatibility date at/after that.
- **`node:dns/promises` works**: `resolveMx('gmail.com')` returned the real
  Google MX records, and `example.com`'s null MX is handled correctly, so
  domain verification works on Workers.
- **`node:sqlite` exists but is a stub** (`TypeError: Illegal constructor` in
  workerd) → aliased to the Durable Object SQL adapter.
- **`node:fs`** exists but cannot be used for the store; aliased so the store's
  `mkdirSync` is a no-op and a file-path DKIM key fails with a clear message.
- `Buffer` is available globally under `nodejs_compat` (the store uses it).

## The `node:sqlite` adapter

`worker/sqlite.ts` implements the subset of `node:sqlite` the store uses
(`exec`, `prepare().get/all/run`) on top of `ctx.storage.sql`. Differences:

| `node:sqlite` (Node) | On Workers |
| --- | --- |
| file `DatabaseSync(MAIL_DB_PATH)` | the Durable Object's private SQLite; the path is ignored |
| `PRAGMA journal_mode = WAL` | stripped: DO storage owns the journal (`SQLITE_AUTH` otherwise) |
| `BEGIN`/`COMMIT`/`ROLLBACK` via `exec` | no-ops (DO requires `storage.transactionSync`); only a legacy `mailbox_access` migration issues them, and never on a fresh database. Each statement is still atomic. |
| `run().changes` | `cursor.rowsWritten` (verified with UPDATE/DELETE) |
| `run().lastInsertRowid` | always `0`; the store never reads it (UUID ids) |
| `PRAGMA table_info(x)` | passes through unchanged and works |

Migrations run as before: importing `mail/db.ts` (and the auth/calendar/domain
schema modules) creates/updates tables with guarded DDL. A fresh Durable Object
was created from zero and every lazy table (aliases, app passwords, domains,
events, send config, UID counters) was created on first use.

## Files

```
app/wrangler.jsonc               DO binding + migration, alias map, vars, assets
app/src/server/worker.ts         Worker: assets, API→DO proxy, email() handler, MailStore
app/src/server/worker/sqlite.ts  node:sqlite → Durable Object SQL adapter
app/src/server/worker/fs.ts      node:fs shim
app/src/server/worker/nodemailer.ts / nodemailer-dkim.ts   unavailable-module stubs
app/package.json                 `dev:worker`, `build:worker` scripts
docs/workers.md                  this file
```

Everything else (`app.ts`, `node.ts`, `mail/**`, `auth/**`, `calendar/**`,
`domains/**`, client) is untouched.

## Local development

```bash
cd app
pnpm install
pnpm exec vite build          # assets for the ASSETS binding (or `pnpm build` for both targets)
pnpm exec wrangler dev \
  --var SESSION_SECRET:$(openssl rand -hex 32) \
  --var INGEST_SECRET:$(openssl rand -hex 32)
```

(`pnpm dev:worker` also works; without secrets sessions use an ephemeral key and
inbound mail is rejected until `INGEST_SECRET` is set.)

- API: <http://127.0.0.1:8787/api/health> → `{"ok":true,...,"runtime":"workers"}`
- SPA: <http://127.0.0.1:8787> (port from `dev` in `wrangler.jsonc`).
- State: `.wrangler/state/v3/do/dino-mail-MailStore/*.sqlite` (the Worker is
  named `dino-mail`; a local state dir from the previous `morrow` worker name is
  not picked up). Delete `.wrangler/state` for a completely fresh install (it
  re-runs setup).
- Email Routing is not simulated by `wrangler dev`; exercise the exact code path
  behind `email()` through the internal hook (same code the handler calls):

```bash
curl -X POST \
  -H "x-dino-mail-ingest: $INGEST_SECRET" \
  -H 'content-type: message/rfc822' \
  --data-binary @message.eml \
  "http://127.0.0.1:8787/__internal/ingest?to=owner@example.com"
# → {"stored":["<uuid>"],"rejected":[]}    (401 without the secret, 422 for an
#    address no alias/account/catch-all resolves)
```

## Verify locally

A clean-state run against real workerd produced these checks (all passed):

| Check | Result |
| --- | --- |
| `GET /api/health` | `200`, `runtime: "workers"` |
| `GET /api/setup/status` | `{"needsSetup":true}` on empty DO; `false` after setup |
| `POST /api/setup` (scrypt) | `200` + session cookie; second call `409` |
| `POST /api/auth/login` / logout / `GET /api/me` | `200` / `200` / `200`, `401` after logout |
| `GET /api/mail/folders`, `/api/mail/list` | `200`, empty store before mail |
| `POST /api/mail/send` with `SEND_PROVIDER=resend`, no key | `502 "Resend is selected but no API key is configured"` (no network call) |
| `PUT /api/send/config {"provider":"local"}` + send | `200`, Sent count 1 |
| Send with attachment | `200`, Sent count 2 |
| Draft create/delete; delete again | `201`/`200`/`404` (validates `changes`) |
| `POST /api/calendar/events` + list + `feed.ics` token | `201` / `200` / `200` |
| Inbound ingest with secret / without / unknown recipient | `200` (stored) / `401` / `422` |
| Message read, flags, search, move to archive | `200`, folder counts update |
| Aliases, app-password (scrypt), domains (RSA key), records, MX verify | all `201`/`200`, real MX answers |
| `/`, `/mail`, `/calendar`, `/admin`, `/booking`, hashed `assets/*.js` | `200` HTML/JS |
| Restart `wrangler dev` on the same state | sessions, accounts, mail, calendar, aliases, app passwords, domains and send config all identical; login still works |

Bundle (assets are separate): **574.48 KiB raw / 131.15 KiB gzip** — under the
3 MiB Workers free-plan script limit (10 MiB paid).

## Deploy

**Quicklink:** [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AdrianTuci1/dino-mail/tree/main/app)
clones `app/` with Workers Builds and creates the `dino-mail` Worker. Set
`SESSION_SECRET`, `INGEST_SECRET` and (for outbound) `RESEND_API_KEY` in the
dashboard or with `wrangler secret put`, then route Email Routing to the Worker.
`wrangler.jsonc` declares `"build": {"command": "pnpm build"}` so the ASSETS
directory is built before deploy. CLI equivalent:
`install.sh worker` from the GitHub Release, or the manual steps below.

When `APP_URL` is left at `http://localhost:8787` (the local dev default),
`effectiveAppUrl()` in `src/server/worker.ts` derives the public origin from
each request and passes it to the Hono app inside the Durable Object, so cookies
are `Secure`, reset links and CSRF checks use the real `*.workers.dev` or custom
domain. Set `APP_URL` in `wrangler.jsonc` when you want a fixed canonical origin.


```bash
cd app
pnpm install
pnpm exec vite build                     # dist/client → ASSETS
pnpm exec wrangler deploy --dry-run --outdir dist/worker   # optional bundle check
pnpm exec wrangler secret put SESSION_SECRET   # openssl rand -hex 32
pnpm exec wrangler secret put INGEST_SECRET    # openssl rand -hex 32
pnpm exec wrangler secret put RESEND_API_KEY   # re_... (only for SEND_PROVIDER=resend)
pnpm exec wrangler deploy
```

`wrangler deploy` also applies the `MailStore` class
`new_sqlite_classes` migration (`v1`) on first deploy. Do not rename the class or
delete the migration tag later: that is the database's identity.

`wrangler.jsonc` vars are non-secret defaults (`APP_URL`, `SEND_PROVIDER=resend`,
`MAIL_FROM`). In production:

- Set `APP_URL` to the public `https://` origin; cookies are `Secure` only when
  it starts with `https://`.
- `SEND_PROVIDER`/`MAIL_FROM` can also be configured at runtime in
  **Admin → Sending** (stored in the Durable Object, overrides env). `resend` is
  the only network provider; `local` stores a Sent copy only; `smtp` is
  unavailable on Workers.
- Add the custom domain in the Cloudflare dashboard or `routes` in
  `wrangler.jsonc` (not configured here).

### Inbound mail (Email Routing)

1. Put the domain on Cloudflare and enable **Email Routing** (Cloudflare creates
   the MX records).
2. Add a route (or catch-all) with action **Send to a Worker** → this Worker.
   The Worker's `email()` handler receives the raw message, hands it to the
   Durable Object with the envelope recipient, and the app's normal routing
   (alias → account address → catch-all) decides the mailbox; unmatched
   recipients are rejected (bounce) with `message.setReject()`.
3. `INGEST_SECRET` authenticates that Worker→Durable Object call; the internal
   endpoint is also reachable through the edge, so keep the secret long/random
   (32 bytes hex) and rotate it with `wrangler secret put`.

Limitations: only domains using Cloudflare Email Routing can deliver to the
Worker, and Email Routing is inbound-mail forwarding/routing, not a full MX with
SMTP extensions. Existing mail stored in a Node deployment's `mail.db` is **not**
migrated automatically (no import script yet).

## Gaps and honest limitations

- **No IMAP and no SMTP submission.** Apple Mail/iPhone/Thunderbird clients
  cannot connect to the Worker (no raw sockets). The web app, calendar, booking
  and admin UIs are fully usable.
- **Inbound SMTP is Email Routing only.** No port 25 listener; a third-party
  sender reaches you only if your MX points at Cloudflare Email Routing.
- **`smtp` provider unavailable.** Use Resend (HTTP) or `local`. The shim fails
  fast with a clear message rather than a bundling error.
- **DKIM signing via nodemailer unavailable.** Resend signs with its own DKIM
  keys; `DKIM_DOMAIN`/`DKIM_SELECTOR`/inline `DKIM_PRIVATE_KEY` still load but
  the signing path throws. File-path keys are impossible (no filesystem).
- **No migration path from the Node `mail.db`** to the Durable Object; they are
  separate databases.
- **Single Durable Object = single-threaded store.** Every API request is
  serialized through one instance. Fine for a self-hosted single-tenant app;
  a throughput ceiling for multi-tenant scale.
- **In-memory login rate limiter** (`auth/rate-limit.ts`) lives in the Durable
  Object isolate and resets on hibernate/restart. It is not a global edge rate
  limit; add Cloudflare WAF/rate-limiting rules in production. The 2FA
  `/api/auth/2fa/verify` step shares this limiter; its per-challenge 5-attempt
  cap is stored in SQLite and survives restarts.
- **`BEGIN`/`COMMIT` in SQL are no-ops** in the adapter (see table above); the
  affected path is a legacy schema migration that never runs on a fresh store.
- **Node-specific features not tested on Workers**: invite/reset token
  redemption (uses the same crypto/store primitives), Resend live delivery,
  Cloudflare DNS apply, and the `email()` handler itself (only the identical
  ingest endpoint was exercised locally). The 2FA core (setup, TOTP/recovery
  login, replay guard, disable) was exercised under `wrangler dev`;
  password-reset/invite redemption with 2FA and the cross-account Admin Reset
  2FA path were verified on Node only (same `node:crypto` + DO SQLite
  primitives).
- `docs/architecture.md` and the README still describe the old assets-only
  Worker; this document is the current statement for the Workers target.

## Hybrid recommendation

Workers cannot replace the mail protocol servers, so pick by what clients need:

1. **Web-only users (recommended Workers setup)**: run fully on Workers —
   SPA + API + Durable Object store, inbound through Cloudflare Email Routing,
   outbound through Resend. No VPS, no IMAP.
2. **IMAP/SMTP clients matter (Apple Mail, Thunderbird) or mail must receive
   from arbitrary MTAs without Cloudflare Email Routing**: keep the Docker/VPS
   deployment (`pnpm build && pnpm start`), which includes SMTP :25, IMAP :993,
   submission :587 and the same web app. Use Cloudflare only as a proxy for TLS;
   do **not** split the database between the two runtimes.
3. **Both**: run the full Node/VPS app as the source of truth for mail
   protocols, and (optionally) put the Workers deployment in front for the SPA
   and stateless API calls — but only one deployment may own the store. A clean
   version of this is "VPS for mail, Workers for the web app with an API proxy
   to the VPS", which needs an API gateway plan before it is worth doing; the
   straightforward hybrid today is option 2 plus Cloudflare for CDN/TLS.

If you need IMAP *and* a serverless backend, the missing piece is a separate IMAP
service (e.g. a hosted IMAP provider or a small mail server on a VPS) sharing the
same message store — out of scope for this change.
