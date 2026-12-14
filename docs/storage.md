# Attachments, export and backup (operations)

Morrow keeps the raw MIME of every message canonical in SQLite, and stores the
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

# backup script defaults (optional)
BACKUP_DIR=./backups
BACKUP_KEEP=14
```

Workers: set `"ATTACHMENTS_STORE"` in the `vars` block of
[`app/wrangler.jsonc`](../app/wrangler.jsonc) and deploy. Local `wrangler dev`
can also pass `--var ATTACHMENTS_STORE:sqlite`.

### R2 on Workers

```bash
cd app
wrangler r2 bucket create morrow-attachments
```

Uncomment in `app/wrangler.jsonc`:

```jsonc
"r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "morrow-attachments" }]
```

and set `"ATTACHMENTS_STORE": "r2"` in `vars`, then:

```bash
wrangler deploy
wrangler r2 object list morrow-attachments   # after one message with an attachment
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

Two paths, same logical data:

### HTTP export (Workers, or any remote install)

```
GET /api/admin/backup
```

- Owner/admin session (`admin.access`), i.e. the same login as the app.
- Streams NDJSON, gzip when `Accept-Encoding: gzip`.
- `Content-Disposition: attachment; filename="morrow-backup-<iso>.ndjson.gz"`.
- Format: manifest line, one line per table row, attachment metadata line +
  1 MiB base64 chunk lines per stored payload, `end` totals line. Full spec:
  [`app/docs/storage.md`](../app/docs/storage.md#ndjson-format-version-1).

CLI alternative (downloads the same bytes and verifies them, including
re-hashing every attachment):

```bash
cd app
node scripts/backup.mjs --http https://mail.example.com \
  --cookie "morrow_session=<owner/admin cookie>" \
  --out /var/backups/morrow
# → /var/backups/morrow/morrow-backup-<iso>.ndjson.gz
```

On a dev/`AUTH_DISABLED=1` instance no cookie is needed. Productive instances
require the cookie: copy it from the browser devtools (Application → Cookies →
`morrow_session`) or log in as an owner/admin and use that session.

### VPS export (consistent SQLite snapshot)

`app/scripts/backup.mjs` uses `VACUUM INTO` for a consistent copy while the app
is running, verifies `PRAGMA integrity_check`, packs a `tar.gz` with a manifest,
and rotates old archives:

```bash
cd app

# sqlite store (default): attachments are inside mail.db
node scripts/backup.mjs        # or: pnpm backup
node scripts/backup.mjs
node scripts/backup.mjs --db /srv/morrow/data/mail.db --out /var/backups/morrow

# fs store: also packs the attachment directory
node scripts/backup.mjs --store fs --attachments-dir /srv/morrow/data/attachments

# default docker deployment: data volume is inside the container
node scripts/backup.mjs --docker app --compose-dir .. --store sqlite
```

Output: `morrow-backup-<iso>.tar.gz` with `mail.db`, `manifest.json` and (fs
mode) `attachments/`. `--keep N` prunes older archives (default 14).

Daily cron:

```cron
17 3 * * * cd /srv/morrow/app && node scripts/backup.mjs --docker app --compose-dir .. --store sqlite >> /var/log/morrow-backup.log 2>&1
```

### Restore

1. Stop the app (`docker compose stop app`).
2. sqlite store: extract `mail.db` from the archive over `/app/data/mail.db` and
   remove `mail.db-wal` / `mail.db-shm` next to it.
3. fs store: extract `attachments/` back to `ATTACHMENTS_DIR`.
4. Start the app; check `GET /api/health` and open a message with an attachment.
5. Workers: no import command yet — keep the NDJSON.gz export as the DR
   artifact (see Gaps).

A database restored without its fs attachments (or the reverse) is still usable:
reads fall back to the raw MIME. Nothing is lost as long as `mail.db` (or the
NDJSON export) is safe.

## Switching the attachment backend

Reads keep working after a switch (raw-MIME fallback), but payloads are **not
migrated automatically**: the new backend will not have the old sha256 objects,
so old attachments are served by re-parsing the raw. To move bytes, copy each
`attachment_blobs.sha256` payload to the new backend (or restore into a fresh
install with the desired backend). A migration command is not part of this
phase.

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

- No automated restore/import tool yet (manual VPS restore documented above;
  Workers has none).
- No automatic migration between attachment backends.
- No GC for orphaned payloads after message deletion.
- Raw MIME + decoded store roughly double attachment storage (raw is canonical).
- Outgoing attachments get linked for the composer route and the Agent API send/reply; SMTP-submission
  and agent-API sends stay readable via the raw Sent copy.
- HTTP export is a live, page-batched export, not a point-in-time snapshot — use
  the VPS CLI for consistency.
