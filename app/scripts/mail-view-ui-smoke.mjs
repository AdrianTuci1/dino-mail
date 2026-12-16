#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for HTML mail rendering + sender avatars in
 * the real Mail screen (task-54).
 *
 * Starts a DISPOSABLE server on the freshly built client (`pnpm build`, served
 * from dist/client), a local fixture HTTP server standing in for Gravatar and
 * the domain-favicon service, signs in through the real login endpoint, injects
 * the session cookie into Chrome and drives the actual React UI:
 *
 *   avatars   inbox list rows: internal account logo (uploaded identity image),
 *             Gravatar fixture, domain-favicon fixture and initials fallback for
 *             internal-without-avatar and unknown senders; reader header +
 *             thread summary avatars; Sent folder shows the acting account's
 *             own avatar.
 *   html      the reader renders an HTML email in a sandboxed auto-height
 *             iframe: branded signature logo (public /api/branding/avatar URL),
 *             inline cid: image resolved to the attachment endpoint, styled
 *             content, links target=_blank, attachment chips kept; the
 *             Plain text/HTML toggle falls back to the plain body; HTML-only
 *             mail renders; plain-only mail renders the original .rbody.
 *   safety    malicious HTML (script, onerror, javascript: link, form, iframe,
 *             svg, @import/javascript: CSS) is sanitized: nothing executes,
 *             no script/onerror/form/iframe survives, sandbox has no
 *             allow-scripts/allow-forms/allow-top-navigation.
 *   theme     the email canvas stays light in dark mode (dark default text,
 *             sender background preserved) while the shell switches dark/light
 *             as the rest of the app.
 *
 * Screenshots (default ../docs/screens): mail-html.png, mail-avatars.png.
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/mail-view-ui-smoke.mjs
 *
 * Env:
 *   CHROME_PATH       overrides the Chrome binary
 *   SCREENSHOT_DIR    overrides the screenshot directory (default ../docs/screens)
 *   MAIL_AVATAR_FILE  image used as the owner's uploaded identity avatar
 *                     (default public/apple-touch-icon.png, else generated PNG)
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {deflateSync} from 'node:zlib';
import path from 'node:path';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `mail-view-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');
const MAIL_HTML_SHOT = path.join(SCREENSHOT_DIR, 'mail-html.png');
const MAIL_AVATARS_SHOT = path.join(SCREENSHOT_DIR, 'mail-avatars.png');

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
// Tiny PNG fixtures (same generator family as mail-view-smoke.mjs)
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

function makePng({width = 96, height = 96, bg = [20, 20, 20], fg = [255, 255, 255], motif = 'bars'}) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let color = bg;
      if (motif === 'person') {
        const head = Math.hypot(x - cx, y - height * 0.36);
        const body = Math.hypot((x - cx) / 1.35, y - height * 1.05);
        if (head < width * 0.2) color = fg;
        else if (body < width * 0.52) color = fg;
      } else if (motif === 'diamond') {
        if (Math.abs(x - cx) + Math.abs(y - cy) < width * 0.3) color = fg;
      } else {
        const third = Math.floor(width / 3);
        const heights = [0.55, 0.7, 0.45];
        for (let i = 0; i < 3; i += 1) {
          const x0 = Math.floor(width * 0.16) + i * third;
          const x1 = x0 + Math.floor(third * 0.62);
          const y0 = Math.floor(height * (1 - heights[i]));
          if (x >= x0 && x < x1 && y >= y0 && y < Math.floor(height * 0.84)) color = fg;
        }
      }
      const offset = y * stride + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = 255;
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

/** Wide inline "logo badge" used as the cid: image in the HTML mail. */
function makeBadgePng() {
  const width = 120;
  const height = 36;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let color = [26, 32, 44];
      let alpha = 255;
      const radius = 10;
      const corner =
        (x < radius || x >= width - radius) && (y < radius || y >= height - radius)
          ? Math.hypot(
              x < radius ? x - radius : x - (width - radius),
              y < radius ? y - radius : y - (height - radius),
            )
          : 0;
      if (corner > radius) alpha = 0;
      else if (x >= 14 && x < 26 && y >= 9 && y < 27) color = [255, 206, 47];
      else if (x >= 31 && x < 80 && y >= 11 && y < 15) color = [255, 255, 255];
      else if (x >= 31 && x < 68 && y >= 18 && y < 22) color = [208, 212, 220];
      else if (x >= 31 && x < 88 && y >= 25 && y < 28) color = [110, 118, 130];
      const offset = y * stride + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = alpha;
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

function md5(value) {
  return createHash('md5').update(value).digest('hex');
}

// ---------------------------------------------------------------------------
// Fixture upstream (Gravatar + domain favicons)
// ---------------------------------------------------------------------------

function startFixtureServer() {
  const state = {
    ana: makePng({bg: [22, 101, 92], fg: [240, 250, 248], motif: 'person'}),
    acme: makePng({bg: [224, 122, 34], fg: [255, 250, 240], motif: 'diamond'}),
  };
  const gravatars = new Map();
  const favicons = new Map();
  gravatars.set(md5('ana@example.org'), () => state.ana);
  favicons.set('acme.example', () => state.acme);

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const send = (status, type, body) => {
      try {
        response.writeHead(status, {'content-type': type, 'content-length': String(body.length)});
        response.end(request.method === 'HEAD' ? undefined : body);
      } catch {
        // client aborted
      }
    };
    if (url.pathname.startsWith('/gravatar/')) {
      const provider = gravatars.get(url.pathname.slice('/gravatar/'.length));
      if (provider) send(200, 'image/png', provider());
      else send(404, 'text/plain', Buffer.from('not found'));
      return;
    }
    if (url.pathname.startsWith('/ip3/')) {
      const domain = decodeURIComponent(url.pathname.slice('/ip3/'.length)).replace(/\.ico$/, '');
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
      resolve({server, port, base: `http://127.0.0.1:${port}`, state});
    });
  });
}

// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client (same shape as the other UI smokes).
// ---------------------------------------------------------------------------

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await withTimeout(
      new Promise((resolve, reject) => {
        this.ws.addEventListener('open', () => resolve());
        this.ws.addEventListener('error', event =>
          reject(new Error(`CDP socket error: ${event.message ?? 'unknown'}`)),
        );
      }),
      15000,
      'CDP websocket open',
    );
    this.ws.addEventListener('message', event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id === undefined) {
        if (message.method === 'Runtime.exceptionThrown' || message.method === 'Runtime.consoleAPICalled') {
          this.events.push(message);
        }
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const call = new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject, method});
      this.ws.send(JSON.stringify({id, method, params}));
    });
    return withTimeout(call, 20000, `CDP ${method}`).catch(error => {
      this.pending.delete(id);
      throw error;
    });
  }

  async evaluate(expression, {awaitPromise = false} = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`page exception: ${result.exceptionDetails.text ?? 'unknown'}`);
    }
    return result.result?.value;
  }

  async waitForJs(label, expression, timeoutMs = 15000) {
    const started = Date.now();
    let last;
    while (Date.now() - started < timeoutMs) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      await sleep(150);
    }
    throw new Error(`timed out waiting for ${label} (last=${JSON.stringify(last)})`);
  }

  async screenshot(file) {
    const shot = await this.send('Page.captureScreenshot', {format: 'png'});
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return file;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

async function pageWebSocketUrl(port) {
  const started = Date.now();
  while (Date.now() - started < 20000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find(target => target.type === 'page');
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Chrome not listening yet
    }
    await sleep(150);
  }
  throw new Error('Chrome devtools endpoint did not come up');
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
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'mail-view-ui-smoke');
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

/** Page-side helpers injected once after navigation. */
const PAGE_HELPERS = `
  window.__mvRow = sender => [...document.querySelectorAll('.mailcard')]
    .find(card => card.querySelector('.who > span')?.textContent?.trim() === sender) ?? null;
  window.__mvClickRow = sender => {
    const row = window.__mvRow(sender);
    if (!row) return false;
    row.click();
    return true;
  };
  window.__mvClickNav = label => {
    const item = [...document.querySelectorAll('.side .nav')]
      .find(nav => nav.textContent.replace(/\\s+/g, ' ').trim() === label || nav.textContent.trim().startsWith(label));
    if (!item) return false;
    item.click();
    return true;
  };
  window.__mvFrame = () => document.querySelector('.mv-html-frame');
  window.__mvFrameDoc = () => window.__mvFrame()?.contentDocument ?? null;
  window.__mvReaderText = () => document.querySelector('.reader')?.innerText ?? '';
`;

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  const fixture = await startFixtureServer();
  console.log(`fixture upstream: ${fixture.base}`);
  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);

  const avatarFile = process.env.MAIL_AVATAR_FILE ?? path.join(APP_DIR, 'public', 'apple-touch-icon.png');
  const ownerAvatar = existsSync(avatarFile)
    ? readFileSync(avatarFile)
    : makePng({size: 96, bg: [20, 20, 20], fg: [255, 255, 255], motif: 'bars'});
  const inlineBadge = makeBadgePng();
  console.log(
    `owner avatar fixture: ${existsSync(avatarFile) ? avatarFile : '(generated PNG)'} (${ownerAvatar.length} bytes)`,
  );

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
    MAIL_SIGNATURE_TEXT: 'Staticlabs — software that ships.\nhttps://staticlabs.ro',
    SENDER_AVATAR_GRAVATAR_BASE: `${fixture.base}/gravatar`,
    SENDER_AVATAR_FAVICON_BASE: `${fixture.base}/ip3`,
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

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-mail-view-ui-'));
  let chrome = null;
  let cdp = null;
  let db = null;
  let inbound = null;

  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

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

    // ---- owner setup + login + owner avatar --------------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(setup.status === 200, `setup failed: ${JSON.stringify(setup.body)}`);
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(login.status === 200, `login failed: ${JSON.stringify(login.body)}`);
    const sessionToken = cookieFromResponse(login.response);
    requireCondition(sessionToken.length > 0, 'login did not return a session cookie');
    const ownerCookie = `${SESSION_COOKIE}=${sessionToken}`;
    const owner = db.prepare('SELECT id, email, role FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing after setup');

    // Mail now defaults to the single-column Gmail layout (reader opens
    // full-width with Back). This smoke covers the split desktop layout — list +
    // reading pane side by side, reader auto-opened on the newest mail — so pin
    // the account to `split` before Chrome loads /mail. The Gmail layout and the
    // layout setting itself are covered by mail-select-mobile-smoke.mjs.
    const layoutPref = await api('/api/settings/mail', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {layout: 'split'},
    });
    requireCondition(
      layoutPref.status === 200 && layoutPref.body?.layout === 'split' && layoutPref.body?.defaults?.layout === 'gmail',
      `split layout preference: ${JSON.stringify(layoutPref.body)}`,
    );

    const identity = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        displayName: 'Staticlabs',
        signatureText: 'Staticlabs — software that ships.\nhttps://staticlabs.ro',
        avatar: {mimeType: 'image/png', contentBase64: ownerAvatar.toString('base64')},
      },
    });
    requireCondition(
      identity.status === 200 && identity.body?.hasAvatar === true && typeof identity.body?.avatarUrl === 'string',
      `owner identity: ${JSON.stringify(identity.body)}`,
    );
    const ownerAvatarUrl = identity.body.avatarUrl;

    // A second internal account without an avatar: its mail must fall back to
    // initials even though the address belongs to this installation.
    const teamCreate = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'team', name: 'Team'},
    });
    requireCondition(teamCreate.status === 201, `team mailbox: ${JSON.stringify(teamCreate.body)}`);
    const teamEmail = teamCreate.body.item.address;
    // Make sure it is a normal member (no upload identity row).
    const teamRole = db.prepare('SELECT role FROM accounts WHERE id = ?').get(teamCreate.body.item.id)?.role;
    if (teamRole !== 'member' && teamRole !== 'admin' && teamRole !== 'owner') {
      db.prepare("UPDATE accounts SET role = 'member' WHERE id = ?").run(teamCreate.body.item.id);
    }

    // A Sent copy from the acting account: the Sent folder row must show the
    // account's own uploaded avatar.
    const sentSend = await api('/api/mail/send-with-attachments', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        to: 'ana@example.org',
        subject: 'Sent from DinoMail',
        text: 'This is a message sent from DinoMail.',
      },
    });
    requireCondition(sentSend.status === 200, `sent copy: ${JSON.stringify(sentSend.body)}`);

    // ---- inbox fixtures over real SMTP --------------------------------------
    inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    async function sendInbound({fromName, fromEmail, subject, text, html, attachments}) {
      await inbound.sendMail({
        from: fromName ? `${fromName} <${fromEmail}>` : fromEmail,
        to: OWNER_EMAIL,
        subject,
        ...(text !== undefined ? {text} : {}),
        ...(html !== undefined ? {html} : {}),
        ...(attachments ? {attachments} : {}),
        envelope: {from: fromEmail, to: OWNER_EMAIL},
      });
      await sleep(70);
    }

    // 1. Malicious HTML (oldest, bottom of the list)
    const maliciousHtml =
      '<div style="font-family:Arial,sans-serif;color:#141414;">' +
      '<p id="safe-text">Visible safe content</p>' +
      "<script>window.__dinoPwned = 'script'</script>" +
      '<img src="x" onerror="window.__dinoPwned = \'onerror\'" />' +
      `<img src="${fixture.base}/missing.png" onerror="window.__dinoPwned = 'remote-onerror'" alt="broken remote" />` +
      '<a id="evil-link" href="javascript:window.__dinoPwned = \'link\'">evil link</a>' +
      '<a id="good-link" href="https://example.org/docs">good link</a>' +
      '<form action="/api/mail/send"><input name="to" value="attacker@example.org" /><button>Send</button></form>' +
      '<iframe src="https://evil.example/"></iframe>' +
      "<svg><script>window.__dinoPwned = 'svg'</script></svg>" +
      '<style>@import url("https://evil.example/x.css"); .x{background:url(javascript:alert(1))}</style>' +
      '<div class="x" style="background:url(javascript:alert(1));width:10px;height:10px;">styled</div>' +
      '</div>';
    await sendInbound({
      fromName: 'Mallory',
      fromEmail: 'mallory@evil.example',
      subject: 'Security check: unsafe HTML',
      text: 'Visible safe content',
      html: maliciousHtml,
    });

    // 2. Unknown external sender, plain text only -> initials fallback
    await sendInbound({
      fromName: 'Roxana Ionescu',
      fromEmail: 'roxana@no-avatar.example',
      subject: 'Quick question about the invoice',
      text: 'Hi Adrian,\n\nCould you send the invoice for November? No rush — thanks!\n\nRoxana',
    });

    // 3. Internal account without avatar -> initials fallback
    await sendInbound({
      fromName: 'Team',
      fromEmail: teamEmail,
      subject: 'Team sync notes',
      text: 'Standup moved to 10:00 tomorrow.\n\n— Team',
    });

    // 4. Domain-favicon avatar, HTML-only mail
    await sendInbound({
      fromName: 'Acme Support',
      fromEmail: 'support@acme.example',
      subject: 'Your Acme invoice is ready',
      html:
        '<div style="font-family:Arial,sans-serif;color:#141414;">' +
        '<h2 style="margin:0 0 8px;font-size:17px;">Invoice #2026-114</h2>' +
        '<p style="margin:0 0 10px;">Hi Adrian, your invoice for November is ready.</p>' +
        '<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:13px;">' +
        '<tr><td style="padding:4px 14px 4px 0;color:#5C5C5C;">Amount</td><td style="padding:4px 0;font-weight:700;">RON 1,250.00</td></tr>' +
        '<tr><td style="padding:4px 14px 4px 0;color:#5C5C5C;">Due date</td><td style="padding:4px 0;">22 December 2026</td></tr>' +
        '</table>' +
        '<p style="margin:12px 0 0;"><a href="https://acme.example/invoices/2026-114" style="color:#0074E2;">View invoice online</a></p>' +
        '</div>',
    });

    // 5. Gravatar avatar, multipart/alternative
    await sendInbound({
      fromName: 'Ana Popescu',
      fromEmail: 'ana@example.org',
      subject: 'Design review Thursday',
      text: 'Hi Adrian,\n\nCan we move the design review to Thursday at 14:00?\n\nThe new mockups are ready — I think you will like the mailbox view.\n\nThanks,\nAna',
      html:
        '<div style="font-family:Arial,sans-serif;color:#141414;">' +
        '<p>Hi Adrian,</p>' +
        '<p>Can we move the design review to <b>Thursday at 14:00</b>?</p>' +
        '<p>The new mockups are ready — I think you will like the mailbox view.</p>' +
        '<p>Thanks,<br />Ana</p>' +
        '</div>',
    });

    // 6. Internal owner HTML mail with signature logo + inline cid image (newest, top)
    const mainSubject = 'Welcome to the new DinoMail reader';
    const mainHtml =
      '<html><head><style>' +
      '.mv-card{background:#F7F7F8;border-radius:14px;padding:18px 20px;}' +
      '.mv-card h1{font-size:18px;margin:0 0 8px;color:#141414;}' +
      '.mv-card p{margin:0 0 10px;line-height:1.6;}' +
      '</style></head><body style="background-color:#FAF7F2;color:#141414;">' +
      '<div style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#141414;">' +
      '<div class="mv-card">' +
      '<h1>HTML mail now renders in DinoMail</h1>' +
      '<p>Logos, signatures and inline images are visible in the reader — no more plain-text-only view.</p>' +
      '<p><img src="cid:dino-badge@dino.test" width="120" height="36" alt="DinoMail inline logo" style="display:block;border:0;border-radius:8px;" /></p>' +
      '<p>Read the notes at <a href="https://staticlabs.ro/notes/html-mail" style="color:#0074E2;text-decoration:none;">staticlabs.ro/notes/html-mail</a>.</p>' +
      '</div>' +
      '<div data-dino-mail-signature style="margin-top:20px;padding-top:12px;border-top:1px solid #E7E7E9;color:#5C5C5C;font-size:13px;line-height:1.5;">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">' +
      '<tr>' +
      `<td style="vertical-align:top;padding:0 12px 0 0;"><img src="${ownerAvatarUrl}" width="44" height="44" alt="Staticlabs signature logo" style="display:block;width:44px;height:44px;border-radius:8px;border:0;" /></td>` +
      '<td style="vertical-align:top;"><div style="font-weight:700;color:#141414;font-size:14px;">Staticlabs</div><div>Software that ships.</div><div>staticlabs.ro</div></td>' +
      '</tr></table>' +
      '</div>' +
      '</div>' +
      '</body></html>';
    await sendInbound({
      fromName: 'Staticlabs',
      fromEmail: OWNER_EMAIL,
      subject: mainSubject,
      text: 'HTML mail now renders in DinoMail.\n\nLogos, signatures and inline images are visible in the reader.\n\n-- \nStaticlabs — software that ships.\nhttps://staticlabs.ro',
      html: mainHtml,
      attachments: [
        {
          filename: 'inline-logo.png',
          content: inlineBadge,
          contentType: 'image/png',
          contentDisposition: 'inline',
          cid: 'dino-badge@dino.test',
        },
        {
          filename: 'dino-mail-notes.txt',
          content: 'Notes about the new reader.\n',
          contentType: 'text/plain',
          contentDisposition: 'attachment',
        },
      ],
    });

    // Wait until all six messages are visible through the API (the UI reads the
    // same store).
    const expectedSubjects = [
      mainSubject,
      'Design review Thursday',
      'Your Acme invoice is ready',
      'Team sync notes',
      'Quick question about the invoice',
      'Security check: unsafe HTML',
    ];
    let inboxItems = [];
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const list = await api('/api/mail/list?folder=inbox', {cookie: ownerCookie});
      inboxItems = list.body?.items ?? [];
      if (expectedSubjects.every(subject => inboxItems.some(item => item.subject === subject))) break;
      await sleep(150);
    }
    requireCondition(
      expectedSubjects.every(subject => inboxItems.some(item => item.subject === subject)),
      `inbox fixtures missing: ${JSON.stringify(inboxItems.map(item => item.subject))}`,
    );
    check(
      'all six inbox fixtures reached the store, newest (Staticlabs HTML mail) first',
      inboxItems[0]?.subject === mainSubject,
      inboxItems.map(item => item.subject).join(' | '),
    );
    const mainMailItem = inboxItems.find(item => item.subject === mainSubject);
    const mainDetail = await api(`/api/mail/message/${encodeURIComponent(mainMailItem.id)}`, {cookie: ownerCookie});
    const mainAttachments = await api(`/api/mail/message/${encodeURIComponent(mainMailItem.id)}/attachments`, {
      cookie: ownerCookie,
    });
    check(
      'main HTML mail has an inline cid attachment + a normal attachment',
      mainDetail.status === 200 &&
        (mainAttachments.body?.attachments ?? []).some(attachment => String(attachment.contentId ?? '').includes('dino-badge@dino.test')) &&
        (mainAttachments.body?.attachments ?? []).some(attachment => attachment.filename === 'dino-mail-notes.txt'),
      JSON.stringify(mainAttachments.body?.attachments),
    );

    // ---- headless Chrome -----------------------------------------------------
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--remote-debugging-port=0',
        `--user-data-dir=${chromeProfile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1440,900',
        'about:blank',
      ],
      {stdio: ['ignore', 'ignore', 'pipe']},
    );
    let chromeLog = '';
    chrome.stderr.on('data', chunk => {
      chromeLog += chunk.toString();
      if (chromeLog.length > 40000) chromeLog = chromeLog.slice(-20000);
    });
    const activePortFile = path.join(chromeProfile, 'DevToolsActivePort');
    let devtoolsPort = null;
    const portDeadline = Date.now() + 20000;
    while (Date.now() < portDeadline) {
      if (existsSync(activePortFile)) {
        const [portLine] = readFileSync(activePortFile, 'utf8').split('\n');
        if (portLine && /^\d+$/.test(portLine.trim())) {
          devtoolsPort = Number(portLine.trim());
          break;
        }
      }
      await sleep(100);
    }
    requireCondition(devtoolsPort !== null, `Chrome DevTools port did not appear\n${chromeLog}`);

    cdp = new Cdp(await pageWebSocketUrl(devtoolsPort));
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const cookieResult = await cdp.send('Network.setCookie', {
      name: SESSION_COOKIE,
      value: sessionToken,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');

    await cdp.send('Page.navigate', {url: `${appUrl}/mail`});
    await cdp.waitForJs(
      'mail screen with inbox fixtures',
      `document.readyState === 'complete' && !!document.querySelector('.list') && document.querySelectorAll('.mailcard').length >= 6`,
      30000,
    );
    await cdp.evaluate(PAGE_HELPERS);
    await cdp.waitForJs(
      'rows for every fixture sender',
      `['Staticlabs','Ana Popescu','Acme Support','Team','Roxana Ionescu','Mallory'].every(sender => !!window.__mvRow(sender))`,
      15000,
    );
    check('headless Chrome renders the Mail list with all six fixtures', true);

    // ---- avatars in the list -------------------------------------------------
    const listAvatarLoaded = sender =>
      `(() => {
        const row = window.__mvRow(${JSON.stringify(sender)});
        const img = row?.querySelector('.av img.mv-av-img');
        return !!img && img.complete && img.naturalWidth > 0 && row.querySelector('.av')?.classList.contains('has-img');
      })()`;
    await cdp.waitForJs('owner avatar image in the list', listAvatarLoaded('Staticlabs'), 12000);
    await cdp.waitForJs('Gravatar avatar image in the list', listAvatarLoaded('Ana Popescu'), 12000);
    await cdp.waitForJs('favicon avatar image in the list', listAvatarLoaded('Acme Support'), 12000);
    const listInitials = await cdp.waitForJs(
      'initials fallback for internal-without-avatar and unknown senders',
      `(() => {
        const team = window.__mvRow('Team');
        const roxana = window.__mvRow('Roxana Ionescu');
        const mallory = window.__mvRow('Mallory');
        const teamDone = team?.querySelector('.av[data-avatar="missing"]')?.textContent.trim();
        const roxanaDone = roxana?.querySelector('.av[data-avatar="missing"]')?.textContent.trim();
        const malloryDone = mallory?.querySelector('.av[data-avatar="missing"]')?.textContent.trim();
        if (!teamDone || !roxanaDone || !malloryDone) return null;
        return {team: teamDone, roxana: roxanaDone, mallory: malloryDone};
      })()`,
      12000,
    );
    check(
      'list: internal account with avatar shows its image; Gravatar and domain favicon senders show images',
      true,
    );
    check(
      'list: initials fallback for internal-without-avatar (T), unknown (RI) and Mallory (M)',
      listInitials.team === 'T' && listInitials.roxana === 'RI' && listInitials.mallory === 'M',
      JSON.stringify(listInitials),
    );
    const listAvatarSrcs = await cdp.evaluate(
      `(() => {
        const srcOf = sender => window.__mvRow(sender)?.querySelector('.av img.mv-av-img')?.getAttribute('src') ?? null;
        return {
          staticlabs: srcOf('Staticlabs'),
          ana: srcOf('Ana Popescu'),
          acme: srcOf('Acme Support'),
          teamImg: !!window.__mvRow('Team')?.querySelector('.av img'),
        };
      })()`,
    );
    check(
      'list avatar URLs are the session-guarded sender-avatar endpoint keyed by sender email',
      /^\/api\/mail\/sender-avatar\?email=adrian%40mail\.staticlabs\.ro$/.test(listAvatarSrcs.staticlabs ?? '') &&
        /^\/api\/mail\/sender-avatar\?email=ana%40example\.org$/.test(listAvatarSrcs.ana ?? '') &&
        /^\/api\/mail\/sender-avatar\?email=support%40acme\.example$/.test(listAvatarSrcs.acme ?? '') &&
        listAvatarSrcs.teamImg === false,
      JSON.stringify(listAvatarSrcs),
    );

    // ---- HTML mail in the reader (auto-selected newest = main) ---------------
    await cdp.waitForJs(
      'reader opens the HTML mail in a sandboxed iframe',
      `(() => {
        const frame = window.__mvFrame();
        const doc = window.__mvFrameDoc();
        return !!frame && !!doc && doc.readyState === 'complete' && doc.body?.innerText.includes('HTML mail now renders');
      })()`,
      20000,
    );
    const frameInfo = await cdp.waitForJs(
      'logo + cid images and auto-height settle inside the iframe',
      `(() => {
        const frame = window.__mvFrame();
        const doc = window.__mvFrameDoc();
        if (!frame || !doc) return null;
        const signature = doc.querySelector('img[alt="Staticlabs signature logo"]');
        const inline = doc.querySelector('img[alt="DinoMail inline logo"]');
        if (!signature || !inline) return null;
        if (!signature.complete || !(signature.naturalWidth > 0) || !inline.complete || !(inline.naturalWidth > 0)) return null;
        const bodyHeight = doc.body.scrollHeight;
        const frameHeight = frame.getBoundingClientRect().height;
        const capped = Math.min(bodyHeight, window.innerHeight * 0.72);
        if (frameHeight < capped - 8 || frameHeight < 120) return null;
        return {
          sandbox: frame.getAttribute('sandbox') ?? '',
          signatureSrc: signature.getAttribute('src'),
          signatureSize: [signature.naturalWidth, signature.naturalHeight],
          inlineSrc: inline.getAttribute('src'),
          inlineSize: [inline.naturalWidth, inline.naturalHeight],
          bodyHeight,
          frameHeight,
          text: doc.body.innerText.slice(0, 260),
          signatureBlock: !!doc.querySelector('[data-dino-mail-signature]'),
          iframeCount: doc.querySelectorAll('iframe').length,
          anchorCount: doc.querySelectorAll('a').length,
          anchorsSafe: [...doc.querySelectorAll('a')].every(a =>
            a.getAttribute('target') === '_blank' &&
            (a.getAttribute('rel') ?? '').includes('noopener') &&
            /^(https?:|mailto:|tel:)/i.test(a.getAttribute('href') ?? '')),
          bodyColor: getComputedStyle(doc.body).color,
          bodyBackground: getComputedStyle(doc.body).backgroundColor,
          emailRootBackground: getComputedStyle(doc.querySelector('.mv-email-root')).backgroundColor,
        };
      })()`,
      20000,
    );
    check(
      'reader renders the HTML email in a sandboxed iframe (no allow-scripts/forms/top-navigation)',
      !frameInfo.sandbox.includes('allow-scripts') &&
        !frameInfo.sandbox.includes('allow-forms') &&
        !frameInfo.sandbox.includes('allow-top-navigation') &&
        frameInfo.sandbox.includes('allow-same-origin') &&
        frameInfo.sandbox.includes('allow-popups'),
      frameInfo.sandbox,
    );
    check(
      'remote signature logo (public /api/branding/avatar URL) is visible in the rendered HTML',
      frameInfo.signatureSrc === ownerAvatarUrl && frameInfo.signatureSize[0] > 0 && frameInfo.signatureSize[1] > 0,
      JSON.stringify({src: frameInfo.signatureSrc, size: frameInfo.signatureSize}),
    );
    check(
      'cid: inline attachment resolved to the session-guarded inline endpoint and rendered',
      /^\/api\/mail\/message\/[^/]+\/attachments\/\d+\?inline=1$/.test(
        frameInfo.inlineSrc ?? '',
      ) && frameInfo.inlineSize[0] === 120 && frameInfo.inlineSize[1] === 36,
      JSON.stringify({src: frameInfo.inlineSrc, size: frameInfo.inlineSize}),
    );
    check(
      'HTML content, signature block and anchored links render (target=_blank, rel=noopener)',
      frameInfo.signatureBlock &&
        frameInfo.text.includes('HTML mail now renders in DinoMail') &&
        frameInfo.anchorCount >= 1 &&
        frameInfo.anchorsSafe &&
        frameInfo.iframeCount === 0,
      JSON.stringify({text: frameInfo.text, anchors: frameInfo.anchorCount, safe: frameInfo.anchorsSafe}),
    );
    check(
      'iframe auto-heights to the email content (within the 72vh cap)',
      frameInfo.frameHeight >= Math.min(frameInfo.bodyHeight, 900 * 0.72) - 8 && frameInfo.frameHeight >= 120,
      JSON.stringify({bodyHeight: frameInfo.bodyHeight, frameHeight: frameInfo.frameHeight}),
    );
    check(
      'sender page background and dark default text survive in the HTML frame (light email canvas)',
      frameInfo.bodyBackground === 'rgb(250, 247, 242)' &&
        frameInfo.bodyColor === 'rgb(20, 20, 20)' &&
        frameInfo.emailRootBackground === 'rgba(0, 0, 0, 0)',
      JSON.stringify({bodyBackground: frameInfo.bodyBackground, bodyColor: frameInfo.bodyColor, emailRootBackground: frameInfo.emailRootBackground}),
    );
    const readerAvatars = await cdp.waitForJs(
      'thread summary + message header avatars show the owner image',
      `(() => {
        const avatars = [...document.querySelectorAll('.reader .rmeta .mv-av')];
        if (avatars.length < 2) return null;
        const loaded = avatars.map(avatar => {
          const img = avatar.querySelector('img.mv-av-img');
          return {
            src: img?.getAttribute('src') ?? null,
            loaded: !!img && img.complete && img.naturalWidth > 0 && avatar.classList.contains('has-img'),
          };
        });
        if (!loaded.every(item => item.loaded)) return null;
        return loaded;
      })()`,
      12000,
    );
    check(
      'reader header and thread summary show the sender avatar image',
      readerAvatars.every(item => /sender-avatar\?email=adrian%40mail\.staticlabs\.ro/.test(item.src ?? '')),
      JSON.stringify(readerAvatars),
    );
    const attachmentChip = await cdp.evaluate(
      `(() => {
        const chip = [...document.querySelectorAll('.reader a.attach')].find(a => a.textContent.includes('dino-mail-notes.txt'));
        return chip ? {href: chip.getAttribute('href'), download: chip.getAttribute('download'), text: chip.textContent.trim()} : null;
      })()`,
    );
    check(
      'non-inline attachment chips still render and link to the download endpoint',
      attachmentChip !== null && (attachmentChip.href ?? '').includes('/attachments/') && attachmentChip.download === 'dino-mail-notes.txt',
      JSON.stringify(attachmentChip),
    );

    // Plain-text toggle: default is HTML with images, toggling shows the plain text body.
    const toggled = await cdp.evaluate(`(() => {
      const button = document.querySelector('.mv-viewtoggle');
      if (!button) return null;
      const before = {label: button.textContent.trim(), mode: document.querySelector('.mv-body')?.getAttribute('data-mv-mode')};
      button.click();
      return before;
    })()`);
    await cdp.waitForJs(
      'plain-text fallback after toggle',
      `document.querySelector('.mv-body')?.getAttribute('data-mv-mode') === 'plain' && !!document.querySelector('.mv-plain') && !document.querySelector('.mv-html-frame')`,
      8000,
    );
    const plainAfterToggle = await cdp.evaluate(
      `({text: document.querySelector('.mv-plain')?.textContent ?? '', label: document.querySelector('.mv-viewtoggle')?.textContent.trim() ?? ''})`,
    );
    check(
      'Plain text/HTML toggle: default HTML mode, toggling shows the original plain body, then back to HTML',
      toggled?.mode === 'html' &&
        toggled?.label === 'Plain text' &&
        plainAfterToggle.text.includes('Logos, signatures and inline images are visible') &&
        plainAfterToggle.label === 'HTML',
      JSON.stringify({toggled, plainAfterToggle: plainAfterToggle.text.slice(0, 80), label: plainAfterToggle.label}),
    );
    await cdp.evaluate(`document.querySelector('.mv-viewtoggle')?.click()`);
    await cdp.waitForJs(
      'HTML iframe returns after toggling back',
      `!!document.querySelector('.mv-html-frame') && document.querySelector('.mv-body')?.getAttribute('data-mv-mode') === 'html'`,
      10000,
    );
    await cdp.waitForJs(
      'iframe images are loaded again after toggling back',
      `(() => {
        const doc = window.__mvFrameDoc();
        if (!doc) return false;
        const imgs = [...doc.querySelectorAll('img')];
        return imgs.length >= 2 && imgs.every(img => img.complete && img.naturalWidth > 0);
      })()`,
      10000,
    );

    // ---- theme tokens: switch the shell to dark and back ---------------------
    // Theme tokens are scoped to `.app[data-theme]` (the theme work), not
    // `<html>`, so the test switches the attribute where the app really keeps it.
    const originalTheme = await cdp.evaluate(`(() => {
      const app = document.querySelector('.app');
      if (!app) return null;
      const original = app.getAttribute('data-theme');
      app.setAttribute('data-theme', 'dark');
      return original;
    })()`);
    requireCondition(originalTheme !== null, 'app root .app missing for the theme test');
    const darkCheck = await cdp.waitForJs(
      'dark shell: email iframe keeps its light canvas and sender background',
      `(() => {
        const app = document.querySelector('.app');
        const doc = window.__mvFrameDoc();
        if (!app || !doc || app.getAttribute('data-theme') !== 'dark') return null;
        const body = getComputedStyle(doc.body);
        return {
          appTheme: app.getAttribute('data-theme'),
          appBackground: getComputedStyle(app).backgroundColor,
          bodyBackground: body.backgroundColor,
          bodyColor: body.color,
        };
      })()`,
      8000,
    );
    check(
      'dark theme: email HTML stays on its light canvas (dark text readable, sender background preserved)',
      darkCheck.appTheme === 'dark' &&
        darkCheck.appBackground !== 'rgb(250, 247, 242)' &&
        darkCheck.bodyBackground === 'rgb(250, 247, 242)' &&
        darkCheck.bodyColor === 'rgb(20, 20, 20)',
      JSON.stringify(darkCheck),
    );
    await cdp.evaluate(`(() => {
      const app = document.querySelector('.app');
      if (!app) return;
      if (${JSON.stringify(originalTheme)} === null) app.removeAttribute('data-theme');
      else app.setAttribute('data-theme', ${JSON.stringify(originalTheme)});
    })()`);
    await cdp.waitForJs(
      'light shell restored: email frame unchanged',
      `(() => {
        const app = document.querySelector('.app');
        const doc = window.__mvFrameDoc();
        if (!app || !doc) return false;
        return getComputedStyle(doc.body).backgroundColor === 'rgb(250, 247, 242)' && app.getAttribute('data-theme') !== 'dark';
      })()`,
      8000,
    );
    await sleep(350);

    // ---- screenshot: mail-html.png -------------------------------------------
    await cdp.evaluate(`document.querySelector('.reader')?.scrollTo({top: 0}); document.querySelector('.cards')?.scrollTo({top: 0});`);
    await sleep(450);
    await cdp.screenshot(MAIL_HTML_SHOT);
    check('screenshot mail-html.png written (HTML mail with signature logo + inline image)', existsSync(MAIL_HTML_SHOT), MAIL_HTML_SHOT);
    console.log(`screenshot: ${MAIL_HTML_SHOT}`);

    // ---- avatars: open Ana (Gravatar) for the avatars screenshot -------------
    await cdp.waitForJs(
      'Ana row clicked and reader shows her message',
      `(() => {
        if (!window.__mvClickRow('Ana Popescu')) return false;
        return window.__mvReaderText().includes('Design review Thursday');
      })()`,
      10000,
    );
    const anaReader = await cdp.waitForJs(
      'Ana reader header shows the Gravatar image',
      `(() => {
        const avatars = [...document.querySelectorAll('.reader .rmeta .mv-av')];
        if (avatars.length < 2) return null;
        const info = avatars.map(avatar => {
          const img = avatar.querySelector('img.mv-av-img');
          return {src: img?.getAttribute('src') ?? null, loaded: !!img && img.complete && img.naturalWidth > 0 && avatar.classList.contains('has-img')};
        });
        return info.every(item => item.loaded) ? info : null;
      })()`,
      12000,
    );
    check(
      'reader avatars (thread summary + header) show the sender Gravatar image',
      anaReader.every(item => item.src === '/api/mail/sender-avatar?email=ana%40example.org'),
      JSON.stringify(anaReader),
    );
    await cdp.waitForJs(
      'Ana HTML body rendered',
      `(() => {
        const doc = window.__mvFrameDoc();
        return !!doc && doc.body?.innerText.includes('Thursday at 14:00');
      })()`,
      12000,
    );
    const anaFrame = await cdp.waitForJs(
      'Ana iframe auto-heights so the short mail needs no inner scrollbar',
      `(() => {
        const frame = window.__mvFrame();
        const doc = window.__mvFrameDoc();
        if (!frame || !doc) return null;
        const root = doc.querySelector('.mv-email-root');
        const contentHeight = Math.max(doc.body.scrollHeight, root ? root.scrollHeight : 0);
        const frameHeight = frame.getBoundingClientRect().height;
        const capped = Math.min(contentHeight, window.innerHeight * 0.72);
        if (frameHeight < capped - 8 || frameHeight < 120) return null;
        return {contentHeight, frameHeight};
      })()`,
      10000,
    );
    check(
      'short HTML mail auto-heights to its content (no clipped text / inner scrollbar)',
      anaFrame.frameHeight >= anaFrame.contentHeight - 8,
      JSON.stringify(anaFrame),
    );
    await cdp.evaluate(`document.querySelector('.reader')?.scrollTo({top: 0}); document.querySelector('.cards')?.scrollTo({top: 0});`);
    await sleep(500);
    await cdp.screenshot(MAIL_AVATARS_SHOT);
    check('screenshot mail-avatars.png written (inbox avatars + reader header avatar)', existsSync(MAIL_AVATARS_SHOT), MAIL_AVATARS_SHOT);
    console.log(`screenshot: ${MAIL_AVATARS_SHOT}`);

    // ---- HTML-only mail (Acme) -------------------------------------------------
    await cdp.waitForJs(
      'Acme HTML-only mail opened',
      `(() => {
        if (!window.__mvClickRow('Acme Support')) return false;
        const doc = window.__mvFrameDoc();
        return !!doc && doc.body?.innerText.includes('Invoice #2026-114');
      })()`,
      15000,
    );
    const acmeFrame = await cdp.waitForJs(
      'Acme HTML content + safe link + reader avatar',
      `(() => {
        const doc = window.__mvFrameDoc();
        if (!doc) return null;
        const link = doc.querySelector('a[href="https://acme.example/invoices/2026-114"]');
        const avatars = [...document.querySelectorAll('.reader .rmeta .mv-av')];
        const avatar = avatars[avatars.length - 1];
        const img = avatar?.querySelector('img.mv-av-img');
        if (!img || !img.complete || !(img.naturalWidth > 0)) return null;
        return {
          linkTarget: link?.getAttribute('target') ?? null,
          linkRel: link?.getAttribute('rel') ?? null,
          avatarSrc: img.getAttribute('src'),
          plain: !!document.querySelector('.mv-plain'),
          frame: !!window.__mvFrame(),
          bodyBackground: getComputedStyle(doc.body).backgroundColor,
          bodyColor: getComputedStyle(doc.body).color,
        };
      })()`,
      12000,
    );
    check(
      'HTML-only mail renders in the reader with a safe new-tab link and the sender favicon avatar',
      acmeFrame.linkTarget === '_blank' &&
        (acmeFrame.linkRel ?? '').includes('noopener') &&
        acmeFrame.avatarSrc === '/api/mail/sender-avatar?email=support%40acme.example' &&
        acmeFrame.frame === true &&
        acmeFrame.plain === false &&
        acmeFrame.bodyBackground === 'rgb(255, 255, 255)' &&
        acmeFrame.bodyColor === 'rgb(20, 20, 20)',
      JSON.stringify(acmeFrame),
    );

    // ---- plain-only mail (Roxana) + initials fallback -------------------------
    await cdp.waitForJs(
      'Roxana plain-text mail opened',
      `(() => {
        if (!window.__mvClickRow('Roxana Ionescu')) return false;
        return window.__mvReaderText().includes('Quick question about the invoice');
      })()`,
      10000,
    );
    const roxanaReader = await cdp.waitForJs(
      'plain fallback + initials in reader',
      `(() => {
        const plain = document.querySelector('.mv-plain');
        const frame = window.__mvFrame();
        const avatars = [...document.querySelectorAll('.reader .rmeta .mv-av')];
        if (!plain || frame || avatars.length < 2) return null;
        const initials = avatars.map(avatar => ({
          missing: avatar.getAttribute('data-avatar') === 'missing',
          text: avatar.textContent.trim(),
          hasImg: !!avatar.querySelector('img'),
        }));
        return {text: plain.textContent, initials};
      })()`,
      12000,
    );
    check(
      'plain-only mail renders the original .rbody fallback (no iframe) with initials avatars',
      roxanaReader.text.includes('Could you send the invoice for November?') &&
        roxanaReader.initials.every(item => item.missing && !item.hasImg) &&
        roxanaReader.initials.every(item => item.text === 'RI'),
      JSON.stringify(roxanaReader.initials),
    );

    // ---- internal account without avatar -> initials in reader ---------------
    await cdp.waitForJs(
      'Team plain mail opened',
      `(() => {
        if (!window.__mvClickRow('Team')) return false;
        return window.__mvReaderText().includes('Team sync notes');
      })()`,
      10000,
    );
    const teamReader = await cdp.waitForJs(
      'Team reader initials fallback',
      `(() => {
        const avatars = [...document.querySelectorAll('.reader .rmeta .mv-av')];
        if (avatars.length < 2) return null;
        const info = avatars.map(avatar => ({
          missing: avatar.getAttribute('data-avatar') === 'missing',
          text: avatar.textContent.trim(),
          hasImg: !!avatar.querySelector('img'),
        }));
        return info.every(item => item.missing && !item.hasImg) ? info : null;
      })()`,
      12000,
    );
    check(
      'internal account without an avatar shows initials in the reader (no external logo leaked)',
      teamReader.every(item => item.text === 'T'),
      JSON.stringify(teamReader),
    );

    // ---- malicious HTML: sanitization + sandbox ------------------------------
    await cdp.waitForJs(
      'Mallory malicious mail opened',
      `(() => {
        if (!window.__mvClickRow('Mallory')) return false;
        const doc = window.__mvFrameDoc();
        return !!doc && doc.readyState === 'complete' && doc.body?.innerText.includes('Visible safe content');
      })()`,
      15000,
    );
    const safety = await cdp.waitForJs(
      'sanitized malicious HTML inspected',
      `(() => {
        const frame = window.__mvFrame();
        const doc = window.__mvFrameDoc();
        if (!frame || !doc || !doc.body) return null;
        const html = doc.documentElement.innerHTML;
        return {
          pwnedParent: window.__dinoPwned ?? null,
          pwnedFrame: doc.defaultView?.__dinoPwned ?? null,
          scripts: doc.querySelectorAll('script').length,
          onHandlers: doc.querySelectorAll('[onerror],[onload],[onclick],[onmouseover]').length,
          forms: doc.querySelectorAll('form,input,button,select,textarea').length,
          iframes: doc.querySelectorAll('iframe,object,embed,svg').length,
          jsLinks: [...doc.querySelectorAll('a')].filter(a => /^javascript:/i.test(a.getAttribute('href') ?? '')).length,
          evilLinkAnchor: !!doc.querySelector('#evil-link'),
          evilLinkText: doc.body.innerText.includes('evil link'),
          goodLink: (() => {
            const a = doc.querySelector('#good-link');
            return a ? {href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel')} : null;
          })(),
          text: doc.body.innerText.includes('Visible safe content'),
          hasAtImport: html.includes('@import'),
          hasJavascriptScheme: /javascript:/i.test(html),
          srcdocHasScript: /<script/i.test(frame.getAttribute('srcdoc') ?? ''),
          srcdocHasOnerror: /onerror/i.test(frame.getAttribute('srcdoc') ?? ''),
          sandbox: frame.getAttribute('sandbox') ?? '',
        };
      })()`,
      12000,
    );
    check(
      'malicious HTML sanitization: no script/onerror/form/iframe/svg/javascript: link survives',
      safety.scripts === 0 &&
        safety.onHandlers === 0 &&
        safety.forms === 0 &&
        safety.iframes === 0 &&
        safety.jsLinks === 0 &&
        safety.evilLinkAnchor === false &&
        safety.evilLinkText === true &&
        safety.hasAtImport === false &&
        safety.hasJavascriptScheme === false &&
        safety.srcdocHasScript === false &&
        safety.srcdocHasOnerror === false,
      JSON.stringify(safety),
    );
    check(
      'malicious HTML does not execute (no script/onerror/javascript: payload ran) and safe content stays',
      safety.pwnedParent === null &&
        safety.pwnedFrame === null &&
        safety.text === true &&
        safety.goodLink?.target === '_blank' &&
        (safety.goodLink?.rel ?? '').includes('noopener'),
      JSON.stringify({pwnedParent: safety.pwnedParent, pwnedFrame: safety.pwnedFrame, goodLink: safety.goodLink}),
    );
    check(
      'malicious HTML iframe keeps the restrictive sandbox (no allow-scripts/forms/top-navigation)',
      !safety.sandbox.includes('allow-scripts') &&
        !safety.sandbox.includes('allow-forms') &&
        !safety.sandbox.includes('allow-top-navigation'),
      safety.sandbox,
    );

    // ---- Sent folder: acting account's own avatar -----------------------------
    await cdp.waitForJs(
      'Sent folder opened with the sent copy',
      `(() => {
        if (!window.__mvClickNav('Sent')) return false;
        return !!window.__mvRow('Staticlabs') && window.__mvReaderText().includes('Sent from DinoMail');
      })()`,
      15000,
    );
    const sentAvatar = await cdp.waitForJs(
      'Sent row shows the acting account avatar',
      `(() => {
        const row = window.__mvRow('Staticlabs');
        const img = row?.querySelector('.av img.mv-av-img');
        if (!img || !img.complete || !(img.naturalWidth > 0)) return null;
        return {src: img.getAttribute('src'), rowText: row?.querySelector('.who > span')?.textContent?.trim()};
      })()`,
      12000,
    );
    check(
      'Sent folder: the acting account own Sent copy shows its uploaded avatar (internal sender resolution)',
      sentAvatar.src === '/api/mail/sender-avatar?email=adrian%40mail.staticlabs.ro' && sentAvatar.rowText === 'Staticlabs',
      JSON.stringify(sentAvatar),
    );

    // ---- page health -----------------------------------------------------------
    const exceptions = cdp.events.filter(event => event.method === 'Runtime.exceptionThrown');
    const consoleErrors = cdp.events.filter(
      event => event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error',
    );
    check(
      'no uncaught page exceptions while driving the HTML reader and avatars',
      exceptions.length === 0,
      JSON.stringify(exceptions.slice(0, 2)),
    );
    check(
      'no error-level console output from the mail screen',
      consoleErrors.length === 0,
      JSON.stringify(consoleErrors.slice(0, 2)),
    );
  } finally {
    try {
      cdp?.close();
    } catch {
      // best effort
    }
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGTERM');
      await sleep(500);
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    try {
      inbound?.close();
    } catch {
      // best effort
    }
    try {
      db?.close();
    } catch {
      // best effort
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
    try {
      rmSync(chromeProfile, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all mail-view UI checks succeeded (${RUN})`);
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
