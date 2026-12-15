#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for the Admin UX overhaul:
 *
 *   - Admin root is compact: header + quicklinks + action buttons + Mailboxes
 *     list/drawer. Sending / App passwords / Aliases live in centered modals.
 *   - Headline quicklinks: exact Cloudflare zone DNS URL (account + env zone,
 *     also for a legacy domain row whose zone_id is NULL), Resend domains and
 *     Resend API keys. Fallback to https://dash.cloudflare.com/ when the env ids
 *     are missing (second disposable server covers that).
 *   - Centered modal system: Sending (wide ~1040px), App passwords, Aliases,
 *     New mailbox, Add domain, and the Reset/Invite result modal all open
 *     centered; Esc and backdrop click dismiss them.
 *   - Add domain is a centered modal on Domains, opened from the button, the
 *     empty state, and `/admin/domains?add=1` (the Admin "Add domain" action).
 *   - Accounts: Reset works for self AND other accounts, result modal shows the
 *     emailSent badge + provider + clickable link + Copy/Open/Dismiss, the
 *     self row keeps "manage in Settings", the acting account has a `current`
 *     badge, other permitted accounts have a Switch button that calls
 *     POST /api/mail/account and lands on /mail.
 *   - Topbar switcher with 2+ accounts switches inbox and back; with exactly
 *     one mailbox it shows the single-account hint.
 *   - A shared reset link opened in an already-signed-in browser still renders
 *     the reset form and redeems the token.
 *
 * The disposable server runs with a real SMTP relay sink (SEND_PROVIDER=smtp)
 * so the reset/invite emails are actually captured and `emailSent: true` is
 * exercised through the real send pipeline. Its only external-looking calls are
 * the Cloudflare env ids for quicklink URLs (no token is ever sent anywhere).
 *
 * Run from the app directory after `pnpm build` (the Node entry serves
 * dist/client):
 *
 *   node scripts/admin-ui-smoke.mjs
 *
 * Env:
 *   CHROME_PATH     overrides the Chrome binary
 *   SCREENSHOT_DIR  overrides the screenshot directory (default ../docs/screens)
 */

import {randomBytes} from 'node:crypto';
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
import path from 'node:path';
import nodemailer from 'nodemailer';
import PostalMime from 'postal-mime';
import {SMTPServer} from 'smtp-server';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `admin-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';

const OWNER_EMAIL = 'hello@staticlabs.ro';
const OWNER_NAME = 'Staticlabs';
const OWNER_PASSWORD = 'owner-pass-1234';
const NEW_OWNER_PASSWORD = 'owner-new-pass-5678';
const SUPPORT_EMAIL = 'support@staticlabs.ro';
const ANA_EMAIL = 'ana@staticlabs.ro';
const DOMAIN = 'staticlabs.ro';

// Public Cloudflare identifiers used only to build/assert quicklink URLs.
const CF_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const CF_ZONE_ID = 'fedcba9876543210fedcba9876543210';
const CF_API_TOKEN = 'cf-token-secret-must-not-leak-9f8e7d';
const CF_EXACT_URL = `https://dash.cloudflare.com/${CF_ACCOUNT_ID}/${CF_ZONE_ID}/dns/records`;
const RESEND_DOMAINS_URL = 'https://resend.com/domains';
const RESEND_KEYS_URL = 'https://resend.com/api-keys';
const CLOUDFLARE_FALLBACK_URL = 'https://dash.cloudflare.com/';
// The public origin used for generated links (production-like reset/invite
// emails + screenshots). The disposable server still serves locally; the smoke
// redeems the token against `base`, which is where the same token lives.
const PUBLIC_APP_URL = 'https://mail.staticlabs.ro';

const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');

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

function cookieValueFrom(response, name) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = new RegExp(`${name}=([^;]+)`).exec(value);
    if (match) return match[1];
  }
  return '';
}

function rawHeader(raw, name) {
  const re = new RegExp(`^${name}:\\s*(.*(?:\\r?\\n[ \\t].*)*)`, 'im');
  const match = re.exec(raw);
  return match ? match[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
}

/** Width/height from a PNG's IHDR chunk (for screenshot dimension checks). */
function pngSize(file) {
  const buffer = readFileSync(file);
  return {width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20)};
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
      if (message.id === undefined) return;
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

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

async function setField(cdp, selector, value, index = 0) {
  const ok = await cdp.evaluate(`(() => {
    const input = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
    if (!input) return false;
    const proto =
      input instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype
      : input instanceof HTMLSelectElement ? window.HTMLSelectElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  })()`);
  if (!ok) throw new Error(`field not found: ${selector}[${index}]`);
  await sleep(160);
}

async function click(cdp, selector) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`element not found: ${selector}`);
  await sleep(160);
}

async function clickText(cdp, selector, text) {
  const ok = await cdp.evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
      candidate => candidate.textContent.trim() === ${JSON.stringify(text)},
    );
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`element not found: ${selector} with text "${text}"`);
  await sleep(160);
}

async function pressEscape(cdp) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await sleep(220);
}

async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', clickCount: 1});
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', clickCount: 1});
  await sleep(220);
}

/** Real mouse click at an element's center (counts as a user gesture). */
async function clickElementAt(cdp, selector) {
  const point = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  })()`);
  if (!point) throw new Error(`element not found for mouse click: ${selector}`);
  await clickAt(cdp, point.x, point.y);
}

async function waitForModal(cdp, name, timeout = 10000) {
  await cdp.waitForJs(`modal ${name} open`, `!!document.querySelector('[data-modal="${name}"] .modal-card')`, timeout);
}

async function waitModalGone(cdp, name, timeout = 10000) {
  await cdp.waitForJs(`modal ${name} closed`, `!document.querySelector('[data-modal="${name}"]')`, timeout);
}

async function modalRect(cdp, name) {
  return cdp.evaluate(`(() => {
    const overlay = document.querySelector('[data-modal="${name}"]');
    const card = overlay?.querySelector('.modal-card');
    if (!overlay || !card) return null;
    const r = card.getBoundingClientRect();
    const style = getComputedStyle(overlay);
    const dialog = overlay.querySelector('[role="dialog"]');
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      vw: window.innerWidth,
      vh: window.innerHeight,
      align: style.alignItems,
      justify: style.justifyContent,
      ariaModal: dialog?.getAttribute('aria-modal') ?? '',
      ariaLabel: dialog?.getAttribute('aria-label') ?? '',
    };
  })()`);
}

function centered(rect, tolerance = 2) {
  return (
    !!rect &&
    Math.abs(rect.left + rect.width / 2 - rect.vw / 2) <= tolerance &&
    Math.abs(rect.top + rect.height / 2 - rect.vh / 2) <= tolerance
  );
}

async function pageJson(cdp, pathname) {
  return cdp.evaluate(
    `(async () => {
      try {
        const response = await fetch(${JSON.stringify(pathname)});
        const body = await response.json().catch(() => null);
        return {status: response.status, body};
      } catch (error) {
        return {status: 0, body: String(error)};
      }
    })()`,
    {awaitPromise: true},
  );
}

async function openSwitcher(cdp) {
  await cdp.evaluate(`document.querySelector('header.topbar .mb-switch')?.click()`);
  await cdp.waitForJs('topbar switcher open', `!!document.querySelector('[role="listbox"]')`, 8000);
  await sleep(120);
}

async function switcherInfo(cdp) {
  return cdp.evaluate(`(() => {
    const box = document.querySelector('[role="listbox"]');
    if (!box) return null;
    return {
      options: [...box.querySelectorAll('[role="option"]')].map(option => ({
        text: option.textContent.replace(/\\s+/g, ' ').trim(),
        selected: option.getAttribute('aria-selected'),
        disabled: option.disabled,
      })),
      hint: box.querySelector('[data-hint="single-mailbox"]')?.textContent?.trim() ?? null,
      hintTag: box.querySelector('[data-hint="single-mailbox"]')?.tagName ?? null,
      canSwitchNote: box.textContent.includes('Your role only sees its own mailbox.'),
    };
  })()`);
}

async function clickSwitcherOption(cdp, email) {
  const ok = await cdp.evaluate(`(() => {
    const box = document.querySelector('[role="listbox"]');
    const option = [...(box?.querySelectorAll('[role="option"]') ?? [])].find(candidate =>
      (candidate.textContent ?? '').includes(${JSON.stringify(email)}),
    );
    if (!option) return false;
    option.click();
    return true;
  })()`);
  if (!ok) throw new Error(`switcher option not found: ${email}`);
  await sleep(200);
}

async function mailSubjects(cdp) {
  return cdp.evaluate(
    `[...document.querySelectorAll('.mailcard .subj')].map(el => el.textContent.trim())`,
  );
}

async function waitInboxContains(cdp, subject, label, timeout = 20000) {
  await cdp.waitForJs(
    label,
    `[...document.querySelectorAll('.mailcard .subj')].some(el => el.textContent.includes(${JSON.stringify(subject)}))`,
    timeout,
  );
}

// ---------------------------------------------------------------------------
// Server + SMTP relay sink helpers
// ---------------------------------------------------------------------------

function spawnServer(env) {
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/node.ts'], {
    cwd: APP_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const collect = chunk => {
    log += chunk.toString();
    if (log.length > 200000) log = log.slice(-100000);
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);
  const exited = new Promise(resolve =>
    server.once('exit', (code, signal) => resolve({code, signal})),
  );
  return {server, exited, log: () => log};
}

async function stopServer(handle) {
  if (!handle) return;
  if (handle.server.exitCode === null && handle.server.signalCode === null) {
    handle.server.kill('SIGTERM');
    await Promise.race([handle.exited, sleep(5000)]);
    if (handle.server.exitCode === null && handle.server.signalCode === null) {
      handle.server.kill('SIGKILL');
    }
    await Promise.race([handle.exited, sleep(2000)]);
  }
}

function baseEnv() {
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
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_ZONE_ID',
    'CLOUDFLARE_API_TOKEN',
    'SEND_PROVIDER',
  ]) {
    delete env[key];
  }
  return env;
}

async function apiFor(baseUrl, cookie) {
  return async (pathname, {method = 'GET', body, headers = {}, useCookie = true} = {}) => {
    const requestHeaders = {...headers};
    if (useCookie && cookie) requestHeaders.cookie = `${SESSION_COOKIE}=${cookie}`;
    if (body !== undefined) requestHeaders['content-type'] = 'application/json';
    const response = await fetch(`${baseUrl}${pathname}`, {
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
}

async function setupAndLogin(baseUrl, {email, password, name}) {
  const setup = await fetch(`${baseUrl}/api/setup`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({email, password, name}),
  });
  requireCondition(setup.ok, `setup failed: HTTP ${setup.status}`);
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({email, password}),
  });
  requireCondition(login.ok, `login failed: HTTP ${login.status}`);
  const cookie = cookieValueFrom(login, SESSION_COOKIE);
  requireCondition(cookie.length > 0, 'login did not return a session cookie');
  return cookie;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  mkdirSync(SCREENSHOT_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );

  const [httpPort, smtpInPort, imapPort, submissionPort, sinkPort] = await freePorts(5);
  const base = `http://127.0.0.1:${httpPort}`;
  const ownerSubject = `Owner inbox — hello mailbox ${RUN}`;
  const supportSubject = `Support inbox — shared mailbox ${RUN}`;
  const anaSubject = `Ana inbox — personal ${RUN}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpInPort} imap=${imapPort} submission=${submissionPort} relaySink=${sinkPort}`);
  console.log(`disposable DB: ${DB_PATH}`);
  console.log(`screenshots: ${SCREENSHOT_DIR}`);

  // ---- outgoing SMTP relay sink (captures reset/invite/test emails) --------
  const sinkMessages = [];
  const smtpSink = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    hideSTARTTLS: true,
    onData(stream, session, callback) {
      const chunks = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        sinkMessages.push({
          raw: Buffer.concat(chunks).toString('utf8'),
          rcpt: session.envelope.rcptTo.map(recipient => recipient.address),
        });
        callback(null, '250 Captured');
      });
    },
  });
  await new Promise((resolve, reject) => {
    smtpSink.once('error', reject);
    smtpSink.listen(sinkPort, '127.0.0.1', resolve);
  });

  async function findSinkMessage(predicate, label, timeoutMs = 15000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      for (const message of sinkMessages) {
        if (!message.parsed) message.parsed = await PostalMime.parse(message.raw);
        if (predicate(message)) return message;
      }
      await sleep(150);
    }
    throw new Error(
      `timed out waiting for email: ${label} (captured ${sinkMessages.length}: ${JSON.stringify(
        sinkMessages.map(m => ({rcpt: m.rcpt, subject: rawHeader(m.raw, 'subject')})),
      )})`,
    );
  }

  const env = baseEnv();
  Object.assign(env, {
    PORT: String(httpPort),
    SMTP_IN_PORT: String(smtpInPort),
    IMAP_PORT: String(imapPort),
    SUBMISSION_PORT: String(submissionPort),
    MAIL_DB_PATH: DB_PATH,
    ADMIN_EMAIL: OWNER_EMAIL,
    ADMIN_NAME: OWNER_NAME,
    SESSION_SECRET,
    APP_URL: PUBLIC_APP_URL,
    // Real relay path: reset/invite emails are actually delivered to the sink
    // and `emailSent` is true.
    SEND_PROVIDER: 'smtp',
    SMTP_URL: `smtp://127.0.0.1:${sinkPort}`,
    // Public identifiers for the exact Cloudflare quicklink; the token must
    // never appear in any API response or DOM attribute.
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT_ID,
    CLOUDFLARE_ZONE_ID: CF_ZONE_ID,
    CLOUDFLARE_API_TOKEN: CF_API_TOKEN,
  });

  const mainServer = spawnServer(env);
  let fallbackServer = null;
  let sinkClosed = false;
  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-admin-ui-'));
  let chrome = null;
  let cdp = null;
  let db = null;

  try {
    await waitForHttp(`${base}/api/health`);
    await waitForTcp(smtpInPort);

    // ---- real setup + login + DB ------------------------------------------
    const sessionValue = await setupAndLogin(base, {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      name: OWNER_NAME,
    });
    const api = await apiFor(base, sessionValue);
    const me = await api('/api/me');
    const ownerId = me.body?.id;
    requireCondition(typeof ownerId === 'string' && ownerId.length > 0, 'owner id missing from /api/me');

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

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
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.bringToFront').catch(() => {});
    const cookieResult = await cdp.send('Network.setCookie', {
      name: SESSION_COOKIE,
      value: sessionValue,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');
    try {
      await cdp.send('Browser.grantPermissions', {
        origin: base,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
    } catch {
      // Clipboard permission is best-effort; copyText has a selection fallback.
    }

    const setSessionCookie = async (value, origin) => {
      const result = await cdp.send('Network.setCookie', {
        name: SESSION_COOKIE,
        value,
        domain: '127.0.0.1',
        path: '/',
        httpOnly: true,
      });
      requireCondition(result.success !== false, 'Network.setCookie failed');
      if (origin) {
        await cdp.send('Browser.grantPermissions', {
          origin,
          permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
        }).catch(() => {});
      }
    };

    const navigate = async (url, waitExpr, label, timeout = 25000) => {
      await cdp.send('Page.navigate', {url});
      await cdp.waitForJs(label, waitExpr, timeout);
    };

    // =======================================================================
    console.log('\n[1] Admin root: compact layout, exact quicklinks, single-account hint');
    // =======================================================================
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Mailboxes' && !!document.querySelector('[data-quicklinks]')`,
      'Admin root',
    );
    await cdp.waitForJs(
      'quicklinks resolved from /api/domains',
      `document.querySelector('.quicklinks [data-qlink="cloudflare"]')?.getAttribute('data-exact') === 'true'`,
      10000,
    );

    const root = await cdp.evaluate(`(() => {
      const links = {};
      for (const a of document.querySelectorAll('.quicklinks [data-qlink]')) {
        links[a.getAttribute('data-qlink')] = {
          href: a.getAttribute('href'),
          exact: a.getAttribute('data-exact'),
          text: a.textContent.replace(/\\s+/g, ' ').trim(),
        };
      }
      return {
        path: location.pathname,
        h1: document.querySelector('.admin h1')?.textContent.trim() ?? '',
        links,
        html: document.querySelector('.quicklinks')?.innerHTML ?? '',
        actions: [...document.querySelectorAll('.adminhead [data-action]')].map(b => b.getAttribute('data-action')),
        hasInlineSending: !!document.querySelector('#send-provider'),
        hasInlineAppPasswords: !!document.querySelector('#app-password-label'),
        hasInlineAliases: !!document.querySelector('#alias-address'),
        hasInlineDomainForm: !!document.querySelector('#domain-hostname'),
        bodyTextLength: document.body.innerText.length,
        text: document.body.innerText,
      };
    })()`);
    check('Admin root renders the compact Mailboxes header', root.path === '/admin' && root.h1 === 'Mailboxes', JSON.stringify({path: root.path, h1: root.h1}));
    check(
      'Admin quicklinks: exact Cloudflare zone DNS URL, Resend domains and Resend API keys',
      root.links.cloudflare?.href === CF_EXACT_URL &&
        root.links.cloudflare?.exact === 'true' &&
        root.links['resend-domains']?.href === RESEND_DOMAINS_URL &&
        root.links['resend-keys']?.href === RESEND_KEYS_URL,
      JSON.stringify(root.links),
    );
    check(
      'Admin root is compact: Sending / App passwords / Aliases / Add domain are not inline',
      root.hasInlineSending === false &&
        root.hasInlineAppPasswords === false &&
        root.hasInlineAliases === false &&
        root.hasInlineDomainForm === false &&
        !root.text.includes('No email is sent') &&
        !root.text.includes('DNS records are a Resend feature'),
      JSON.stringify({sending: root.hasInlineSending, appPasswords: root.hasInlineAppPasswords, aliases: root.hasInlineAliases}),
    );
    check(
      'Admin header exposes the overlay actions (Sending, App passwords, Aliases, Add domain, New mailbox)',
      ['open-sending', 'open-app-passwords', 'open-aliases', 'add-domain', 'new-mailbox'].every(action => root.actions.includes(action)),
      JSON.stringify(root.actions),
    );
    check('no Cloudflare API token leaks into the Admin DOM', !root.html.includes(CF_API_TOKEN) && !root.text.includes(CF_API_TOKEN), 'token found in DOM');

    const domainsApi = await api('/api/domains');
    const domainsApiText = JSON.stringify(domainsApi.body);
    check(
      'GET /api/domains exposes cloudflare_account_id + cloudflare_zone_id (env fallback) and no token',
      domainsApi.status === 200 &&
        domainsApi.body?.cloudflare_account_id === CF_ACCOUNT_ID &&
        domainsApi.body?.cloudflare_zone_id === CF_ZONE_ID &&
        domainsApi.body?.cloudflare_configured === true &&
        !domainsApiText.includes(CF_API_TOKEN),
      domainsApiText.slice(0, 400),
    );

    // Single-account hint before any other mailbox exists.
    await openSwitcher(cdp);
    const single = await switcherInfo(cdp);
    check(
      'topbar switcher with one mailbox shows the single-account hint (exact copy)',
      single?.options.length === 1 &&
        single?.hint === 'Only one mailbox — add another in Admin → Mailboxes' &&
        single?.hintTag === 'BUTTON',
      JSON.stringify(single),
    );
    await pressEscape(cdp);
    await cdp.waitForJs('switcher closed', `!document.querySelector('[role="listbox"]')`, 8000);

    // =======================================================================
    console.log('\n[2] New mailbox modal: centered, Esc/backdrop close, create');
    // =======================================================================
    await click(cdp, '.adminhead [data-action="new-mailbox"]');
    await waitForModal(cdp, 'new-mailbox');
    const mailboxRect = await modalRect(cdp, 'new-mailbox');
    check(
      'New mailbox opens as a centered modal (not a bottom-right composer)',
      centered(mailboxRect) && mailboxRect.align === 'center' && mailboxRect.justify === 'center' && mailboxRect.ariaModal === 'true',
      JSON.stringify(mailboxRect),
    );
    const mailboxFields = await cdp.evaluate(`['#new-mailbox-local', '#new-mailbox-name', '#new-mailbox-domain', '#new-mailbox-type'].every(sel => !!document.querySelector('[data-modal="new-mailbox"] ' + sel))`);
    check('New mailbox modal keeps all fields (local part, name, domain, type)', mailboxFields === true, String(mailboxFields));

    await pressEscape(cdp);
    await waitModalGone(cdp, 'new-mailbox');
    check('New mailbox modal closes on Escape', true);

    await click(cdp, '.adminhead [data-action="new-mailbox"]');
    await waitForModal(cdp, 'new-mailbox');
    await clickAt(cdp, 8, 8);
    await waitModalGone(cdp, 'new-mailbox');
    check('New mailbox modal closes on backdrop click', true);

    await click(cdp, '.adminhead [data-action="new-mailbox"]');
    await waitForModal(cdp, 'new-mailbox');
    await setField(cdp, '#new-mailbox-local', 'support');
    await setField(cdp, '#new-mailbox-name', 'Support team');
    await setField(cdp, '#new-mailbox-type', 'shared');
    await click(cdp, '[data-modal="new-mailbox"] [data-action="create-mailbox"]');
    await waitModalGone(cdp, 'new-mailbox', 15000);
    await cdp.waitForJs(
      'support mailbox row in Admin',
      `document.body.innerText.includes(${JSON.stringify(SUPPORT_EMAIL)})`,
      12000,
    );
    const createdSupport = (await api('/api/admin/mailboxes')).body?.items?.find(item => item.address === SUPPORT_EMAIL);
    check(
      'New mailbox modal creates support@staticlabs.ro as a shared mailbox',
      createdSupport?.roleType === 'shared' && createdSupport?.name === 'Support team',
      JSON.stringify(createdSupport ?? null),
    );
    const supportId = createdSupport?.id;
    requireCondition(typeof supportId === 'string', 'support mailbox id missing');

    // Second extra account via the API (the modal path is already exercised).
    const anaCreate = await api('/api/admin/mailboxes', {
      method: 'POST',
      body: {localPart: 'ana', name: 'Ana Pop', roleType: 'personal'},
    });
    check(
      'second account ana@staticlabs.ro created (personal)',
      anaCreate.status === 201 && anaCreate.body?.item?.address === ANA_EMAIL,
      JSON.stringify(anaCreate.body).slice(0, 300),
    );
    const anaId = anaCreate.body?.item?.id;
    requireCondition(typeof anaId === 'string', 'ana mailbox id missing');

    await clickText(cdp, '.adminhead button', 'Refresh');
    await cdp.waitForJs(
      'three mailboxes in the roster',
      `document.querySelectorAll('.roster .mtable.mailboxes .mrow2').length === 3`,
      12000,
    );

    await openSwitcher(cdp);
    await cdp.waitForJs(
      'switcher refreshed with three accounts',
      `document.querySelectorAll('[role="listbox"] [role="option"]').length === 3`,
      10000,
    );
    const multi = await switcherInfo(cdp);
    check(
      'topbar switcher with three accounts lists all of them and hides the single-account hint',
      multi?.options.length === 3 && multi?.hint === null,
      JSON.stringify(multi),
    );
    await pressEscape(cdp);
    await cdp.waitForJs('switcher closed after multi check', `!document.querySelector('[role="listbox"]')`, 8000);

    // =======================================================================
    console.log('\n[3] Seed one inbox message per mailbox through real SMTP');
    // =======================================================================
    const inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpInPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    const seedMessages = [
      {to: OWNER_EMAIL, subject: ownerSubject, text: 'Owner-only message body.'},
      {to: SUPPORT_EMAIL, subject: supportSubject, text: 'Shared support message body.'},
      {to: ANA_EMAIL, subject: anaSubject, text: 'Personal ana message body.'},
    ];
    for (const message of seedMessages) {
      await inbound.sendMail({
        from: 'sender@example.org',
        to: message.to,
        subject: message.subject,
        text: message.text,
        envelope: {from: 'sender@example.org', to: message.to},
      });
    }
    const waitSeeded = async () => {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        const count = db
          .prepare(`SELECT COUNT(*) AS n FROM messages WHERE subject IN (?, ?, ?)`)
          .get(ownerSubject, supportSubject, anaSubject).n;
        if (count === 3) return;
        await sleep(150);
      }
      throw new Error('seeded inbox messages were not ingested');
    };
    await waitSeeded();
    check('three inbox messages ingested into the three accounts', true);

    // =======================================================================
    console.log('\n[4] Add domain modal: Admin action -> ?add=1, centered, create, legacy zone fallback');
    // =======================================================================
    await click(cdp, '.adminhead [data-action="add-domain"]');
    await waitForModal(cdp, 'add-domain');
    await cdp.waitForJs(
      'URL is /admin/domains with the add query cleaned',
      `location.pathname === '/admin/domains' && location.search === ''`,
      10000,
    );
    const addDomainRect = await modalRect(cdp, 'add-domain');
    check(
      'Admin "Add domain" navigates to Domains and auto-opens the Add domain modal centered',
      centered(addDomainRect) && addDomainRect.ariaLabel === 'Add domain',
      JSON.stringify(addDomainRect),
    );
    const domainHeaderLinks = await cdp.evaluate(`(() => {
      const links = {};
      for (const a of document.querySelectorAll('.adminhead .quicklinks [data-qlink]')) {
        links[a.getAttribute('data-qlink')] = {href: a.getAttribute('href'), exact: a.getAttribute('data-exact')};
      }
      return links;
    })()`);
    check(
      'Domains header has the same quicklinks (exact Cloudflare zone DNS, Resend domains, Resend API keys)',
      domainHeaderLinks.cloudflare?.href === CF_EXACT_URL &&
        domainHeaderLinks.cloudflare?.exact === 'true' &&
        domainHeaderLinks['resend-domains']?.href === RESEND_DOMAINS_URL &&
        domainHeaderLinks['resend-keys']?.href === RESEND_KEYS_URL,
      JSON.stringify(domainHeaderLinks),
    );

    // Empty-hostname validation stays inside the modal.
    await click(cdp, '[data-modal="add-domain"] [data-action="submit-add-domain"]');
    await cdp.waitForJs(
      'in-modal validation error for empty hostname',
      `document.querySelector('[data-modal="add-domain"]')?.textContent.includes('Enter the domain you want to receive mail for') ?? false`,
      6000,
    );
    check('Add domain validates an empty hostname inside the modal', true);

    await setField(cdp, '#domain-hostname', DOMAIN);
    await click(cdp, '[data-modal="add-domain"] [data-action="submit-add-domain"]');
    await waitModalGone(cdp, 'add-domain', 15000);
    await cdp.waitForJs(
      'domain row + expanded records',
      `document.body.innerText.includes(${JSON.stringify(DOMAIN)}) && document.body.innerText.includes('_domainkey')`,
      15000,
    );
    const createdDomain = db.prepare('SELECT id, hostname, zone_id FROM domains WHERE hostname = ?').get(DOMAIN);
    check(
      'Add domain modal creates the domain and captures CLOUDFLARE_ZONE_ID on the row',
      createdDomain?.zone_id === CF_ZONE_ID,
      JSON.stringify(createdDomain ?? null),
    );

    // Production legacy shape: staticlabs.ro predates per-domain zone capture.
    db.prepare('UPDATE domains SET zone_id = NULL WHERE hostname = ?').run(DOMAIN);
    await navigate(
      `${base}/admin/domains`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Domains' && document.body.innerText.includes(${JSON.stringify(DOMAIN)})`,
      'Domains page after legacy null zone',
    );
    // Expand the row to load records and render the per-domain Cloudflare links.
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.mtable .mrow2')].find(el => el.textContent.includes(${JSON.stringify(DOMAIN)}));
      row?.click();
    })()`);
    await cdp.waitForJs(
      'expanded DNS records + Cloudflare links',
      `(() => {
        const row = [...document.querySelectorAll('.mtable .mrow2')].find(el => el.textContent.includes(${JSON.stringify(DOMAIN)}));
        const expanded = row?.nextElementSibling;
        return !!expanded && expanded.textContent.includes('_domainkey') && expanded.textContent.includes('Open Cloudflare');
      })()`,
      15000,
    );
    const cloudflareLinks = await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.mtable .mrow2')].find(el => el.textContent.includes(${JSON.stringify(DOMAIN)}));
      const expanded = row?.nextElementSibling;
      const openCf = expanded ? [...expanded.querySelectorAll('a')].find(a => a.textContent.includes('Open Cloudflare')) : null;
      const drawerCf = [...document.querySelectorAll('.drawer a')].find(a => a.textContent.includes('Cloudflare'));
      const zoneRow = [...document.querySelectorAll('.drawer .rowline')].find(el => el.textContent.includes('Zone id'));
      return {
        expandedHref: openCf?.getAttribute('href') ?? null,
        drawerHref: drawerCf?.getAttribute('href') ?? null,
        zoneText: zoneRow?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      };
    })()`);
    check(
      'per-domain Cloudflare link falls back to the env zone for a row with zone_id = NULL (exact DNS URL)',
      cloudflareLinks.expandedHref === CF_EXACT_URL && cloudflareLinks.drawerHref === CF_EXACT_URL,
      JSON.stringify(cloudflareLinks),
    );
    check(
      'drawer shows the effective env zone id',
      cloudflareLinks.zoneText.includes(CF_ZONE_ID) && cloudflareLinks.zoneText.includes('(env)'),
      cloudflareLinks.zoneText,
    );
    await cdp.evaluate(`window.scrollTo(0, 0)`);
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'domains.png'));
    const domainsShot = path.join(SCREENSHOT_DIR, 'domains.png');
    check('captured domains.png (1440x900)', existsSync(domainsShot) && pngSize(domainsShot).width === 1440 && pngSize(domainsShot).height === 900, JSON.stringify(existsSync(domainsShot) ? pngSize(domainsShot) : null));

    // Add domain modal from the button + Esc close; then backdrop close.
    await click(cdp, '.adminhead [data-action="add-domain"]');
    await waitForModal(cdp, 'add-domain');
    const addRect2 = await modalRect(cdp, 'add-domain');
    check('"+ Add domain" button opens the centered Add domain modal', centered(addRect2), JSON.stringify(addRect2));
    await pressEscape(cdp);
    await waitModalGone(cdp, 'add-domain');
    check('Add domain modal closes on Escape', true);
    await click(cdp, '.adminhead [data-action="add-domain"]');
    await waitForModal(cdp, 'add-domain');
    await clickAt(cdp, 8, 8);
    await waitModalGone(cdp, 'add-domain');
    check('Add domain modal closes on backdrop click', true);

    // =======================================================================
    console.log('\n[5] Sending modal: wide + centered, all controls/links, Send test, Esc/backdrop');
    // =======================================================================
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Mailboxes' && document.querySelectorAll('.roster .mtable.mailboxes .mrow2').length === 3`,
      'Admin root for screenshot',
    );
    await cdp.evaluate(`window.scrollTo(0, 0)`);
    await sleep(300);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin.png'));
    const adminShot = path.join(SCREENSHOT_DIR, 'admin.png');
    check('captured admin.png (1440x900)', existsSync(adminShot) && pngSize(adminShot).width === 1440 && pngSize(adminShot).height === 900, JSON.stringify(existsSync(adminShot) ? pngSize(adminShot) : null));

    // ---- Mailboxes drawer Reset / Invite use the same centered result modal and
    // the honest emailSent copy (production used to claim "No email is sent").
    const selectRosterRow = async email => {
      const ok = await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.roster .mtable.mailboxes .mrow2')].find(el => el.textContent.includes(${JSON.stringify(email)}));
        if (!row) return false;
        row.click();
        return true;
      })()`);
      if (!ok) throw new Error(`roster row not found: ${email}`);
      await cdp.waitForJs(
        `drawer shows ${email}`,
        `document.querySelector('.drawer h3')?.textContent.trim() === ${JSON.stringify(email)}`,
        8000,
      );
    };
    await selectRosterRow(SUPPORT_EMAIL);
    await click(cdp, '.drawer [data-action="drawer-reset"]');
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'drawer reset result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?reset=')`,
      12000,
    );
    const drawerReset = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      return {
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        text: modal?.innerText ?? '',
        badge: modal?.querySelector('[data-badge="email-sent"]')?.textContent.trim() ?? '',
        provider: modal?.querySelector('[data-badge="email-sent"]')?.getAttribute('data-email-provider') ?? '',
      };
    })()`);
    check(
      'Mailboxes drawer Reset opens the centered result modal with emailSent=true and accurate copy (no "No email is sent")',
      drawerReset.badge === 'email sent' &&
        drawerReset.provider === 'smtp' &&
        drawerReset.url.startsWith(`${PUBLIC_APP_URL}/?reset=`) &&
        drawerReset.text.includes(`The SMTP relay sent this link to ${SUPPORT_EMAIL}.`) &&
        !drawerReset.text.includes('No email is sent'),
      JSON.stringify(drawerReset).slice(0, 500),
    );
    await findSinkMessage(
      message =>
        message.rcpt.includes(SUPPORT_EMAIL) &&
        (message.parsed.subject ?? '').includes('Reset your DinoMail password') &&
        (message.parsed.text ?? '').includes(drawerReset.url),
      'drawer reset email',
    );
    check('Mailboxes drawer reset email is delivered by the relay', true);
    await click(cdp, '[data-modal="account-link"] [data-action="dismiss"]');
    await waitModalGone(cdp, 'account-link');

    await selectRosterRow(ANA_EMAIL);
    await click(cdp, '.drawer [data-action="drawer-invite"]');
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'drawer invite result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?invite=')`,
      12000,
    );
    const drawerInvite = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      return {
        title: modal?.querySelector('.modal-head h2')?.textContent.trim() ?? '',
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        text: modal?.innerText ?? '',
      };
    })()`);
    check(
      'Mailboxes drawer Invite opens the same modal with invite wording + link',
      drawerInvite.title === 'Invite link ready' &&
        drawerInvite.url.startsWith(`${PUBLIC_APP_URL}/?invite=`) &&
        drawerInvite.text.includes(`The SMTP relay sent this link to ${ANA_EMAIL}.`),
      JSON.stringify(drawerInvite).slice(0, 500),
    );
    await click(cdp, '[data-modal="account-link"] [data-action="dismiss"]');
    await waitModalGone(cdp, 'account-link');

    await click(cdp, '.adminhead [data-action="open-sending"]');
    await waitForModal(cdp, 'sending');
    await cdp.waitForJs(
      'Sending modal loaded config from /api/send/config',
      `document.querySelector('[data-modal="sending"] #send-provider')?.value === 'smtp'`,
      12000,
    );
    const sendingRect = await modalRect(cdp, 'sending');
    check(
      'Sending opens as a wide centered modal (~960-1040px)',
      centered(sendingRect) && sendingRect.width >= 960 && sendingRect.width <= 1040,
      JSON.stringify(sendingRect),
    );
    const sending = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="sending"]');
      const text = modal?.innerText ?? '';
      const buttons = [...(modal?.querySelectorAll('button') ?? [])].map(b => b.textContent.replace(/\\s+/g, ' ').trim());
      const anchors = [...(modal?.querySelectorAll('a') ?? [])].map(a => ({href: a.getAttribute('href'), text: a.textContent.replace(/\\s+/g, ' ').trim()}));
      return {
        provider: modal?.querySelector('#send-provider')?.value ?? '',
        from: modal?.querySelector('#send-from')?.value ?? '',
        buttons,
        anchors,
        hasDnsHeader: text.includes('DNS records'),
        hasResendDomainsLink: text.includes('Resend domains'),
        hasOpenResend: anchors.some(a => a.text === 'Open Resend ↗'),
        hasApiKeysLink: anchors.some(a => a.href === ${JSON.stringify(RESEND_KEYS_URL)}),
        hasConfigStatus: text.includes('configured'),
        hasPreloadNote: text.includes('Saved') || text.includes('From address'),
      };
    })()`);
    check(
      'Sending modal contains all existing controls (provider, from, Save, Verify, Create DNS records, Send test)',
      sending.provider === 'smtp' &&
        sending.from === OWNER_EMAIL &&
        ['Save', 'Verify', 'Create DNS records', 'Send test'].every(label => sending.buttons.includes(label)),
      JSON.stringify({provider: sending.provider, from: sending.from, buttons: sending.buttons}),
    );
    check(
      'Sending modal keeps the DNS records panel + Resend links inside it',
      sending.hasDnsHeader &&
        sending.hasOpenResend &&
        sending.hasApiKeysLink &&
        sending.hasResendDomainsLink &&
        sending.hasConfigStatus,
      JSON.stringify({dns: sending.hasDnsHeader, openResend: sending.hasOpenResend, keys: sending.hasApiKeysLink, domains: sending.hasResendDomainsLink, configured: sending.hasConfigStatus}),
    );

    // Send test works from inside the modal through the SMTP relay.
    await clickText(cdp, '[data-modal="sending"] button', 'Send test');
    const testMail = await findSinkMessage(
      message =>
        message.rcpt.includes(OWNER_EMAIL) &&
        (message.parsed.subject ?? '').includes('DinoMail send test') &&
        (message.parsed.text ?? '').includes('This is a test message from DinoMail.'),
      'send test via SMTP relay',
    );
    await cdp.waitForJs(
      'Send test notice inside the Sending modal',
      `document.querySelector('[data-modal="sending"]')?.innerText.includes('Test sent via smtp to ${OWNER_EMAIL}') ?? false`,
      15000,
    );
    check(
      'Send test inside the Sending modal goes through the SMTP relay and reports success',
      testMail.rcpt.includes(OWNER_EMAIL),
      JSON.stringify({rcpt: testMail.rcpt, subject: testMail.parsed.subject}),
    );
    await sleep(300);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin-sending.png'));
    const sendingShot = path.join(SCREENSHOT_DIR, 'admin-sending.png');
    check('captured admin-sending.png (Sending modal, 1440x900)', existsSync(sendingShot) && pngSize(sendingShot).width === 1440 && pngSize(sendingShot).height === 900, JSON.stringify(existsSync(sendingShot) ? pngSize(sendingShot) : null));

    await pressEscape(cdp);
    await waitModalGone(cdp, 'sending');
    check('Sending modal closes on Escape', true);
    await click(cdp, '.adminhead [data-action="open-sending"]');
    await waitForModal(cdp, 'sending');
    await clickAt(cdp, 8, 8);
    await waitModalGone(cdp, 'sending');
    check('Sending modal closes on backdrop click', true);
    const sendingGone = await cdp.evaluate(`!document.querySelector('#send-provider')`);
    check('Admin root has no inline Sending section after closing the modal', sendingGone === true, String(sendingGone));

    // =======================================================================
    console.log('\n[6] App passwords modal: centered, create + list + revoke');
    // =======================================================================
    await click(cdp, '.adminhead [data-action="open-app-passwords"]');
    await waitForModal(cdp, 'app-passwords');
    const appPwRect = await modalRect(cdp, 'app-passwords');
    check('App passwords opens as a centered modal', centered(appPwRect) && appPwRect.ariaLabel === 'App passwords', JSON.stringify(appPwRect));
    await cdp.waitForJs('app passwords table loaded', `!!document.querySelector('[data-modal="app-passwords"] .mtable')`, 10000);
    await click(cdp, '[data-modal="app-passwords"] [data-action="create-app-password"]');
    await cdp.waitForJs(
      'created app password shown once',
      `!!document.querySelector('[data-modal="app-passwords"] [data-created-app-password]')`,
      12000,
    );
    const createdPw = await cdp.evaluate(`document.querySelector('[data-created-app-password]')?.textContent.trim() ?? ''`);
    await cdp.waitForJs(
      'app password row in the list',
      `[...document.querySelectorAll('[data-modal="app-passwords"] .mrow2 .nm2')].some(el => el.textContent.trim() === 'Apple Mail')`,
      12000,
    );
    check('App passwords modal creates a password and shows it once + in the list', createdPw.length >= 12, `length=${createdPw.length}`);
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('[data-modal="app-passwords"] .mrow2')].find(el => el.textContent.includes('Apple Mail'));
      row?.querySelector('button')?.click();
    })()`);
    await cdp.waitForJs(
      'app password revoked',
      `![...document.querySelectorAll('[data-modal="app-passwords"] .mrow2 .nm2')].some(el => el.textContent.trim() === 'Apple Mail')`,
      12000,
    );
    check('App passwords modal revoke still works inside the modal', true);
    await pressEscape(cdp);
    await waitModalGone(cdp, 'app-passwords');
    check('App passwords modal closes on Escape', true);

    // =======================================================================
    console.log('\n[7] Aliases modal: centered, add + delete inside the modal');
    // =======================================================================
    await click(cdp, '.adminhead [data-action="open-aliases"]');
    await waitForModal(cdp, 'aliases');
    const aliasesRect = await modalRect(cdp, 'aliases');
    check('Aliases opens as a centered modal', centered(aliasesRect) && aliasesRect.ariaLabel === 'Aliases', JSON.stringify(aliasesRect));
    await cdp.waitForJs(
      'aliases table loaded with all mailboxes as targets',
      `document.querySelectorAll('[data-modal="aliases"] #alias-target option').length === 3`,
      12000,
    );
    await setField(cdp, '#alias-address', `sales@${DOMAIN}`);
    await setField(cdp, '#alias-target', supportId);
    await click(cdp, '[data-modal="aliases"] [data-action="add-alias"]');
    await cdp.waitForJs(
      'alias row appears in the modal',
      `[...document.querySelectorAll('[data-modal="aliases"] .mrow2')].some(el => el.textContent.includes('sales@${DOMAIN}') && el.textContent.includes(${JSON.stringify(SUPPORT_EMAIL)}))`,
      12000,
    );
    check('Aliases modal adds an alias targeting the chosen mailbox', true);
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('[data-modal="aliases"] .mrow2')].find(el => el.textContent.includes('sales@${DOMAIN}'));
      row?.querySelector('button')?.click();
    })()`);
    await cdp.waitForJs(
      'alias row removed',
      `![...document.querySelectorAll('[data-modal="aliases"] .mrow2')].some(el => el.textContent.includes('sales@${DOMAIN}'))`,
      12000,
    );
    check('Aliases modal deletes the alias', true);
    await pressEscape(cdp);
    await waitModalGone(cdp, 'aliases');
    check('Aliases modal closes on Escape', true);

    // =======================================================================
    console.log('\n[8] Accounts: current marker, self reset, other reset, invite, Switch');
    // =======================================================================
    await navigate(
      `${base}/admin/accounts`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Accounts' && document.querySelectorAll('[data-account-row]').length === 3`,
      'Accounts screen',
    );
    const accountsRows = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-account-row]')];
      return rows.map(row => ({
        email: row.getAttribute('data-account-row'),
        current: row.getAttribute('data-current'),
        currentBadge: row.querySelector('[data-current-badge]')?.textContent.trim() ?? null,
        actions: [...row.querySelectorAll('[data-action]')].map(b => ({action: b.getAttribute('data-action'), text: b.textContent.replace(/\\s+/g, ' ').trim(), disabled: b.disabled})),
        text: row.innerText.replace(/\\s+/g, ' ').trim(),
      }));
    })()`);
    const ownerRow = accountsRows.find(row => row.email === OWNER_EMAIL);
    const supportRow = accountsRows.find(row => row.email === SUPPORT_EMAIL);
    const anaRow = accountsRows.find(row => row.email === ANA_EMAIL);
    check(
      'Accounts marks the acting mailbox as current and self keeps "manage in Settings" + Reset',
      ownerRow?.current === 'true' &&
        ownerRow?.currentBadge === 'current' &&
        ownerRow?.actions.some(a => a.action === 'settings' && a.text === 'manage in Settings') &&
        ownerRow?.actions.some(a => a.action === 'reset' && !a.disabled) &&
        !ownerRow?.actions.some(a => a.action === 'switch') &&
        !ownerRow?.actions.some(a => a.action === 'invite') &&
        !ownerRow?.actions.some(a => a.action === 'toggle-disabled'),
      JSON.stringify(ownerRow),
    );
    check(
      'non-current permitted accounts expose Switch + Invite + Reset + Disable',
      supportRow?.current === 'false' &&
        supportRow?.currentBadge === null &&
        supportRow?.actions.some(a => a.action === 'switch' && !a.disabled) &&
        supportRow?.actions.some(a => a.action === 'invite') &&
        supportRow?.actions.some(a => a.action === 'reset') &&
        supportRow?.actions.some(a => a.action === 'toggle-disabled') &&
        anaRow?.actions.some(a => a.action === 'switch' && !a.disabled),
      JSON.stringify({support: supportRow?.actions, ana: anaRow?.actions}),
    );

    await cdp.evaluate(`window.scrollTo(0, 0)`);
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'accounts.png'));
    const accountsShot = path.join(SCREENSHOT_DIR, 'accounts.png');
    check('captured accounts.png (1440x900)', existsSync(accountsShot) && pngSize(accountsShot).width === 1440 && pngSize(accountsShot).height === 900, JSON.stringify(existsSync(accountsShot) ? pngSize(accountsShot) : null));

    // ---- Reset self: centered result modal with emailSent + link + actions --
    await click(cdp, `[data-account-row="${OWNER_EMAIL}"] [data-action="reset"]`);
    await waitForModal(cdp, 'account-link');
    const resetRect = await modalRect(cdp, 'account-link');
    check('Reset result opens as a centered modal', centered(resetRect), JSON.stringify(resetRect));
    await cdp.waitForJs(
      'self reset result populated',
      `document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href')?.includes('?reset=') ?? false`,
      12000,
    );
    const selfReset = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      const badge = modal?.querySelector('[data-badge="email-sent"]');
      const link = modal?.querySelector('[data-link-url]');
      const open = modal?.querySelector('[data-action="open-link"]');
      const copy = modal?.querySelector('[data-action="copy-link"]');
      const dismiss = modal?.querySelector('[data-action="dismiss"]');
      const text = modal?.innerText ?? '';
      return {
        title: modal?.querySelector('.modal-head h2')?.textContent.trim() ?? '',
        badgeText: badge?.textContent.trim() ?? '',
        emailSent: badge?.getAttribute('data-email-sent') ?? '',
        provider: badge?.getAttribute('data-email-provider') ?? '',
        url: link?.getAttribute('href') ?? '',
        linkTag: link?.tagName ?? '',
        openHref: open?.getAttribute('href') ?? '',
        copyText: copy?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        dismissText: dismiss?.textContent.trim() ?? '',
        text,
      };
    })()`);
    check(
      'self Reset result shows emailSent=true (SMTP relay), clickable link, Copy link, Open link, Dismiss, accurate copy',
      selfReset.badgeText === 'email sent' &&
        selfReset.emailSent === 'true' &&
        selfReset.provider === 'smtp' &&
        selfReset.linkTag === 'A' &&
        selfReset.url.startsWith(`${PUBLIC_APP_URL}/?reset=`) &&
        selfReset.openHref === selfReset.url &&
        selfReset.copyText === 'Copy link' &&
        selfReset.dismissText === 'Dismiss' &&
        selfReset.text.includes(`The SMTP relay sent this link to ${OWNER_EMAIL}.`) &&
        !selfReset.text.includes('No email is sent'),
      JSON.stringify(selfReset).slice(0, 700),
    );
    const selfResetUrl = selfReset.url;
    const selfResetToken = new URL(selfResetUrl).searchParams.get('reset') ?? '';
    requireCondition(selfResetToken.length > 20, 'self reset token missing from link');
    const selfResetMail = await findSinkMessage(
      message =>
        message.rcpt.includes(OWNER_EMAIL) &&
        (message.parsed.subject ?? '').includes('Reset your DinoMail password') &&
        (message.parsed.text ?? '').includes(selfResetUrl),
      'self reset email',
    );
    check(
      'reset email for self is actually delivered by the relay and contains the link',
      selfResetMail.rcpt.includes(OWNER_EMAIL) && (selfResetMail.parsed.text ?? '').includes(selfResetToken),
      JSON.stringify({rcpt: selfResetMail.rcpt, subject: selfResetMail.parsed.subject}),
    );

    // Copy link gives feedback.
    // Use a real mouse click so the Clipboard API sees a user gesture (the
    // programmatic .click() above has none in headless Chrome).
    await clickElementAt(cdp, '[data-modal="account-link"] [data-action="copy-link"]');
    const copied = await cdp
      .waitForJs(
        'copy-link feedback',
        `(() => {
          const btn = document.querySelector('[data-modal="account-link"] [data-action="copy-link"]');
          const modalText = document.querySelector('[data-modal="account-link"]')?.innerText ?? '';
          return btn?.textContent.includes('Copied') ? 'copied' : modalText.includes('Could not copy') ? 'failed' : '';
        })()`,
        6000,
      )
      .catch(() => 'timeout');
    check('Copy link gives "Copied" feedback', copied === 'copied', `feedback=${copied}`);

    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'accounts-reset.png'));
    const resetShot = path.join(SCREENSHOT_DIR, 'accounts-reset.png');
    check('captured accounts-reset.png (reset result modal, 1440x900)', existsSync(resetShot) && pngSize(resetShot).width === 1440 && pngSize(resetShot).height === 900, JSON.stringify(existsSync(resetShot) ? pngSize(resetShot) : null));

    await click(cdp, '[data-modal="account-link"] [data-action="dismiss"]');
    await waitModalGone(cdp, 'account-link');
    check('result modal Dismiss closes it', true);

    // ---- Reset for another account; Esc closes the result modal -------------
    await click(cdp, `[data-account-row="${SUPPORT_EMAIL}"] [data-action="reset"]`);
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'support reset result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?reset=')`,
      12000,
    );
    const supportReset = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      return {
        text: modal?.innerText ?? '',
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        emailSent: modal?.querySelector('[data-badge="email-sent"]')?.getAttribute('data-email-sent') ?? '',
        badge: modal?.querySelector('[data-badge="email-sent"]')?.textContent.trim() ?? '',
      };
    })()`);
    check(
      'Reset for another account shows emailSent=true and its own link',
      supportReset.emailSent === 'true' &&
        supportReset.badge === 'email sent' &&
        supportReset.url.startsWith(`${PUBLIC_APP_URL}/?reset=`) &&
        supportReset.text.includes(`sent this link to ${SUPPORT_EMAIL}`) &&
        !supportReset.text.includes('No email is sent'),
      JSON.stringify(supportReset).slice(0, 500),
    );
    const supportResetMail = await findSinkMessage(
      message =>
        message.rcpt.includes(SUPPORT_EMAIL) &&
        (message.parsed.subject ?? '').includes('Reset your DinoMail password') &&
        (message.parsed.text ?? '').includes(supportReset.url),
      'support reset email',
    );
    check('reset email for the other account is delivered to that address', supportResetMail.rcpt.includes(SUPPORT_EMAIL), JSON.stringify(supportResetMail.rcpt));
    await pressEscape(cdp);
    await waitModalGone(cdp, 'account-link');
    check('Reset result modal closes on Escape', true);

    // ---- Invite for a non-self account (same result modal, invite wording) ---
    await click(cdp, `[data-account-row="${ANA_EMAIL}"] [data-action="invite"]`);
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'ana invite result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?invite=')`,
      12000,
    );
    const inviteResult = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      return {
        title: modal?.querySelector('.modal-head h2')?.textContent.trim() ?? '',
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        text: modal?.innerText ?? '',
        emailSent: modal?.querySelector('[data-badge="email-sent"]')?.getAttribute('data-email-sent') ?? '',
      };
    })()`);
    check(
      'Invite is still non-self and shows the invite result modal with emailSent=true',
      inviteResult.title === 'Invite link ready' &&
        inviteResult.emailSent === 'true' &&
        inviteResult.url.startsWith(`${PUBLIC_APP_URL}/?invite=`) &&
        inviteResult.text.includes(`sent this link to ${ANA_EMAIL}`),
      JSON.stringify(inviteResult).slice(0, 500),
    );
    await findSinkMessage(
      message =>
        message.rcpt.includes(ANA_EMAIL) &&
        (message.parsed.subject ?? '').includes('You are invited to DinoMail') &&
        (message.parsed.text ?? '').includes(inviteResult.url),
      'ana invite email',
    );
    check('invite email is delivered to ana', true);
    await clickText(cdp, '[data-modal="account-link"] button', 'Dismiss');
    await waitModalGone(cdp, 'account-link');

    // ---- Switch via Accounts -> /mail + inbox changes ------------------------
    await click(cdp, `[data-account-row="${SUPPORT_EMAIL}"] [data-action="switch"]`);
    await cdp.waitForJs(
      'Switch navigates to /mail',
      `location.pathname === '/mail' && document.querySelector('.mb-switch b')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)}`,
      15000,
    );
    await waitInboxContains(cdp, supportSubject, 'support inbox after Accounts Switch');
    await sleep(300);
    const supportInbox = await mailSubjects(cdp);
    check(
      'Accounts Switch makes support the acting account: topbar + inbox show support mail (not the owner mail)',
      supportInbox.includes(supportSubject) && !supportInbox.includes(ownerSubject),
      JSON.stringify(supportInbox),
    );
    const apiAfterAccountsSwitch = await pageJson(cdp, '/api/accounts');
    check(
      'POST /api/mail/account persisted the acting account (GET /api/accounts current = support)',
      apiAfterAccountsSwitch.body?.current === supportId,
      JSON.stringify({current: apiAfterAccountsSwitch.body?.current, expected: supportId}),
    );

    // ---- Topbar switcher: support -> owner -> inbox changes -----------------
    await openSwitcher(cdp);
    const whileSupport = await switcherInfo(cdp);
    check(
      'topbar switcher marks support selected and still lists all accounts',
      whileSupport?.options.length === 3 && whileSupport.options.some(option => option.text.includes(SUPPORT_EMAIL) && option.selected === 'true'),
      JSON.stringify(whileSupport),
    );
    await clickSwitcherOption(cdp, OWNER_EMAIL);
    await cdp.waitForJs(
      'topbar switched back to owner',
      `document.querySelector('.mb-switch b')?.textContent.trim() === ${JSON.stringify(OWNER_EMAIL)}`,
      15000,
    );
    await waitInboxContains(cdp, ownerSubject, 'owner inbox after topbar switch');
    await sleep(300);
    const ownerInbox = await mailSubjects(cdp);
    check(
      'topbar switcher changes the inbox: owner mail shown, support mail gone',
      ownerInbox.includes(ownerSubject) && !ownerInbox.includes(supportSubject),
      JSON.stringify(ownerInbox),
    );
    const apiAfterTopbarSwitch = await pageJson(cdp, '/api/accounts');
    check(
      'topbar switch persisted (GET /api/accounts current = owner)',
      apiAfterTopbarSwitch.body?.current === ownerId,
      JSON.stringify({current: apiAfterTopbarSwitch.body?.current, expected: ownerId}),
    );

    // Switch one more time through the topbar (owner -> support) to prove the
    // round-trip works in both directions, then back via the topbar.
    await openSwitcher(cdp);
    await clickSwitcherOption(cdp, SUPPORT_EMAIL);
    await cdp.waitForJs(
      'topbar switched to support',
      `document.querySelector('.mb-switch b')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)}`,
      15000,
    );
    await waitInboxContains(cdp, supportSubject, 'support inbox after topbar switch');
    const supportInbox2 = await mailSubjects(cdp);
    check(
      'topbar switch owner -> support changes the inbox back to support mail',
      supportInbox2.includes(supportSubject) && !supportInbox2.includes(ownerSubject),
      JSON.stringify(supportInbox2),
    );
    await openSwitcher(cdp);
    await clickSwitcherOption(cdp, OWNER_EMAIL);
    await cdp.waitForJs(
      'topbar back to owner again',
      `document.querySelector('.mb-switch b')?.textContent.trim() === ${JSON.stringify(OWNER_EMAIL)}`,
      15000,
    );
    await waitInboxContains(cdp, ownerSubject, 'owner inbox restored');
    check('topbar switch support -> owner restores the owner inbox', true);

    // =======================================================================
    console.log('\n[9] Open the self reset link: form must render even while signed in, then redeem');
    // =======================================================================
    await navigate(
      `${base}/?reset=${encodeURIComponent(selfResetToken)}`,
      `document.readyState === 'complete' && document.querySelectorAll('form input[type="password"]').length === 2 && document.body.innerText.includes('Resetează parola')`,
      'reset page renders for a signed-in browser',
    );
    check('a ?reset= link opened in an already-signed-in browser shows the reset form (not the app)', true);
    await setField(cdp, 'form input[type="password"]', NEW_OWNER_PASSWORD, 0);
    await setField(cdp, 'form input[type="password"]', NEW_OWNER_PASSWORD, 1);
    await click(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      'reset redeemed and app entered',
      `location.pathname === '/mail' && !!document.querySelector('.compose') && !!document.querySelector('header.topbar')`,
      20000,
    );
    const meAfterReset = await pageJson(cdp, '/api/me');
    check(
      'redeeming the reset link sets the new password and signs the account in',
      meAfterReset.status === 200 && meAfterReset.body?.email === OWNER_EMAIL,
      JSON.stringify({status: meAfterReset.status, email: meAfterReset.body?.email}),
    );
    const oldLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD}),
    });
    const newLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({email: OWNER_EMAIL, password: NEW_OWNER_PASSWORD}),
    });
    check(
      'old password is rejected and the new password signs in',
      oldLogin.status === 401 && newLogin.status === 200,
      `old=${oldLogin.status} new=${newLogin.status}`,
    );

    // =======================================================================
    console.log('\n[10] Fallback quicklinks when Cloudflare env is not configured');
    // =======================================================================
    await stopServer(mainServer);
    await new Promise(resolve => smtpSink.close(() => resolve()));
    sinkClosed = true;
    try {
      db?.close();
    } catch {
      // already closed
    }

    const [fbHttp, fbSmtp, fbImap, fbSubmission] = await freePorts(4);
    const fallbackBase = `http://127.0.0.1:${fbHttp}`;
    const fallbackEnv = baseEnv();
    Object.assign(fallbackEnv, {
      PORT: String(fbHttp),
      SMTP_IN_PORT: String(fbSmtp),
      IMAP_PORT: String(fbImap),
      SUBMISSION_PORT: String(fbSubmission),
      MAIL_DB_PATH: path.join(DATA_DIR, 'fallback.db'),
      ADMIN_EMAIL: 'owner@fallback.test',
      ADMIN_NAME: 'Fallback Owner',
      SESSION_SECRET,
      APP_URL: fallbackBase,
      SEND_PROVIDER: 'local',
    });
    fallbackServer = spawnServer(fallbackEnv);
    await waitForHttp(`${fallbackBase}/api/health`);
    const fbCookie = await setupAndLogin(fallbackBase, {
      email: 'owner@fallback.test',
      password: 'fallback-pass-123',
      name: 'Fallback Owner',
    });
    await setSessionCookie(fbCookie, fallbackBase);
    await navigate(
      `${fallbackBase}/admin`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Mailboxes' && !!document.querySelector('[data-quicklinks]')`,
      'fallback Admin root',
    );
    const fallbackLinks = await cdp.evaluate(`(() => {
      const links = {};
      for (const a of document.querySelectorAll('.quicklinks [data-qlink]')) {
        links[a.getAttribute('data-qlink')] = {href: a.getAttribute('href'), exact: a.getAttribute('data-exact')};
      }
      return links;
    })()`);
    check(
      'without Cloudflare env the quicklink falls back to https://dash.cloudflare.com/ (Resend links stay exact)',
      fallbackLinks.cloudflare?.href === CLOUDFLARE_FALLBACK_URL &&
        fallbackLinks.cloudflare?.exact === 'false' &&
        fallbackLinks['resend-domains']?.href === RESEND_DOMAINS_URL &&
        fallbackLinks['resend-keys']?.href === RESEND_KEYS_URL,
      JSON.stringify(fallbackLinks),
    );
    await navigate(
      `${fallbackBase}/admin/domains`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Domains' && !!document.querySelector('.adminhead [data-quicklinks]')`,
      'fallback Domains page',
    );
    const fallbackDomainsLink = await cdp.evaluate(`document.querySelector('.adminhead [data-qlink="cloudflare"]')?.getAttribute('href') ?? ''`);
    check('Domains header quicklink also falls back when env is absent', fallbackDomainsLink === CLOUDFLARE_FALLBACK_URL, fallbackDomainsLink);

    // With no outbound provider (SEND_PROVIDER=local) the result modal must say
    // plainly that no email was sent instead of claiming an email went out.
    await navigate(
      `${fallbackBase}/admin/accounts`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Accounts' && !!document.querySelector('[data-account-row="owner@fallback.test"]')`,
      'fallback Accounts screen',
    );
    await click(cdp, '[data-account-row="owner@fallback.test"] [data-action="reset"]');
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'no-provider reset result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?reset=')`,
      12000,
    );
    const noProviderReset = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      const badge = modal?.querySelector('[data-badge="email-sent"]');
      return {
        text: modal?.innerText ?? '',
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        badge: badge?.textContent.trim() ?? '',
        emailSent: badge?.getAttribute('data-email-sent') ?? '',
        provider: badge?.getAttribute('data-email-provider') ?? '',
      };
    })()`);
    check(
      'without an outbound provider the reset result shows "email not sent" and asks the admin to share the link',
      noProviderReset.badge === 'email not sent' &&
        noProviderReset.emailSent === 'false' &&
        noProviderReset.provider === '' &&
        noProviderReset.url.startsWith(`${fallbackBase}/?reset=`) &&
        noProviderReset.text.includes('No email was sent — copy the link below and share it with owner@fallback.test yourself.') &&
        noProviderReset.text.includes('Copy link') &&
        noProviderReset.text.includes('Open link') &&
        noProviderReset.text.includes('Dismiss'),
      JSON.stringify(noProviderReset).slice(0, 600),
    );
    await click(cdp, '[data-modal="account-link"] [data-action="dismiss"]');
    await waitModalGone(cdp, 'account-link');
    await stopServer(fallbackServer);
    fallbackServer = null;
  } catch (error) {
    failures.push(`aborted: ${error?.stack ?? error}`);
    console.error(error);
  } finally {
    cdp?.close();
    chrome?.kill('SIGTERM');
    await Promise.race([new Promise(resolve => chrome?.once('exit', resolve) ?? resolve()), sleep(4000)]);
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL');
    rmSync(chromeProfile, {recursive: true, force: true});

    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
    if (!sinkClosed) {
      try {
        await new Promise(resolve => smtpSink.close(() => resolve()));
      } catch {
        // already closed
      }
    }
    await stopServer(mainServer);
    await stopServer(fallbackServer);

    if (failures.length > 0) {
      const log = mainServer.log();
      if (log.length > 0) {
        console.error('\n--- main server log (tail) ---');
        console.error(log.split('\n').slice(-60).join('\n'));
      }
    }
    console.log(`\ncleanup: removing ${DATA_DIR}`);
    rmSync(DATA_DIR, {recursive: true, force: true});
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all Admin UX headless-Chrome checks succeeded (${RUN})`);
    console.log(`screenshots -> ${SCREENSHOT_DIR}/{admin,domains,accounts,admin-sending,accounts-reset}.png`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
