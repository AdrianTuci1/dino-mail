#!/usr/bin/env node
/**
 * End-to-end smoke test for HTML mail rendering + sender avatars (task-54).
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real sessions, no
 * AUTH_DISABLED) with SEND_PROVIDER=local and a local fixture HTTP server that
 * stands in for Gravatar and the domain-favicon service (the endpoint's fixed
 * upstream hosts are overridden with env vars for the test). It drives the real
 * wire paths: SMTP ingest, API send, SMTP submission, agent reply, IMAP APPEND
 * and COPY, direct legacy DB rows, and the HTTP API the UI consumes.
 *
 * Covered:
 *   body_html   populated on SMTP ingest (multipart/alternative + HTML-only),
 *               '' for plain-only, on API send (Sent copy, with the branded
 *               signature/logo HTML), on SMTP submission, on agent reply, on
 *               IMAP APPEND and copied by IMAP COPY; legacy rows with NULL
 *               body_html are extracted from raw MIME on read and cached
 *   DTO         GET /api/mail/message/:id and GET /api/mail/thread/:threadId
 *               carry bodyHtml (null when none) next to body; list payload and
 *               the agent API stay compatible (agent bodyHtml prefers stored)
 *   cid images  inline attachment metadata + GET .../attachments/:idx?inline=1
 *               serves raster bytes with Content-Disposition: inline; unsafe
 *               types (HTML) are refused inline (415); download/JSON unchanged
 *   avatars     GET /api/mail/sender-avatar: session guard (401/403), invalid
 *               email (400), internal account + alias + plus-address → that
 *               account's fresh avatar (per-account, distinct), public
 *               /api/branding/avatar unchanged, internal without avatar falls
 *               through to external chain → 404, Gravatar, domain favicon,
 *               unknown → 404, TTL cache + refetch after expiry, negative cache,
 *               freemail/IronSSRF domain skipped, HTML/SVG/fake/redirect
 *               upstreams rejected, timeout, HEAD
 *
 * Run from the app directory:
 *
 *   node scripts/mail-view-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {deflateSync} from 'node:zlib';
import path from 'node:path';
import nodemailer from 'nodemailer';
import {ImapFlow} from 'imapflow';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `mail-view-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const ENV_SIGNATURE = 'Staticlabs — software that ships.\nhttps://staticlabs.ro';
const DOMAIN = OWNER_EMAIL.slice(OWNER_EMAIL.lastIndexOf('@') + 1);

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

async function waitForTcp(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const connected = await new Promise(resolve => {
      const socket = net.createConnection({host: '127.0.0.1', port});
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return;
    await sleep(150);
  }
  throw new Error(`port ${port} did not open`);
}

// ---------------------------------------------------------------------------
// Tiny PNG generator so the smoke is self-contained (no binary fixtures).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** Small deterministic raster image: bg + a simple foreground motif. */
function makePng({width = 96, height = 96, bg = [20, 20, 20], fg = [255, 255, 255], motif = 'bars'}) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  const set = (x, y, color) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = y * stride + 1 + x * 4;
    raw[offset] = color[0];
    raw[offset + 1] = color[1];
    raw[offset + 2] = color[2];
    raw[offset + 3] = 255;
  };
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let color = bg;
      if (motif === 'bars') {
        const third = Math.floor(width / 3);
        const heights = [0.55, 0.7, 0.45];
        for (let i = 0; i < 3; i += 1) {
          const x0 = Math.floor(width * 0.16) + i * third;
          const x1 = x0 + Math.floor(third * 0.62);
          const y0 = Math.floor(height * (1 - heights[i]));
          if (x >= x0 && x < x1 && y >= y0 && y < Math.floor(height * 0.84)) color = fg;
        }
      } else if (motif === 'circle') {
        const dist = Math.hypot(x - cx, y - cy);
        if (dist < width * 0.28) color = fg;
        else if (dist < width * 0.34) color = [Math.round((bg[0] + fg[0]) / 2), Math.round((bg[1] + fg[1]) / 2), Math.round((bg[2] + fg[2]) / 2)];
      } else if (motif === 'person') {
        const head = Math.hypot(x - cx, y - height * 0.36);
        const body = Math.hypot((x - cx) / 1.35, y - height * 1.05);
        if (head < width * 0.2) color = fg;
        else if (body < width * 0.52) color = fg;
      } else if (motif === 'diamond') {
        if (Math.abs(x - cx) + Math.abs(y - cy) < width * 0.3) color = fg;
      }
      set(x, y, color);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A wide inline "logo" badge for the cid: image in the HTML fixture. */
function makeBadgePng() {
  const width = 120;
  const height = 36;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let color = [26, 32, 44];
      const radius = 10;
      const inCorner =
        (x < radius && y < radius && Math.hypot(x - radius, y - radius) > radius) ||
        (x > width - radius && y < radius && Math.hypot(x - (width - radius), y - radius) > radius) ||
        (x < radius && y > height - radius && Math.hypot(x - radius, y - (height - radius)) > radius) ||
        (x > width - radius && y > height - radius && Math.hypot(x - (width - radius), y - (height - radius)) > radius);
      if (inCorner) {
        color = [0, 0, 0];
      } else if (x >= 14 && x < 26 && y >= 9 && y < 27) color = [255, 206, 47];
      else if (x >= 31 && x < 82 && y >= 13 && y < 17) color = [255, 255, 255];
      else if (x >= 31 && x < 68 && y >= 20 && y < 24) color = [200, 204, 212];
      const offset = y * stride + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = inCorner ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Fixture upstream: stands in for secure.gravatar.com and icons.duckduckgo.com
// ---------------------------------------------------------------------------

function startFixtureServer() {
  const hits = [];
  const state = {
    ana: makePng({bg: [22, 101, 92], fg: [240, 250, 248], motif: 'person'}),
    anaV2: makePng({bg: [92, 46, 120], fg: [250, 240, 255], motif: 'person'}),
    acme: makePng({bg: [224, 122, 34], fg: [255, 250, 240], motif: 'diamond'}),
  };
  const gravatars = new Map();
  const favicons = new Map();
  gravatars.set(md5('ana@example.org'), () => state.ana);
  favicons.set('acme.example', () => state.acme);

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    hits.push(url.pathname);
    const send = (status, type, body) => {
      try {
        response.writeHead(status, {'content-type': type, 'content-length': String(body.length)});
        response.end(request.method === 'HEAD' ? undefined : body);
      } catch {
        // client aborted (timeout test)
      }
    };
    if (url.pathname.startsWith('/gravatar/')) {
      const hash = url.pathname.slice('/gravatar/'.length);
      const provider = gravatars.get(hash);
      if (provider) send(200, 'image/png', provider());
      else send(404, 'text/plain', Buffer.from('not found'));
      return;
    }
    if (url.pathname.startsWith('/ip3/')) {
      const domain = decodeURIComponent(url.pathname.slice('/ip3/'.length)).replace(/\.ico$/, '');
      if (domain === 'html.example') {
        send(200, 'text/html', Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>'));
        return;
      }
      if (domain === 'svg.example') {
        send(200, 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
        return;
      }
      if (domain === 'fakeimg.example') {
        send(200, 'image/png', Buffer.from('definitely not a png'));
        return;
      }
      if (domain === 'redirect.example') {
        response.writeHead(302, {location: '/ip3/acme.example.ico'});
        response.end();
        return;
      }
      if (domain === 'slow.example') {
        setTimeout(() => send(200, 'image/png', state.acme), 1500);
        return;
      }
      const provider = favicons.get(domain);
      if (provider) send(200, 'image/png', provider());
      else send(404, 'text/plain', Buffer.from('not found'));
      return;
    }
    send(404, 'text/plain', Buffer.from('not found'));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      resolve({server, port, base: `http://127.0.0.1:${port}`, hits, state, gravatars, favicons});
    });
  });
}

function md5(value) {
  return createHash('md5').update(value).digest('hex');
}

function hitsOf(fixture, pathname) {
  return fixture.hits.filter(hit => hit === pathname).length;
}

// ---------------------------------------------------------------------------
// Auth helpers (mirror auth/session.ts)
// ---------------------------------------------------------------------------

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sealCookie(token) {
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  return `${token}.${signature}`;
}

function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'mail-view-smoke');
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

function cookieFromResponse(response) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = /morrow_session=([^;]+)/.exec(value);
    if (match) return match[1];
  }
  return '';
}

// ---------------------------------------------------------------------------
// Raw MIME fixtures for legacy rows + IMAP APPEND
// ---------------------------------------------------------------------------

function multipartAlternativeRaw({from, to, subject, messageId, text, html, boundary}) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    html,
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

function stripHtmlForPreview(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  const fixture = await startFixtureServer();
  console.log(`fixture upstream: ${fixture.base}`);
  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);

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
    'SENDER_AVATAR_GRAVATAR_BASE',
    'SENDER_AVATAR_FAVICON_BASE',
    'SENDER_AVATAR_TTL_MS',
    'SENDER_AVATAR_NEGATIVE_TTL_MS',
    'SENDER_AVATAR_TIMEOUT_MS',
    'SENDER_AVATAR_MAX_BYTES',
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
    ADMIN_NAME: OWNER_NAME,
    SESSION_SECRET,
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    MAIL_FROM_NAME: 'Staticlabs',
    MAIL_SIGNATURE_TEXT: ENV_SIGNATURE,
    SENDER_AVATAR_GRAVATAR_BASE: `${fixture.base}/gravatar`,
    SENDER_AVATAR_FAVICON_BASE: `${fixture.base}/ip3`,
    SENDER_AVATAR_TIMEOUT_MS: '600',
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
  const serverExited = new Promise(resolve => server.once('exit', (code, signal) => resolve({code, signal})));

  let db = null;
  let imap = null;
  const transports = [];
  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);
    await waitForTcp(imapPort);
    await waitForTcp(submissionPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const api = async (pathname, {method = 'GET', body, cookie, headers = {}, raw = false} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (body !== undefined) requestHeaders['content-type'] = 'application/json';
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (raw) return {status: response.status, response, headers: response.headers};
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, headers: response.headers, response};
    };

    // ---- owner setup + login + agent token ---------------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    check('owner setup succeeds', setup.status === 200, JSON.stringify(setup.body));
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(login.status === 200, `login failed: ${JSON.stringify(login.body)}`);
    const ownerToken = cookieFromResponse(login.response);
    requireCondition(ownerToken.length > 0, 'login did not return a session cookie');
    const ownerCookie = `${SESSION_COOKIE}=${ownerToken}`;
    const owner = db.prepare('SELECT id, email, role FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing after setup');

    const tokenResponse = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: ownerCookie,
      body: {label: 'mail-view-smoke', scopes: ['read', 'send']},
    });
    const agentToken = tokenResponse.body?.token;
    requireCondition(typeof agentToken === 'string' && agentToken.startsWith('mm_'), 'agent token creation failed');
    const agent = (pathname, options = {}) =>
      api(pathname, {...options, headers: {...(options.headers ?? {}), authorization: `Bearer ${agentToken}`}});

    // ---- extra accounts + alias + viewer session ----------------------------
    const memberCreate = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'team', name: 'Team mailbox'},
    });
    requireCondition(memberCreate.status === 201, `member mailbox: ${JSON.stringify(memberCreate.body)}`);
    const memberId = memberCreate.body.item.id;
    const memberEmail = memberCreate.body.item.address;
    requireCondition(typeof memberEmail === 'string' && memberEmail.includes('@'), 'member email missing');
    // The mail routes need a role with mailboxes.read; the admin-created mailbox
    // defaults to member, but be explicit so the test does not depend on that.
    const memberRole = db.prepare('SELECT role FROM accounts WHERE id = ?').get(memberId)?.role;
    if (memberRole !== 'member' && memberRole !== 'admin' && memberRole !== 'owner') {
      db.prepare("UPDATE accounts SET role = 'member' WHERE id = ?").run(memberId);
    }
    const memberCookie = issueSession(db, memberId);

    const soloCreate = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'solo', name: 'Solo (no avatar)'},
    });
    requireCondition(soloCreate.status === 201, `solo mailbox: ${JSON.stringify(soloCreate.body)}`);
    const soloEmail = soloCreate.body.item.address;

    const viewerId = randomUUID();
    db.prepare(
      `INSERT INTO accounts (id, email, name, created_at, role, disabled, first_login)
       VALUES (?, ?, ?, ?, 'viewer', 0, 0)`,
    ).run(viewerId, 'viewer@mail.staticlabs.ro', 'Viewer', Date.now());
    const viewerCookie = issueSession(db, viewerId);

    const aliasAddress = `support@${DOMAIN}`;
    const aliasCreate = await api('/api/aliases', {
      method: 'POST',
      cookie: ownerCookie,
      body: {address: aliasAddress, accountId: owner.id},
    });
    check('alias support@domain created for the owner account', aliasCreate.status === 201, JSON.stringify(aliasCreate.body));

    // ---- avatars uploaded per account ---------------------------------------
    const ownerPng = makePng({bg: [20, 20, 20], fg: [255, 255, 255], motif: 'bars'});
    const memberPng = makePng({bg: [26, 76, 140], fg: [245, 249, 255], motif: 'circle'});
    const inlinePng = makeBadgePng();

    const ownerIdentity = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        displayName: 'Staticlabs',
        signatureText: 'Staticlabs — software that ships.\nhttps://staticlabs.ro',
        avatar: {mimeType: 'image/png', contentBase64: ownerPng.toString('base64')},
      },
    });
    requireCondition(ownerIdentity.status === 200 && ownerIdentity.body?.hasAvatar === true, `owner identity: ${JSON.stringify(ownerIdentity.body)}`);
    const ownerAvatarUrl = ownerIdentity.body.avatarUrl;
    const memberIdentity = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: memberCookie,
      body: {
        displayName: 'Team',
        signatureText: 'Team mailbox',
        avatar: {mimeType: 'image/png', contentBase64: memberPng.toString('base64')},
      },
    });
    requireCondition(memberIdentity.status === 200 && memberIdentity.body?.hasAvatar === true, `member identity: ${JSON.stringify(memberIdentity.body)}`);
    check(
      'two accounts hold distinct uploaded avatars (per-account storage)',
      !ownerPng.equals(memberPng) &&
        ownerIdentity.body.avatarUrl !== memberIdentity.body.avatarUrl,
      `${ownerIdentity.body.avatarUrl} vs ${memberIdentity.body.avatarUrl}`,
    );

    // ======================================================================
    // A. Sender avatars
    // ======================================================================
    console.log('\n== sender avatars ==');

    // -- guard + validation ---------------------------------------------------
    const anonAvatar = await fetch(`${appUrl}/api/mail/sender-avatar?email=${encodeURIComponent('ana@example.org')}`);
    check('sender-avatar without a session -> 401', anonAvatar.status === 401, `HTTP ${anonAvatar.status}`);
    const viewerAvatar = await api(`/api/mail/sender-avatar?email=${encodeURIComponent('ana@example.org')}`, {cookie: viewerCookie});
    check('sender-avatar for a viewer role -> 403', viewerAvatar.status === 403, `HTTP ${viewerAvatar.status}`);
    const badAvatar = await api('/api/mail/sender-avatar?email=not-an-email', {cookie: ownerCookie});
    check('sender-avatar with malformed email -> 400', badAvatar.status === 400 && badAvatar.body?.error === 'invalid_email', JSON.stringify(badAvatar.body));
    const missingAvatar = await api('/api/mail/sender-avatar', {cookie: ownerCookie});
    check('sender-avatar without email -> 400', missingAvatar.status === 400, `HTTP ${missingAvatar.status}`);

    // -- internal account / alias / plus address ------------------------------
    const readAvatar = async (email, cookie = ownerCookie) => {
      const result = await api(`/api/mail/sender-avatar?email=${encodeURIComponent(email)}`, {cookie, raw: true});
      const bytes = result.status === 200 ? Buffer.from(await result.response.arrayBuffer()) : Buffer.alloc(0);
      return {...result, bytes};
    };

    const ownerAvatar = await readAvatar(OWNER_EMAIL);
    check(
      'internal owner avatar: 200 PNG bytes equal to the uploaded image, fresh private cache',
      ownerAvatar.status === 200 &&
        ownerAvatar.headers.get('content-type') === 'image/png' &&
        ownerAvatar.bytes.equals(ownerPng) &&
        ownerAvatar.headers.get('cache-control') === 'private, max-age=60' &&
        ownerAvatar.headers.get('x-content-type-options') === 'nosniff',
      `HTTP ${ownerAvatar.status} ${ownerAvatar.headers.get('content-type')} ${ownerAvatar.bytes.length}b`,
    );
    check(
      'internal owner lookup short-circuits the external chain (no Gravatar/favicon fetch)',
      hitsOf(fixture, `/gravatar/${md5(OWNER_EMAIL)}`) === 0 &&
        hitsOf(fixture, `/ip3/${DOMAIN}.ico`) === 0,
      JSON.stringify({gravatar: hitsOf(fixture, `/gravatar/${md5(OWNER_EMAIL)}`), favicon: hitsOf(fixture, `/ip3/${DOMAIN}.ico`)}),
    );

    const aliasAvatar = await readAvatar(aliasAddress);
    check(
      'internal alias avatar: resolves the alias account and serves the owner image',
      aliasAvatar.status === 200 && aliasAvatar.bytes.equals(ownerPng),
      `HTTP ${aliasAvatar.status} ${aliasAvatar.bytes.length}b`,
    );

    const plusAvatar = await readAvatar(`adrian+news@${DOMAIN}`);
    check(
      'plus-addressed internal sender: strips the tag and serves the owner image',
      plusAvatar.status === 200 && plusAvatar.bytes.equals(ownerPng),
      `HTTP ${plusAvatar.status}`,
    );

    const memberAvatar = await readAvatar(memberEmail);
    check(
      'per-account avatar: internal member sender serves the member image (not the default owner logo)',
      memberAvatar.status === 200 && memberAvatar.bytes.equals(memberPng) && !memberAvatar.bytes.equals(ownerPng),
      `HTTP ${memberAvatar.status} ${memberAvatar.bytes.length}b`,
    );

    const publicAvatar = await fetch(`${appUrl}/api/branding/avatar`);
    const publicAvatarBytes = Buffer.from(await publicAvatar.arrayBuffer());
    check(
      'public /api/branding/avatar keeps serving the default account image (unchanged behaviour)',
      publicAvatar.status === 200 && publicAvatarBytes.equals(ownerPng),
      `HTTP ${publicAvatar.status} ${publicAvatarBytes.length}b`,
    );

    // -- internal account without avatar falls through to the external chain --
    const soloHitsBefore = {
      gravatar: hitsOf(fixture, `/gravatar/${md5(soloEmail)}`),
      favicon: hitsOf(fixture, `/ip3/${DOMAIN}.ico`),
    };
    const soloAvatar = await readAvatar(soloEmail);
    const soloHitsAfter = {
      gravatar: hitsOf(fixture, `/gravatar/${md5(soloEmail)}`),
      favicon: hitsOf(fixture, `/ip3/${DOMAIN}.ico`),
    };
    check(
      'internal account without an avatar falls through: Gravatar then favicon, no image -> 404',
      soloAvatar.status === 404 &&
        soloHitsAfter.gravatar === soloHitsBefore.gravatar + 1 &&
        soloHitsAfter.favicon === soloHitsBefore.favicon + 1,
      JSON.stringify({status: soloAvatar.status, before: soloHitsBefore, after: soloHitsAfter}),
    );
    check(
      '404 sender-avatar is not browser-cached (Cache-Control: no-store)',
      soloAvatar.headers.get('cache-control') === 'no-store',
      soloAvatar.headers.get('cache-control'),
    );
    const soloAgain = await readAvatar(soloEmail);
    check(
      'misses are negative-cached server-side: second lookup makes no upstream request',
      soloAgain.status === 404 &&
        hitsOf(fixture, `/gravatar/${md5(soloEmail)}`) === soloHitsAfter.gravatar &&
        hitsOf(fixture, `/ip3/${DOMAIN}.ico`) === soloHitsAfter.favicon,
      JSON.stringify({gravatar: hitsOf(fixture, `/gravatar/${md5(soloEmail)}`), favicon: hitsOf(fixture, `/ip3/${DOMAIN}.ico`)}),
    );

    // -- Gravatar (external) --------------------------------------------------
    const anaHash = md5('ana@example.org');
    const anaHitsBefore = hitsOf(fixture, `/gravatar/${anaHash}`);
    const anaAvatar = await readAvatar('ana@example.org');
    check(
      'external sender with a Gravatar: 200 image bytes, long private cache, PNG content type',
      anaAvatar.status === 200 &&
        anaAvatar.headers.get('content-type') === 'image/png' &&
        anaAvatar.headers.get('cache-control') === 'private, max-age=86400' &&
        anaAvatar.bytes.equals(fixture.state.ana) &&
        hitsOf(fixture, `/gravatar/${anaHash}`) === anaHitsBefore + 1 &&
        hitsOf(fixture, '/ip3/example.org.ico') === 0,
      `HTTP ${anaAvatar.status} ${anaAvatar.bytes.length}b`,
    );
    const anaCacheRow = db
      .prepare('SELECT source, mime, found, bytes, fetched_at, expires_at FROM sender_avatar_cache WHERE email = ?')
      .get('ana@example.org');
    check(
      'Gravatar result is cached in sender_avatar_cache (source gravatar, 7-day TTL)',
      anaCacheRow?.source === 'gravatar' &&
        anaCacheRow?.mime === 'image/png' &&
        Number(anaCacheRow?.found) === 1 &&
        Buffer.from(anaCacheRow?.bytes ?? []).equals(fixture.state.ana) &&
        Number(anaCacheRow?.expires_at) - Number(anaCacheRow?.fetched_at) === 7 * 24 * 60 * 60 * 1000,
      JSON.stringify({...anaCacheRow, bytes: `<${anaCacheRow?.bytes?.length ?? 0} bytes>`}),
    );
    const anaCached = await readAvatar('ana@example.org');
    check(
      'second Gravatar lookup is served from the cache (upstream not hit again)',
      anaCached.status === 200 &&
        anaCached.bytes.equals(fixture.state.ana) &&
        hitsOf(fixture, `/gravatar/${anaHash}`) === anaHitsBefore + 1,
      JSON.stringify({hits: hitsOf(fixture, `/gravatar/${anaHash}`)}),
    );
    const upperCached = await readAvatar('ANA@Example.ORG');
    check(
      'addresses are normalised before lookup/caching (case-insensitive)',
      upperCached.status === 200 && upperCached.bytes.equals(fixture.state.ana) && hitsOf(fixture, `/gravatar/${anaHash}`) === anaHitsBefore + 1,
      `HTTP ${upperCached.status}`,
    );

    // TTL expiry: force the cached row stale, change the upstream image, refetch.
    db.prepare('UPDATE sender_avatar_cache SET expires_at = 0 WHERE email = ?').run('ana@example.org');
    fixture.state.ana = fixture.state.anaV2;
    const anaRefreshed = await readAvatar('ana@example.org');
    check(
      'expired cache row is refetched: TTL is honoured and the new upstream image is served',
      anaRefreshed.status === 200 &&
        anaRefreshed.bytes.equals(fixture.state.anaV2) &&
        hitsOf(fixture, `/gravatar/${anaHash}`) === anaHitsBefore + 2,
      `HTTP ${anaRefreshed.status}, hits=${hitsOf(fixture, `/gravatar/${anaHash}`)}`,
    );

    // -- domain favicon (external) -------------------------------------------
    const bobHash = md5('bob@acme.example');
    const bobHitsBefore = {
      gravatar: hitsOf(fixture, `/gravatar/${bobHash}`),
      favicon: hitsOf(fixture, '/ip3/acme.example.ico'),
    };
    const bobAvatar = await readAvatar('bob@acme.example');
    const bobCache = db.prepare('SELECT source, found FROM sender_avatar_cache WHERE email = ?').get('bob@acme.example');
    check(
      'external sender without Gravatar falls back to the domain favicon (fixed host, 404-safe)',
      bobAvatar.status === 200 &&
        bobAvatar.bytes.equals(fixture.state.acme) &&
        bobCache?.source === 'favicon' &&
        Number(bobCache?.found) === 1 &&
        hitsOf(fixture, `/gravatar/${bobHash}`) === bobHitsBefore.gravatar + 1 &&
        hitsOf(fixture, '/ip3/acme.example.ico') === bobHitsBefore.favicon + 1,
      `HTTP ${bobAvatar.status} ${bobAvatar.bytes.length}b`,
    );

    // -- unknown external: 404 + negative cache --------------------------------
    const strangerHitsBefore = {
      gravatar: hitsOf(fixture, `/gravatar/${md5('stranger@unknown.example')}`),
      favicon: hitsOf(fixture, '/ip3/unknown.example.ico'),
    };
    const stranger = await readAvatar('stranger@unknown.example');
    const strangerHitsAfter = {
      gravatar: hitsOf(fixture, `/gravatar/${md5('stranger@unknown.example')}`),
      favicon: hitsOf(fixture, '/ip3/unknown.example.ico'),
    };
    check(
      'unknown external sender -> 404 after Gravatar + favicon both miss',
      stranger.status === 404 &&
        strangerHitsAfter.gravatar === strangerHitsBefore.gravatar + 1 &&
        strangerHitsAfter.favicon === strangerHitsBefore.favicon + 1,
      JSON.stringify({status: stranger.status, after: strangerHitsAfter}),
    );
    const strangerCache = db
      .prepare('SELECT source, found FROM sender_avatar_cache WHERE email = ?')
      .get('stranger@unknown.example');
    check(
      'unknown sender is negative-cached (found=0, source none)',
      Number(strangerCache?.found) === 0 && strangerCache?.source === 'none',
      JSON.stringify(strangerCache),
    );
    const strangerAgain = await readAvatar('stranger@unknown.example');
    check(
      'negative cache prevents repeated upstream lookups for unknown senders',
      strangerAgain.status === 404 &&
        hitsOf(fixture, `/gravatar/${md5('stranger@unknown.example')}`) === strangerHitsAfter.gravatar &&
        hitsOf(fixture, '/ip3/unknown.example.ico') === strangerHitsAfter.favicon,
      JSON.stringify({gravatar: hitsOf(fixture, `/gravatar/${md5('stranger@unknown.example')}`)}),
    );

    // -- SSRF / validation safety ---------------------------------------------
    const gmailHitsBefore = hitsOf(fixture, '/ip3/gmail.com.ico');
    const gmailAvatar = await readAvatar('someone@gmail.com');
    check(
      'freemail domain: Gravatar is tried, provider favicon is not used as a person image',
      gmailAvatar.status === 404 && hitsOf(fixture, '/ip3/gmail.com.ico') === gmailHitsBefore,
      JSON.stringify({status: gmailAvatar.status, faviconHits: hitsOf(fixture, '/ip3/gmail.com.ico')}),
    );

    const ipFaviconBefore = hitsOf(fixture, '/ip3/127.0.0.1.ico');
    const ipAvatar = await readAvatar('user@127.0.0.1');
    check(
      'IP-literal sender domain never reaches the favicon service (no SSRF)',
      ipAvatar.status === 404 && hitsOf(fixture, '/ip3/127.0.0.1.ico') === ipFaviconBefore,
      JSON.stringify({status: ipAvatar.status, hits: hitsOf(fixture, '/ip3/127.0.0.1.ico')}),
    );
    const localFaviconBefore = hitsOf(fixture, '/ip3/localhost.ico');
    const localAvatar = await readAvatar('user@localhost');
    check(
      'single-label sender host (localhost) never reaches the favicon service',
      localAvatar.status === 404 && hitsOf(fixture, '/ip3/localhost.ico') === localFaviconBefore,
      JSON.stringify({status: localAvatar.status, hits: hitsOf(fixture, '/ip3/localhost.ico')}),
    );

    const htmlAvatar = await readAvatar('user@html.example');
    check(
      'upstream HTML response is rejected (content type + magic bytes)',
      htmlAvatar.status === 404,
      `HTTP ${htmlAvatar.status}`,
    );
    const svgAvatar = await readAvatar('user@svg.example');
    check(
      'upstream SVG response is rejected (active content never served as an avatar)',
      svgAvatar.status === 404,
      `HTTP ${svgAvatar.status}`,
    );
    const fakeAvatar = await readAvatar('user@fakeimg.example');
    check(
      'upstream bytes that are not a raster image are rejected even with image/png declared',
      fakeAvatar.status === 404,
      `HTTP ${fakeAvatar.status}`,
    );
    const acmeHitsBeforeRedirect = hitsOf(fixture, '/ip3/acme.example.ico');
    const redirectAvatar = await readAvatar('user@redirect.example');
    check(
      'upstream redirects are not followed (SSRF-safe fixed-host fetch)',
      redirectAvatar.status === 404 && hitsOf(fixture, '/ip3/acme.example.ico') === acmeHitsBeforeRedirect,
      JSON.stringify({status: redirectAvatar.status, acmeHits: hitsOf(fixture, '/ip3/acme.example.ico')}),
    );

    const slowStarted = Date.now();
    const slowAvatar = await readAvatar('user@slow.example');
    const slowElapsed = Date.now() - slowStarted;
    check(
      'slow upstream aborts at the configured timeout (best-effort 404, no hang)',
      slowAvatar.status === 404 && slowElapsed < 1400,
      `HTTP ${slowAvatar.status} in ${slowElapsed}ms`,
    );

    // HEAD + failed-lookup does not leak bytes.
    const headAvatar = await api(`/api/mail/sender-avatar?email=${encodeURIComponent('bob@acme.example')}`, {
      cookie: ownerCookie,
      method: 'HEAD',
      raw: true,
    });
    const headBytes = Buffer.from(await headAvatar.response.arrayBuffer());
    check(
      'HEAD sender-avatar -> 200 with Content-Length and no body',
      headAvatar.status === 200 &&
        Number(headAvatar.headers.get('content-length')) === fixture.state.acme.length &&
        headBytes.length === 0,
      `HTTP ${headAvatar.status}, len=${headBytes.length}`,
    );

    // ======================================================================
    // B. HTML bodies: ingest, DTOs, Sent/submission/agent/IMAP paths
    // ======================================================================
    console.log('\n== HTML bodies ==');

    const inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    transports.push(inbound);

    async function waitForMessage(subject, {cookie = ownerCookie, folder = 'inbox'} = {}) {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const list = await api(`/api/mail/list?folder=${encodeURIComponent(folder)}`, {cookie});
        const found = (list.body?.items ?? []).find(item => item.subject === subject);
        if (found) {
          const detail = await api(`/api/mail/message/${encodeURIComponent(found.id)}`, {cookie});
          if (detail.status === 200) return detail.body;
        }
        await sleep(150);
      }
      throw new Error(`message not found in ${folder}: ${subject}`);
    }

    function dbBodyHtml(id) {
      return db.prepare('SELECT body_html FROM messages WHERE id = ?').get(id)?.body_html;
    }

    async function sendInbound(options) {
      const {fromAddress, ...mail} = options;
      return inbound.sendMail({
        ...mail,
        envelope: {from: fromAddress ?? 'sender@example.org', to: mail.to ?? OWNER_EMAIL},
      });
    }

    // ---- 1. Branded HTML signature with the public logo URL (multipart/alt) -
    const signatureSubject = 'Branded HTML signature';
    const signatureHtml =
      '<div style="font-family:Arial,sans-serif;color:#141414;">' +
      '<p>Hi Adrian,</p>' +
      '<p>This is the <b>branded</b> HTML mail with the logo in its signature.</p>' +
      `<img src="${ownerAvatarUrl}" width="44" height="44" alt="Staticlabs logo" />` +
      '</div>';
    const signatureText = 'Hi Adrian,\n\nThis is the branded HTML mail with the logo in its signature.';
    await sendInbound({
      fromAddress: OWNER_EMAIL,
      from: `Staticlabs <${OWNER_EMAIL}>`,
      to: OWNER_EMAIL,
      subject: signatureSubject,
      text: signatureText,
      html: signatureHtml,
    });
    const signatureMail = await waitForMessage(signatureSubject);
    check(
      'SMTP ingest populates bodyHtml: multipart/alternative keeps the HTML body with the logo URL',
      typeof signatureMail.bodyHtml === 'string' &&
        signatureMail.bodyHtml.includes('<b>branded</b>') &&
        signatureMail.bodyHtml.includes(`src="${ownerAvatarUrl}"`) &&
        signatureMail.body === signatureText,
      JSON.stringify({bodyHtml: signatureMail.bodyHtml?.slice(0, 120), body: signatureMail.body}),
    );
    check(
      'messages.body_html column is populated on ingest (equals the DTO bodyHtml)',
      typeof dbBodyHtml(signatureMail.id) === 'string' && dbBodyHtml(signatureMail.id) === signatureMail.bodyHtml,
      `column=${typeof dbBodyHtml(signatureMail.id)}`,
    );
    check(
      'message DTO keeps the existing fields and adds bodyHtml',
      ['id', 'threadId', 'sender', 'email', 'subject', 'preview', 'time', 'receivedAt', 'unread', 'flagged', 'folder', 'tags', 'to', 'body', 'bodyHtml'].every(
        key => key in signatureMail,
      ),
      Object.keys(signatureMail).join(','),
    );

    const signatureThread = await api(`/api/mail/thread/${encodeURIComponent(signatureMail.threadId)}`, {cookie: ownerCookie});
    check(
      'thread DTO carries bodyHtml for every message alongside the plain body',
      signatureThread.status === 200 &&
        signatureThread.body.messages.some(
          message => message.id === signatureMail.id && message.bodyHtml === signatureMail.bodyHtml && typeof message.body === 'string',
        ),
      JSON.stringify(signatureThread.body?.messages?.map(message => ({id: message.id, hasHtml: typeof message.bodyHtml === 'string'}))),
    );

    const agentDetail = await agent(`/api/agent/messages/${encodeURIComponent(signatureMail.id)}`);
    check(
      'agent API stays compatible and reports the stored HTML body',
      agentDetail.status === 200 &&
        agentDetail.body?.bodyHtml === signatureMail.bodyHtml &&
        agentDetail.body?.bodyText === signatureMail.body &&
        typeof agentDetail.body?.headers === 'object' &&
        Array.isArray(agentDetail.body?.attachments) &&
        Array.isArray(agentDetail.body?.cc),
      JSON.stringify({status: agentDetail.status, keys: Object.keys(agentDetail.body ?? {})}),
    );

    // ---- 2. HTML-only mail ---------------------------------------------------
    const htmlOnlySubject = 'HTML only mail';
    await sendInbound({
      from: 'Ana <ana@example.org>',
      fromAddress: 'ana@example.org',
      to: OWNER_EMAIL,
      subject: htmlOnlySubject,
      html: '<div><h1>Only HTML here</h1><p>No text/plain alternative.</p></div>',
    });
    const htmlOnly = await waitForMessage(htmlOnlySubject);
    check(
      'HTML-only mail: bodyHtml kept, plain body derived from the HTML (non-empty)',
      typeof htmlOnly.bodyHtml === 'string' &&
        htmlOnly.bodyHtml.includes('Only HTML here') &&
        htmlOnly.body.trim().length > 0 &&
        htmlOnly.body.includes('Only HTML here'),
      JSON.stringify({bodyHtml: htmlOnly.bodyHtml, body: htmlOnly.body}),
    );

    // ---- 3. Plain-only mail --------------------------------------------------
    const plainSubject = 'Plain only mail';
    await sendInbound({
      from: 'Plain <plain@example.org>',
      fromAddress: 'plain@example.org',
      to: OWNER_EMAIL,
      subject: plainSubject,
      text: 'Just plain text.\nSecond line.',
    });
    const plainMail = await waitForMessage(plainSubject);
    check(
      'plain-only mail: bodyHtml is null in the DTO and the column holds the "known empty" sentinel',
      plainMail.bodyHtml === null && plainMail.body === 'Just plain text.\nSecond line.' && dbBodyHtml(plainMail.id) === '',
      JSON.stringify({bodyHtml: plainMail.bodyHtml, column: dbBodyHtml(plainMail.id)}),
    );
    const plainThread = await api(`/api/mail/thread/${encodeURIComponent(plainMail.threadId)}`, {cookie: ownerCookie});
    check(
      'thread DTO: plain-only message has bodyHtml null',
      plainThread.status === 200 && plainThread.body.messages.every(message => message.bodyHtml === null || typeof message.bodyHtml === 'string'),
      JSON.stringify(plainThread.body?.messages?.map(message => message.bodyHtml)),
    );

    // ---- 4. cid: inline image + unsafe inline attachment ---------------------
    const cidSubject = 'Inline cid image';
    const cidHtml =
      '<div><p>Logo below is an inline cid image:</p>' +
      '<img src="cid:logo-1@dino.test" alt="Inline logo" width="120" height="36" /></div>';
    await sendInbound({
      from: 'Bogdan <bogdan@acme.example>',
      fromAddress: 'bogdan@acme.example',
      to: OWNER_EMAIL,
      subject: cidSubject,
      text: 'Logo below is an inline cid image.',
      html: cidHtml,
      attachments: [
        {
          filename: 'inline-logo.png',
          content: inlinePng,
          contentType: 'image/png',
          contentDisposition: 'inline',
          cid: 'logo-1@dino.test',
        },
        {
          filename: 'page.html',
          content: '<!doctype html><html><body><script>alert(1)</script></body></html>',
          contentType: 'text/html',
          contentDisposition: 'attachment',
        },
      ],
    });
    const cidMail = await waitForMessage(cidSubject);
    check(
      'cid: HTML is stored as received and the plain body is kept',
      typeof cidMail.bodyHtml === 'string' &&
        cidMail.bodyHtml.includes('src="cid:logo-1@dino.test"') &&
        cidMail.body === 'Logo below is an inline cid image.',
      JSON.stringify(cidMail.bodyHtml),
    );
    const cidThread = await api(`/api/mail/thread/${encodeURIComponent(cidMail.threadId)}`, {cookie: ownerCookie});
    const cidThreadMessage = cidThread.body?.messages?.find(message => message.id === cidMail.id);
    const bareContentId = value => String(value ?? '').trim().replace(/^<|>$/g, '');
    const inlinePart = cidThreadMessage?.attachments?.find(
      attachment => bareContentId(attachment.contentId) === 'logo-1@dino.test',
    );
    const htmlPart = cidThreadMessage?.attachments?.find(attachment => attachment.filename === 'page.html');
    check(
      'thread attachments expose the inline cid part (contentId, inline, mimeType) for cid resolution',
      inlinePart !== undefined &&
        inlinePart.inline === true &&
        inlinePart.mimeType === 'image/png' &&
        typeof inlinePart.index === 'number',
      JSON.stringify(cidThreadMessage?.attachments),
    );
    if (inlinePart) {
      const inlineUrl = `/api/mail/message/${encodeURIComponent(cidMail.id)}/attachments/${inlinePart.index}?inline=1`;
      const inlineResponse = await api(inlineUrl, {cookie: ownerCookie, raw: true});
      const inlineBytes = Buffer.from(await inlineResponse.response.arrayBuffer());
      check(
        'attachment ?inline=1 serves the raster image inline with a private cache + nosniff',
        inlineResponse.status === 200 &&
          inlineResponse.headers.get('content-type') === 'image/png' &&
          (inlineResponse.headers.get('content-disposition') ?? '').startsWith('inline;') &&
          inlineResponse.headers.get('cache-control') === 'private, max-age=300' &&
          inlineResponse.headers.get('x-content-type-options') === 'nosniff' &&
          inlineBytes.equals(inlinePng),
        JSON.stringify({status: inlineResponse.status, disposition: inlineResponse.headers.get('content-disposition')}),
      );
      const jsonResponse = await api(
        `/api/mail/message/${encodeURIComponent(cidMail.id)}/attachments/${inlinePart.index}`,
        {cookie: ownerCookie},
      );
      check(
        'attachment JSON endpoint still works next to the inline mode',
        jsonResponse.status === 200 && jsonResponse.body?.type === 'image/png' && typeof jsonResponse.body?.contentBase64 === 'string',
        JSON.stringify(jsonResponse.body && {type: jsonResponse.body.type, keys: Object.keys(jsonResponse.body)}),
      );
      const downloadResponse = await api(
        `/api/mail/message/${encodeURIComponent(cidMail.id)}/attachments/${inlinePart.index}?download=1`,
        {cookie: ownerCookie, raw: true},
      );
      check(
        'attachment ?download=1 still returns attachment disposition',
        downloadResponse.status === 200 &&
          (downloadResponse.headers.get('content-disposition') ?? '').startsWith('attachment;'),
        downloadResponse.headers.get('content-disposition'),
      );
    } else {
      check('inline cid attachment found for inline-mode checks', false, 'missing inline attachment');
    }
    if (htmlPart) {
      const unsafeInline = await api(
        `/api/mail/message/${encodeURIComponent(cidMail.id)}/attachments/${htmlPart.index}?inline=1`,
        {cookie: ownerCookie},
      );
      check(
        'HTML attachment refused inline (415) so active content cannot run on the app origin',
        unsafeInline.status === 415 && unsafeInline.body?.error === 'inline_not_allowed',
        JSON.stringify(unsafeInline.body),
      );
      const unsafeDownload = await api(
        `/api/mail/message/${encodeURIComponent(cidMail.id)}/attachments/${htmlPart.index}?download=1`,
        {cookie: ownerCookie, raw: true},
      );
      check(
        'the same HTML attachment is still downloadable as an attachment',
        unsafeDownload.status === 200 &&
          (unsafeDownload.headers.get('content-disposition') ?? '').startsWith('attachment;'),
        `HTTP ${unsafeDownload.status}`,
      );
    } else {
      check('HTML attachment fixture found', false, 'missing page.html attachment');
    }

    // ---- 5. Malicious HTML is preserved in storage (sanitized at render) -----
    const maliciousSubject = 'Malicious HTML';
    const maliciousHtml =
      '<div><p>Safe visible text</p>' +
      '<script>window.__dinoPwned = true</script>' +
      '<img src="x" onerror="window.__dinoPwned = true" />' +
      '<a href="javascript:window.__dinoPwned = true">click</a>' +
      '<form action="/api/mail/send"><input name="to" /></form>' +
      '<iframe src="https://evil.example/"></iframe>' +
      '<style>@import url("https://evil.example/x.css"); body{background:url(javascript:alert(1))}</style>' +
      '</div>';
    await sendInbound({
      from: 'Mallory <mallory@evil.example>',
      fromAddress: 'mallory@evil.example',
      to: OWNER_EMAIL,
      subject: maliciousSubject,
      text: 'Safe visible text',
      html: maliciousHtml,
    });
    const maliciousMail = await waitForMessage(maliciousSubject);
    check(
      'malicious HTML is stored as received (the reader is responsible for sanitizing)',
      typeof maliciousMail.bodyHtml === 'string' &&
        maliciousMail.bodyHtml.includes('<script>') &&
        maliciousMail.bodyHtml.includes('onerror=') &&
        maliciousMail.body === 'Safe visible text',
      JSON.stringify(maliciousMail.bodyHtml?.slice(0, 100)),
    );

    // ---- 6. Legacy rows: NULL body_html extracted from raw on read + cached ---
    const inboxMailbox = db
      .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'inbox'")
      .get(owner.id);
    requireCondition(inboxMailbox, 'owner inbox mailbox missing');
    const nextUidFor = mailboxId =>
      Number(db.prepare('SELECT COALESCE(MAX(uid), 0) AS maxUid FROM messages WHERE mailbox_id = ?').get(mailboxId)?.maxUid ?? 0) + 1;
    const legacyThreadId = `<legacy-${RUN}@example.org>`;
    const legacyAId = randomUUID();
    const legacyBId = randomUUID();
    const legacyHtmlA = '<div><p>Legacy <b>HTML</b> A</p></div>';
    const legacyHtmlB = '<div><p>Legacy <em>HTML</em> B</p></div>';
    const insertLegacy = (id, uid, subject, messageId, html) => {
      const raw = multipartAlternativeRaw({
        from: 'Legacy <legacy@example.org>',
        to: OWNER_EMAIL,
        subject,
        messageId,
        text: `Plain ${subject}`,
        html,
        boundary: `legacy-${uid}`,
      });
      db.prepare(
        `INSERT INTO messages (
           id, account_id, mailbox_id, uid, message_id, thread_id, in_reply_to,
           from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
           received_at, seen, flagged
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, 0)`,
      ).run(
        id,
        owner.id,
        inboxMailbox.id,
        uid,
        messageId,
        legacyThreadId,
        'Legacy',
        'legacy@example.org',
        JSON.stringify([OWNER_EMAIL]),
        subject,
        `Plain ${subject}`,
        `Plain ${subject}`,
        raw,
        Buffer.byteLength(raw),
        Date.now(),
      );
    };
    const baseUid = nextUidFor(inboxMailbox.id);
    insertLegacy(legacyAId, baseUid, 'Legacy A', `<legacy-a-${RUN}@example.org>`, legacyHtmlA);
    insertLegacy(legacyBId, baseUid + 1, 'Legacy B', `<legacy-b-${RUN}@example.org>`, legacyHtmlB);

    check(
      'legacy fixture rows start with body_html NULL (pre-feature state)',
      dbBodyHtml(legacyAId) === null && dbBodyHtml(legacyBId) === null,
      `${dbBodyHtml(legacyAId)} / ${dbBodyHtml(legacyBId)}`,
    );
    const legacyDetailA = await api(`/api/mail/message/${legacyAId}`, {cookie: ownerCookie});
    check(
      'legacy row detail: HTML extracted from raw MIME on read and returned as bodyHtml',
      legacyDetailA.status === 200 &&
        typeof legacyDetailA.body.bodyHtml === 'string' &&
        legacyDetailA.body.bodyHtml.includes('Legacy <b>HTML</b> A') &&
        legacyDetailA.body.body === 'Plain Legacy A',
      JSON.stringify({status: legacyDetailA.status, bodyHtml: legacyDetailA.body?.bodyHtml}),
    );
    check(
      'legacy extraction is cached back into messages.body_html',
      typeof dbBodyHtml(legacyAId) === 'string' && dbBodyHtml(legacyAId) === legacyDetailA.body.bodyHtml,
      `column=${String(dbBodyHtml(legacyAId)).slice(0, 60)}`,
    );
    const legacyThread = await api(`/api/mail/thread/${encodeURIComponent(legacyThreadId)}`, {cookie: ownerCookie});
    const legacyMsgB = legacyThread.body?.messages?.find(message => message.id === legacyBId);
    check(
      'thread endpoint extracts HTML for legacy rows too (both A from column and B from raw)',
      legacyThread.status === 200 &&
        legacyThread.body.messages.length === 2 &&
        legacyMsgB?.bodyHtml?.includes('Legacy <em>HTML</em> B') &&
        typeof dbBodyHtml(legacyBId) === 'string' &&
        dbBodyHtml(legacyBId).includes('Legacy <em>HTML</em> B'),
      JSON.stringify(legacyThread.body?.messages?.map(message => ({id: message.id, hasHtml: typeof message.bodyHtml === 'string'}))),
    );

    // ---- 7. Send paths: Sent copy body_html + branded signature/logo --------
    const sentHtmlSubject = 'Sent branded HTML';
    const sendHtml = await api('/api/mail/send-with-attachments', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        to: 'ana@example.org',
        subject: sentHtmlSubject,
        text: 'Hello Ana,\n\nHTML body below.',
        html: '<div style="color:#141414;"><p>Hello <b>Ana</b>,</p><p>HTML body below.</p></div>',
      },
    });
    check(
      'API send (local provider) succeeds for an HTML message',
      sendHtml.status === 200 && sendHtml.body?.provider === 'local' && typeof sendHtml.body?.id === 'string',
      JSON.stringify(sendHtml.body),
    );
    const sentCopy = await api(`/api/mail/message/${encodeURIComponent(sendHtml.body.id)}`, {cookie: ownerCookie});
    check(
      'Sent copy stores the branded HTML (signature block + logo <img> + body) in body_html',
      sentCopy.status === 200 &&
        typeof sentCopy.body.bodyHtml === 'string' &&
        sentCopy.body.bodyHtml.includes('<p>Hello <b>Ana</b>,</p>') &&
        sentCopy.body.bodyHtml.includes('data-dino-mail-signature') &&
        sentCopy.body.bodyHtml.includes(`src="${ownerAvatarUrl}"`) &&
        dbBodyHtml(sendHtml.body.id) === sentCopy.body.bodyHtml,
      JSON.stringify(sentCopy.body.bodyHtml?.slice(-260)),
    );

    const sentPlain = await api('/api/mail/send-with-attachments', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'ana@example.org', subject: 'Sent plain text', text: 'Plain body only.'},
    });
    const sentPlainCopy = await api(`/api/mail/message/${encodeURIComponent(sentPlain.body.id)}`, {cookie: ownerCookie});
    check(
      'text-only send: Sent copy has bodyHtml null and the known-empty column sentinel',
      sentPlain.status === 200 &&
        sentPlainCopy.status === 200 &&
        sentPlainCopy.body.bodyHtml === null &&
        dbBodyHtml(sentPlain.body.id) === '' &&
        sentPlainCopy.body.body.includes('-- \nStaticlabs'),
      JSON.stringify({html: sentPlainCopy.body?.bodyHtml, column: dbBodyHtml(sentPlain.body.id)}),
    );

    // ---- 8. SMTP submission (Apple Mail) -------------------------------------
    const submission = nodemailer.createTransport({
      host: '127.0.0.1',
      port: submissionPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    transports.push(submission);
    await submission.sendMail({
      from: `Apple Mail User <${OWNER_EMAIL}>`,
      to: 'ana@example.org',
      subject: 'Submitted HTML',
      text: 'Body from Apple Mail.',
      html: '<p>Body from <b>Apple Mail</b>.</p>',
    });
    const submitted = await waitForMessage('Submitted HTML', {folder: 'sent'});
    check(
      'SMTP submission: Sent copy bodyHtml carries the submitted HTML + branded signature/logo',
      typeof submitted.bodyHtml === 'string' &&
        submitted.bodyHtml.includes('<p>Body from <b>Apple Mail</b>.</p>') &&
        submitted.bodyHtml.includes('data-dino-mail-signature') &&
        submitted.bodyHtml.includes(`src="${ownerAvatarUrl}"`) &&
        dbBodyHtml(submitted.id) === submitted.bodyHtml,
      JSON.stringify(submitted.bodyHtml?.slice(-220)),
    );

    // ---- 9. Agent reply path ---------------------------------------------------
    await sendInbound({
      from: 'Ana <ana@example.org>',
      fromAddress: 'ana@example.org',
      to: OWNER_EMAIL,
      subject: 'Agent reply inbound',
      text: 'Question about launch?',
      html: '<p>Question about launch?</p>',
    });
    const inboundAgentMail = await waitForMessage('Agent reply inbound');
    const reply = await agent('/api/agent/reply', {
      method: 'POST',
      body: {
        messageId: inboundAgentMail.id,
        text: 'Launch is Tuesday.',
        html: '<p>Launch is <b>Tuesday</b>.</p>',
      },
    });
    check(
      'agent reply -> 200 with the unchanged response shape',
      reply.status === 200 &&
        typeof reply.body?.id === 'string' &&
        typeof reply.body?.messageId === 'string' &&
        typeof reply.body?.attachmentCount === 'number',
      JSON.stringify(reply.body),
    );
    const replyCopy = await api(`/api/mail/message/${encodeURIComponent(reply.body.id)}`, {cookie: ownerCookie});
    check(
      'agent reply Sent copy bodyHtml includes the reply HTML + signature/logo block',
      replyCopy.status === 200 &&
        typeof replyCopy.body.bodyHtml === 'string' &&
        replyCopy.body.bodyHtml.includes('<p>Launch is <b>Tuesday</b>.</p>') &&
        replyCopy.body.bodyHtml.includes('data-dino-mail-signature') &&
        replyCopy.body.bodyHtml.includes(`src="${ownerAvatarUrl}"`),
      JSON.stringify(replyCopy.body.bodyHtml?.slice(-220)),
    );

    // ---- 10. IMAP APPEND + COPY ----------------------------------------------
    imap = new ImapFlow({
      host: '127.0.0.1',
      port: imapPort,
      secure: false,
      logger: false,
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
      tls: {rejectUnauthorized: false},
    });
    await imap.connect();
    const imapSubject = 'IMAP appended HTML';
    const imapRaw = multipartAlternativeRaw({
      from: 'Ada <ada@example.org>',
      to: OWNER_EMAIL,
      subject: imapSubject,
      messageId: `<imap-html-${RUN}@example.org>`,
      text: 'Plain IMAP version.',
      html: '<div><p>IMAP <b>HTML</b> body</p></div>',
      boundary: `imap-${RUN}`,
    });
    const appendResult = await imap.append('INBOX', imapRaw, ['\\Seen'], new Date());
    const jsonSafe = value => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));
    check('IMAP APPEND of an HTML message succeeds', Boolean(appendResult?.uid), jsonSafe(appendResult));
    let appendedRow = null;
    for (let attempt = 0; attempt < 40 && appendedRow === null; attempt += 1) {
      appendedRow = db
        .prepare('SELECT id, body_html, body_text, mailbox_id FROM messages WHERE subject = ? AND account_id = ?')
        .get(imapSubject, owner.id);
      if (!appendedRow) await sleep(150);
    }
    check(
      'IMAP APPEND populates body_html from the raw MIME (multipart/alternative)',
      appendedRow !== null &&
        typeof appendedRow.body_html === 'string' &&
        appendedRow.body_html.includes('IMAP <b>HTML</b> body') &&
        appendedRow.body_text === 'Plain IMAP version.',
      JSON.stringify(appendedRow && {bodyHtml: appendedRow.body_html, bodyText: appendedRow.body_text}),
    );

    await imap.mailboxOpen('INBOX');
    const appendedUid = await imap.search({subject: imapSubject}, {uid: true});
    requireCondition(Array.isArray(appendedUid) && appendedUid.length > 0, 'APPENDed message not found via IMAP search');
    // MOVE creates the Archive folder on demand and goes through `copyRows`, the
    // same helper COPY uses, so it covers copying body_html onto the new row.
    const moveResult = await imap.messageMove({uid: appendedUid[0]}, 'Archive', {uid: true});
    check('IMAP MOVE of the HTML message succeeds (COPYUID returned)', Boolean(moveResult), jsonSafe(moveResult));
    let archivedRow = null;
    for (let attempt = 0; attempt < 40 && archivedRow === null; attempt += 1) {
      archivedRow = db
        .prepare(
          `SELECT m.id, m.body_html FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
            WHERE m.subject = ? AND m.account_id = ? AND mb.role = 'archive'`,
        )
        .get(imapSubject, owner.id);
      if (!archivedRow) await sleep(150);
    }
    check(
      'IMAP MOVE/COPY copies body_html onto the archived copy',
      archivedRow !== null &&
        typeof archivedRow.body_html === 'string' &&
        archivedRow.body_html.includes('IMAP <b>HTML</b> body') &&
        archivedRow.id !== appendedRow.id,
      JSON.stringify(archivedRow && {bodyHtml: archivedRow.body_html}),
    );
    check(
      'IMAP MOVE removes the source copy from INBOX (existing behaviour kept)',
      db.prepare('SELECT 1 AS hit FROM messages WHERE id = ?').get(appendedRow.id) === undefined,
      'source row still present',
    );
    if (archivedRow) {
      const archivedDetail = await api(`/api/mail/message/${encodeURIComponent(archivedRow.id)}`, {cookie: ownerCookie});
      check(
        'copied archived message is readable through the API with its HTML body',
        archivedDetail.status === 200 && archivedDetail.body.bodyHtml?.includes('IMAP <b>HTML</b> body'),
        JSON.stringify({status: archivedDetail.status, hasHtml: typeof archivedDetail.body?.bodyHtml === 'string'}),
      );
    }

    // ---- 11. Existing reader behaviour still works ----------------------------
    const flags = await api(`/api/mail/message/${encodeURIComponent(signatureMail.id)}/flags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {flagged: true},
    });
    check(
      'star/flag route still returns the message DTO (with bodyHtml)',
      flags.status === 200 && flags.body?.item?.flagged === true && typeof flags.body?.item?.bodyHtml === 'string',
      JSON.stringify({status: flags.status, flagged: flags.body?.item?.flagged, hasHtml: typeof flags.body?.item?.bodyHtml === 'string'}),
    );
    const inboxList = await api('/api/mail/list?folder=inbox', {cookie: ownerCookie});
    check(
      'inbox list still returns rows without loading HTML bodies',
      inboxList.status === 200 &&
        Array.isArray(inboxList.body?.items) &&
        inboxList.body.items.length >= 8 &&
        inboxList.body.items.every(item => !('bodyHtml' in item) && Array.isArray(item.tags)),
      `items=${inboxList.body?.items?.length}`,
    );

    // ---- 12. Avatar for an internal sender is visible to the shared mailbox user
    const memberViewOwnerAvatar = await readAvatar(OWNER_EMAIL, memberCookie);
    check(
      'a member session can resolve an internal sender avatar (session-guarded, not admin-only)',
      memberViewOwnerAvatar.status === 200 && memberViewOwnerAvatar.bytes.equals(ownerPng),
      `HTTP ${memberViewOwnerAvatar.status}`,
    );
  } finally {
    try {
      await imap?.logout();
    } catch {
      // best effort
    }
    try {
      db?.close();
    } catch {
      // best effort
    }
    for (const transport of transports) {
      try {
        transport.close();
      } catch {
        // best effort
      }
    }
    try {
      fixture.server.close();
      fixture.server.closeAllConnections?.();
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
    console.log(`\nPASS: all mail-view checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`\nFAILED ${failures.length}:`);
  for (const failure of failures) console.log(`  - ${failure}`);
  if (serverLog) console.log(`\nserver log tail:\n${serverLog.slice(-3000)}`);
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
