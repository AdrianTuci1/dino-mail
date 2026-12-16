#!/usr/bin/env node
/**
 * Full-install backup for DinoMail.
 *
 * Two targets, one script:
 *
 *   VPS / Node (default)
 *     Snapshots the SQLite store with `VACUUM INTO` (consistent copy, safe while
 *     the app runs), copies the attachments directory when
 *     ATTACHMENTS_STORE=fs, writes a manifest and packs everything into
 *     backups/morrow-backup-<iso>.tar.gz.
 *
 *     node scripts/backup.mjs
 *     node scripts/backup.mjs --db ./data/mail.db --store fs --attachments-dir ./data/attachments
 *     node scripts/backup.mjs --docker app --compose-dir ..   # data volume inside compose
 *
 *   Workers / remote HTTP
 *     GETs /api/admin/backup and saves the NDJSON.gz stream (same bytes the
 *     admin download endpoint serves), then verifies/parses it.
 *
 *     node scripts/backup.mjs --http https://mail.example.com --cookie "morrow_session=…"
 *     BACKUP_COOKIE="morrow_session=…" node scripts/backup.mjs --http https://mail.example.com
 *
 * Notes:
 *   - AUTH_DISABLED=1 deployments need no cookie; production does (send the
 *     session cookie of the owner account; export is owner-only).
 *   - In sqlite mode the attachments ARE part of mail.db, so the DB snapshot is
 *     the whole install. In fs mode the attachments directory is added to the
 *     archive. R2 attachments are not copied by this script; back them up with
 *     `wrangler r2 object get`/the HTTP export (the NDJSON export includes them).
 *   - Exit code 1 on failure; the archive is only kept after verification.
 *   - Rotation keeps the newest --keep archives (default 14) in --out.
 */

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {createGunzip} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';

const USAGE = `Usage: node scripts/backup.mjs [options]

VPS / local (SQLite):
  --db <path>                SQLite file (default: MAIL_DB_PATH or ./data/mail.db)
  --store <sqlite|fs>        attachments backend (default: ATTACHMENTS_STORE or sqlite)
  --attachments-dir <path>   fs attachments dir (default: ATTACHMENTS_DIR or ./data/attachments)
  --docker <service>         use a running docker compose service's data volume
  --compose-dir <path>       directory with docker-compose.yml (default: cwd)
  --docker-db <path>         database path inside the container (default: $MAIL_DB_PATH)
  --docker-attachments <path> attachments dir inside the container (default: /app/data/attachments)

Remote / Workers (HTTP):
  --http <base-url>          GET <base-url>/api/admin/backup (NDJSON.gz)
  --cookie <cookie>          Cookie header, e.g. "morrow_session=…" (default: BACKUP_COOKIE)

Common:
  --out <dir>                output directory (default: BACKUP_DIR or ./backups)
  --keep <n>                 newest archives to keep (default: 14)
  --no-verify                skip post-write verification
  -h, --help                 this help

Examples:
  node scripts/backup.mjs
  node scripts/backup.mjs --http https://mail.example.com --cookie "morrow_session=…" --out /var/backups/dino-mail
`;

/** Timestamp safe for file names: 2026-12-14T01-46-01-000Z. */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function fail(message) {
  console.error(`backup: ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`backup: ${message}`);
}

function parseArgs(argv) {
  const args = {
    out: process.env.BACKUP_DIR ?? 'backups',
    keep: Number(process.env.BACKUP_KEEP ?? 14),
    store: process.env.ATTACHMENTS_STORE ?? 'sqlite',
    cookie: process.env.BACKUP_COOKIE,
    verify: true,
    composeDir: process.cwd(),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) fail(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        console.log(USAGE);
        process.exit(0);
        break;
      case '--http':
        args.http = value();
        break;
      case '--cookie':
        args.cookie = value();
        break;
      case '--db':
        args.db = value();
        break;
      case '--store':
        args.store = value();
        break;
      case '--attachments-dir':
        args.attachmentsDir = value();
        break;
      case '--out':
        args.out = value();
        break;
      case '--keep':
        args.keep = Number(value());
        break;
      case '--docker':
        args.docker = value();
        break;
      case '--compose-dir':
        args.composeDir = value();
        break;
      case '--docker-db':
        args.dockerDb = value();
        break;
      case '--docker-attachments':
        args.dockerAttachments = value();
        break;
      case '--no-verify':
        args.verify = false;
        break;
      default:
        fail(`unknown argument "${arg}" (try --help)`);
    }
  }
  if (!Number.isFinite(args.keep) || args.keep < 0) fail('--keep must be a non-negative number');
  if (args.store !== 'sqlite' && args.store !== 'fs') {
    fail(`--store must be sqlite or fs (got "${args.store}"); r2 installs use --http`);
  }
  return args;
}

/** Runs a command, optionally capturing stdout; fails on a non-zero status. */
function run(command, args, {cwd, capture = false, quiet = false} = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : quiet ? 'ignore' : 'inherit',
  });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = capture ? `\n${(result.stderr ?? '').trim()}` : '';
    fail(`${command} ${args.join(' ')} failed (${result.status})${detail}`);
  }
  return capture ? result.stdout : undefined;
}

/** SQLite identifier/string quoting for the few statements this script writes. */
function sqlString(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Consistent snapshot of a live SQLite database (VACUUM INTO). */
function snapshotSqlite(sourcePath, targetPath) {
  if (!existsSync(sourcePath)) fail(`database not found: ${sourcePath}`);
  const database = new DatabaseSync(sourcePath);
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    rmSync(targetPath, {force: true});
    database.exec(`VACUUM INTO ${sqlString(targetPath)}`);
  } finally {
    database.close();
  }
  verifySqlite(targetPath);
}

/** Integrity + basic counts of a SQLite file; returns counts by table. */
function verifySqlite(databasePath) {
  const database = new DatabaseSync(databasePath);
  try {
    try {
      const row = database.prepare('PRAGMA integrity_check').get();
      const status = row ? Object.values(row)[0] : null;
      if (status !== undefined && status !== null && String(status) !== 'ok') {
        fail(`snapshot failed SQLite integrity_check: ${String(status)}`);
      }
    } catch (error) {
      log(`warning: could not run PRAGMA integrity_check (${error.message}); continuing`);
    }
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map(row => row.name);
    const counts = {};
    for (const table of tables) {
      const quoted = `"${table.replace(/"/g, '""')}"`;
      counts[table] = Number(database.prepare(`SELECT COUNT(*) AS n FROM ${quoted}`).get().n);
    }
    return {tables, counts};
  } finally {
    database.close();
  }
}

/** Counts files and bytes under a directory (fs attachment mode). */
function directoryStats(directory) {
  let files = 0;
  let bytes = 0;
  const walk = current => {
    for (const entry of readdirSync(current, {withFileTypes: true})) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  };
  if (existsSync(directory)) walk(directory);
  return {files, bytes};
}

function writeManifest(stageDir, manifest) {
  writeFileSync(path.join(stageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Packs a staging directory into `archivePath` (needs the system `tar`). */
function packTarGz(stageDir, archivePath) {
  run('tar', ['-czf', archivePath, '-C', stageDir, '.']);
}

function listTarGz(archivePath) {
  return run('tar', ['-tzf', archivePath], {capture: true})
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

/** Deletes all but the newest `keep` backups in `outDir`. */
function rotate(outDir, keep) {
  const entries = readdirSync(outDir)
    .filter(name => /^morrow-backup-.+\.(?:tar\.gz|ndjson(?:\.gz)?)$/.test(name))
    .sort()
    .reverse();
  for (const name of entries.slice(keep)) {
    rmSync(path.join(outDir, name), {force: true});
    log(`rotated out ${name}`);
  }
}

/** Local/VPS backup: snapshot SQLite + optional fs attachments, then tar.gz. */
function backupLocal(args) {
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, {recursive: true});
  const runId = stamp();
  const stageDir = path.join(outDir, `.stage-${runId}`);
  mkdirSync(stageDir, {recursive: true});

  let counts = null;
  let directory = null;
  try {
    const databasePath = path.resolve(args.db ?? process.env.MAIL_DB_PATH ?? './data/mail.db');
    log(`snapshotting ${databasePath}`);
    snapshotSqlite(databasePath, path.join(stageDir, 'mail.db'));
    counts = verifySqlite(path.join(stageDir, 'mail.db'));
    log(`snapshot ok: ${counts.tables.length} tables, ${counts.counts.messages ?? 0} messages`);

    if (args.store === 'fs') {
      const attachmentsDir = path.resolve(
        args.attachmentsDir ?? process.env.ATTACHMENTS_DIR ?? './data/attachments',
      );
      if (!existsSync(attachmentsDir)) {
        fail(`ATTACHMENTS_STORE=fs but the attachments directory is missing: ${attachmentsDir}`);
      }
      cpSync(attachmentsDir, path.join(stageDir, 'attachments'), {recursive: true});
      directory = directoryStats(attachmentsDir);
      log(`attachments: ${directory.files} files, ${directory.bytes} bytes`);
    } else {
      log('attachments live in attachment_chunks inside mail.db (sqlite store)');
    }

    writeManifest(stageDir, {
      format: 'morrow-backup-vps',
      version: 1,
      createdAt: new Date().toISOString(),
      mode: 'local',
      store: args.store,
      database: {file: 'mail.db', tables: counts.tables, counts: counts.counts},
      attachments: args.store === 'fs' ? {directory: 'attachments', ...directory} : {inDatabase: true},
    });

    const archivePath = path.join(outDir, `morrow-backup-${runId}.tar.gz`);
    packTarGz(stageDir, archivePath);
    if (args.verify) {
      const entries = listTarGz(archivePath);
      for (const required of ['./mail.db', './manifest.json']) {
        if (!entries.includes(required)) fail(`archive ${archivePath} is missing ${required}`);
      }
      if (args.store === 'fs' && !entries.some(entry => entry.startsWith('./attachments/'))) {
        fail(`archive ${archivePath} has no attachments/ entries`);
      }
      log(`archive verified (${entries.length} entries)`);
    }
    rmSync(stageDir, {recursive: true, force: true});
    rotate(outDir, args.keep);
    log(`wrote ${archivePath} (${statSync(archivePath).size} bytes)`);
    return 0;
  } catch (error) {
    rmSync(stageDir, {recursive: true, force: true});
    throw error;
  }
}

/** Docker-compose backup: snapshot inside the container, copy out, then tar.gz. */
function backupDocker(args) {
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, {recursive: true});
  const runId = stamp();
  const stageDir = path.join(outDir, `.stage-${runId}`);
  mkdirSync(stageDir, {recursive: true});
  const composeDir = path.resolve(args.composeDir);
  const compose = (...rest) => run('docker', ['compose', ...rest], {cwd: composeDir});
  const internalDb = args.dockerDb ?? '/app/data/mail.db';
  const remoteSnapshot = `/tmp/morrow-backup-${runId}.db`;

  try {
    // VACUUM INTO runs inside the running container, so the copy is consistent
    // even with WAL writes in flight and the database path respects the
    // container's environment.
    const code =
      `import {DatabaseSync} from 'node:sqlite';` +
      `const source = process.env.MAIL_DB_PATH || ${JSON.stringify(internalDb)};` +
      `const database = new DatabaseSync(source);` +
      `database.exec("VACUUM INTO ${remoteSnapshot}");` +
      `database.close();`;
    log(`snapshotting ${internalDb} inside docker compose service "${args.docker}"`);
    compose('exec', '-T', args.docker, 'node', '--input-type=module', '-e', code);
    compose('cp', `${args.docker}:${remoteSnapshot}`, path.join(stageDir, 'mail.db'));
    compose('exec', '-T', args.docker, 'rm', '-f', remoteSnapshot);
    const counts = verifySqlite(path.join(stageDir, 'mail.db'));
    log(`snapshot ok: ${counts.tables.length} tables, ${counts.counts.messages ?? 0} messages`);

    let directory = null;
    if (args.store === 'fs') {
      const internalAttachments = args.dockerAttachments ?? '/app/data/attachments';
      compose('cp', `${args.docker}:${internalAttachments}`, path.join(stageDir, 'attachments'));
      directory = directoryStats(path.join(stageDir, 'attachments'));
      log(`attachments: ${directory.files} files, ${directory.bytes} bytes`);
    }

    writeManifest(stageDir, {
      format: 'morrow-backup-vps',
      version: 1,
      createdAt: new Date().toISOString(),
      mode: 'docker',
      service: args.docker,
      store: args.store,
      database: {file: 'mail.db', tables: counts.tables, counts: counts.counts},
      attachments: args.store === 'fs' ? {directory: 'attachments', ...directory} : {inDatabase: true},
    });

    const archivePath = path.join(outDir, `morrow-backup-${runId}.tar.gz`);
    packTarGz(stageDir, archivePath);
    if (args.verify) {
      const entries = listTarGz(archivePath);
      for (const required of ['./mail.db', './manifest.json']) {
        if (!entries.includes(required)) fail(`archive ${archivePath} is missing ${required}`);
      }
      log(`archive verified (${entries.length} entries)`);
    }
    rmSync(stageDir, {recursive: true, force: true});
    rotate(outDir, args.keep);
    log(`wrote ${archivePath} (${statSync(archivePath).size} bytes)`);
    return 0;
  } catch (error) {
    rmSync(stageDir, {recursive: true, force: true});
    throw error;
  }
}

/** HTTP GET of /api/admin/backup straight to disk (no fetch decompression). */
function downloadBackup(args) {
  const base = args.http.replace(/\/+$/, '');
  const url = `${base}/api/admin/backup`;
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, {recursive: true});
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const headers = {
      accept: 'application/x-ndjson',
      'accept-encoding': 'gzip',
      'user-agent': 'dino-mail-backup-script/1',
    };
    if (args.cookie) headers.cookie = args.cookie;
    log(`downloading ${url}`);
    const request = client.get(url, {headers}, response => {
      if (response.statusCode !== 200) {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          if (body.length < 2000) body += chunk;
        });
        response.on('end', () => {
          const hint =
            response.statusCode === 401
              ? ' (sign in as the owner and pass --cookie "morrow_session=…")'
              : response.statusCode === 403
                ? ' (the session role needs backup.manage; owner only)'
                : '';
          reject(
            new Error(
              `GET ${url} returned HTTP ${response.statusCode}${hint}: ${body.trim().slice(0, 500)}`,
            ),
          );
        });
        return;
      }
      const disposition = response.headers['content-disposition'] ?? '';
      const match = /filename="([^"]+)"/.exec(disposition);
      const fileName = match ? match[1] : `morrow-backup-${stamp()}.ndjson.gz`;
      const filePath = path.join(outDir, path.basename(fileName));
      const output = createWriteStream(filePath);
      response.pipe(output);
      output.on('error', reject);
      output.on('finish', () => {
        const gzipped = (response.headers['content-encoding'] ?? '').includes('gzip');
        resolve({filePath, gzipped});
      });
    });
    request.on('error', reject);
    request.setTimeout(120_000, () => request.destroy(new Error('request timed out')));
  });
}

/**
 * Parses (and optionally fully validates) an NDJSON backup stream.
 *
 * Returns counters, verifies the manifest is first, `end` is last, and — when
 * `verify` is set — that every attachment's chunk bytes hash back to its declared
 * sha256.
 */
async function verifyNdjson(filePath, {gzipped, verify}) {
  const input = gzipped ? createReadStream(filePath).pipe(createGunzip()) : createReadStream(filePath);
  const lines = createInterface({input, crlfDelay: Infinity});
  const stats = {
    lines: 0,
    tables: 0,
    rows: 0,
    attachments: 0,
    attachmentChunks: 0,
    missingAttachments: 0,
    manifest: null,
    end: null,
  };
  let current = null; // {sha256, size, bytes, hash}
  const finalize = () => {
    if (!current) return;
    if (verify) {
      if (current.bytes !== current.size) {
        throw new Error(
          `attachment ${current.sha256}: exported ${current.bytes} bytes, manifest says ${current.size}`,
        );
      }
      const digest = current.hash.digest('hex');
      if (digest !== current.sha256) {
        throw new Error(`attachment ${current.sha256}: content hash mismatch (${digest})`);
      }
    }
    current = null;
  };
  for await (const rawLine of lines) {
    const text = rawLine.trim();
    if (text.length === 0) continue;
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      throw new Error(`invalid JSON on line ${stats.lines + 1}: ${text.slice(0, 200)}`);
    }
    stats.lines += 1;
    if (stats.lines === 1) {
      if (record.type !== 'manifest') throw new Error('backup does not start with a manifest line');
      stats.manifest = record;
      stats.tables = Array.isArray(record.tables) ? record.tables.length : 0;
      continue;
    }
    switch (record.type) {
      case 'row':
        stats.rows += 1;
        break;
      case 'attachment':
        finalize();
        stats.attachments += 1;
        current = {sha256: record.sha256, size: record.size, bytes: 0, hash: createHash('sha256')};
        break;
      case 'attachment_chunk': {
        if (!current || current.sha256 !== record.sha256) {
          finalize();
          current = {sha256: record.sha256, size: -1, bytes: 0, hash: createHash('sha256')};
        }
        const chunk = Buffer.from(record.data, 'base64');
        current.hash.update(chunk);
        current.bytes += chunk.length;
        stats.attachmentChunks += 1;
        break;
      }
      case 'attachment_error':
        finalize();
        stats.missingAttachments += 1;
        break;
      case 'end':
        finalize();
        stats.end = record;
        break;
      default:
        // Unknown line types are ignored for forward compatibility.
        break;
    }
  }
  finalize();
  if (!stats.manifest) throw new Error('backup has no manifest line');
  if (stats.end === null) throw new Error('backup has no end line (truncated download?)');
  if (stats.end.rows !== stats.rows) {
    throw new Error(`end line says ${stats.end.rows} rows, parsed ${stats.rows}`);
  }
  if (stats.end.attachments !== stats.attachments) {
    throw new Error(`end line says ${stats.end.attachments} attachments, parsed ${stats.attachments}`);
  }
  if (verify && stats.end.attachmentChunks !== stats.attachmentChunks) {
    throw new Error(`end line says ${stats.end.attachmentChunks} chunks, parsed ${stats.attachmentChunks}`);
  }
  return stats;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.http) {
    const {filePath, gzipped} = await downloadBackup(args);
    log(`wrote ${filePath} (${statSync(filePath).size} bytes${gzipped ? ', gzip' : ''})`);
    if (args.verify) {
      const stats = await verifyNdjson(filePath, {gzipped, verify: true});
      log(
        `verified: ${stats.tables} tables, ${stats.rows} rows, ` +
          `${stats.attachments} attachments (${stats.attachmentChunks} chunks, ` +
          `${stats.missingAttachments} missing)`,
      );
    }
    rotate(path.resolve(args.out), args.keep);
    return 0;
  }
  return args.docker ? backupDocker(args) : backupLocal(args);
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
