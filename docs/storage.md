# Attachments, export and backup (operations)

DinoMail keeps the raw MIME of every message canonical in SQLite, and stores the
decoded attachments in a separate **content-addressed** store (deduplicated by
SHA-256). The backend is switchable, and a full-install export/backup is
available both over HTTP and as a CLI script for the VPS.

Design, schema, API contracts and the Postgres roadmap:
[`app/docs/storage.md`](../app/docs/storage.md).

---

## Which store where

| `ATTACHMENTS_STORE` | Bytes stored in | Use it on |
| --- | --- | --- |
| `sqlite` (default) | `attachment_chunks` rows in `mail.db` | VPS **and** Workers (Durable Object SQLite) |
| `fs` | files under `ATTACHMENTS_DIR` (`<sha[0:2]>/<sha[2:4]>/<sha256>`) | VPS only |
| `r2` | Cloudflare R2 object per sha256 | Workers only (needs the binding) |
| `postgres` | — | **not implemented in this phase** (roadmap below) |

Why it matters:

- The attachment API (`/api/mail/message/:id/attachments…`) is faster: listing
  does not re-parse MIME and downloads read the stored bytes.
- Duplicates are stored once, even across accounts.
- Nothing breaks when the backend is unavailable: the reader falls back to the
  raw MIME in `messages.raw`, and inbound mail is **never rejected** because
  attachment storage failed.

Payloads are chunked at 1 MiB in sqlite mode so a large attachment never becomes
one oversized row (Durable Object SQL has value limits).

## Configuration

```bash
# app/.env (or the root .env used by docker compose)
ATTACHMENTS_STORE=sqlite          # sqlite | fs | r2
# ATTACHMENTS_DIR=./data/attachments   # only for fs mode (inside the container: /app/data/attachments)
# ATTACHMENT_GC_GRACE_HOURS=24          # orphan GC grace period (optional)

# backup script defaults (optional; BACKUP_DIR is shared with Settings → Backup)
BACKUP_DIR=./backups
BACKUP_KEEP=14

# Settings → Backup (owner-only UI; host mounts — see "Settings → Backup" below)
BACKUP_DIR=/var/backups/morrow                # VPS installer: /var/backups/dino-mail
BACKUP_KEY_PATH=/etc/morrow/backup.key        # VPS installer: /etc/dino-mail/backup.key
BACKUP_CONTROL_DIR=/run/morrow-backup         # rw mount of the host trigger control dir
BACKUP_SCHEDULE="daily at 03:17 server time"  # display string only
BACKUP_ARCHIVES_KEEP=14                       # display only (host rotation default 14)
```

Workers: set `"ATTACHMENTS_STORE"` in the `vars` block of
[`app/wrangler.jsonc`](../app/wrangler.jsonc) and deploy. Local `wrangler dev`
can also pass `--var ATTACHMENTS_STORE:sqlite`.

### R2 on Workers

```bash
cd app
wrangler r2 bucket create dino-mail-attachments
```

Uncomment in `app/wrangler.jsonc`:

```jsonc
"r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "dino-mail-attachments" }]
```

and set `"ATTACHMENTS_STORE": "r2"` in `vars`, then:

```bash
wrangler deploy
wrangler r2 object list dino-mail-attachments   # after one message with an attachment
```

There is no extra secret: the binding reaches the Durable Object through its
constructor env and the shared storage factory reads it per request.

### Filesystem on the VPS

```bash
# .env used by docker compose
ATTACHMENTS_STORE=fs
ATTACHMENTS_DIR=/app/data/attachments
```

The path must be inside the persistent `mail-data` volume (`/app/data` is the
volume mount in `docker-compose.yml`). The directory is created on first store
and sharded so it stays manageable by `rsync`, `find`, etc.

## Backup / export

Three paths, same logical data:

1. **HTTP export** — owner-only NDJSON download, works on Node and Workers.
2. **Encrypted host backup** — the daily `openssl`-encrypted `tar.gz` snapshot
   written by the host scripts, visible/downloadable/triggerable from
   **Settings → Backup** (Node/VPS only).
3. **CLI VPS export** — `scripts/backup.mjs` for a consistent local snapshot.

### HTTP export (Workers, or any remote install)

```
GET /api/admin/backup
```

- Owner session (`backup.manage`). Full-database export/restore is owner-only
  (an `admin` gets 403); it is effectively root over the installation.
- Streams NDJSON, gzip when `Accept-Encoding: gzip`.
- `Content-Disposition: attachment; filename="morrow-backup-<iso>.ndjson.gz"`.
  The `morrow-backup-` prefix and the `morrow-backup` manifest `format` are legacy
  names kept across the DinoMail rename so existing backups still restore.
- Format: manifest line, one line per table row, attachment metadata line +
  1 MiB base64 chunk lines per stored payload, `end` totals line. Full spec:
  [`app/docs/storage.md`](../app/docs/storage.md#ndjson-format-version-1).

CLI alternative (downloads the same bytes and verifies them, including
re-hashing every attachment):

```bash
cd app
node scripts/backup.mjs --http https://mail.example.com \
  --cookie "morrow_session=<owner cookie>" \
  --out /var/backups/dino-mail
# → /var/backups/dino-mail/morrow-backup-<iso>.ndjson.gz
```

On a dev/`AUTH_DISABLED=1` instance no cookie is needed. Productive instances
require the cookie: copy it from the browser devtools (Application → Cookies →
`morrow_session`) or log in as the owner and use that session.

### VPS export (consistent SQLite snapshot)

`app/scripts/backup.mjs` uses `VACUUM INTO` for a consistent copy while the app
is running, verifies `PRAGMA integrity_check`, packs a `tar.gz` with a manifest,
and rotates old archives:

```bash
cd app

# sqlite store (default): attachments are inside mail.db
node scripts/backup.mjs        # or: pnpm backup
node scripts/backup.mjs
node scripts/backup.mjs --db /srv/dino-mail/data/mail.db --out /var/backups/dino-mail

# fs store: also packs the attachment directory
node scripts/backup.mjs --store fs --attachments-dir /srv/dino-mail/data/attachments

# default docker deployment: data volume is inside the container
node scripts/backup.mjs --docker app --compose-dir .. --store sqlite
```

Output: `morrow-backup-<iso>.tar.gz` with `mail.db`, `manifest.json` and (fs
mode) `attachments/`. `--keep N` prunes older archives (default 14).

Daily cron:

```cron
17 3 * * * cd /srv/dino-mail/app && node scripts/backup.mjs --docker app --compose-dir .. --store sqlite >> /var/log/dino-mail-backup.log 2>&1
```

### Settings → Backup (encrypted host archives, owner UI)

The host backup scripts (`deploy/controlpanel/backup.sh` on the production
swarm, `deploy/vps/backup.sh` for installer-created VPS installs) take a
consistent SQLite snapshot, verify `PRAGMA integrity_check`, pack `mail.db` +
`manifest.json`, encrypt them with AES-256-CBC/PBKDF2 (200 000 iterations,
`openssl`), and keep the newest `KEEP` archives (default 14):

| Deployment | Archive directory | Archive name | Key (host only) |
| --- | --- | --- | --- |
| Production swarm | `/var/backups/morrow` | `morrow-backup-<YYYYMMDDTHHMMSSZ>.tar.gz.enc` | `/etc/morrow/backup.key` |
| VPS installer | `/var/backups/dino-mail` | `dino-mail-backup-<YYYYMMDDTHHMMSSZ>.tar.gz.enc` | `/etc/dino-mail/backup.key` |

The key is **not** inside the archive. Copy it offline (password manager /
printed escrow) and keep encrypted archives offsite: without the key the
archive cannot be restored.

**Settings → Backup** (`/settings?view=backup`, owner-only) makes those daily
backups visible: schedule/retention, latest backup + relative age/size,
archive count/total, archive table with streaming downloads, a **Create backup
now** button, the portable NDJSON export, and the key path with an escrow
reminder. The key contents are never read, logged or returned — only its path is
displayed. Restore stays an operator action (no destructive restore button in
the UI): decrypt on the host, then use `scripts/restore.mjs` or
`POST /api/admin/restore`.

```bash
# decrypt an encrypted host archive (key file mode 0600, never passed on argv)
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:/etc/morrow/backup.key \
  -in /var/backups/morrow/morrow-backup-<UTC>.tar.gz.enc \
  -out /tmp/morrow-backup-<UTC>.tar.gz
tar -xzf /tmp/morrow-backup-<UTC>.tar.gz -C /tmp/restore mail.db manifest.json

# then restore (see "Restore / import"): snapshot into a fresh/known-good target
docker compose stop app
node scripts/restore.mjs --file /tmp/restore/mail.db --yes
docker compose start app
```

#### App bindings (env)

| Variable | Default | Purpose |
| --- | --- | --- |
| `BACKUP_DIR` | `/var/backups/morrow` | Archive directory, mounted **read-only** into the app container (VPS installer sets `/var/backups/dino-mail`). |
| `BACKUP_KEY_PATH` | `/etc/morrow/backup.key` | Display-only escrow path; the file is never opened by the app. VPS installer sets `/etc/dino-mail/backup.key`. |
| `BACKUP_CONTROL_DIR` | `/run/morrow-backup` | On-demand trigger protocol dir, mounted **read-write** (`/var/lib/…-backup-control:/run/morrow-backup` in compose). |
| `BACKUP_SCHEDULE` | `daily at 03:17 server time` | Human schedule label shown in Settings. |
| `BACKUP_ARCHIVES_KEEP` | `14` | Host retention count shown in Settings (display only). |

The app never creates either directory and never writes into `BACKUP_DIR`. A
missing/unreadable mount shows `available:false` (or `triggerAvailable:false`)
plus an explanatory warning instead of an empty directory.

#### API contract (all owner-only: `backup.manage`; admin/member/viewer → 403, anonymous → 401)

| Method | Path | Response |
| --- | --- | --- |
| `GET` | `/api/admin/backup/status` | `{available, runtime, dir, keyPath, schedule, keep, triggerAvailable, latest, archives: [{name, size, createdAt, ageSeconds}], count, totalBytes, request: {state, id?, file?, error?, at?}, warnings}` (`Cache-Control: private, no-store`) |
| `POST` | `/api/admin/backup/run` | `202 {queued: true, id, message}`; body is ignored (`{}` + `Content-Type: application/json` for CSRF). `429 {error:'rate_limited', message, retryAfterSeconds}` + `Retry-After`; `409 {error:'backup_already_pending', message}` when a request is already queued; `503 {error:'backup_trigger_unavailable', message}` when the control dir is unavailable. |
| `GET` | `/api/admin/backup/archives/:name` | The encrypted archive bytes: `application/octet-stream`, `Content-Disposition: attachment; filename="<name>"`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Content-Length`, streamed from disk (no buffering). Invalid/traversal/junk/missing names and non-regular files → `404 {error:'not_found'}`; missing `BACKUP_DIR` → `503 {error:'backup_unavailable'}`. |
| `GET` | `/api/admin/backup` | Existing portable NDJSON export (gzip when accepted); unchanged. Works on Node and Workers. |
| `POST` | `/api/admin/restore` | Existing restore/import endpoint; unchanged. |

**Listing rules.** Only regular files whose name matches
`^(morrow|dino-mail)-backup-\d{8}T\d{6}Z\.tar\.gz\.enc$` are listed,
downloadable or counted (directories, symlinks and stray names are ignored —
`lstat` + `isFile()`; a request path is only ever joined to `BACKUP_DIR` after
that name check). `createdAt` is the UTC stamp in the archive name (file mtime
is only a fallback), `size` is exact bytes, `ageSeconds` is clamped at 0, sort
is newest first, `archives` returns at most **20** entries while `count` and
`totalBytes` cover **all** matching archives, and `latest` mirrors the newest.

**Status and warnings.** `request.state` is `pending` while `request.json`
waits for the trigger, `running`/`done`/`error` when `status.json` matches the
request id, and otherwise exposes the last `status.json` run (or `idle`).
Built-in warnings: `No automatic backups found yet.`, `Latest backup is older
than 26 hours.`, missing `BACKUP_DIR`/`BACKUP_CONTROL_DIR` explanations, and a
Workers explanation (`available:false`, `runtime:'workers'`, `dir:null`,
`triggerAvailable:false`, empty lists, `request.idle`).

**On-demand protocol** (`BACKUP_CONTROL_DIR`; the host trigger runs from cron
every minute, e.g. `deploy/vps/backup-trigger.sh` or
`deploy/controlpanel/backup-trigger.sh`):

1. `POST /api/admin/backup/run` writes `.request.tmp` and atomically renames it
   to `request.json`: `{"id":"<uuid>","requestedAt":"<ISO>","requestedBy":"<account email>"}`.
2. The host trigger removes `request.json`, atomically writes `status.json`
   `{"id","state":"running","startedAt":…}`, runs the backup script, then writes
   `{"id","state":"done"|"error","startedAt","finishedAt","file":"<archive>"|null,"error":null|"…"}`.
3. The app only reads `status.json`; it never writes or deletes it. The host
   scripts currently report the **full archive path** in `file`; the API
   normalises that to the bare archive name in `request.file` (both forms are
   accepted). The app also never buffers status; `GET status` reads the files on
   each request.
4. The app rate-limits on-demand requests in memory to **one per owner account
   per 30 s** (`429` + `Retry-After`); a request already waiting from another
   owner answers `409 backup_already_pending` instead of overwriting it. The
   limit is per process and resets on restart.

**Settings UI.** The owner sees a **Backup** chip in Settings
(`/settings?view=backup`; aliases `backups`, `export`, `restore`) and a Backup
"Jump to" card on Profile. Non-owners (admin/member/viewer) do not get the
chip/card; a deep link shows an in-app "only the installation owner" notice and
the API stays 403. The view polls `/api/admin/backup/status` every ~3 s for up
to ~75 s after **Create backup now**, until the host reports `done`/`error` or
a new archive appears; the archive list refreshes in place and polling stops on
view leave/unmount. See [`settings.md`](settings.md#backup).

**Workers.** There is no mounted filesystem: `GET status` answers
`{available:false, runtime:'workers', dir:null, triggerAvailable:false, …}`
with a warning, archive download answers `503 backup_unavailable` and run
answers `503 backup_trigger_unavailable`; nothing touches `node:fs`. The
portable NDJSON export remains the Workers backup path.

**Tests.** `app/scripts/backup-view-smoke.mjs` (disposable Node server + a
Workers-runtime child call: listing rules, download bytes/headers, traversal,
401/403, request protocol, 429/409, warnings, unavailable mounts, unchanged
export) and `app/scripts/backup-ui-smoke.mjs` (headless Chrome: owner nav/view,
on-demand run with a host-trigger simulator, downloads, aliases, responsive,
member owner-only notice, zero CSP/page errors).

### Restore / import

There are two supported artifacts and two restore paths for each:

| Artifact | Best for | How |
| --- | --- | --- |
| `.ndjson` / `.ndjson.gz` export | selective/incremental recovery, Workers/R2, cross-install migration | `POST /api/admin/restore` or `node scripts/restore.mjs --file …` |
| `.tar.gz` snapshot (`backup.mjs` local/docker) | whole-VPS disaster recovery, exact rollback | `node scripts/restore.mjs --file …tar.gz --yes` |
| `.tar.gz.enc` host daily backup (Settings → Backup) | routine encrypted daily snapshots with an escrowed key | decrypt on the host with `BACKUP_KEY_PATH`, extract `mail.db` + `manifest.json`, then restore as a snapshot (see [Settings → Backup](#settings--backup-encrypted-host-archives-owner-ui)) |

The NDJSON format, modes, integrity checks, endpoint contract and known
limitations are specified in
[`app/docs/storage.md`](../app/docs/storage.md#restore--import). The short
version:

- **`merge` (default)** = `INSERT OR IGNORE`: existing mail always wins, replaying
  the same backup is a no-op, and attachment bytes are de-duplicated by SHA-256.
- **`replace`** = wipe the tables the backup declares, then insert: an exact
  copy. Required for disaster recovery into a *fresh* install (the fresh
  install's seeded account has a different id, which `merge` deliberately
  refuses to mix).
- **`dryRun`** validates the manifest, the `end` totals, every attachment hash
  and the target schema, and prints the row/attachment counts, writing nothing.

#### SSD / VPS (local, Node)

```bash
cd app

# Always validate first: writes nothing, verifies every attachment hash
node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….ndjson.gz --dry-run

# 1) Incremental / merge recovery (app can stay up; it holds the DB write lock
#    for the duration, so prefer a quiet moment)
node scripts/restore.mjs --file …ndjson.gz

# 2) Exact restore into a fresh or known-good installation (STOP the app first)
docker compose stop app
node scripts/restore.mjs --file …ndjson.gz --mode replace --yes
docker compose start app

# 3) Whole-VPS snapshot from backup.mjs (sqlite store)
#    verifies PRAGMA integrity_check + manifest counts, copies mail.db (and
#    attachments/ for fs store) into place
docker compose stop app
node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….tar.gz --yes
docker compose start app
```

For an `fs` attachment store, add
`--store fs --attachments-dir /app/data/attachments` to a local NDJSON restore
(or run the restore inside the container where `ATTACHMENTS_DIR` is set). The
script restores attachments into the configured backend layout and creates the
attachment catalog tables if the fresh database does not have them yet.

Notes:

- `--mode replace` and `.tar.gz` restores refuse to run without `--yes`.
- Restart the app after a `replace`/snapshot restore: module-level defaults
  (default account, calendar owner) were captured at boot; the app logs no
  warning, so make the restart part of the procedure.
- The restored database's sessions may be the *source* installation's; sign in
  again if your cookie stops working.

#### Worker / remote (HTTP)

```bash
cd app
node scripts/restore.mjs --http https://mail.example.com   --file /var/backups/dino-mail/morrow-backup-….ndjson.gz   --cookie "morrow_session=<owner cookie>" --dry-run

# then the real thing: merge (safe, additive) or replace --yes (exact)
node scripts/restore.mjs --http https://mail.example.com --file …ndjson.gz   --cookie "morrow_session=<owner cookie>" --mode replace --yes
```

The same endpoint can be driven by hand (streamed NDJSON, gzip accepted,
2 GiB decoded cap by default):

```
POST /api/admin/restore?mode=merge|replace&dryRun=0|1
Content-Encoding: gzip
Cookie: morrow_session=…

{"ok":true,"mode":"replace","dryRun":false,"tables":{…},"skipped":{…},
 "attachments":{"stored":2,"verified":2,"missing":0},"warnings":[],"errors":[]}
```

On Workers, `merge` is safe (idempotent) but `replace` is **best-effort**: the
Durable Object SQL layer has no transactions, so an interrupted `replace` can
leave a partially wiped installation — re-run the same restore to converge, and
prefer restoring before the instance serves mail. R2 payloads are restored
through the R2 binding by the server, so always use `--http` for `r2` installs
(the local CLI path writes sqlite/fs layouts only).

#### Verify a restore

1. `GET /api/health` → `{"ok":true}`.
2. `GET /api/admin/backup` (or `backup.mjs --http`) and compare the new export's
   `end` totals / row counts with the restored source.
3. Open a folder and a message with an attachment; download the attachment and
   compare its SHA-256 with the backup: the restore response counts it under
   `attachments.verified`.
4. IMAP: `FETCH 1:* (BODY[])` / `BODYSTRUCTURE` work from the same `messages.raw`
   rows, so they serve restored mail unchanged.
5. `node scripts/restore.mjs --file … --dry-run` is safe to repeat: a `merge`
   dry run against a restored target should report the same `tables` counts and
   `attachments.verified` with no errors.

#### Restore limitations

- **No point-in-time recovery.** Restore replays a copy (NDJSON export or
  `VACUUM INTO` snapshot); there is no WAL/redo replay to a chosen instant.
- **No partial *table* restore in `replace`.** It works on whole tables declared
  by the backup. Tables only present in the target (newer schema) are left
  alone. `merge` is the additive path for one mailbox's worth of lost mail only
  if the account/mailbox identity rows already exist (otherwise it refuses with
  a clear `references_missing` error rather than creating invisible mail).
- **Lazily created tables are skipped with a warning on a fresh install**
  (`imap_mailbox_uidnext` is created when IMAP first reports a UIDNEXT; the
  counter self-heals from `MAX(messages.uid)+1`, but after expunges the stored
  counter can be higher). Start the app once and re-run the restore to pick the
  stored counters up.
- **Lazy schema migrations must have run in the target first.** Columns/tables
  created on first use (admin account columns, IMAP counters, …) make a restore
  from a backup that contains them fail with a `target_schema` error naming the
  table/column; start the app (or upgrade it) once, then restore.
- **`replace` can invalidate live sessions** and leaves boot-time defaults stale
  until the app restarts (documented above).
- **A restored database without its attachments** is still usable: reads fall
  back to the raw MIME. Nothing is lost as long as `mail.db` (or the NDJSON
  export) is safe.
- **Restores are not encrypted or authenticated beyond the admin session**; a
  backup contains mail and password hashes, so store the artifacts accordingly.
- **GC and migration are manual** (cron the CLI); on Workers they are not exposed
  as routes, so use the VPS CLI or export/restore.
- **Migration is copy-then-flip**: flip `ATTACHMENTS_STORE` only after the tool
  reports no missing/failed payloads; the old backend is not pruned by it.
- **R2 cannot be migrated from the Node CLI** (needs the Worker binding) — use
  export/restore.


## Switching the attachment backend

Reads keep working after a switch (raw-MIME fallback), but payloads are **not
moved automatically** by changing `ATTACHMENTS_STORE`: the new backend will not
have the old sha256 objects. Copy first, verify, then flip:

```bash
cd app

# 1. copy every catalog payload into the new backend (SHA-256 verified, idempotent)
pnpm attachments migrate --to fs --to-dir /app/data/attachments
# add --dry-run to see what would be copied

# 2. flip the env and restart
# ATTACHMENTS_STORE=fs
# ATTACHMENTS_DIR=/app/data/attachments
```

The source is never deleted, so rolling back is flipping the env var back.
`sqlite ↔ fs` runs from the VPS CLI; `r2` needs the Worker `ATTACHMENTS` binding,
so use the NDJSON export/restore path for an R2 install.

## Maintenance: stats and orphan GC

```bash
cd app
pnpm attachments stats          # blobs / chunks / links / orphans
pnpm attachments gc --dry-run   # what would be removed, changes nothing
pnpm attachments gc             # remove orphans older than the grace period
pnpm attachments gc --grace 0   # ignore the grace period after a bulk delete
```

- An **orphan** is a catalog blob with no live `message_attachments` link; mail
  in Trash/Archive keeps its links, so only permanent deletes orphan a payload.
- The **grace period** (`ATTACHMENT_GC_GRACE_HOURS`, default 24) protects fresh
  payloads and recent deletions.
- A run also removes dead links (message row gone) and chunk rows that no blob
  backs. Deletion goes through the configured backend, so sqlite chunks, the fs
  file or the R2 object disappear with the row.
- Works on sqlite/fs/r2; `--dry-run` never opens the backend. Run it from cron,
  e.g. `17 4 * * * cd /srv/dino-mail/app && pnpm attachments gc >> /var/log/dino-mail-gc.log`.
- `messages.raw` is never touched, so mail stays canonical and readable.

## Postgres roadmap

`ATTACHMENTS_STORE=postgres` is rejected with a pointer to the docs: the shared
store is synchronous (`node:sqlite` / DO SQL) and a relational adapter needs an
async database layer. The `AttachmentStore` interface is already async and the
catalog is isolated in `app/src/server/storage/catalog.ts`, so the next phase:

1. wraps the catalog behind an async `AttachmentCatalog` interface;
2. adds an `attachment_blobs.backend` column so old payloads keep working while
   new ones go to Postgres;
3. implements the Postgres chunk table (`bytea`) + transactional `put()`;
4. adds an importer that replays the NDJSON backup format;
5. keeps Durable Object SQLite as the Workers catalog (Postgres there would be
   Hyperdrive/HTTP, hence async-only).

Full reasoning, schema and rejected shortcuts:
[`app/docs/storage.md`](../app/docs/storage.md#postgres-roadmap-the-seam).

## Gaps

- No point-in-time recovery and no partial-table restore (see restore
  limitations above); on Workers `replace` is best-effort because Durable
  Object transactions are no-ops.
- Encrypted daily host backups and the Settings → Backup view are Node/VPS
  only: Workers has no host backup directory or trigger, so it offers the
  portable NDJSON export (`available:false` in the Backup view).
- On-demand rate limiting (one request per owner account per 30 s) is
  in-memory per process; a restart clears it, and the host trigger still
  serializes actual backup runs with its own `flock`.
- No automatic migration between attachment backends.
- No GC for orphaned payloads after message deletion.
- Raw MIME + decoded store roughly double attachment storage (raw is canonical).
- Outgoing attachments get linked for the composer route and the Agent API send/reply; SMTP-submission
  and agent-API sends stay readable via the raw Sent copy.
- HTTP export is a live, page-batched export, not a point-in-time snapshot — use
  the VPS CLI for consistency.
