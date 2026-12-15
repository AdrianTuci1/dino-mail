#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for the "Sender identity & signature" Settings
 * section and the topbar profile image.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real sessions) on the
 * freshly built client (`pnpm build`, served from dist/client), signs in through
 * the real login endpoint, injects the session cookie into Chrome and drives the
 * actual React UI:
 *
 *   /settings -> Sender identity & signature section prefilled from env defaults
 *   choose a profile image (file input) -> preview + "selected — save to apply"
 *   type the signature, click Save -> API stores display name/signature/avatar,
 *     inline success notice appears, the topbar avatar + profile avatar switch
 *     from initials to the uploaded image (window event refreshes the shell)
 *   Remove + Save -> public avatar 404, topbar avatar falls back to initials
 *   upload again + Save -> restored, final screenshot with topbar avatar +
 *     the identity section (docs/screens/settings-identity.png)
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/branding-ui-smoke.mjs
 *
 * Env:
 *   CHROME_PATH       overrides the Chrome binary
 *   SCREENSHOT_DIR    overrides the screenshot directory (default ../docs/screens)
 *   AVATAR_FILE       use this PNG/JPEG/WebP as the uploaded image (e.g. the real
 *                     Staticlabs logo for the docs screenshot); otherwise a small
 *                     generated PNG is used so the smoke is self-contained
 *   SCREENSHOT_NAME   output file name in SCREENSHOT_DIR (default settings-identity.png)
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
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

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `branding-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const ENV_FROM_NAME = 'Staticlabs';
const ENV_SIGNATURE = 'Staticlabs — software that ships.\nhttps://staticlabs.ro';
const DB_SIGNATURE = 'Staticlabs\nhttps://staticlabs.ro\nhello@staticlabs.ro';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');
const SCREENSHOT_NAME = process.env.SCREENSHOT_NAME ?? 'settings-identity.png';
const SCREENSHOT = path.join(SCREENSHOT_DIR, SCREENSHOT_NAME);
const AVATAR_MAX_BYTES = 512 * 1024;

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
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
// Test avatar (generated in-process unless AVATAR_FILE supplies a real image).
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
function makeAvatarPng(size = 96) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const offset = y * stride + 1 + x * 4;
    raw[offset] = r;
    raw[offset + 1] = g;
    raw[offset + 2] = b;
    raw[offset + 3] = 255;
  };
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) set(x, y, 20, 20, 20);
  for (const [x0, y0, y1] of [[24, 56, 78], [43, 40, 78], [62, 26, 78]]) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x0 + 11; x += 1) set(x, y, 255, 255, 255);
    }
  }
  for (let y = 14; y < 22; y += 1) for (let x = 74; x < 82; x += 1) set(x, y, 255, 206, 47);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Let Chrome pick the MIME type from the file name; only PNG/JPEG/WebP allowed. */
function avatarMimeFor(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client (same shape as calendar-ui-smoke).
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

  async waitForJs(label, expression, timeoutMs = 10000) {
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

/** Types into a React controlled input/textarea the way a user would. */
async function typeInto(cdp, selector, value) {
  const ok = await cdp.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const proto = input instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  })()`);
  if (!ok) throw new Error(`input not found: ${selector}`);
  await sleep(160);
}

async function clickButton(cdp, text, scope = 'document') {
  const ok = await cdp.evaluate(`(() => {
    const buttons = [...${scope}.querySelectorAll('button')];
    const button = buttons.find(candidate => candidate.textContent.trim() === ${JSON.stringify(text)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!ok) throw new Error(`button not found: ${text}`);
  await sleep(160);
}

/** Picks a file through the real <input type=file> change handler (no DOM domain). */
async function chooseAvatar(cdp, {filename, mimeType, base64}) {
  const ok = await cdp.evaluate(`(() => {
    const input = document.querySelector('#mm-identity-avatar-input');
    if (!input) return false;
    const binary = atob(${JSON.stringify(base64)});
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], ${JSON.stringify(filename)}, {type: ${JSON.stringify(mimeType)}});
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  })()`);
  if (!ok) throw new Error('avatar file input not found');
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

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  const avatarFile = process.env.AVATAR_FILE ?? '';
  const avatarBytes =
    avatarFile.length > 0
      ? readFileSync(avatarFile)
      : makeAvatarPng();
  requireCondition(avatarBytes.length > 0, 'avatar fixture is empty');
  requireCondition(
    avatarBytes.length <= AVATAR_MAX_BYTES,
    `avatar fixture is larger than 512 KiB (${avatarBytes.length} bytes)`,
  );
  const avatarFilename = avatarFile.length > 0 ? path.basename(avatarFile) : 'branding-avatar.png';
  const avatarMime = avatarMimeFor(avatarFilename);
  const avatarBase64 = avatarBytes.toString('base64');

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);
  console.log(`avatar fixture: ${avatarFile || '(generated PNG)'} (${avatarBytes.length} bytes, ${avatarMime})`);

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
    MAIL_FROM_NAME: ENV_FROM_NAME,
    MAIL_SIGNATURE_TEXT: ENV_SIGNATURE,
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

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-branding-ui-'));
  let chrome = null;
  let cdp = null;
  let db = null;
  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    // ---- real setup + login (session cookie the browser will use) ----------
    const setup = await fetch(`${appUrl}/api/setup`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD}),
    });
    requireCondition(setup.ok, `setup failed: HTTP ${setup.status}`);
    const login = await fetch(`${appUrl}/api/auth/login`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD}),
    });
    requireCondition(login.ok, `login failed: HTTP ${login.status}`);
    const sessionToken = cookieFromResponse(login);
    requireCondition(sessionToken.length > 0, 'login did not return a session cookie');
    const sessionCookie = `${SESSION_COOKIE}=${sessionToken}`;
    // The cookie value is the full `token.signature` pair (see auth/session.ts).
    const sessionCookieValue = sessionToken;

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');
    const owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, `seeded owner ${OWNER_EMAIL} missing`);

    const api = async (pathname, {method = 'GET', body, cookie = sessionCookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (body !== undefined) requestHeaders['content-type'] = 'application/json';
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
      return {status: response.status, body: parsed, headers: response.headers};
    };

    // ---- headless Chrome ----------------------------------------------------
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
      value: sessionCookieValue,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');
    console.log('chrome connected, session cookie set');

    // Sender identity & signature is its own deep-linked Settings view.
    await cdp.send('Page.navigate', {url: `${appUrl}/settings?view=signature`});
    await cdp.waitForJs(
      'Settings identity section + topbar',
      `document.readyState === 'complete' && !!document.querySelector('#sender-identity') && !!document.querySelector('header.topbar') && !!document.querySelector('#mm-identity-display-name')`,
      25000,
    );
    await cdp.waitForJs(
      'identity section loaded from API',
      `document.querySelector('#mm-identity-display-name')?.value === ${JSON.stringify(ENV_FROM_NAME)}`,
      10000,
    );
    check('headless Chrome renders Settings + the Sender identity & signature section', true);

    const initial = await cdp.evaluate(`(() => {
      const section = document.querySelector('#sender-identity');
      const display = document.querySelector('#mm-identity-display-name');
      const signature = document.querySelector('#mm-identity-signature');
      const topbarAvatar = document.querySelector('header.topbar button.avatar');
      return {
        display: display?.value ?? null,
        displayPlaceholder: display?.getAttribute('placeholder') ?? null,
        signature: signature?.value ?? null,
        envHint: section?.textContent.includes('Environment defaults') ?? false,
        envHintMentionsName: section?.textContent.includes(${JSON.stringify(ENV_FROM_NAME)}) ?? false,
        previewImg: !!section?.querySelector('img[alt="Profile image preview"]'),
        topbarInitials: topbarAvatar?.textContent.trim() ?? '',
        topbarImg: !!topbarAvatar?.querySelector('img'),
        hasRemove: [...(section?.querySelectorAll('button') ?? [])].some(b => b.textContent.trim() === 'Remove'),
      };
    })()`);
    check(
      'section is prefilled from the effective identity (env fallbacks) and shows env default hints',
      initial.display === ENV_FROM_NAME &&
        initial.displayPlaceholder === 'Staticlabs' &&
        initial.signature === ENV_SIGNATURE &&
        initial.envHint &&
        initial.envHintMentionsName,
      JSON.stringify(initial),
    );
    check(
      'before upload: preview shows "No image", topbar avatar shows initials, no Remove button',
      initial.previewImg === false && initial.topbarImg === false && initial.topbarInitials.length > 0 && initial.hasRemove === false,
      JSON.stringify(initial),
    );

    // ---- type DB override values + pick the profile image --------------------
    await typeInto(cdp, '#mm-identity-signature', DB_SIGNATURE);
    await chooseAvatar(cdp, {
      filename: avatarFilename,
      mimeType: avatarMime,
      base64: avatarBase64,
    });
    await cdp.waitForJs(
      'avatar preview after choosing a file',
      `(() => {
        const img = document.querySelector('#sender-identity img[alt="Profile image preview"]');
        return !!img && img.getAttribute('src')?.startsWith('data:');
      })()`,
      10000,
    );
    const picked = await cdp.evaluate(`(() => {
      const section = document.querySelector('#sender-identity');
      return {
        previewSrc: section?.querySelector('img[alt="Profile image preview"]')?.getAttribute('src')?.slice(0, 30) ?? '',
        selectedNote: section?.textContent.includes('Image selected — save to apply.') ?? false,
        hasRemove: [...(section?.querySelectorAll('button') ?? [])].some(b => b.textContent.trim() === 'Remove'),
        uploadLabel: [...(section?.querySelectorAll('button') ?? [])].map(b => b.textContent.trim()).find(t => t.includes('image')) ?? '',
      };
    })()`);
    check(
      'choosing a file previews it immediately and offers Remove (not saved yet)',
      picked.previewSrc.startsWith('data:image/') && picked.selectedNote && picked.hasRemove,
      JSON.stringify(picked),
    );
    const beforeSave = await api('/api/settings/identity');
    check(
      'nothing is persisted before Save (display name still env default, no avatar)',
      beforeSave.body?.displayName === ENV_FROM_NAME &&
        beforeSave.body?.signatureText === ENV_SIGNATURE &&
        beforeSave.body?.hasAvatar === false,
      JSON.stringify(beforeSave.body),
    );

    // ---- Save: API + notice + topbar avatar refresh --------------------------
    await clickButton(cdp, 'Save identity');
    await cdp.waitForJs(
      'saved notice',
      `document.querySelector('#sender-identity')?.textContent.includes('Sender identity saved') ?? false`,
      12000,
    );
    await cdp.waitForJs(
      'topbar avatar image after save',
      `(() => {
        const img = document.querySelector('header.topbar button.avatar img');
        return !!img && img.complete && img.naturalWidth > 0 && /\\/api\\/branding\\/avatar\\?v=\\d+/.test(img.getAttribute('src') ?? '');
      })()`,
      12000,
    );
    const savedApi = await api('/api/settings/identity');
    check(
      'Save persists display name, signature and avatar through the real API',
      savedApi.status === 200 &&
        savedApi.body?.displayName === 'Staticlabs' &&
        savedApi.body?.signatureText === DB_SIGNATURE &&
        savedApi.body?.hasAvatar === true &&
        typeof savedApi.body?.avatarUrl === 'string' &&
        /\/api\/branding\/avatar\?v=\d+$/.test(savedApi.body.avatarUrl),
      JSON.stringify(savedApi.body),
    );
    const savedAvatar = await fetch(savedApi.body.avatarUrl);
    const savedAvatarBytes = Buffer.from(await savedAvatar.arrayBuffer());
    check(
      'public avatar URL from the identity response serves the exact uploaded bytes',
      savedAvatar.status === 200 &&
        savedAvatar.headers.get('content-type') === avatarMime &&
        savedAvatarBytes.equals(avatarBytes),
      `HTTP ${savedAvatar.status}, ${savedAvatarBytes.length} vs ${avatarBytes.length} bytes`,
    );
    const afterSave = await cdp.evaluate(`(() => {
      const section = document.querySelector('#sender-identity');
      const topbar = document.querySelector('header.topbar button.avatar');
      const topbarImg = topbar?.querySelector('img');
      const prof = [...document.querySelectorAll('section')].find(s => s.textContent.includes('Profile'))?.querySelector('img');
      return {
        notice: section?.textContent.includes('Sender identity saved') ?? false,
        badge: [...(section?.querySelectorAll('.badge') ?? [])].map(b => b.textContent.trim()).find(t => t === 'ok') ?? '',
        previewSrc: section?.querySelector('img[alt="Profile image preview"]')?.getAttribute('src') ?? '',
        topbarSrc: topbarImg?.getAttribute('src') ?? '',
        topbarBox: topbar ? {w: Math.round(topbar.getBoundingClientRect().width), h: Math.round(topbar.getBoundingClientRect().height)} : null,
        profileImg: !!prof,
        selectedNoteStill: section?.textContent.includes('Image selected — save to apply.') ?? false,
      };
    })()`);
    check(
      'inline ok notice is shown and the pending-image note is cleared',
      afterSave.notice && afterSave.badge === 'ok' && afterSave.selectedNoteStill === false,
      JSON.stringify(afterSave),
    );
    check(
      'preview, topbar avatar and Settings profile avatar all show the saved image',
      afterSave.previewSrc === savedApi.body.avatarUrl &&
        afterSave.topbarSrc === savedApi.body.avatarUrl &&
        afterSave.profileImg === true,
      JSON.stringify(afterSave),
    );
    check(
      'topbar avatar keeps its subtle 28×28 circular slot',
      afterSave.topbarBox?.w === 28 && afterSave.topbarBox?.h === 28,
      JSON.stringify(afterSave.topbarBox),
    );

    // ---- Remove + Save -> initials return, public avatar 404 ----------------
    await clickButton(cdp, 'Remove');
    await cdp.waitForJs(
      'remove staged',
      `document.querySelector('#sender-identity')?.textContent.includes('Image removed — save to apply.') ?? false`,
      8000,
    );
    const removedStaged = await cdp.evaluate(`(() => {
      const section = document.querySelector('#sender-identity');
      return {
        previewStillThere: !!section?.querySelector('img[alt="Profile image preview"]'),
        noImage: section?.textContent.includes('No image') ?? false,
      };
    })()`);
    check(
      'Remove stages the deletion (preview clears, note says save to apply)',
      removedStaged.previewStillThere === false && removedStaged.noImage === true,
      JSON.stringify(removedStaged),
    );
    await clickButton(cdp, 'Save identity');
    await cdp.waitForJs(
      'topbar falls back to initials after removal save',
      `(() => {
        const topbar = document.querySelector('header.topbar button.avatar');
        return !!topbar && !topbar.querySelector('img') && (topbar.textContent.trim().length > 0);
      })()`,
      12000,
    );
    const removedApi = await api('/api/settings/identity');
    check(
      'Remove + Save clears hasAvatar/avatarUrl and keeps the name/signature',
      removedApi.body?.hasAvatar === false &&
        removedApi.body?.avatarUrl === null &&
        removedApi.body?.displayName === 'Staticlabs' &&
        removedApi.body?.signatureText === DB_SIGNATURE,
      JSON.stringify(removedApi.body),
    );
    const avatar404 = await fetch(`${appUrl}/api/branding/avatar`);
    check('public avatar -> 404 after removing it in the UI', avatar404.status === 404, `HTTP ${avatar404.status}`);

    // ---- Re-upload + Save for the final screenshot ---------------------------
    await chooseAvatar(cdp, {
      filename: avatarFilename,
      mimeType: avatarMime,
      base64: avatarBase64,
    });
    await cdp.waitForJs(
      'avatar preview after re-upload',
      `document.querySelector('#sender-identity img[alt="Profile image preview"]')?.getAttribute('src')?.startsWith('data:') ?? false`,
      10000,
    );
    await clickButton(cdp, 'Save identity');
    await cdp.waitForJs(
      'topbar avatar image after re-upload',
      `(() => {
        const img = document.querySelector('header.topbar button.avatar img');
        return !!img && img.complete && img.naturalWidth > 0;
      })()`,
      12000,
    );
    const finalApi = await api('/api/settings/identity');
    check(
      're-upload + Save restores the profile image',
      finalApi.body?.hasAvatar === true &&
        typeof finalApi.body?.avatarUrl === 'string' &&
        finalApi.body.updatedAt > removedApi.body.updatedAt,
      JSON.stringify(finalApi.body),
    );

    // Scroll the identity section to the top of the scrollable Settings pane;
    // the topbar lives outside that pane and stays visible in the screenshot.
    await cdp.evaluate(`(() => {
      const el = document.getElementById('sender-identity');
      el?.scrollIntoView({block: 'start'});
      return !!el;
    })()`);
    await sleep(450);
    await cdp.waitForJs(
      'identity section + topbar in viewport',
      `(() => {
        const section = document.getElementById('sender-identity')?.getBoundingClientRect();
        const topbar = document.querySelector('header.topbar')?.getBoundingClientRect();
        const topbarImg = document.querySelector('header.topbar button.avatar img');
        if (!section || !topbar || !topbarImg || !topbarImg.complete) return false;
        // The scroll container may land on a fractional pixel; allow 2px slack.
        return (
          section.top >= topbar.height - 2 &&
          section.top < 220 &&
          section.bottom <= window.innerHeight + 4
        );
      })()`,
      8000,
    );
    const consoleErrors = cdp.events
      .filter(event => event.method === 'Runtime.exceptionThrown')
      .concat(
        cdp.events.filter(
          event =>
            event.method === 'Runtime.consoleAPICalled' &&
            event.params?.type === 'error',
        ),
      );
    await cdp.screenshot(SCREENSHOT);
    check('screenshot of the Settings identity section + topbar avatar written', existsSync(SCREENSHOT), SCREENSHOT);
    check(
      'no uncaught page exceptions while driving the Settings identity UI',
      consoleErrors.length === 0,
      JSON.stringify(consoleErrors.slice(0, 2)),
    );
    console.log(`screenshot: ${SCREENSHOT}`);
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
    try {
      rmSync(chromeProfile, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all branding UI checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`\nFAILED ${failures.length}:`);
  for (const failure of failures) console.log(`  - ${failure}`);
  if (serverLog) console.log(`\nserver log tail:\n${serverLog.slice(-2500)}`);
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
