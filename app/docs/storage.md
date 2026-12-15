# Attachments, export and backup

Attachments are a first-class, switchable, **content-addressed store**; the raw
MIME stays canonical and every existing reader/IMAP contract keeps working. The
same export code backs the admin HTTP endpoint and the VPS backup script.

Status: Phase 1 (sqlite / fs / r2 + full-install export **and restore**). Postgres is
**not** implemented; the seam and roadmap are at the bottom of this page on purpose.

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
6. **Backups round-trip.** The NDJSON export is importable: `merge` is
   `INSERT OR IGNORE` (never clobbers live mail, replaying is a no-op) and
   `replace` restores an exact copy. Attachment bytes are SHA-256-verified before
   they are written through the same `AttachmentStore` the reader uses, so a
   restore into an fs/R2 install produces the same objects an ingest would.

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
| `RESTORE_COOKIE` | Node env | `BACKUP_COOKIE` | default `--cookie` for `restore.mjs --http` |
| `RESTORE_MAX_BYTES` | Node env / Worker var | `2147483648` (2 GiB) | cap on decoded NDJSON bytes accepted by the restore endpoint/CLI |
| `RESTORE_MAX_LINE_BYTES` | Node env / Worker var | `67108864` (64 MiB) | cap on one NDJSON line (`messages.raw` makes rows big) |
| `RESTORE_MAX_ATTACHMENT_BYTES` | Node env / Worker var | `268435456` (256 MiB) | cap on one reassembled attachment (`put()` needs it in memory) |

### R2 setup (Workers)

```bash
cd app
wrangler r2 bucket create dino-mail-attachments

# wrangler.jsonc: add under "vars": "ATTACHMENTS_STORE": "r2"
# and uncomment the r2_buckets block:
#   "r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "dino-mail-attachments" }]

wrangler deploy
wrangler r2 object list dino-mail-attachments   # after a test message with an attachment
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

The `morrow-backup-<iso>` file name and the `morrow-backup` manifest `format`
are legacy identifiers kept across the Dino-Mail rename so backups written
before the rename still validate and restore.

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
- The format is importable: apply the `row` lines (`INSERT OR IGNORE` for
  `merge`), decode `$blob`/`$bigint`, reassemble each attachment and write it
  through the configured `AttachmentStore` keyed by `sha256`. The reverse
  direction is `storage/restore.ts`; `scripts/restore.mjs` is the CLI.

Consistency: the HTTP endpoint is a live export (batched queries, no snapshot),
best-effort under concurrent writes. On a VPS prefer `scripts/backup.mjs`, which
takes a consistent `VACUUM INTO` snapshot first.

### `app/scripts/backup.mjs`

No dependencies (Node 22+, uses `node:sqlite` + system `tar`).

```bash
# VPS / local, sqlite store: consistent snapshot of mail.db → tar.gz
node scripts/backup.mjs        # or: pnpm backup
node scripts/backup.mjs
node scripts/backup.mjs --db /srv/dino-mail/data/mail.db --out /var/backups/dino-mail

# fs store: also copies the sharded attachment directory into the archive
node scripts/backup.mjs --store fs --attachments-dir /srv/dino-mail/data/attachments

# data volume lives inside docker compose (default VPS deployment)
node scripts/backup.mjs --docker app --compose-dir .. --store sqlite

# Workers / remote: download the same NDJSON.gz the admin endpoint streams
node scripts/backup.mjs --http https://mail.example.com \
  --cookie "morrow_session=<owner/admin session cookie>" --out /var/backups/dino-mail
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
17 3 * * * cd /srv/dino-mail/app && node scripts/backup.mjs --docker app --compose-dir .. >> /var/log/dino-mail-backup.log 2>&1
```

### Restore / import

The importer is `src/server/storage/restore.ts` (engine), exposed as
`POST /api/admin/restore` (HTTP) and `scripts/restore.mjs` (CLI). It accepts the
NDJSON format above, optionally gzipped, and replays it into the store.

#### Modes and conflict policy

| Mode | What it does | Use it when |
| --- | --- | --- |
| `merge` (default) | Every row is `INSERT OR IGNORE`d; existing rows win. Importing the same backup twice is a no-op. Attachment payloads are de-duplicated by content address (`put()`), so bytes are never rewritten either. | restoring lost messages into a live install, or replaying after a partially failed import |
| `replace` | First deletes the rows of every table declared in the backup, then inserts. Restores an exact copy of the source installation. Requires `--yes` in the CLI. | disaster recovery into a fresh install, or rolling back to a known-good snapshot |
| `dryRun` | Parses and validates everything, verifies every attachment's SHA-256/size, checks the target schema and reports counts, but writes nothing (no transaction, no DDL, no `put()`). For `replace` it reports the rows that *would* be deleted. | before any real restore |

Conflict policy details:

- **Live mail always wins in `merge`.** A row that already exists (same primary
  key or unique index) is skipped; the response's `skipped` map counts them.
- **`merge` refuses to create invisible mail.** After the rows are applied, the
  engine checks for rows that would point at missing accounts/mailboxes/messages
  (for example when a backup from a *different* installation is merged into a
  fresh install whose seeded account has another id/email). If any were
  introduced, the transaction is rolled back and the error points at
  `mode=replace`.
- **Merging a full backup into a fresh install therefore needs `replace`.** That
  is also the only mode that restores an account's password hash, sessions, UID
  counters and settings exactly.
- **Accounts/sessions are data like any other table.** `replace` can invalidate
  the session you are restoring with; sign in again with the restored
  credentials. On Node, restart the app after a `replace` so module-level
  defaults captured at boot (the seeded default account, calendar owner) point at
  the restored rows — the response adds a warning when that is the case.

#### Integrity checks (all modes)

- Manifest: first line, `format: "morrow-backup"`, supported `version`,
  well-formed `tables` list.
- Totals: `end` must be the last line, no trailing content, and its
  `tables/rows/attachments/attachmentChunks/missingAttachments` must match what
  was parsed. Every table's row count must match its manifest entry — a truncated
  download is rejected even when the `end` line is missing.
- Values: unknown columns (schema drift), missing `NOT NULL` columns, invalid
  `$blob`/`$bigint` encodings, non-canonical base64, invalid SHA-256 addresses
  and out-of-order chunks are rejected with the offending **line number**.
- Attachments: bytes are reassembled and hashed; the SHA-256 **and** byte length
  must match the `attachment` line before `put()` is called. Payloads the backup
  itself could not export (`attachment_error` lines) are reported under
  `attachments.missing` and the mail stays readable via the raw-MIME fallback.
- Target: the response reports `tables` (rows in the backup), `skipped` (already
  present), `deleted` (`replace`) and a `checksum` — SHA-256 of the NDJSON lines —
  so the operator can compare runs.

#### HTTP endpoint (Workers and remote VPS)

```
POST /api/admin/restore?mode=merge|replace&dryRun=0|1
Authorization: session cookie; role owner/admin (admin.access)
Content-Encoding: gzip            (optional; the body is streamed and gunzipped)
```

The body is the NDJSON export exactly as `GET /api/admin/backup` or
`backup.mjs --http` wrote it (`.ndjson` or `.ndjson.gz` without re-compressing).
It is streamed, never buffered, and capped at `RESTORE_MAX_BYTES` (2 GiB) of
decoded NDJSON. `dryRun=1` (or `?dryRun`) validates without writing.

Response `200`:

```jsonc
{"ok":true,"mode":"merge","dryRun":false,"runtime":"node",
 "manifest":{"format":"morrow-backup","version":1,"createdAt":"…","runtime":"node","store":{…},"tables":[…]},
 "tables":{"messages":3,"mailboxes":2,…},   // rows in the backup
 "skipped":{"messages":0,…},                 // rows already present (merge)
 "deleted":{"messages":0,…},                 // replace (planned in a dry run)
 "rows":16,
 "attachments":{"stored":2,"verified":2,"missing":0},
 "attachmentStore":"sqlite (attachment_chunks)",
 "bytes":6519898,"checksum":"<sha256 of the NDJSON lines>",
 "warnings":[],"errors":[],"durationMs":44}
```

Failures use the same shape with `ok: false`, `errors: ["line 123: …"]` and an
`error` code: `400` for `invalid_backup`, `unsupported_version`,
`manifest_mismatch`, `target_schema`, `references_missing`; `413` for
`too_large` (`RESTORE_MAX_BYTES`, per-line or per-attachment cap); `503` for
`attachments_unavailable` (misconfigured `ATTACHMENTS_STORE`); `401`/`403` from
the session guard.

On Node the whole restore is one `BEGIN IMMEDIATE`/`COMMIT` transaction, so a
rejected backup leaves the database untouched. **On Workers the Durable Object
SQL layer has no transactions** (`worker/sqlite.ts` maps `BEGIN`/`COMMIT` to
no-ops): `merge` is safe because it is idempotent and a replay converges, while
`replace` is best-effort — an interrupted `replace` can leave a partially wiped
installation that needs the same restore re-run. The response warns about this.

#### `scripts/restore.mjs`

No dependencies (Node 22+, `node:sqlite` + system `tar`), the mirror image of
`scripts/backup.mjs`:

```bash
cd app

# Validate a backup against a target database without writing (always do this first)
node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….ndjson.gz --dry-run

# Incremental recovery into a live install (INSERT OR IGNORE, never overwrites)
node scripts/restore.mjs --file …ndjson.gz
node scripts/restore.mjs --file …ndjson.gz --db /srv/dino-mail/data/mail.db   --store fs --attachments-dir /srv/dino-mail/data/attachments

# Exact restore into a fresh install (deletes the backup's tables first)
node scripts/restore.mjs --file …ndjson.gz --mode replace --yes

# Workers / remote over HTTP (the server does the restore through AttachmentStore)
node scripts/restore.mjs --http https://mail.example.com --file …ndjson.gz   --cookie "morrow_session=<owner/admin cookie>" --dry-run
node scripts/restore.mjs --http https://mail.example.com --file …ndjson.gz   --cookie "morrow_session=<owner/admin cookie>" --mode replace --yes

# A .tar.gz from backup.mjs is a full SQLite snapshot: extract it over --db
# (stop the app first; --yes is required, there is no merge for snapshots)
node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….tar.gz --yes
```

Behavior:

- `.ndjson` / `.ndjson.gz` / `.tar.gz` inputs are detected by content (gzip +
  tar probe) and extension; a `.tar.gz` that contains an `.ndjson` export is
  imported as that export, a `mail.db` snapshot is copied over `--db` after
  `PRAGMA integrity_check` and a manifest-count comparison.
- Local NDJSON imports restore attachment bytes into the **configured backend
  layout** (`--store sqlite` chunk rows, or `--store fs` files under
  `ATTACHMENTS_DIR`); R2 installs must use `--http` because only the server has
  the binding. The script creates the attachment catalog tables if the target
  database does not have them yet (same DDL as `catalog.ts`).
- `--skip-attachments` restores database rows only (payload hashes are still
  verified); the reader falls back to the raw MIME for the missing payloads.
- `--mode replace` and `.tar.gz` restores refuse to run without `--yes`.
- Exit code 0 = restored or dry run verified; 1 = rejected with a message and —
  on the local SQLite path — a rollback.
- Stop the app for a local restore (it holds the database), and restart it after
  a `replace`/snapshot restore so it reopens the restored data.

#### Known restore limitations

- **No point-in-time recovery.** The backup is a copy of the database at export
  time; there is no WAL/redo log to replay to an arbitrary moment.
- **No partial table restore in `replace`.** It restores or wipes exactly the
  tables present in the backup. Tables that exist only in the target (a newer
  schema) are left alone; tables declared in the backup that the target does not
  have yet are skipped with a warning (see below).
- **Lazily created tables are not re-created by the importer.** A fresh install
  has no `imap_mailbox_uidnext` until the IMAP layer first reports a UIDNEXT;
  its rows are skipped with a warning and the counter self-heals from
  `messages.uid` (`MAX(uid)+1`). Start the app once and re-run if you need the
  stored counter (it can be higher than `MAX(uid)+1` after expunges).
- **Lazy schema migrations must have run in the target first.** Some
  columns/tables are created on first use (for example the admin account columns
  in `mail/api.ts` and `imap_mailbox_uidnext`); a backup that contains them is
  rejected with a `target_schema` error naming the table/column/line. Start the
  app and exercise the feature once (or upgrade it), then restore.
- **Attachments are reassembled in memory** (one at a time, bounded by
  `RESTORE_MAX_ATTACHMENT_BYTES`) because `AttachmentStore.put()` is not
  streaming; a payload above the cap is rejected rather than half-written.
- **A live restore holds the SQLite write lock** for the duration; run it in a
  maintenance window. Raw sizes are bounded only by disk.
- **SMTP submission attachments are linked** to the Sent copy like composer sends;
  the composer caps still apply (oversized submission → SMTP 552).
- **fs payloads are not transactional with the database.** A crash between the
  file write and the catalog row is repaired by the store's size check on the
  next write; a re-run of the same restore converges.

## Switching backends

Blobs are **not** migrated automatically by flipping `ATTACHMENTS_STORE`. Existing
links keep pointing at `sha256` values and the reader falls back to raw MIME, so
mail stays readable — but the new backend will not have the objects. Copy first:

```bash
cd app
pnpm attachments migrate --to fs --to-dir /app/data/attachments [--dry-run]
# then set ATTACHMENTS_STORE=fs + ATTACHMENTS_DIR and restart
```

`migrateAttachments()` in `src/server/storage/migrate.ts` walks the shared catalog
(backend-agnostic: sqlite/fs/r2 through the factory), SHA-256-verifies each source
payload, writes it with `put()` (dedupe makes re-runs idempotent), then re-reads
and re-hashes the copy. The source is never deleted, so flipping the env var back
is the rollback. `r2` needs the Worker binding: use export/restore for it.

## Maintenance: GC and migration

`src/server/storage/gc.ts`:

- `collectOrphans({graceHours?, now?, env?})` — read-only report: catalog counts,
  unlinked blobs (all / eligible after the grace period), dead links whose message
  row is gone, and stray chunk rows with no catalog blob.
- `deleteOrphans({dryRun?, graceHours?, env?, store?})` — deletes dead links,
  eligible payloads through `AttachmentStore.delete()` (sqlite chunks / fs file /
  R2 object) plus leftover chunk rows. `dryRun` writes nothing and never builds a
  store; per-target failures land in `errors` and the run continues.
- `attachmentStats({...})` — the numbers behind `pnpm attachments stats`.

`src/server/storage/migrate.ts`:

- `migrateAttachments({from, to, dryRun?, env?, fromDir?, toDir?, onProgress?})` —
  returns `{total, copied, copiedBytes, alreadyPresent, verified, missing[],
  failed[], wouldCopy?}`. Throws only for configuration problems (unknown backend,
  missing R2 binding, source === target).

CLI: `app/scripts/attachments.mjs` (`pnpm attachments`, subcommands
`stats|gc|migrate`), loading the TypeScript layer through `tsx`. The old backend
is not pruned by a migration; reclaim it by hand after the flip.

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
- **Restore is not a point-in-time recovery.** It replays a database copy; there
  is no WAL replay to a chosen instant, and `replace` on Workers is best-effort
  because Durable Object transactions are no-ops (use `merge`, which is
  idempotent, or restore before serving traffic).
- **The Worker export can name runtime-internal tables.** `backupTableNames()`
  exports everything in `sqlite_master` that is not `sqlite_%`; on a local
  Workers runtime that includes the runtime's own bookkeeping table
  (`__miniflare_do_name`). A restore replays it like any other table, which is
  harmless but noisy. Filter runtime tables in a future export phase.
- **Local `wrangler dev` returned the gzip export twice-encoded** (`GET
  /api/admin/backup` with `Accept-Encoding: gzip` yielded gzip(gzip(NDJSON))).
  `scripts/restore.mjs` unwraps extra gzip layers (local files and `--http`
  uploads), and the restore engine accepts a normally gzipped body, so the loop
  works; verify this on a real deployment and, if it reproduces, fix the export
  gzip negotiation in `backup-routes.ts`/`worker.ts` (outside this phase).
- **Lazily created tables are skipped with a warning on a fresh install** (see
  the restore limitations above); an NDJSON restore through `merge` also refuses
  to create mail that would be invisible because account/mailbox identity rows
  conflicted — use `replace` for cross-install recovery.
