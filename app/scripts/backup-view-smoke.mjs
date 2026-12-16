#!/usr/bin/env node
/**
 * Server smoke for Settings → Backup (host backup visibility + on-demand run).
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real auth) with a
 * temp `BACKUP_DIR`, `BACKUP_CONTROL_DIR` and a display-only `BACKUP_KEY_PATH`,
 * seeds fake encrypted archives and drives the owner-only API:
 *
 *   visibility   GET /api/admin/backup/status lists only regular files matching
 *                `(morrow|dino-mail)-backup-<UTC>.tar.gz.enc` (junk names,
 *                directories and symlinks ignored), newest first, with exact
 *                sizes, name-derived UTC createdAt + age, total/limit 20,
 *                schedule/keyPath/keep/dir from env, and the escrow key path
 *                (never its contents — a canary key is asserted absent);
 *   warnings     empty dir → "No automatic backups found yet."; only an archive
 *                older than 26 h → "Latest backup is older than 26 hours.";
 *                no trigger dir → triggerAvailable false + explanation;
 *                no backup dir → available false + archive download 503;
 *   download     GET /api/admin/backup/archives/:name streams the exact bytes
 *                with octet-stream + attachment filename + private, no-store +
 *                nosniff + content-length; traversal, junk, symlink, directory
 *                and missing names are 404 not_found;
 *   authz        unauthenticated 401; a non-owner admin gets 403 on status,
 *                download and run; NDJSON export/restore stay owner-only;
 *   on-demand    POST /api/admin/backup/run writes request.json atomically
 *                (.request.tmp gone, mode 0600, id/requestedAt/requestedBy),
 *                answers 202; second immediate call 429 + Retry-After; a second
 *                owner gets 409 while a request waits; pending → running →
 *                done is read from request.json/status.json, the host's
 *                full-path `file` is normalised to the archive name, a new
 *                archive updates latest/count, and an `error` status is exposed;
 *                the app never writes status.json or deletes request.json;
 *   export       GET /api/admin/backup (NDJSON) is unchanged: 200 for the
 *                owner, 403 for the admin, 401 anonymous;
 *   workers      a child process calls the shared Hono app with an ASSETS
 *                binding (Workers runtime): status is
 *                `{available:false, runtime:'workers', dir:null, …}` with the
 *                Workers warning, download is 503 backup_unavailable and run is
 *                503 backup_trigger_unavailable — without touching the (real,
 *                existing) backup/control dirs.
 *
 * Run from the app directory:
 *
 *   node scripts/backup-view-smoke.mjs
 */

import {randomBytes} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import net from 'node:net';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {gunzipSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `backup-view-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const CONTROL_DIR = path.join(DATA_DIR, 'control');
const STASH_DIR = path.join(DATA_DIR, 'stash');
const KEY_PATH = path.join(DATA_DIR, 'backup.key');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const KEY_CANARY = `CANARY-BACKUP-KEY-${randomBytes(8).toString('hex')}`;

const OWNER_EMAIL = 'owner@backup.test';
const OWNER_PASSWORD = 'owner-pass-1234';
const OWNER2_EMAIL_LOCAL = 'owner2';
const OWNER2_PASSWORD = 'owner2-pass-1234';
const ADMIN_EMAIL_LOCAL = 'backup-admin';
const ADMIN_PASSWORD = 'admin-pass-1234';

const SCHEDULE = 'daily at 03:17 server time';
const KEEP = 9;

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix =
    detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  failures.push(`${name}${suffix}`);
  console.log(`  FAIL ${name}${suffix}`);
  return false;
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function freePorts(count) {
  const ports = new Set();
  while (ports.size < count) ports.add(await freePort());
  return [...ports];
}

async function waitForHttp(url, timeoutMs = 60000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`server did not become ready: ${lastError}`);
}

function cookieFromResponse(response, name) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = new RegExp(`(?:^|[;,\\s])${name}=([^;]+)`).exec(value);
    if (match) return match[1];
  }
  return '';
}

/** `YYYYMMDDTHHMMSSZ` (the stamp both host backup scripts put in archive names). */
function stampFor(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

const ARCHIVE_RE = /^(?:morrow|dino-mail)-backup-\d{8}T\d{6}Z\.tar\.gz\.enc$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Atomically writes JSON into the control dir, like the host trigger does. */
function writeControlJson(name, value) {
  const target = path.join(CONTROL_DIR, name);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  renameSync(tmp, target);
}

function writeArchive(directory, name, bytes, date) {
  const target = path.join(directory, name);
  writeFileSync(target, bytes);
  utimesSync(target, date, date);
  return target;
}

function moveArchivesToStash(names, restore = false) {
  for (const name of names) {
    const from = path.join(restore ? STASH_DIR : BACKUP_DIR, name);
    const to = path.join(restore ? BACKUP_DIR : STASH_DIR, name);
    renameSync(from, to);
  }
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  mkdirSync(BACKUP_DIR, {recursive: true});
  mkdirSync(CONTROL_DIR, {recursive: true});
  mkdirSync(STASH_DIR, {recursive: true});
  // Display-only escrow file: its contents must never leave the host.
  writeFileSync(KEY_PATH, `${KEY_CANARY}\n`, {mode: 0o600});

  // ---- seed fixtures --------------------------------------------------------
  const nowSec = Math.floor(Date.now() / 1000) * 1000;
  const newestDate = new Date(nowSec - 5 * 60 * 1000);
  const midDate = new Date(nowSec - 3 * 60 * 60 * 1000);
  const oldDate = new Date(nowSec - 30 * 60 * 60 * 1000);
  const newestName = `morrow-backup-${stampFor(newestDate)}.tar.gz.enc`;
  const midName = `dino-mail-backup-${stampFor(midDate)}.tar.gz.enc`;
  const oldName = `morrow-backup-${stampFor(oldDate)}.tar.gz.enc`;
  const newestBytes = randomBytes(8192);
  const midBytes = randomBytes(4096);
  const oldBytes = randomBytes(137);
  writeArchive(BACKUP_DIR, newestName, newestBytes, newestDate);
  writeArchive(BACKUP_DIR, midName, midBytes, midDate);
  writeArchive(BACKUP_DIR, oldName, oldBytes, oldDate);

  // Stray names / non-regular entries that must never be listed or downloadable.
  writeFileSync(path.join(BACKUP_DIR, 'notes.txt'), 'not an archive');
  writeFileSync(path.join(BACKUP_DIR, 'evil.tar.gz.enc'), 'not an archive');
  writeFileSync(path.join(BACKUP_DIR, `${newestName}.bak`), 'not an archive');
  writeFileSync(path.join(BACKUP_DIR, 'evil-morrow-backup-20260101T000000Z.tar.gz.enc'), 'x');
  writeFileSync(path.join(BACKUP_DIR, 'morrow-backup-2026121T031700Z.tar.gz.enc'), 'x');
  writeFileSync(path.join(BACKUP_DIR, 'morrow-backup-20261216T031700.tar.gz.enc'), 'x');
  const directoryArchiveName = `morrow-backup-${stampFor(new Date(nowSec - 60 * 60 * 1000))}.tar.gz.enc`;
  mkdirSync(path.join(BACKUP_DIR, directoryArchiveName));
  const symlinkArchiveName = `morrow-backup-${stampFor(new Date(nowSec - 2 * 60 * 60 * 1000))}.tar.gz.enc`;
  symlinkSync(path.join(BACKUP_DIR, newestName), path.join(BACKUP_DIR, symlinkArchiveName));

  const expectedNames = [newestName, midName, oldName];
  const expectedSizes = new Map([
    [newestName, newestBytes.length],
    [midName, midBytes.length],
    [oldName, oldBytes.length],
  ]);
  const expectedTotalBytes = newestBytes.length + midBytes.length + oldBytes.length;

  // ---- disposable server ----------------------------------------------------
  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(
    `disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`,
  );
  console.log(`backup dir: ${BACKUP_DIR}\ncontrol dir: ${CONTROL_DIR}`);

  const env = {...process.env};
  for (const key of [
    'AUTH_DISABLED',
    'IMAP_TLS_MODE',
    'IMAP_STARTTLS',
    'IMAP_TLS_KEY',
    'IMAP_TLS_CERT',
    'RESEND_API_KEY',
    'SMTP_URL',
    'MAIL_FROM',
    'MAIL_FROM_NAME',
    'MAIL_SIGNATURE_TEXT',
    'BOOKING_SLUG',
    'BACKUP_DIR',
    'BACKUP_CONTROL_DIR',
    'BACKUP_KEY_PATH',
    'BACKUP_SCHEDULE',
    'BACKUP_ARCHIVES_KEEP',
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    PORT: String(httpPort),
    SMTP_IN_PORT: String(smtpPort),
    IMAP_PORT: String(imapPort),
    SUBMISSION_PORT: String(submissionPort),
    MAIL_DB_PATH: DB_PATH,
    ADMIN_EMAIL: OWNER_EMAIL,
    ADMIN_NAME: 'Owner',
    SESSION_SECRET,
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    BACKUP_DIR,
    BACKUP_KEY_PATH: KEY_PATH,
    BACKUP_CONTROL_DIR: CONTROL_DIR,
    BACKUP_SCHEDULE: SCHEDULE,
    BACKUP_ARCHIVES_KEEP: String(KEEP),
  });

  const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/node.ts'], {
    cwd: APP_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  const collect = chunk => {
    serverLog += chunk.toString();
    if (serverLog.length > 200000) serverLog = serverLog.slice(-100000);
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);
  const serverExited = new Promise(resolve =>
    server.once('exit', (code, signal) => resolve({code, signal})),
  );

  let db = null;

  try {
    await waitForHttp(`${appUrl}/api/health`);
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const api = async (pathname, {method = 'GET', body, cookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (body !== undefined && !requestHeaders['content-type']) {
        requestHeaders['content-type'] = 'application/json';
      }
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, text, headers: response.headers, response};
    };

    const fetchBinary = async (pathname, {cookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      const response = await fetch(`${appUrl}${pathname}`, {headers: requestHeaders});
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {status: response.status, headers: response.headers, bytes};
    };

    async function login(email, password) {
      const result = await api('/api/auth/login', {method: 'POST', body: {email, password}});
      const session = cookieFromResponse(result.response, SESSION_COOKIE);
      return {...result, session, cookie: session ? `${SESSION_COOKIE}=${session}` : ''};
    }

    async function createMailbox(localPart, name) {
      const created = await api('/api/admin/mailboxes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {localPart, name},
      });
      requireCondition(
        created.status === 201,
        `mailbox ${localPart}: HTTP ${created.status} ${JSON.stringify(created.body)}`,
      );
      return {id: created.body.item.id, address: created.body.item.address};
    }

    async function setPassword(accountId, newPassword) {
      const result = await api(`/api/admin/accounts/${accountId}/password`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {newPassword},
      });
      requireCondition(result.status === 200, `set password failed: ${JSON.stringify(result.body)}`);
    }

    // =========================================================================
    console.log('\n[0] Seed: owner + second owner + non-owner admin (real API)');
    // =========================================================================
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Backup Owner'},
    });
    requireCondition(setup.status === 200, `owner setup failed: ${JSON.stringify(setup.body)}`);
    const ownerLogin = await login(OWNER_EMAIL, OWNER_PASSWORD);
    requireCondition(ownerLogin.status === 200 && ownerLogin.cookie, 'owner login failed');
    const ownerCookie = ownerLogin.cookie;

    const owner2Account = await createMailbox(OWNER2_EMAIL_LOCAL, 'Second Owner');
    db.prepare("UPDATE accounts SET role = 'owner' WHERE id = ?").run(owner2Account.id);
    await setPassword(owner2Account.id, OWNER2_PASSWORD);
    const owner2Login = await login(owner2Account.address, OWNER2_PASSWORD);
    requireCondition(owner2Login.status === 200 && owner2Login.cookie, 'second owner login failed');
    const owner2Cookie = owner2Login.cookie;

    const adminAccount = await createMailbox(ADMIN_EMAIL_LOCAL, 'Backup Admin');
    db.prepare("UPDATE accounts SET role = 'admin' WHERE id = ?").run(adminAccount.id);
    await setPassword(adminAccount.id, ADMIN_PASSWORD);
    const adminLogin = await login(adminAccount.address, ADMIN_PASSWORD);
    requireCondition(adminLogin.status === 200 && adminLogin.cookie, 'admin login failed');
    const adminCookie = adminLogin.cookie;

    // =========================================================================
    console.log('\n[1] Authz: anonymous 401, non-owner admin 403, owner 200');
    // =========================================================================
    {
      const unauthStatus = await api('/api/admin/backup/status');
      check(
        'anonymous GET /api/admin/backup/status → 401 unauthenticated',
        unauthStatus.status === 401 && unauthStatus.body?.error === 'unauthenticated',
        JSON.stringify(unauthStatus.body),
      );
      const unauthDownload = await api(`/api/admin/backup/archives/${newestName}`);
      check(
        'anonymous archive download → 401 unauthenticated',
        unauthDownload.status === 401 && unauthDownload.body?.error === 'unauthenticated',
        JSON.stringify(unauthDownload.body),
      );
      const unauthRun = await api('/api/admin/backup/run', {method: 'POST', body: {}});
      check(
        'anonymous POST /api/admin/backup/run → 401 unauthenticated',
        unauthRun.status === 401 && unauthRun.body?.error === 'unauthenticated',
        JSON.stringify(unauthRun.body),
      );

      const adminStatus = await api('/api/admin/backup/status', {cookie: adminCookie});
      check(
        'non-owner admin GET status → 403 forbidden (backup.manage is owner-only)',
        adminStatus.status === 403 &&
          adminStatus.body?.error === 'forbidden' &&
          adminStatus.body?.action === 'backup.manage' &&
          adminStatus.body?.role === 'admin',
        JSON.stringify(adminStatus.body),
      );
      const adminDownload = await api(`/api/admin/backup/archives/${newestName}`, {
        cookie: adminCookie,
      });
      check(
        'non-owner admin archive download → 403 forbidden (no bytes leak)',
        adminDownload.status === 403 && adminDownload.body?.error === 'forbidden',
        JSON.stringify(adminDownload.body),
      );
      const adminRun = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: adminCookie,
        body: {},
      });
      check(
        'non-owner admin POST run → 403 forbidden and writes no request.json',
        adminRun.status === 403 &&
          adminRun.body?.error === 'forbidden' &&
          !existsSync(path.join(CONTROL_DIR, 'request.json')),
        JSON.stringify(adminRun.body),
      );
    }

    // =========================================================================
    console.log('\n[2] Owner status: archives sorted/sized/aged, env display, no key contents');
    // =========================================================================
    {
      const result = await api('/api/admin/backup/status', {cookie: ownerCookie});
      const body = result.body ?? {};
      check('owner GET /api/admin/backup/status → 200 JSON', result.status === 200, result.status);
      check(
        'status cache headers: private, no-store',
        /private/.test(result.headers.get('cache-control') ?? '') &&
          /no-store/.test(result.headers.get('cache-control') ?? ''),
        result.headers.get('cache-control'),
      );
      check(
        'runtime/availability: node, available, triggerAvailable, dir/keyPath/schedule/keep from env',
        body.runtime === 'node' &&
          body.available === true &&
          body.triggerAvailable === true &&
          body.dir === BACKUP_DIR &&
          body.keyPath === KEY_PATH &&
          body.schedule === SCHEDULE &&
          body.keep === KEEP,
        JSON.stringify({
          runtime: body.runtime,
          available: body.available,
          triggerAvailable: body.triggerAvailable,
          dir: body.dir,
          keyPath: body.keyPath,
          schedule: body.schedule,
          keep: body.keep,
        }),
      );
      check(
        'only regular archive files listed, newest first: [morrow newest, dino-mail mid, morrow old]',
        Array.isArray(body.archives) &&
          JSON.stringify(body.archives.map(row => row.name)) === JSON.stringify(expectedNames),
        JSON.stringify(body.archives),
      );
      check(
        'junk names, directories and symlinks are excluded from archives/count/total',
        body.count === 3 &&
          body.archives.length === 3 &&
          body.totalBytes === expectedTotalBytes &&
          !body.archives.some(row => !ARCHIVE_RE.test(row.name)),
        JSON.stringify({count: body.count, totalBytes: body.totalBytes}),
      );
      check(
        'sizes match the files on disk byte-for-byte',
        body.archives.every(row => row.size === expectedSizes.get(row.name)),
        JSON.stringify(body.archives.map(row => ({name: row.name, size: row.size}))),
      );
      check(
        'createdAt comes from the UTC stamp in each archive name (not request time)',
        body.archives[0]?.createdAt === newestDate.toISOString() &&
          body.archives[1]?.createdAt === midDate.toISOString() &&
          body.archives[2]?.createdAt === oldDate.toISOString(),
        JSON.stringify(body.archives.map(row => row.createdAt)),
      );
      check(
        'ageSeconds: newest ~5 min, mid ~3 h, old ~30 h (non-negative integers)',
        body.archives.every(row => Number.isInteger(row.ageSeconds) && row.ageSeconds >= 0) &&
          body.archives[0].ageSeconds >= 295 &&
          body.archives[0].ageSeconds <= 340 &&
          body.archives[1].ageSeconds >= 3 * 3600 - 10 &&
          body.archives[1].ageSeconds <= 3 * 3600 + 40 &&
          body.archives[2].ageSeconds >= 30 * 3600 - 10 &&
          body.archives[2].ageSeconds <= 30 * 3600 + 40,
        JSON.stringify(body.archives.map(row => row.ageSeconds)),
      );
      check(
        'latest mirrors archives[0] (newest archive, name/size/createdAt/ageSeconds)',
        body.latest !== null &&
          body.latest.name === newestName &&
          body.latest.size === newestBytes.length &&
          body.latest.createdAt === newestDate.toISOString() &&
          body.latest.ageSeconds === body.archives[0].ageSeconds,
        JSON.stringify(body.latest),
      );
      check(
        'fresh archives + writable trigger + populated dir → no warnings',
        Array.isArray(body.warnings) && body.warnings.length === 0,
        JSON.stringify(body.warnings),
      );
      check(
        'request state is idle before any on-demand request',
        body.request?.state === 'idle',
        JSON.stringify(body.request),
      );
      check(
        'status exposes the key PATH but never the key contents (canary absent)',
        body.keyPath === KEY_PATH && !result.text.includes(KEY_CANARY),
        JSON.stringify({keyPath: body.keyPath, canaryLeaked: result.text.includes(KEY_CANARY)}),
      );
    }

    // =========================================================================
    console.log('\n[3] Archive download: exact bytes, headers, traversal/odd names 404');
    // =========================================================================
    {
      const download = await fetchBinary(`/api/admin/backup/archives/${newestName}`, {
        cookie: ownerCookie,
      });
      const headers = download.headers;
      check(
        'owner download of a morrow archive → 200 with the exact bytes',
        download.status === 200 &&
          download.bytes.length === newestBytes.length &&
          Buffer.from(download.bytes).equals(newestBytes),
        JSON.stringify({status: download.status, bytes: download.bytes.length}),
      );
      check(
        'download headers: octet-stream, attachment filename, private no-store, nosniff, content-length',
        headers.get('content-type') === 'application/octet-stream' &&
          headers.get('content-disposition') === `attachment; filename="${newestName}"` &&
          /private/.test(headers.get('cache-control') ?? '') &&
          /no-store/.test(headers.get('cache-control') ?? '') &&
          headers.get('x-content-type-options') === 'nosniff' &&
          headers.get('content-length') === String(newestBytes.length),
        JSON.stringify({
          type: headers.get('content-type'),
          disposition: headers.get('content-disposition'),
          cache: headers.get('cache-control'),
          nosniff: headers.get('x-content-type-options'),
          length: headers.get('content-length'),
        }),
      );
      check(
        'download still carries the shared security headers (CSP, X-Frame-Options)',
        /default-src 'self'/.test(headers.get('content-security-policy') ?? '') &&
          headers.get('x-frame-options') === 'DENY',
        JSON.stringify({
          csp: headers.get('content-security-policy'),
          frame: headers.get('x-frame-options'),
        }),
      );

      const vpsDownload = await fetchBinary(`/api/admin/backup/archives/${midName}`, {
        cookie: ownerCookie,
      });
      check(
        'dino-mail-backup-… archive is downloadable with exact bytes + its own filename',
        vpsDownload.status === 200 &&
          Buffer.from(vpsDownload.bytes).equals(midBytes) &&
          vpsDownload.headers.get('content-disposition') === `attachment; filename="${midName}"`,
        JSON.stringify({status: vpsDownload.status, bytes: vpsDownload.bytes.length}),
      );

      const oddNames = [
        '..%2F..%2Fetc%2Fpasswd',
        '%2e%2e%2fbackup.key',
        '..%5C..%5Cbackup.key',
        'notes.txt',
        'evil.tar.gz.enc',
        `${newestName}.bak`,
        'evil-morrow-backup-20260101T000000Z.tar.gz.enc',
        'morrow-backup-20000101T000000Z.tar.gz.enc',
        directoryArchiveName,
        symlinkArchiveName,
      ];
      let allRejected = true;
      const rejectedDetail = [];
      for (const odd of oddNames) {
        const result = await api(`/api/admin/backup/archives/${odd}`, {cookie: ownerCookie});
        const ok = result.status === 404 && result.body?.error === 'not_found';
        if (!ok) {
          allRejected = false;
          rejectedDetail.push({odd, status: result.status, body: result.body});
        }
      }
      check(
        'traversal, junk, symlink, directory and missing archive names → 404 not_found',
        allRejected,
        JSON.stringify(rejectedDetail),
      );
      const keyLeak = await fetchBinary('/api/admin/backup/archives/backup.key', {
        cookie: ownerCookie,
      });
      check(
        'a direct request for backup.key → 404 and never returns the key bytes',
        keyLeak.status === 404 &&
          !Buffer.from(keyLeak.bytes).toString('utf8').includes(KEY_CANARY),
        JSON.stringify({status: keyLeak.status}),
      );
    }

    // =========================================================================
    console.log('\n[4] Warnings: empty dir, stale latest, NDJSON export unchanged');
    // =========================================================================
    {
      moveArchivesToStash(expectedNames);
      const empty = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'empty backup dir: available true, count 0, latest null, "No automatic backups found yet." warning',
        empty.status === 200 &&
          empty.body.available === true &&
          empty.body.count === 0 &&
          empty.body.latest === null &&
          JSON.stringify(empty.body.archives) === '[]' &&
          empty.body.totalBytes === 0 &&
          empty.body.warnings.includes('No automatic backups found yet.'),
        JSON.stringify({count: empty.body.count, warnings: empty.body.warnings}),
      );
      moveArchivesToStash(expectedNames, true);

      moveArchivesToStash([newestName, midName]);
      const stale = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'only a 30 h old archive: latest = old, "Latest backup is older than 26 hours." warning',
        stale.status === 200 &&
          stale.body.latest?.name === oldName &&
          stale.body.count === 1 &&
          stale.body.warnings.includes('Latest backup is older than 26 hours.') &&
          !stale.body.warnings.includes('No automatic backups found yet.'),
        JSON.stringify({latest: stale.body.latest?.name, warnings: stale.body.warnings}),
      );
      moveArchivesToStash([newestName, midName], true);

      const exportGzip = await fetchBinary('/api/admin/backup', {
        cookie: ownerCookie,
        headers: {'accept-encoding': 'gzip'},
      });
      let exportText = '';
      try {
        exportText = gunzipSync(Buffer.from(exportGzip.bytes)).toString('utf8');
      } catch {
        exportText = Buffer.from(exportGzip.bytes).toString('utf8');
      }
      check(
        'GET /api/admin/backup (NDJSON export) still streams owner-only gzip with the morrow-backup manifest',
        exportGzip.status === 200 &&
          /^morrow-backup-.*\.ndjson\.gz$/.test(
            /filename="([^"]+)"/.exec(exportGzip.headers.get('content-disposition') ?? '')?.[1] ?? '',
          ) &&
          exportText.includes('"type":"manifest"') &&
          exportText.includes('"format":"morrow-backup"'),
        JSON.stringify({
          status: exportGzip.status,
          disposition: exportGzip.headers.get('content-disposition'),
          type: exportGzip.headers.get('content-type'),
          head: exportText.slice(0, 120),
        }),
      );
      const exportAdmin = await api('/api/admin/backup', {cookie: adminCookie});
      check(
        'NDJSON export remains owner-only (admin → 403, anonymous → 401)',
        exportAdmin.status === 403 &&
          (await api('/api/admin/backup')).status === 401,
        JSON.stringify({admin: exportAdmin.status}),
      );
    }

    // =========================================================================
    console.log('\n[5] On-demand request: atomic request.json, 202, 429, 409');
    // =========================================================================
    let firstRequestId = null;
    {
      const requestPath = path.join(CONTROL_DIR, 'request.json');
      const before = Date.now();
      const run = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
      });
      const elapsed = Date.now() - before;
      firstRequestId = run.body?.id ?? null;
      check(
        'owner POST /api/admin/backup/run → 202 {queued:true, id:uuid, message}',
        run.status === 202 &&
          run.body?.queued === true &&
          typeof firstRequestId === 'string' &&
          UUID_RE.test(firstRequestId) &&
          typeof run.body?.message === 'string' &&
          /within a minute/i.test(run.body.message),
        JSON.stringify({status: run.status, body: run.body}),
      );
      const requestExists = existsSync(requestPath);
      const tmpGone = !existsSync(path.join(CONTROL_DIR, '.request.tmp'));
      let requestJson = null;
      let mode = null;
      try {
        requestJson = JSON.parse(readFileSync(requestPath, 'utf8'));
        mode = lstatSync(requestPath).mode & 0o777;
      } catch {
        requestJson = null;
      }
      check(
        'request.json written atomically (.request.tmp gone), mode 0600, id/requestedAt/requestedBy',
        requestExists &&
          tmpGone &&
          requestJson !== null &&
          requestJson.id === firstRequestId &&
          typeof requestJson.requestedAt === 'string' &&
          Number.isFinite(Date.parse(requestJson.requestedAt)) &&
          Math.abs(Date.parse(requestJson.requestedAt) - Date.now()) < 15000 &&
          requestJson.requestedBy === OWNER_EMAIL &&
          mode === 0o600,
        JSON.stringify({requestExists, tmpGone, requestJson, mode: mode?.toString(8)}),
      );
      check(
        'trigger does not fabricate a status.json (the host owns it)',
        !existsSync(path.join(CONTROL_DIR, 'status.json')),
        'status.json exists',
      );

      const statusAfterRun = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'status with a waiting request → request {state:"pending", id, at: requestedAt}',
        statusAfterRun.status === 200 &&
          statusAfterRun.body.request?.state === 'pending' &&
          statusAfterRun.body.request?.id === firstRequestId &&
          statusAfterRun.body.request?.at === requestJson?.requestedAt &&
          existsSync(requestPath),
        JSON.stringify(statusAfterRun.body.request),
      );

      const secondImmediate = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
      });
      const retryAfter = Number(secondImmediate.headers.get('retry-after'));
      check(
        'second immediate POST (same account) → 429 rate_limited + Retry-After header, request untouched',
        secondImmediate.status === 429 &&
          secondImmediate.body?.error === 'rate_limited' &&
          Number.isInteger(retryAfter) &&
          retryAfter >= 1 &&
          retryAfter <= 30 &&
          secondImmediate.body?.retryAfterSeconds === retryAfter &&
          /retry|recently/i.test(secondImmediate.body?.message ?? '') &&
          JSON.parse(readFileSync(requestPath, 'utf8')).id === firstRequestId &&
          elapsed < 5000,
        JSON.stringify({
          status: secondImmediate.status,
          retryAfter,
          body: secondImmediate.body,
          elapsed,
        }),
      );

      const owner2Run = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: owner2Cookie,
        body: {},
      });
      check(
        'another owner while a request waits → 409 backup_already_pending, request.json not overwritten',
        owner2Run.status === 409 &&
          owner2Run.body?.error === 'backup_already_pending' &&
          JSON.parse(readFileSync(requestPath, 'utf8')).id === firstRequestId,
        JSON.stringify({status: owner2Run.status, body: owner2Run.body}),
      );
    }

    // =========================================================================
    console.log('\n[6] Host trigger simulation: pending → running → done + new archive');
    // =========================================================================
    let onDemandName = null;
    {
      const reqPath = path.join(CONTROL_DIR, 'request.json');
      const statusPath = path.join(CONTROL_DIR, 'status.json');
      const request = JSON.parse(readFileSync(reqPath, 'utf8'));
      // The host consumes the request before writing "running".
      rmSync(reqPath, {force: true});
      const startedAt = new Date().toISOString();
      writeControlJson('status.json', {
        id: request.id,
        state: 'running',
        startedAt,
        finishedAt: null,
        file: null,
        error: null,
      });
      const running = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'host status running → request {state:"running", id, at: startedAt}',
        running.status === 200 &&
          running.body.request?.state === 'running' &&
          running.body.request?.id === request.id &&
          running.body.request?.at === startedAt,
        JSON.stringify(running.body.request),
      );

      // The backup script creates the new archive, then the trigger writes done
      // with the FULL path (exactly what deploy/…/backup-trigger.sh emits).
      const newDate = new Date(Math.floor(Date.now() / 1000) * 1000);
      onDemandName = `morrow-backup-${stampFor(newDate)}.tar.gz.enc`;
      const onDemandBytes = randomBytes(12288);
      writeArchive(BACKUP_DIR, onDemandName, onDemandBytes, newDate);
      const finishedAt = new Date().toISOString();
      const donePayload = {
        id: request.id,
        state: 'done',
        startedAt,
        finishedAt,
        file: path.join(BACKUP_DIR, onDemandName),
        error: null,
      };
      writeControlJson('status.json', donePayload);
      const statusBeforeRead = readFileSync(statusPath, 'utf8');

      const done = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'host status done (full-path file) → request {state:"done", id, file: basename, error:null, at: finishedAt}',
        done.status === 200 &&
          done.body.request?.state === 'done' &&
          done.body.request?.id === request.id &&
          done.body.request?.file === onDemandName &&
          done.body.request?.error === null &&
          done.body.request?.at === finishedAt,
        JSON.stringify(done.body.request),
      );
      check(
        'new archive appears in archives/latest/count/total (4 archives, newest first)',
        done.body.archives.length === 4 &&
          done.body.archives[0]?.name === onDemandName &&
          done.body.archives[0]?.size === onDemandBytes.length &&
          done.body.latest?.name === onDemandName &&
          done.body.count === 4 &&
          done.body.totalBytes === expectedTotalBytes + onDemandBytes.length,
        JSON.stringify({
          count: done.body.count,
          latest: done.body.latest?.name,
          names: done.body.archives?.map(row => row.name),
        }),
      );
      check(
        'app never writes or deletes host protocol files (status.json byte-identical, request.json untouched)',
        readFileSync(statusPath, 'utf8') === statusBeforeRead &&
          !existsSync(reqPath) &&
          !existsSync(path.join(CONTROL_DIR, '.request.tmp')),
        'protocol files changed',
      );
      const doneDownload = await fetchBinary(`/api/admin/backup/archives/${onDemandName}`, {
        cookie: ownerCookie,
      });
      check(
        'the on-demand archive downloads with its exact bytes',
        doneDownload.status === 200 &&
          Buffer.from(doneDownload.bytes).equals(onDemandBytes) &&
          doneDownload.headers.get('content-disposition') ===
            `attachment; filename="${onDemandName}"`,
        JSON.stringify({status: doneDownload.status, bytes: doneDownload.bytes.length}),
      );
    }

    // =========================================================================
    console.log('\n[7] Error status + per-account cooldown (second owner)');
    // =========================================================================
    {
      const run2 = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: owner2Cookie,
        body: {},
      });
      requireCondition(
        run2.status === 202 && UUID_RE.test(run2.body?.id ?? ''),
        `second owner run failed: ${run2.status} ${JSON.stringify(run2.body)}`,
      );
      const reqPath = path.join(CONTROL_DIR, 'request.json');
      const request = JSON.parse(readFileSync(reqPath, 'utf8'));
      rmSync(reqPath, {force: true});
      const startedAt = new Date().toISOString();
      writeControlJson('status.json', {
        id: request.id,
        state: 'running',
        startedAt,
        finishedAt: null,
        file: null,
        error: null,
      });
      const finishedAt = new Date().toISOString();
      writeControlJson('status.json', {
        id: request.id,
        state: 'error',
        startedAt,
        finishedAt,
        file: null,
        error: 'simulated backup failure: openssl exited 1',
      });
      const errored = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'host status error → request {state:"error", id, file:null, error message, at: finishedAt}',
        errored.status === 200 &&
          errored.body.request?.state === 'error' &&
          errored.body.request?.id === request.id &&
          errored.body.request?.file === null &&
          errored.body.request?.error === 'simulated backup failure: openssl exited 1' &&
          errored.body.request?.at === finishedAt &&
          errored.body.count === 4,
        JSON.stringify(errored.body.request),
      );
      const secondOwnerAgain = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: owner2Cookie,
        body: {},
      });
      check(
        'rate limit is per account: second owner immediate retry → 429 Retry-After',
        secondOwnerAgain.status === 429 &&
          secondOwnerAgain.body?.error === 'rate_limited' &&
          Number(secondOwnerAgain.headers.get('retry-after')) >= 1,
        JSON.stringify({status: secondOwnerAgain.status, body: secondOwnerAgain.body}),
      );
    }

    // =========================================================================
    console.log('\n[8] Unavailable mounts: trigger dir missing then backup dir missing');
    // =========================================================================
    {
      const controlHidden = `${CONTROL_DIR}.hidden`;
      renameSync(CONTROL_DIR, controlHidden);
      const noTrigger = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'missing trigger dir → triggerAvailable false + warning, request idle, archives still listed',
        noTrigger.status === 200 &&
          noTrigger.body.available === true &&
          noTrigger.body.triggerAvailable === false &&
          noTrigger.body.request?.state === 'idle' &&
          noTrigger.body.count === 4 &&
          noTrigger.body.warnings.some(warning => /On-demand backups are unavailable/.test(warning)),
        JSON.stringify({
          available: noTrigger.body.available,
          triggerAvailable: noTrigger.body.triggerAvailable,
          request: noTrigger.body.request,
          warnings: noTrigger.body.warnings,
        }),
      );
      const runUnavailable = await api('/api/admin/backup/run', {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
      });
      check(
        'run without trigger dir → 503 {error:"backup_trigger_unavailable"} and no request written',
        runUnavailable.status === 503 &&
          runUnavailable.body?.error === 'backup_trigger_unavailable' &&
          typeof runUnavailable.body?.message === 'string' &&
          /trigger control directory/i.test(runUnavailable.body.message) &&
          !existsSync(path.join(controlHidden, 'request.json')),
        JSON.stringify({status: runUnavailable.status, body: runUnavailable.body}),
      );
      const downloadStillWorks = await fetchBinary(`/api/admin/backup/archives/${newestName}`, {
        cookie: ownerCookie,
      });
      check(
        'archives remain downloadable while only the trigger dir is missing',
        downloadStillWorks.status === 200 &&
          Buffer.from(downloadStillWorks.bytes).equals(newestBytes),
        downloadStillWorks.status,
      );
      renameSync(controlHidden, CONTROL_DIR);

      const backupHidden = `${BACKUP_DIR}.hidden`;
      renameSync(BACKUP_DIR, backupHidden);
      const noBackup = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'missing backup dir → available false, dir reported, archives/latest empty, explanatory warning, trigger still true',
        noBackup.status === 200 &&
          noBackup.body.available === false &&
          noBackup.body.dir === BACKUP_DIR &&
          noBackup.body.latest === null &&
          JSON.stringify(noBackup.body.archives) === '[]' &&
          noBackup.body.count === 0 &&
          noBackup.body.totalBytes === 0 &&
          noBackup.body.triggerAvailable === true &&
          noBackup.body.warnings.some(warning =>
            warning.includes(BACKUP_DIR) && /not mounted/i.test(warning),
          ),
        JSON.stringify({
          available: noBackup.body.available,
          dir: noBackup.body.dir,
          warnings: noBackup.body.warnings,
        }),
      );
      const downloadUnavailable = await api(`/api/admin/backup/archives/${newestName}`, {
        cookie: ownerCookie,
      });
      check(
        'download with missing backup dir → 503 {error:"backup_unavailable"} (JSON, no bytes)',
        downloadUnavailable.status === 503 &&
          downloadUnavailable.body?.error === 'backup_unavailable' &&
          typeof downloadUnavailable.body?.message === 'string',
        JSON.stringify({status: downloadUnavailable.status, body: downloadUnavailable.body}),
      );
      const exportWithoutDir = await api('/api/admin/backup', {
        cookie: ownerCookie,
        headers: {'accept-encoding': 'identity'},
      });
      check(
        'NDJSON export still works while the backup archive dir is missing',
        exportWithoutDir.status === 200,
        exportWithoutDir.status,
      );
      renameSync(backupHidden, BACKUP_DIR);
      const restored = await api('/api/admin/backup/status', {cookie: ownerCookie});
      check(
        'remounting the backup dir restores available:true and the archive list',
        restored.status === 200 && restored.body.available === true && restored.body.count === 4,
        JSON.stringify({available: restored.body.available, count: restored.body.count}),
      );
    }

    // =========================================================================
    console.log('\n[9] Workers runtime: unavailable without touching the filesystem');
    // =========================================================================
    {
      const workerScript = path.join(DATA_DIR, 'worker-check.mjs');
      writeFileSync(
        workerScript,
        `
import {pathToFileURL} from 'node:url';
const {app} = await import(pathToFileURL(process.env.APP_TS_PATH).href);
const env = {
  ASSETS: {fetch: async () => new Response('Not found', {status: 404})},
  SESSION_SECRET: process.env.SESSION_SECRET,
  BACKUP_DIR: process.env.BACKUP_DIR,
  BACKUP_CONTROL_DIR: process.env.BACKUP_CONTROL_DIR,
  BACKUP_KEY_PATH: '/worker/should-not-be-used/backup.key',
  BACKUP_SCHEDULE: 'worker schedule',
  BACKUP_ARCHIVES_KEEP: '3',
};
const call = async (pathname, init) => {
  const response = await app.fetch(new Request('http://worker.test' + pathname, init), env);
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  return {status: response.status, body, headers: Object.fromEntries(response.headers)};
};
const out = {};
out.health = await call('/api/health');
out.status = await call('/api/admin/backup/status');
out.download = await call('/api/admin/backup/archives/morrow-backup-20261216T031700Z.tar.gz.enc');
out.badDownload = await call('/api/admin/backup/archives/..%2F..%2Fetc%2Fpasswd');
out.run = await call('/api/admin/backup/run', {
  method: 'POST',
  headers: {'content-type': 'application/json'},
  body: '{}',
});
process.stdout.write('WORKER_RESULT ' + JSON.stringify(out) + '\\n');
`,
      );
      const childEnv = {
        ...process.env,
        APP_TS_PATH: path.join(APP_DIR, 'src/server/app.ts'),
        MAIL_DB_PATH: path.join(DATA_DIR, 'worker-mail.db'),
        AUTH_DISABLED: '1',
        SESSION_SECRET,
        BACKUP_DIR,
        BACKUP_CONTROL_DIR: CONTROL_DIR,
      };
      const child = spawnSync(process.execPath, ['--import', 'tsx', workerScript], {
        cwd: APP_DIR,
        env: childEnv,
        encoding: 'utf8',
        timeout: 90000,
      });
      const marker = (child.stdout ?? '')
        .split('\n')
        .find(line => line.startsWith('WORKER_RESULT '));
      let worker = null;
      try {
        worker = marker ? JSON.parse(marker.slice('WORKER_RESULT '.length)) : null;
      } catch {
        worker = null;
      }
      if (!worker) {
        check(
          'Workers child process imported the shared app and answered the backup routes',
          false,
          JSON.stringify({
            exit: child.status,
            signal: child.signal,
            stdout: (child.stdout ?? '').slice(-400),
            stderr: (child.stderr ?? '').slice(-800),
          }),
        );
      } else {
        check(
          'Workers /api/health reports runtime "workers"',
          worker.health?.status === 200 && worker.health?.body?.runtime === 'workers',
          JSON.stringify(worker.health?.body),
        );
        check(
          'Workers status → {available:false, runtime:"workers", dir:null, triggerAvailable:false, empty, idle}',
          worker.status?.status === 200 &&
            worker.status.body?.available === false &&
            worker.status.body?.runtime === 'workers' &&
            worker.status.body?.dir === null &&
            worker.status.body?.triggerAvailable === false &&
            worker.status.body?.latest === null &&
            Array.isArray(worker.status.body?.archives) &&
            worker.status.body.archives.length === 0 &&
            worker.status.body?.count === 0 &&
            worker.status.body?.totalBytes === 0 &&
            worker.status.body?.request?.state === 'idle',
          JSON.stringify(worker.status?.body),
        );
        check(
          'Workers status keeps env display strings (keyPath/schedule/keep) and explains why backups are unavailable',
          worker.status.body?.keyPath === '/worker/should-not-be-used/backup.key' &&
            worker.status.body?.schedule === 'worker schedule' &&
            worker.status.body?.keep === 3 &&
            worker.status.body?.warnings?.some(warning => /Cloudflare Workers/.test(warning)),
          JSON.stringify({
            keyPath: worker.status.body?.keyPath,
            schedule: worker.status.body?.schedule,
            keep: worker.status.body?.keep,
            warnings: worker.status.body?.warnings,
          }),
        );
        check(
          'Workers download → 503 backup_unavailable and run → 503 backup_trigger_unavailable',
          worker.download?.status === 503 &&
            worker.download.body?.error === 'backup_unavailable' &&
            worker.run?.status === 503 &&
            worker.run.body?.error === 'backup_trigger_unavailable',
          JSON.stringify({download: worker.download, run: worker.run}),
        );
        check(
          'Workers still rejects invalid archive names with 404 not_found before the availability check',
          worker.badDownload?.status === 404 && worker.badDownload.body?.error === 'not_found',
          JSON.stringify(worker.badDownload),
        );
      }
      // The real dirs must be untouched by the Workers run (no readdir/stat).
      check(
        'Workers status did not touch the host request/status protocol files',
        !existsSync(path.join(CONTROL_DIR, 'request.json')) &&
          JSON.parse(readFileSync(path.join(CONTROL_DIR, 'status.json'), 'utf8')).state === 'error',
        'control files changed',
      );
    }

    console.log('\nAll backup view server checks finished.');
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
    }
    if (server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([serverExited, sleep(5000)]);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all backup view server checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`\nFAILED ${failures.length}:`);
  for (const failure of failures) console.log(`  - ${failure}`);
  if (serverLog) console.log(`\nserver log tail:\n${serverLog.slice(-4000)}`);
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
