# Attachments, export and backup

Attachments are a first-class, switchable, **content-addressed store**; the raw
MIME stays canonical and every existing reader/IMAP contract keeps working. The
same export code backs the admin HTTP endpoint and the VPS backup script.

Status: Phase 1 (sqlite / fs / r2 + full-install export). Postgres is **not**
implemented; the seam and roadmap are at the bottom of this page on purpose.

---

## Invariants

1. **Raw MIME is canonical.** `messages.raw` is written exactly as ingest
   received it and is never rewritten by the attachment code. IMAP `BODY[]`,
   `BODYSTRUCTURE`, the reader fallback and third-party tools keep reading it.
2. **Attachments are content-addressed.** Bytes are hashed with SHA-256; the
   same payload across messages/accounts is stored once and linked per message
   part in `message_attachments`.
3. **Storing never loses a message.** Ingest commits the message row first, then
   tries the attachment backend per part. Any failure is logged and the message
   is kept; the reader later falls back to parsing the raw MIME.
4. **One code path for Node and Workers.** The store talks to the shared `db`
   import (`node:sqlite` on Node, the Durable Object SQLite shim on Workers via
   the `node:sqlite` alias in `wrangler.jsonc`), so there is no forked logic.
5. **The reader degrades, it never breaks.** Every read prefers the store and
   falls back to raw parsing when the catalog has no link, the backend lost the
   bytes, or the backend is misconfigured.

## Adapter matrix

`ATTACHMENTS_STORE` selects the backend. The *catalog* (what exists, what it is
called, which message part uses it) is always in the shared SQLite database.

| Value | Bytes live in | Catalog | Node/VPS | Workers (DO) | Notes |
| --- | --- | --- | --- | --- | --- |
| `sqlite` (default) | `attachment_chunks` rows | SQLite | yes | yes | 1 MiB chunks (`ATTACHMENT_CHUNK_SIZE`) so a big attachment is never one row; `VACUUM INTO` snapshots it together with the rest of `mail.db` |
| `fs` | files under `ATTACHMENTS_DIR`, sharded `<ab>/<cd>/<sha256>` | SQLite | yes | no | for operators who want a plain directory; the Worker has no writable filesystem (`put` fails cleanly, ingest keeps the message) |
| `r2` | Cloudflare R2 objects, key = sha256 | DO SQLite | no (needs the binding) | yes | `ATTACHMENTS` binding; object `customMetadata` carries the encoded filename/MIME; reads use the SQLite link row |
| `postgres` | — | — | — | — | **not implemented** in this phase; fails with a roadmap error. See [Postgres](#postgres-roadmap-the-seam) |

The store interface is async even where sqlite/fs are synchronous: that is what
lets the R2 backend (all-async) and a future Postgres adapter share call sites.

```ts
interface AttachmentStore {
  readonly kind: 'sqlite' | 'fs' | 'r2';
  put(input: {content, filename?, mimeType?, index?}): Promise<{sha256, size, mimeType, filename}>;
  get(sha256): Promise<Uint8Array | null>;
  has(sha256): Promise<boolean>;
  chunks?(sha256): AsyncGenerator<Uint8Array>;   // streaming download
  delete(sha256): Promise<void>;
  describe(): string;
}
```

Built by `getAttachmentStore(env?)` (`src/server/storage/attachments.ts`), with a
per-process cache. Bindings win over `process.env`, like `env.ts`.

## Schema

Created lazily on first use (`src/server/storage/catalog.ts`):

```sql
attachment_blobs (
  sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL,
  mime_type TEXT NOT NULL, filename TEXT NOT NULL, created_at INTEGER NOT NULL
);
attachment_chunks (                       -- bytes, sqlite backend only
  sha256 TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL,
  PRIMARY KEY (sha256, seq)
);
message_attachments (                      -- one row per part of one stored copy
  message_id TEXT NOT NULL, sha256 TEXT NOT NULL, part_index INTEGER NOT NULL,
  filename TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL,
  content_id TEXT, disposition TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, part_index)
);
CREATE INDEX message_attachments_sha ON message_attachments(sha256);
```

Write order is chunks/files first, catalog row last. A payload whose chunk count
or file size does not match the catalog is treated as absent (and repaired on
the next write), so a crash mid-write can never serve truncated bytes.

Dedupe keeps the filename/MIME of the *first* message that introduced the bytes
in `attachment_blobs`; per-message names/dispositions live in
`message_attachments`, which is what the reader serves.

## Configuration

| Variable | Where | Default | Meaning |
| --- | --- | --- | --- |
| `ATTACHMENTS_STORE` | Node env / Worker var | `sqlite` | `sqlite`, `fs`, `r2` (or `postgres`, rejected) |
| `ATTACHMENTS_DIR` | Node env | `./data/attachments` | directory for `fs` mode |
| `ATTACHMENTS` | `wrangler.jsonc` `[[r2_buckets]]` | — | R2 bucket binding for `r2` mode (Workers only) |
| `MAIL_DB_PATH` | Node env / compose | `./data/mail.db` | existing SQLite store; holds catalog + sqlite payloads |
| `BACKUP_DIR` | Node env | `./backups` | default output dir of `scripts/backup.mjs` |
| `BACKUP_KEEP` | Node env | `14` | archives kept by the script |
| `BACKUP_COOKIE` | Node env | — | default `--cookie` for HTTP backups |

### R2 setup (Workers)

```bash
cd app
wrangler r2 bucket create morrow-attachments

# wrangler.jsonc: add under "vars": "ATTACHMENTS_STORE": "r2"
# and uncomment the r2_buckets block:
#   "r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "morrow-attachments" }]

wrangler deploy
wrangler r2 object list morrow-attachments   # after a test message with an attachment
```

No extra secret is needed: the binding is injected into the Durable Object's
constructor env and handed to the shared app (`worker.ts` only documents the
binding; the storage factory reads `c.env.ATTACHMENTS`). Attachments received
before the switch stay readable through the raw-MIME fallback; they are *not*
migrated automatically (see [Switching backends](#switching-backends)).

### fs setup (VPS)

```bash
ATTACHMENTS_STORE=fs
ATTACHMENTS_DIR=/app/data/attachments    # must be on the persistent volume
```

The directory is created on first store; sharding keeps any one directory under
~thousands of entries. `scripts/backup.mjs --store fs` copies this directory into
the archive. On Docker the default inside the image is `/app/data/attachments`
(`VOLUME /app/data`), so it rides the same volume as `mail.db`.

## Write path

- **Inbound mail** (`src/server/mail/ingest.ts`): postal-mime has already parsed
  the raw message for the store row; its `attachments[]` are mapped with the
  same 0-based indexes the reader uses (`attachmentPartsFromMime`), persisted,
  then linked. Bounded at `MAX_ATTACHMENTS` (100) parts. Everything is
  best-effort and after the message INSERT/COMMIT.
- **Composer** (`src/server/mail/send-routes.ts`): after `sendMail()` stores the
  Sent copy and returns its id, the route stores the outgoing parts and links
  them to that message. Decoding failures are per-file and non-fatal; the Sent
  copy's raw MIME is still the canonical record.
- **Agent API** (`src/server/agent/reply.ts`): `POST /api/agent/send` and
  `/api/agent/reply` store their outgoing attachments and link them to the Sent
  copy too.
- Not covered yet: attachments sent through the authenticated SMTP submission
  listener are not linked (they remain readable from the raw Sent copy). See Gaps.

## Read path and API contracts

All routes keep their existing session guards (`requireRole('mailboxes.read')`
plus the sharing-permission check through `actingAccount`) and their existing
JSON shapes.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/mail/message/:id/attachments` | metadata list `{messageId, attachments[], count}`. Catalog first (no MIME parse), raw fallback for legacy mail. 404 `not_found` when the message is not in the acting account |
| `GET /api/mail/message/:id/attachments/:index` | JSON `{filename, type, size, contentBase64}` — unchanged; 413 `attachment_too_large` above 8 MiB (use `?download=1`) |
| `…/:index?download=1` (or `?format=raw`) | decoded bytes, `Content-Type`/`Content-Length`/`Content-Disposition` — unchanged |
| `…/:index?download=1&stream=1` | same headers, body streamed in bounded chunks (`attachment_chunks` rows for sqlite, file stream for fs, R2 body stream). The store is existence-checked *before* headers, so a missing payload still falls back to the raw parse instead of a truncated 200 |
| `GET /api/mail/thread/:threadId` | unchanged shape; per-message attachment metadata now prefers the catalog |
| `GET /api/mail/message/:id` | unchanged (no attachment data inline) |

Attachment indexes are stable: they are the 0-based position in the message's
attachment parts, identical in the store, the fallback and the composer.

## Export / backup

### HTTP endpoint (Workers and remote VPS)

```
GET /api/admin/backup
Authorization: session cookie; role owner/admin (admin.access)
Accept-Encoding: gzip          -> gzip body, Content-Disposition: …ndjson.gz
```

Streams NDJSON (gzip negotiated, `Content-Encoding: gzip`), never buffering the
whole store. Response headers:

```
Content-Type: application/gzip            (or application/x-ndjson)
Content-Disposition: attachment; filename="morrow-backup-2026-12-14T01-46-01-000Z.ndjson.gz"
Cache-Control: private, no-store
Vary: Accept-Encoding
```

### NDJSON format (`version: 1`)

```jsonc
{"type":"manifest","format":"morrow-backup","version":1,"createdAt":"…",
 "runtime":"node|workers","store":{"kind":"sqlite","location":"…","error":null},
 "tables":[{"name":"messages","rows":42,"contentExportedAs":null},
           {"name":"attachment_chunks","rows":7,"contentExportedAs":"attachment_chunk"}]}
{"type":"row","table":"messages","row":{"id":"…","raw":"…","seen":1}}
{"type":"row","table":"message_attachments","row":{"message_id":"…","sha256":"…","part_index":0}}
{"type":"attachment","sha256":"…","size":3145728,"mimeType":"application/zip",
 "filename":"big.zip","chunkSize":1048576}
{"type":"attachment_chunk","sha256":"…","seq":0,"data":"<base64>"}
{"type":"attachment_error","sha256":"…","error":"payload missing from the configured attachment backend"}
{"type":"end","tables":24,"rows":123,"attachments":2,"attachmentChunks":4,"missingAttachments":0}
```

- One JSON object per line, LF terminated.
- `attachment_chunks` rows are **not** exported as table rows: their content is
  the backend-neutral `attachment_chunk` stream (`seq` ascending, 1 MiB except
  the last), so an fs/R2 install produces the same attachment section as sqlite.
- SQLite BLOB values are encoded as `{"$blob":"<base64>"}`; integers beyond
  2^53 as `{"$bigint":"…"}`. Text stays a JSON string.
- The manifest is the first line, `end` the last; `end` carries totals.
- The format is designed to be importable (restore is out of scope in this
  phase): apply the `row` lines in table order, decode `$blob`, write attachment
  chunks to the configured backend keyed by `sha256`.

Consistency: the HTTP endpoint is a live export (batched queries, no snapshot),
best-effort under concurrent writes. On a VPS prefer `scripts/backup.mjs`, which
takes a consistent `VACUUM INTO` snapshot first.

### `app/scripts/backup.mjs`

No dependencies (Node 22+, uses `node:sqlite` + system `tar`).

```bash
# VPS / local, sqlite store: consistent snapshot of mail.db → tar.gz
node scripts/backup.mjs        # or: pnpm backup
node scripts/backup.mjs
node scripts/backup.mjs --db /srv/morrow/data/mail.db --out /var/backups/morrow

# fs store: also copies the sharded attachment directory into the archive
node scripts/backup.mjs --store fs --attachments-dir /srv/morrow/data/attachments

# data volume lives inside docker compose (default VPS deployment)
node scripts/backup.mjs --docker app --compose-dir .. --store sqlite

# Workers / remote: download the same NDJSON.gz the admin endpoint streams
node scripts/backup.mjs --http https://mail.example.com \
  --cookie "morrow_session=<owner/admin session cookie>" --out /var/backups/morrow
```

Outputs:

- VPS: `backups/morrow-backup-<iso>.tar.gz` containing `mail.db` (VACUUM INTO
  snapshot, integrity-checked), `attachments/` (fs mode), `manifest.json`
  (format/version/tables/counts/store).
- HTTP: `backups/morrow-backup-<iso>.ndjson.gz` + verification: manifest first,
  `end` last, row/attachment totals match, every attachment rebuilt from its
  chunks hashes back to the declared `sha256`.
- `--keep N` (default 14) prunes older archives in `--out`.
- Non-zero exit and no archive on any failure; staging dirs are cleaned up.

Cron example (daily 03:17):

```cron
17 3 * * * cd /srv/morrow/app && node scripts/backup.mjs --docker app --compose-dir .. >> /var/log/morrow-backup.log 2>&1
```

### Restore (manual, this phase)

1. Stop the app (`docker compose stop app` or the systemd unit).
2. VPS sqlite: extract `mail.db` from the archive over
   `/app/data/mail.db` — **and** delete `mail.db-wal`/`mail.db-shm`, or start
   SQLite on the restored file once to checkpoint it before the app does.
3. VPS fs: extract `attachments/` to `ATTACHMENTS_DIR`.
4. Start the app and check `GET /api/health` plus a message with an attachment.
5. Workers: there is no import command yet (see Gaps). Keep the NDJSON export
   as the disaster-recovery artifact; the sqlite/R2 backends can be re-imported
   by the future importer.

Restoring a *database* backup without its `attachments/` directory (or vice
versa) is safe but degrades: attachment reads fall back to raw MIME, because the
raw is canonical.

## Switching backends

Blobs are **not** migrated automatically. Existing links keep pointing at
`sha256` values, and the reader falls back to the raw MIME when the new backend
does not have them — mail stays readable, only no longer deduplicated/fast.
To migrate, add a copy step (for example: export, then `put()` each catalog
payload with the new backend and keep the same `sha256`), or restore into a
fresh install with the desired backend. A migration CLI is deliberately not part
of this phase.

## Postgres roadmap: the seam

Deliberately out of scope here. What exists now and what a relational adapter
needs:

**The seam (already in place)**

- `AttachmentStore` is async and backend-agnostic (`src/server/storage/attachments.ts`).
  Call sites (ingest, reader, backup) never see SQL.
- The catalog is isolated in `src/server/storage/catalog.ts` (registry, links,
  chunk bookkeeping) and the byte backend in `sqlite-store.ts` / `fs-store.ts` /
  `r2-store.ts`. A Postgres phase replaces (or re-implements) `catalog.ts` and
  adds `postgres-store.ts`; the routes and the NDJSON exporter do not change.
- `ATTACHMENTS_STORE=postgres` already fails with a pointer to this section
  instead of pretending to work.

**Why it needs an async database layer**

Every store in this app opens `node:sqlite` at import time and trusts
synchronous `prepare/get/all/run` (`mail/db.ts`, `catalog.ts`, auth, calendar).
`node:postgres` does not exist; a real driver (`pg`, Postgres.js, a DO/hyperdrive
HTTP proxy) is async. A Postgres attachment backend is straightforward *if*
the catalog access becomes async, but doing that piecemeal would either fork the
store code or block the event loop. The honest sequencing is:

1. **Async catalog interface.** Extract `AttachmentCatalog` with
   `putBlob/getBlob/listBlobs/putLink/listLinks/listChunks/...` async methods;
   keep a synchronous SQLite implementation behind it (the current code,
   wrapped) so Node and Workers keep working unchanged.
2. **Backend column for coexistence.** Add `attachment_blobs.backend`
   (`sqlite|fs|r2|postgres`) so an installation can keep reading old payloads
   while writing new ones to Postgres. `get(sha256)` then routes per row, which
   also gives the migration path for the existing backends.
3. **Postgres schema + transactions.** Same logical tables
   (`attachment_blobs.sha256` PK; `attachment_chunks(sha256, seq, bytes bytea)`
   or a large-object/sidecar reference; `message_attachments` relational, FK to
   messages once the mail store itself moves). `put()` must be one transaction
   (chunks then catalog) instead of the current best-effort order.
4. **Async mail-store decision.** The catalog cannot be Postgres-only while the
   mail tables are sync SQLite and FK-ish joins stay local. Either the whole
   `db` layer becomes async (touches mail/auth/calendar) or Postgres is used as
   *attachment object storage* behind the catalog (bytes only). The latter is the
   smaller first step and still fixes the big-row/backup problem.
5. **Migrations + backup.** Use the NDJSON format above as the migration/restore
   contract; add `scripts/import.mjs` that replays it against the configured
   backend.
6. **Workers parity.** Durable Object SQLite stays the catalog on Workers;
   Postgres there means Hyperdrive/HTTP, so it must be async-only — another
   reason step 1 comes first.

Rejected shortcuts: bundling a synchronous Postgres (WASM/pglite) into the
shared bundle (no DO support, huge isolate), and keeping `attachment_blobs`
sqlite while putting bytes in Postgres (does not solve the sync-catalog problem,
only moves it).

## Gaps / known limitations

- **No restore/import tool yet.** The format is documented and verified, but
  there is no `scripts/import.mjs`; restore is manual (VPS) or unavailable
  (Workers).
- **No automatic backend migration.** Switching `ATTACHMENTS_STORE` is
  readable (raw fallback) but does not copy payloads; old blobs stay in the old
  backend and are not deduplicated against new ones.
- **No orphan GC.** Deleting a message does not delete `attachment_blobs` /
  `attachment_chunks` rows; a later sweep can use `message_attachments` to find
  unreferenced payloads.
- **Attachments live twice.** Raw MIME (canonical) plus decoded bytes in the
  store roughly doubles attachment storage; it is the price of the raw being
  canonical. A future phase could link raw parts *into* the store instead.
- **Outgoing attachments from non-composer paths** (SMTP submission, agent API
  `send`) are not linked into the store; the Sent copy's raw MIME still carries
  them and the reader falls back.
- **IMAP/`BODY[]` still serves `messages.raw`** (by design); it does not read
  the store.
- **Interrupted fs writes** are detected/repaired by size, not by a journal;
  `ATTACHMENTS_STORE=fs` is Node-only by nature.
- **Durable Object limits**: the store chunks values at 1 MiB to stay under
  DO SQL limits, but `messages.raw` itself is still one row (a pre-existing
  limitation for very large messages on Workers; VPS is unaffected).
- **HTTP export is not a snapshot**; use the VPS script when consistency matters.
