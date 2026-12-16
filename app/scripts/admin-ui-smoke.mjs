#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for the Admin UX (friendlier layout + separate
 * detail views instead of right-side drawers):
 *
 *   - Mailboxes root (`/admin`) is a full-width list with a friendly header
 *     (title, count, subtitle), Quicklinks, action toolbar (Refresh, Add domain,
 *     Aliases, App passwords, Sending, New mailbox), filter chips with counts and
 *     a summary line ("N mailboxes · N shared · N disabled"). No permanent side
 *     drawer and no selected-row side panel.
 *   - Every row is a real link to a separate detail view: `/admin?mailbox=<id>`
 *     and `/admin/domains?domain=<id>`. Detail views start with "← Back to
 *     Mailboxes/Domains", name the item, show all metadata + actions, and work
 *     across reload, browser Back/Forward and the explicit Back button. Adding a
 *     mailbox / domain opens its detail view.
 *   - Mailbox detail: avatar/address/name/status badges, stats, Open/Switch to
 *     this mailbox, Invite + Reset password (centered result modal with
 *     emailSent=true, clickable link, Copy/Open/Dismiss), Enable/Disable, Delete
 *     with an in-app confirmation explaining the soft delete (cancel keeps it,
 *     confirm disables + keeps messages), and the shared-mailbox Access grants
 *     section (add + revoke).
 *   - Domains detail: hostname/status, MX target, DKIM selector, zone id (legacy
 *     `zone_id = NULL` falls back to the env zone with "(env)"), added/verified,
 *     generated MX/SPF/DKIM/DMARC records with Copy / Copy all / Open Cloudflare,
 *     Apply records, Check DNS and Delete (in-app confirmation; DNS untouched).
 *   - Add domain / New mailbox / Sending / App passwords / Aliases stay centered
 *     modals; `/admin/domains?add=1` still auto-opens Add domain; quicklinks keep
 *     the exact Cloudflare zone URL vs the generic fallback (second disposable
 *     instance without Cloudflare env).
 *   - Accounts shares the friendly header/summary/filter pattern, keeps the
 *     current badge, self/other reset, invite, Switch (POST /api/mail/account →
 *     /mail) and the "manage in Settings" shortcut for self.
 *   - Responsive at 390px: no horizontal overflow on `/admin`, `/admin?mailbox=`,
 *     `/admin/domains`, `/admin/domains?domain=`, `/admin/accounts`; rows stack
 *     into cards; records stack into labelled rows.
 *   - Light + Dark readability: text/background contrast >= 4.5 and dark surfaces
 *     in Dark (tokens only; no white panels).
 *   - A shared reset link opened in an already-signed-in browser still renders
 *     the reset form and redeems the token.
 *
 * The disposable server runs with a real SMTP relay sink (SEND_PROVIDER=smtp)
 * so the reset/invite emails are actually captured and `emailSent: true` is
 * exercised through the real send pipeline. Its only external-looking calls are
 * the Cloudflare env ids for quicklink URLs (no token is ever sent anywhere);
 * the fallback instance has no Cloudflare env, so Apply returns manual
 * instructions and Check DNS is exercised against a reserved `.test` hostname.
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
const CF_WORKERS_URL = `https://dash.cloudflare.com/${CF_ACCOUNT_ID}/workers-and-pages`;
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

// ---- colour/contrast helpers for the dark/light readability checks ----------

function parseRgb(value) {
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(value ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function relLuminance(rgb) {
  const channel = v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrastRatio(a, b) {
  const la = relLuminance(a);
  const lb = relLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Reads computed colour + nearest opaque background for each selector, and
 * returns the contrast ratios. Used to prove the admin screens stay readable in
 * light and dark (tokens only, no hardcoded whites).
 */
async function readablePairs(cdp, selectors) {
  return cdp.evaluate(`(() => {
    const bgOf = el => {
      let node = el;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        if (bg && bg !== 'transparent' && !/rgba\\([^)]*,\\s*0\\)$/.test(bg)) return bg;
        node = node.parentElement;
      }
      return getComputedStyle(document.body).backgroundColor;
    };
    return ${JSON.stringify(selectors)}.map(sel => {
      const el = document.querySelector(sel);
      if (!el) return {sel, missing: true};
      const style = getComputedStyle(el);
      return {
        sel,
        color: style.color,
        bg: bgOf(el),
        text: (el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim().slice(0, 36),
      };
    });
  })()`);
}

async function surfaceLuminance(cdp, selector) {
  const bg = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    return el ? getComputedStyle(el).backgroundColor : null;
  })()`);
  const rgb = parseRgb(bg);
  return {bg, luminance: rgb ? relLuminance(rgb) : null};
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

    const reloadPage = async (waitExpr, label, timeout = 25000) => {
      await cdp.send('Page.reload');
      await cdp.waitForJs(label, waitExpr, timeout);
    };
    const scrollAdminTop = async () => {
      await cdp.evaluate(`document.querySelector('.admin')?.scrollTo({top: 0})`);
      await sleep(220);
    };
    const checkReadable = async (label, selectors, {min = 4.5} = {}) => {
      const pairs = await readablePairs(cdp, selectors);
      const evaluated = pairs.map(pair => {
        if (pair.missing) return {...pair, contrast: 0};
        const fg = parseRgb(pair.color);
        const bg = parseRgb(pair.bg);
        return {...pair, contrast: fg && bg ? contrastRatio(fg, bg) : 0};
      });
      const bad = evaluated.filter(item => item.missing || item.contrast < min);
      check(
        `${label}: text readable (contrast >= ${min}, theme tokens only)`,
        bad.length === 0,
        JSON.stringify(
          bad.map(item => ({
            sel: item.sel,
            contrast: Math.round(item.contrast * 100) / 100,
            color: item.color,
            bg: item.bg,
            missing: item.missing,
          })),
        ),
      );
      return evaluated;
    };

    // =======================================================================
    console.log('\n[1] Admin root: full-width Mailboxes list, no side drawer, quicklinks, single-account hint');
    // =======================================================================
    const initialMailboxes = (await api('/api/admin/mailboxes')).body?.items ?? [];
    const ownerMailboxId = initialMailboxes.find(item => item.address === OWNER_EMAIL)?.id;
    requireCondition(typeof ownerMailboxId === 'string', 'owner mailbox id missing from /api/admin/mailboxes');

    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelector('.adminhead h1')?.textContent.trim() === 'Mailboxes' && document.querySelectorAll('[data-mailbox-row]').length === 1 && !!document.querySelector('[data-quicklinks]')`,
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
      const rows = [...document.querySelectorAll('[data-mailbox-row]')];
      const table = document.querySelector('.mtable.mailboxes');
      const admin = document.querySelector('.admin');
      return {
        path: location.pathname,
        search: location.search,
        view: admin?.getAttribute('data-admin-view') ?? '',
        h1: document.querySelector('.admin h1')?.textContent.trim() ?? '',
        subtitle: document.querySelector('.adminhead .ax-sub')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        count: document.querySelector('.adminhead .count')?.textContent.trim() ?? '',
        summary: document.querySelector('[data-mailbox-summary]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        links,
        html: document.querySelector('.quicklinks')?.innerHTML ?? '',
        actions: [...document.querySelectorAll('.adminhead [data-action]')].map(b => b.getAttribute('data-action')),
        hasDrawer: !!document.querySelector('.drawer, aside.drawer'),
        hasSelectedRow: !!document.querySelector('.mrow2.sel'),
        hasInlineSending: !!document.querySelector('#send-provider'),
        hasInlineAppPasswords: !!document.querySelector('#app-password-label'),
        hasInlineAliases: !!document.querySelector('#alias-address'),
        hasInlineDomainForm: !!document.querySelector('#domain-hostname'),
        rowCount: rows.length,
        rowTag: rows[0]?.tagName ?? '',
        rowHref: rows[0]?.getAttribute('href') ?? '',
        rowText: rows[0]?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        rowCta: rows[0]?.querySelector('.ax-row-cta')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        tableWidth: Math.round(table?.getBoundingClientRect().width ?? 0),
        adminWidth: Math.round(admin?.getBoundingClientRect().width ?? 0),
        text: document.body.innerText,
      };
    })()`);
    check(
      'Admin root renders the friendly Mailboxes header (title, count, subtitle) + summary, as a separate list view',
      root.path === '/admin' &&
        root.search === '' &&
        root.h1 === 'Mailboxes' &&
        root.count === '1' &&
        root.subtitle === 'Create, share and manage every mailbox — open one for details and actions.' &&
        root.summary === '1 mailbox · 0 shared · 0 disabled' &&
        root.view === 'mailboxes',
      JSON.stringify({path: root.path, h1: root.h1, count: root.count, subtitle: root.subtitle, summary: root.summary, view: root.view}),
    );
    check(
      'Mailboxes has no permanent right-side drawer / selected-row side panel',
      root.hasDrawer === false && root.hasSelectedRow === false,
      JSON.stringify({drawer: root.hasDrawer, selectedRow: root.hasSelectedRow}),
    );
    check(
      'Mailbox rows are real links to the separate detail view (`/admin?mailbox=<id>`) with a clear "Manage" affordance',
      root.rowCount === 1 &&
        root.rowTag === 'A' &&
        root.rowHref === `/admin?mailbox=${ownerMailboxId}` &&
        root.rowCta === 'Manage' &&
        root.rowText.includes(OWNER_EMAIL),
      JSON.stringify({tag: root.rowTag, href: root.rowHref, cta: root.rowCta}),
    );
    check(
      'Mailboxes list is full-width (no 320px drawer column reserved)',
      root.tableWidth >= root.adminWidth - 80,
      JSON.stringify({tableWidth: root.tableWidth, adminWidth: root.adminWidth}),
    );
    check(
      'Admin quicklinks: exact Cloudflare DNS + Workers URLs, Resend domains and Resend API keys',
      root.links.cloudflare?.href === CF_EXACT_URL &&
        root.links.cloudflare?.exact === 'true' &&
        root.links.workers?.href === CF_WORKERS_URL &&
        root.links.workers?.exact === 'true' &&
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
      'Admin header exposes the overlay actions (Refresh, Sending, App passwords, Aliases, Add domain, New mailbox)',
      ['refresh-mailboxes', 'open-sending', 'open-app-passwords', 'open-aliases', 'add-domain', 'new-mailbox'].every(action => root.actions.includes(action)),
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
    console.log('\n[2] New mailbox modal: centered, Esc/backdrop close, create → separate detail view');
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
    const createdSupport = (await api('/api/admin/mailboxes')).body?.items?.find(item => item.address === SUPPORT_EMAIL);
    check(
      'New mailbox modal creates support@staticlabs.ro as a shared mailbox',
      createdSupport?.roleType === 'shared' && createdSupport?.name === 'Support team',
      JSON.stringify(createdSupport ?? null),
    );
    const supportId = createdSupport?.id;
    requireCondition(typeof supportId === 'string', 'support mailbox id missing');
    await cdp.waitForJs(
      'new mailbox opens its separate detail view',
      `location.pathname === '/admin' && new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(supportId)} && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)}`,
      15000,
    );
    const createdDetail = await cdp.evaluate(`(() => {
      const detail = document.querySelector('[data-mailbox-detail]');
      return {
        view: document.querySelector('.admin')?.getAttribute('data-admin-view') ?? '',
        detailId: detail?.getAttribute('data-mailbox-detail') ?? '',
        hasList: !!document.querySelector('[data-mailbox-row]'),
        hasDrawer: !!document.querySelector('.drawer, aside.drawer'),
        back: document.querySelector('[data-action="back-to-mailboxes"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        notice: document.querySelector('[data-notice]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        sharing: !!document.querySelector('#ax-mailbox-sharing'),
        actions: [...document.querySelectorAll('[data-mailbox-detail] [data-action]')].map(b => b.getAttribute('data-action')),
        text: detail?.innerText ?? '',
      };
    })()`);
    check(
      'creating a mailbox opens its separate detail view (list replaced, Back button, created notice, shared access section)',
      createdDetail.view === 'mailbox-detail' &&
        createdDetail.detailId === supportId &&
        createdDetail.hasList === false &&
        createdDetail.hasDrawer === false &&
        createdDetail.back === 'Back to Mailboxes' &&
        createdDetail.notice.includes('Mailbox support@staticlabs.ro created.') &&
        createdDetail.sharing === true &&
        ['open-mailbox', 'mailbox-invite', 'mailbox-reset', 'toggle-disabled', 'delete-mailbox'].every(action => createdDetail.actions.includes(action)),
      JSON.stringify({view: createdDetail.view, hasList: createdDetail.hasList, back: createdDetail.back, notice: createdDetail.notice, actions: createdDetail.actions}),
    );
    check(
      'mailbox detail does not point the admin at "manage in Settings" for mailbox actions',
      !createdDetail.text.includes('manage in Settings'),
      'found "manage in Settings" in mailbox detail',
    );

    await click(cdp, '[data-action="back-to-mailboxes"]');
    await cdp.waitForJs(
      'Back to Mailboxes returns to the list view',
      `location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 2 && !document.querySelector('[data-mailbox-detail]')`,
      12000,
    );
    check('"← Back to Mailboxes" returns to the separate list view (URL back to /admin)', true);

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

    await click(cdp, '.adminhead [data-action="refresh-mailboxes"]');
    await cdp.waitForJs(
      'three mailboxes in the list',
      `document.querySelectorAll('[data-mailbox-row]').length === 3 && document.querySelector('[data-mailbox-summary]')?.textContent.includes('3 mailboxes')`,
      12000,
    );
    const listAfterThree = await cdp.evaluate(`(() => ({
      summary: document.querySelector('[data-mailbox-summary]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      rows: [...document.querySelectorAll('[data-mailbox-row]')].map(row => ({email: row.getAttribute('data-mailbox-row'), href: row.getAttribute('href')})),
    }))()`);
    check(
      'list summary and row links stay in sync after creating more mailboxes',
      listAfterThree.summary === '3 mailboxes · 1 shared · 0 disabled' &&
        listAfterThree.rows.some(row => row.email === SUPPORT_EMAIL && row.href === `/admin?mailbox=${supportId}`) &&
        listAfterThree.rows.some(row => row.email === ANA_EMAIL && row.href === `/admin?mailbox=${anaId}`),
      JSON.stringify(listAfterThree),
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
    console.log('\n[4] Domains: Add domain modal → separate detail view, records, legacy zone fallback, URL/reload/back, screenshots');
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
    const domainsEmpty = await cdp.evaluate(`(() => {
      const links = {};
      for (const a of document.querySelectorAll('.quicklinks [data-qlink]')) {
        links[a.getAttribute('data-qlink')] = {href: a.getAttribute('href'), exact: a.getAttribute('data-exact')};
      }
      const admin = document.querySelector('.admin');
      return {
        h1: document.querySelector('.admin h1')?.textContent.trim() ?? '',
        subtitle: document.querySelector('.adminhead .ax-sub')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        view: admin?.getAttribute('data-admin-view') ?? '',
        links,
        hasDrawer: !!document.querySelector('.drawer, aside.drawer'),
        empty: document.querySelector('[data-empty="domains"]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        emptyAddButton: !!document.querySelector('[data-action="add-domain-empty"]'),
      };
    })()`);
    check(
      'Domains list has the same friendly header, Quicklinks row, no drawer and a helpful empty state',
      domainsEmpty.h1 === 'Domains' &&
        domainsEmpty.subtitle === 'Add receiving domains, publish their DNS records and check MX.' &&
        domainsEmpty.view === 'domains' &&
        domainsEmpty.links.cloudflare?.href === CF_EXACT_URL &&
        domainsEmpty.links.cloudflare?.exact === 'true' &&
        domainsEmpty.links.workers?.href === CF_WORKERS_URL &&
        domainsEmpty.links.workers?.exact === 'true' &&
        domainsEmpty.links['resend-domains']?.href === RESEND_DOMAINS_URL &&
        domainsEmpty.links['resend-keys']?.href === RESEND_KEYS_URL &&
        domainsEmpty.hasDrawer === false &&
        domainsEmpty.empty.includes('No domains yet') &&
        domainsEmpty.emptyAddButton === true,
      JSON.stringify(domainsEmpty),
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
    const createdDomain = db.prepare('SELECT id, hostname, zone_id FROM domains WHERE hostname = ?').get(DOMAIN);
    check(
      'Add domain modal creates the domain and captures CLOUDFLARE_ZONE_ID on the row',
      createdDomain?.zone_id === CF_ZONE_ID,
      JSON.stringify(createdDomain ?? null),
    );
    const domainId = createdDomain?.id;
    requireCondition(typeof domainId === 'string', 'domain id missing');
    await cdp.waitForJs(
      'adding a domain opens its separate detail view with the records',
      `location.pathname === '/admin/domains' && new URLSearchParams(location.search).get('domain') === ${JSON.stringify(domainId)} && document.querySelector('[data-domain-detail] h1')?.textContent.trim() === ${JSON.stringify(DOMAIN)} && document.querySelectorAll('.ax-record-row').length === 4 && document.querySelector('[data-records]')?.innerText.includes('_domainkey')`,
      15000,
    );

    const domainDetail = await cdp.evaluate(`(() => {
      const detail = document.querySelector('[data-domain-detail]');
      const info = {};
      for (const row of document.querySelectorAll('.ax-info-row')) {
        info[row.querySelector('.ax-info-key')?.textContent.trim() ?? ''] = row.querySelector('.ax-info-val')?.textContent.replace(/\\s+/g, ' ').trim() ?? '';
      }
      const cfLinks = [...document.querySelectorAll('[data-domain-detail] a')].filter(a => a.textContent.includes('Open Cloudflare')).map(a => a.getAttribute('href'));
      const rows = [...document.querySelectorAll('.ax-record-row')];
      return {
        detailId: detail?.getAttribute('data-domain-detail') ?? '',
        view: document.querySelector('.admin')?.getAttribute('data-admin-view') ?? '',
        hasList: !!document.querySelector('[data-domain-row]'),
        hasDrawer: !!document.querySelector('.drawer, aside.drawer'),
        h1: document.querySelector('[data-domain-detail] h1')?.textContent.trim() ?? '',
        subtitle: document.querySelector('[data-domain-detail] .ax-sub')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        badges: [...document.querySelectorAll('[data-domain-detail] .ax-head-title .badge')].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
        info,
        zoneText: document.querySelector('[data-domain-zone]')?.textContent.trim() ?? '',
        recordCount: rows.length,
        purposes: rows.map(row => row.querySelector('.ax-rec-purpose .badge')?.textContent.trim() ?? ''),
        recordsText: document.querySelector('[data-records]')?.innerText ?? '',
        cfLinks,
        back: document.querySelector('[data-action="back-to-domains"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        actions: [...document.querySelectorAll('[data-domain-detail] [data-action]')].map(b => b.getAttribute('data-action')),
        text: detail?.innerText ?? '',
      };
    })()`);
    check(
      'domain detail is a separate view: Back to Domains, hostname + pending badge, MX/DKIM metadata, zone (env captured), 4 records',
      domainDetail.view === 'domain-detail' &&
        domainDetail.detailId === domainId &&
        domainDetail.hasList === false &&
        domainDetail.hasDrawer === false &&
        domainDetail.back === 'Back to Domains' &&
        domainDetail.h1 === DOMAIN &&
        domainDetail.badges.includes('pending') &&
        domainDetail.subtitle.includes(`MX mail.${DOMAIN}`) &&
        domainDetail.info['MX target'] === `mail.${DOMAIN}` &&
        domainDetail.info['DKIM selector'] === 'dinomail' &&
        domainDetail.info['Status'] === 'pending' &&
        domainDetail.info['Verified'] === 'not yet' &&
        domainDetail.zoneText === CF_ZONE_ID &&
        domainDetail.recordCount === 4 &&
        ['MX', 'SPF', 'DKIM', 'DMARC'].every(purpose => domainDetail.purposes.includes(purpose)) &&
        domainDetail.recordsText.includes('_domainkey') &&
        domainDetail.recordsText.includes('v=spf1') &&
        domainDetail.recordsText.includes('v=DMARC1') &&
        ['apply-domain', 'verify-domain', 'delete-domain', 'copy-all-records', 'open-cloudflare', 'copy-record', 'back-to-domains'].every(action => domainDetail.actions.includes(action)),
      JSON.stringify({...domainDetail, text: undefined, recordsText: undefined}).slice(0, 900),
    );
    check(
      'domain detail keeps the Cloudflare zone deep link (exact DNS URL) both in the header and in the records card',
      domainDetail.cfLinks.length >= 2 && domainDetail.cfLinks.every(href => href === CF_EXACT_URL),
      JSON.stringify(domainDetail.cfLinks),
    );
    check(
      'domain detail explains the records instead of hiding them in a side panel; no "manage in Settings" confusion',
      domainDetail.text.includes('Publish these four records') && !domainDetail.text.includes('manage in Settings'),
      'missing record guidance',
    );

    // Production legacy shape: staticlabs.ro predates per-domain zone capture.
    db.prepare('UPDATE domains SET zone_id = NULL WHERE hostname = ?').run(DOMAIN);
    await reloadPage(
      `document.readyState === 'complete' && location.pathname === '/admin/domains' && new URLSearchParams(location.search).get('domain') === ${JSON.stringify(domainId)} && document.querySelector('[data-domain-detail] h1')?.textContent.trim() === ${JSON.stringify(DOMAIN)} && document.querySelectorAll('.ax-record-row').length === 4`,
      'domain detail reload after legacy null zone',
    );
    const legacyZone = await cdp.evaluate(`(() => {
      const cfLinks = [...document.querySelectorAll('[data-domain-detail] a')].filter(a => a.textContent.includes('Open Cloudflare')).map(a => a.getAttribute('href'));
      return {
        zoneText: document.querySelector('[data-domain-zone]')?.textContent.trim() ?? '',
        cfLinks,
        info: Object.fromEntries([...document.querySelectorAll('.ax-info-row')].map(row => [row.querySelector('.ax-info-key')?.textContent.trim(), row.querySelector('.ax-info-val')?.textContent.replace(/\\s+/g, ' ').trim()])),
      };
    })()`);
    check(
      'reload preserves the domain detail view; a legacy row with zone_id = NULL falls back to the env zone (exact Cloudflare URL, "(env)" label)',
      legacyZone.zoneText === `${CF_ZONE_ID} (env)` &&
        legacyZone.info['Zone id'] === `${CF_ZONE_ID} (env)` &&
        legacyZone.cfLinks.length >= 2 &&
        legacyZone.cfLinks.every(href => href === CF_EXACT_URL),
      JSON.stringify(legacyZone),
    );

    // Copy all / Copy one record (real mouse click for the Clipboard API gesture).
    await clickElementAt(cdp, '[data-action="copy-all-records"]');
    await cdp.waitForJs(
      'Copy all feedback',
      `document.querySelector('[data-action="copy-all-records"]')?.textContent.includes('Copied') ?? false`,
      6000,
    );
    const copiedAll = await cdp.evaluate(`navigator.clipboard.readText().catch(() => '')`, {awaitPromise: true});
    check(
      'Copy all copies the four records as type/name/content lines',
      copiedAll.includes('MX\t') && copiedAll.includes('_domainkey') && copiedAll.includes('v=spf1') && copiedAll.includes('v=DMARC1'),
      JSON.stringify(copiedAll.slice(0, 160)),
    );
    const firstRecordValue = await cdp.evaluate(`document.querySelector('.ax-record-row .ax-rec-value')?.textContent.trim() ?? ''`);
    await clickElementAt(cdp, '.ax-record-row [data-action="copy-record"]');
    await cdp.waitForJs(
      'Copy record feedback',
      `document.querySelector('.ax-record-row [data-action="copy-record"]')?.textContent.includes('Copied') ?? false`,
      6000,
    );
    const copiedOne = await cdp.evaluate(`navigator.clipboard.readText().catch(() => '')`, {awaitPromise: true});
    check(
      'per-record Copy copies exactly that record value',
      firstRecordValue.length > 0 && copiedOne === firstRecordValue,
      JSON.stringify({expected: firstRecordValue.slice(0, 60), got: String(copiedOne).slice(0, 60)}),
    );

    // Browser history: back → list, forward → detail, then the explicit Back button.
    await cdp.evaluate(`window.history.back()`);
    await cdp.waitForJs(
      'history.back returns to the Domains list',
      `location.pathname === '/admin/domains' && location.search === '' && document.querySelectorAll('[data-domain-row]').length === 1 && !document.querySelector('[data-domain-detail]')`,
      12000,
    );
    check('browser Back from a domain detail returns to the Domains list', true);
    await cdp.evaluate(`window.history.forward()`);
    await cdp.waitForJs(
      'history.forward reopens the domain detail',
      `location.pathname === '/admin/domains' && new URLSearchParams(location.search).get('domain') === ${JSON.stringify(domainId)} && !!document.querySelector('[data-domain-detail]') && document.querySelectorAll('.ax-record-row').length === 4`,
      12000,
    );
    check('browser Forward reopens the same domain detail view', true);
    await click(cdp, '[data-action="back-to-domains"]');
    await cdp.waitForJs(
      'explicit Back returns to the Domains list',
      `location.pathname === '/admin/domains' && location.search === '' && document.querySelectorAll('[data-domain-row]').length === 1 && !document.querySelector('[data-domain-detail]')`,
      12000,
    );
    check('"← Back to Domains" returns to the list view', true);

    await scrollAdminTop();
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'domains.png'));
    const domainsShot = path.join(SCREENSHOT_DIR, 'domains.png');
    check('captured domains.png (new list view, 1440x900)', existsSync(domainsShot) && pngSize(domainsShot).width === 1440 && pngSize(domainsShot).height === 900, JSON.stringify(existsSync(domainsShot) ? pngSize(domainsShot) : null));

    // Row click → separate detail view + screenshot.
    await click(cdp, `[data-domain-row="${DOMAIN}"]`);
    await cdp.waitForJs(
      'domain row opens the separate detail view',
      `new URLSearchParams(location.search).get('domain') === ${JSON.stringify(domainId)} && !!document.querySelector('[data-domain-detail]') && document.querySelectorAll('.ax-record-row').length === 4`,
      12000,
    );
    await scrollAdminTop();
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'domain-detail.png'));
    const domainDetailShot = path.join(SCREENSHOT_DIR, 'domain-detail.png');
    check('captured domain-detail.png (1440x900)', existsSync(domainDetailShot) && pngSize(domainDetailShot).width === 1440 && pngSize(domainDetailShot).height === 900, JSON.stringify(existsSync(domainDetailShot) ? pngSize(domainDetailShot) : null));
    await click(cdp, '[data-action="back-to-domains"]');
    await cdp.waitForJs(
      'back on the Domains list after the detail screenshot',
      `location.pathname === '/admin/domains' && location.search === '' && document.querySelectorAll('[data-domain-row]').length === 1`,
      12000,
    );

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
    console.log('\n[5] Mailboxes: separate detail view (URL, reload, back/forward), access grants, reset, invite, disable/enable, open mailbox');
    // =======================================================================
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && location.pathname === '/admin' && location.search === '' && document.querySelector('.adminhead h1')?.textContent.trim() === 'Mailboxes' && document.querySelectorAll('[data-mailbox-row]').length === 3`,
      'Mailboxes list with three rows',
    );
    await scrollAdminTop();
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin.png'));
    const adminShot = path.join(SCREENSHOT_DIR, 'admin.png');
    check('captured admin.png (new main view, 1440x900)', existsSync(adminShot) && pngSize(adminShot).width === 1440 && pngSize(adminShot).height === 900, JSON.stringify(existsSync(adminShot) ? pngSize(adminShot) : null));

    // Row click → separate mailbox detail view.
    await click(cdp, `[data-mailbox-row="${SUPPORT_EMAIL}"]`);
    await cdp.waitForJs(
      'mailbox row opens its separate detail view',
      `location.pathname === '/admin' && new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(supportId)} && !!document.querySelector('[data-mailbox-detail]') && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)}`,
      12000,
    );
    await cdp.waitForJs(
      'mailbox detail resolves the acting account + access candidate list',
      `document.querySelector('[data-action="open-mailbox"]')?.textContent.includes('Switch to this mailbox') && document.querySelector('select[aria-label="User to grant"]')?.disabled === false && (document.querySelector('.ax-access-meta')?.innerText.includes('0 grants') ?? false)`,
      12000,
    );
    const mailboxDetail = await cdp.evaluate(`(() => {
      const detail = document.querySelector('[data-mailbox-detail]');
      const stats = [...document.querySelectorAll('.ax-stat')].map(stat => ({
        label: stat.querySelector('.ax-stat-label')?.textContent.trim() ?? '',
        value: stat.querySelector('.ax-stat-value')?.textContent.trim() ?? '',
      }));
      return {
        view: document.querySelector('.admin')?.getAttribute('data-admin-view') ?? '',
        detailId: detail?.getAttribute('data-mailbox-detail') ?? '',
        hasList: !!document.querySelector('[data-mailbox-row]'),
        hasDrawer: !!document.querySelector('.drawer, aside.drawer'),
        h1: document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() ?? '',
        subtitle: document.querySelector('[data-mailbox-detail] .ax-sub')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        badges: [...document.querySelectorAll('[data-mailbox-detail] .ax-head-title .badge')].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
        stats,
        back: document.querySelector('[data-action="back-to-mailboxes"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        openLabel: document.querySelector('[data-action="open-mailbox"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        openTitle: document.querySelector('[data-action="open-mailbox"]')?.getAttribute('title') ?? '',
        sharing: document.querySelector('#ax-mailbox-sharing')?.closest('.ax-card')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        accessMeta: document.querySelector('.ax-access-meta')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
        candidate: document.querySelector('select[aria-label="User to grant"]')?.value ?? '',
        cards: [...document.querySelectorAll('[data-mailbox-detail] .ax-card-title')].map(el => el.textContent.replace(/\\s+/g, ' ').trim()),
        text: detail?.innerText ?? '',
      };
    })()`);
    check(
      'mailbox detail is a separate full view: Back to Mailboxes, avatar/address/name/status badges + stats, no list and no drawer',
      mailboxDetail.view === 'mailbox-detail' &&
        mailboxDetail.detailId === supportId &&
        mailboxDetail.hasList === false &&
        mailboxDetail.hasDrawer === false &&
        mailboxDetail.back === 'Back to Mailboxes' &&
        mailboxDetail.h1 === SUPPORT_EMAIL &&
        mailboxDetail.subtitle.includes('Support team') &&
        mailboxDetail.subtitle.includes('Shared mailbox') &&
        mailboxDetail.badges.includes('active') &&
        mailboxDetail.badges.includes('shared') &&
        mailboxDetail.badges.includes('member') &&
        mailboxDetail.stats.some(s => s.label === 'Messages' && s.value === '1') &&
        mailboxDetail.stats.some(s => s.label === 'Unread' && s.value === '1') &&
        mailboxDetail.stats.some(s => s.label === 'Type' && s.value === 'Shared') &&
        mailboxDetail.cards.some(title => title.includes('Sign-in & credentials')) &&
        mailboxDetail.cards.some(title => title.includes('Sharing & access')) &&
        mailboxDetail.cards.some(title => title.includes('Mailbox settings')) &&
        mailboxDetail.cards.some(title => title.includes('Danger zone')),
      JSON.stringify({...mailboxDetail, text: undefined, sharing: undefined}).slice(0, 900),
    );
    check(
      'mailbox detail names the target in every action: "Switch to this mailbox" + helper, Invite/Reset, Enable/Disable, Delete (soft delete explained)',
      mailboxDetail.openLabel === 'Switch to this mailbox' &&
        mailboxDetail.openTitle.includes(SUPPORT_EMAIL) &&
        mailboxDetail.text.includes('Invite this mailbox') &&
        mailboxDetail.text.includes('Reset works for every mailbox') &&
        mailboxDetail.text.includes('Disable mailbox') &&
        mailboxDetail.text.includes('Deleting a mailbox is a soft delete') &&
        mailboxDetail.text.includes('keeps every message') &&
        !mailboxDetail.text.includes('manage in Settings'),
      JSON.stringify({openLabel: mailboxDetail.openLabel, openTitle: mailboxDetail.openTitle}),
    );
    check(
      'shared mailbox detail moves the Access grants section here (candidate = Ana, 0 grants)',
      mailboxDetail.sharing.includes('Sharing & access') &&
        mailboxDetail.sharing.includes('Only members and viewers can be granted access') &&
        mailboxDetail.sharing.includes('Not shared with anyone yet') &&
        mailboxDetail.accessMeta.includes('0 grants') &&
        mailboxDetail.candidate === anaId,
      JSON.stringify({accessMeta: mailboxDetail.accessMeta, candidate: mailboxDetail.candidate}),
    );
    await scrollAdminTop();
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin-mailbox-detail.png'));
    const mailboxDetailShot = path.join(SCREENSHOT_DIR, 'admin-mailbox-detail.png');
    check('captured admin-mailbox-detail.png (1440x900)', existsSync(mailboxDetailShot) && pngSize(mailboxDetailShot).width === 1440 && pngSize(mailboxDetailShot).height === 900, JSON.stringify(existsSync(mailboxDetailShot) ? pngSize(mailboxDetailShot) : null));

    // Reload keeps the detail view (deep link survives a refresh).
    await reloadPage(
      `document.readyState === 'complete' && location.pathname === '/admin' && new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(supportId)} && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)} && document.querySelectorAll('.ax-card').length >= 4`,
      'mailbox detail after reload',
    );
    check('reload preserves the mailbox detail view (`/admin?mailbox=<id>`)', true);

    // Browser history: back → list, forward → detail.
    await cdp.evaluate(`window.history.back()`);
    await cdp.waitForJs(
      'history.back returns to the Mailboxes list',
      `location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 3 && !document.querySelector('[data-mailbox-detail]')`,
      12000,
    );
    check('browser Back from a mailbox detail returns to the Mailboxes list', true);
    await cdp.evaluate(`window.history.forward()`);
    await cdp.waitForJs(
      'history.forward reopens the mailbox detail',
      `new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(supportId)} && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)} && document.querySelector('select[aria-label="User to grant"]')?.disabled === false && (document.querySelector('.ax-access-meta')?.innerText.includes('0 grants') ?? false)`,
      12000,
    );
    check('browser Forward reopens the same mailbox detail view', true);
    await click(cdp, '[data-action="back-to-mailboxes"]');
    await cdp.waitForJs(
      'explicit Back returns to the Mailboxes list',
      `location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 3 && !document.querySelector('[data-mailbox-detail]')`,
      12000,
    );
    check('"← Back to Mailboxes" returns to the list after browser history navigation', true);

    // Reopen support detail: sharing grants + reset link.
    await click(cdp, `[data-mailbox-row="${SUPPORT_EMAIL}"]`);
    await cdp.waitForJs(
      'support detail reopened',
      `new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(supportId)} && document.querySelector('select[aria-label="User to grant"]')?.disabled === false && document.querySelector('[data-action="open-mailbox"]')?.textContent.includes('Switch to this mailbox')`,
      12000,
    );

    // Access grants: add Ana (read, all folders), then revoke.
    await setField(cdp, 'select[aria-label="User to grant"]', anaId);
    await click(cdp, '[data-action="grant-access"]');
    await cdp.waitForJs(
      'access grant row appears for ana',
      `document.querySelector('[data-access-row="ana@staticlabs.ro"]')?.innerText.includes('All folders') ?? false`,
      12000,
    );
    const grantRow = await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-access-row="ana@staticlabs.ro"]');
      return {
        text: row?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        permission: row?.querySelector('select')?.value ?? '',
        candidatesEmpty: document.querySelector('select[aria-label="User to grant"]')?.disabled ?? false,
        meta: document.querySelector('.ax-access-meta')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      };
    })()`);
    check(
      'sharing & access adds a grant (Ana · read · All folders) and the candidate list empties',
      grantRow.text.includes('ana@staticlabs.ro') &&
        grantRow.text.includes('All folders') &&
        grantRow.permission === 'read' &&
        grantRow.candidatesEmpty === true &&
        grantRow.meta.includes('1 grant'),
      JSON.stringify(grantRow),
    );
    await click(cdp, '[data-access-row="ana@staticlabs.ro"] [data-action="revoke-access"]');
    await cdp.waitForJs(
      'access grant row removed',
      `!document.querySelector('[data-access-row="ana@staticlabs.ro"]') && document.querySelector('select[aria-label="User to grant"]')?.disabled === false`,
      12000,
    );
    check('sharing & access revokes the grant (Ana available again)', true);

    // Reset from the mailbox detail uses the same centered result modal + honest email copy.
    await click(cdp, '[data-action="mailbox-reset"]');
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'mailbox reset result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?reset=')`,
      12000,
    );
    const supportResetLink = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      return {
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        text: modal?.innerText ?? '',
        badge: modal?.querySelector('[data-badge="email-sent"]')?.textContent.trim() ?? '',
        provider: modal?.querySelector('[data-badge="email-sent"]')?.getAttribute('data-email-provider') ?? '',
      };
    })()`);
    check(
      'mailbox detail Reset opens the centered result modal with emailSent=true, accurate copy and no "No email is sent"',
      supportResetLink.badge === 'email sent' &&
        supportResetLink.provider === 'smtp' &&
        supportResetLink.url.startsWith(`${PUBLIC_APP_URL}/?reset=`) &&
        supportResetLink.text.includes(`The SMTP relay sent this link to ${SUPPORT_EMAIL}.`) &&
        !supportResetLink.text.includes('No email is sent'),
      JSON.stringify(supportResetLink).slice(0, 500),
    );
    await findSinkMessage(
      message =>
        message.rcpt.includes(SUPPORT_EMAIL) &&
        (message.parsed.subject ?? '').includes('Reset your DinoMail password') &&
        (message.parsed.text ?? '').includes(supportResetLink.url),
      'mailbox detail reset email',
    );
    check('mailbox detail reset email is delivered by the relay', true);
    await click(cdp, '[data-modal="account-link"] [data-action="dismiss"]');
    await waitModalGone(cdp, 'account-link');

    // Open / Switch to this mailbox: makes support the acting account and opens Mail.
    await click(cdp, '[data-action="open-mailbox"]');
    await cdp.waitForJs(
      'Open mailbox switches the acting account and lands on /mail',
      `location.pathname === '/mail' && document.querySelector('.mb-switch b')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)}`,
      15000,
    );
    await waitInboxContains(cdp, supportSubject, 'support inbox after mailbox detail open');
    await sleep(300);
    const supportInboxFromDetail = await mailSubjects(cdp);
    check(
      'mailbox detail "Switch to this mailbox" makes support the acting account (topbar + inbox show support mail, not owner mail)',
      supportInboxFromDetail.includes(supportSubject) && !supportInboxFromDetail.includes(ownerSubject),
      JSON.stringify(supportInboxFromDetail),
    );
    const apiAfterDetailSwitch = await pageJson(cdp, '/api/accounts');
    check(
      'mailbox detail switch persisted the acting account (GET /api/accounts current = support)',
      apiAfterDetailSwitch.body?.current === supportId,
      JSON.stringify({current: apiAfterDetailSwitch.body?.current, expected: supportId}),
    );

    // Switch back to the owner through the topbar switcher (and back to support once more).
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

    // Ana's detail: personal mailbox (no sharing section), Invite + Disable/Enable.
    await navigate(
      `${base}/admin?mailbox=${encodeURIComponent(anaId)}`,
      `location.pathname === '/admin' && new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(anaId)} && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(ANA_EMAIL)}`,
      'Ana mailbox detail (deep link)',
    );
    const anaDetail = await cdp.evaluate(`(() => {
      const detail = document.querySelector('[data-mailbox-detail]');
      return {
        cards: [...document.querySelectorAll('[data-mailbox-detail] .ax-card-title')].map(el => el.textContent.replace(/\\s+/g, ' ').trim()),
        badges: [...document.querySelectorAll('[data-mailbox-detail] .ax-head-title .badge')].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
        text: detail?.innerText ?? '',
      };
    })()`);
    check(
      'personal mailbox detail has no Sharing & access section and names the mailbox in its badges',
      anaDetail.badges.includes('active') && anaDetail.badges.includes('personal') && !anaDetail.cards.some(title => title.includes('Sharing & access')) && !anaDetail.text.includes('Not shared with anyone'),
      JSON.stringify({badges: anaDetail.badges, cards: anaDetail.cards}),
    );

    await click(cdp, '[data-action="mailbox-invite"]');
    await waitForModal(cdp, 'account-link');
    await cdp.waitForJs(
      'mailbox invite result populated',
      `(document.querySelector('[data-modal="account-link"] [data-link-url]')?.getAttribute('href') ?? '').includes('?invite=')`,
      12000,
    );
    const anaInvite = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="account-link"]');
      return {
        title: modal?.querySelector('.modal-head h2')?.textContent.trim() ?? '',
        url: modal?.querySelector('[data-link-url]')?.getAttribute('href') ?? '',
        text: modal?.innerText ?? '',
      };
    })()`);
    check(
      'mailbox detail Invite opens the same modal with invite wording + link',
      anaInvite.title === 'Invite link ready' &&
        anaInvite.url.startsWith(`${PUBLIC_APP_URL}/?invite=`) &&
        anaInvite.text.includes(`The SMTP relay sent this link to ${ANA_EMAIL}.`),
      JSON.stringify(anaInvite).slice(0, 500),
    );
    await click(cdp, '[data-modal="account-link"] [data-action="dismiss"]');
    await waitModalGone(cdp, 'account-link');

    // Disable / Enable stays on the detail view and updates every action's state.
    await click(cdp, '[data-action="toggle-disabled"]');
    await cdp.waitForJs(
      'mailbox disabled from detail',
      `document.querySelector('[data-mailbox-detail] .ax-head-title .badge.warn')?.textContent.trim() === 'disabled' && (document.querySelector('[data-notice]')?.innerText.includes('is now disabled') ?? false)`,
      12000,
    );
    const disabledState = await cdp.evaluate(`(() => ({
      notice: document.querySelector('[data-notice]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      inviteDisabled: document.querySelector('[data-action="mailbox-invite"]')?.disabled ?? null,
      resetDisabled: document.querySelector('[data-action="mailbox-reset"]')?.disabled ?? null,
      openDisabled: document.querySelector('[data-action="open-mailbox"]')?.disabled ?? null,
      deleteDisabled: document.querySelector('[data-action="delete-mailbox"]')?.disabled ?? null,
      toggleText: document.querySelector('[data-action="toggle-disabled"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      text: document.querySelector('[data-mailbox-detail]')?.innerText ?? '',
    }))()`);
    check(
      'disabling from the detail view updates the badge/notice and disables Invite, Reset, Open and Delete with clear hints',
      disabledState.notice.includes('is now disabled') &&
        disabledState.inviteDisabled === true &&
        disabledState.resetDisabled === true &&
        disabledState.openDisabled === true &&
        disabledState.deleteDisabled === true &&
        disabledState.toggleText === 'Enable mailbox' &&
        disabledState.text.includes('Enable the mailbox before opening it in Mail') &&
        disabledState.text.includes('This mailbox is disabled') &&
        disabledState.text.includes('Already disabled'),
      JSON.stringify(disabledState).slice(0, 700),
    );
    await click(cdp, '[data-action="toggle-disabled"]');
    await cdp.waitForJs(
      'mailbox enabled again from detail',
      `document.querySelector('[data-mailbox-detail] .ax-head-title .badge.ok')?.textContent.trim() === 'active' && (document.querySelector('[data-notice]')?.innerText.includes('active again') ?? false) && document.querySelector('[data-action="mailbox-invite"]')?.disabled === false`,
      12000,
    );
    check('enabling the mailbox again restores the actions (Invite/Reset/Open enabled)', true);

    // =======================================================================
    console.log('\n[6] Sending modal: wide + centered, all controls/links, Send test, Esc/backdrop');
    // =======================================================================
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 3`,
      'Admin root for Sending modal',
    );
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
    console.log('\n[7] App passwords modal: centered, create + list + revoke');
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
    console.log('\n[8] Aliases modal: centered, add + delete inside the modal');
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
    console.log('\n[9] Accounts: friendly header, filters, current marker, self reset, other reset, invite, Switch');
    // =======================================================================
    await navigate(
      `${base}/admin/accounts`,
      `document.readyState === 'complete' && document.querySelector('.admin h1')?.textContent.trim() === 'Accounts' && document.querySelectorAll('[data-account-row]').length === 3`,
      'Accounts screen',
    );
    const accountsHeader = await cdp.evaluate(`(() => ({
      h1: document.querySelector('.admin h1')?.textContent.trim() ?? '',
      count: document.querySelector('.adminhead .count')?.textContent.trim() ?? '',
      subtitle: document.querySelector('.adminhead .ax-sub')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      summary: document.querySelector('[data-account-summary]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      actions: [...document.querySelectorAll('.adminhead [data-action]')].map(b => b.getAttribute('data-action')),
      chips: [...document.querySelectorAll('.ax-toolbar .chip')].map(c => c.textContent.replace(/\\s+/g, ' ').trim()),
      hasDrawer: !!document.querySelector('.drawer, aside.drawer'),
    }))()`);
    check(
      'Accounts shares the friendlier Admin header (title, count, subtitle, summary, Refresh/New mailbox) and has no drawer',
      accountsHeader.h1 === 'Accounts' &&
        accountsHeader.count === '3' &&
        accountsHeader.subtitle === 'Invite people, reset passwords, disable accounts and switch mailboxes.' &&
        accountsHeader.summary === '3 accounts · 1 shared · 0 disabled' &&
        ['refresh-accounts', 'new-mailbox'].every(action => accountsHeader.actions.includes(action)) &&
        accountsHeader.chips.some(chip => chip.startsWith('Disabled')) &&
        accountsHeader.hasDrawer === false,
      JSON.stringify(accountsHeader),
    );

    // Filter chips: Disabled (0) shows a helpful empty state; All restores the rows.
    await cdp.evaluate(`[...document.querySelectorAll('.ax-toolbar .chip')].find(c => c.textContent.trim().startsWith('Disabled'))?.click()`);
    await cdp.waitForJs(
      'Disabled filter shows the empty state',
      `document.querySelectorAll('[data-account-row]').length === 0 && document.querySelector('[data-empty="accounts-filter"]')?.innerText.includes('No disabled accounts')`,
      8000,
    );
    check('Accounts filter "Disabled" with zero matches shows a helpful empty state + Show all', true);
    await cdp.evaluate(`[...document.querySelectorAll('[data-empty="accounts-filter"] button')].find(b => b.textContent.includes('Show all accounts'))?.click()`);
    await cdp.waitForJs(
      'Show all restores the account rows',
      `document.querySelectorAll('[data-account-row]').length === 3`,
      8000,
    );
    check('Accounts "Show all accounts" clears the filter', true);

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

    await scrollAdminTop();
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

    // Switch back via the topbar (support -> owner) and once more both ways.
    await openSwitcher(cdp);
    await clickSwitcherOption(cdp, OWNER_EMAIL);
    await cdp.waitForJs(
      'topbar switched back to owner',
      `document.querySelector('.mb-switch b')?.textContent.trim() === ${JSON.stringify(OWNER_EMAIL)}`,
      15000,
    );
    await waitInboxContains(cdp, ownerSubject, 'owner inbox restored');
    await sleep(250);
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
    await waitInboxContains(cdp, ownerSubject, 'owner inbox restored again');
    check('topbar switch support -> owner restores the owner inbox', true);

    // =======================================================================
    console.log('\n[10] Mailbox soft-delete: confirmation modal explains it, cancel keeps it, confirm disables + keeps messages');
    // =======================================================================
    const tempEmail = `temp-${RUN}@staticlabs.ro`;
    const tempSubject = `Temp mailbox message ${RUN}`;
    const tempCreate = await api('/api/admin/mailboxes', {
      method: 'POST',
      body: {localPart: `temp-${RUN}`, name: 'Temp Mailbox', roleType: 'personal'},
    });
    check('temp mailbox created for the delete-confirmation test', tempCreate.status === 201 && tempCreate.body?.item?.address === tempEmail, JSON.stringify(tempCreate.body).slice(0, 300));
    const tempId = tempCreate.body?.item?.id;
    requireCondition(typeof tempId === 'string', 'temp mailbox id missing');
    await inbound.sendMail({
      from: 'sender@example.org',
      to: tempEmail,
      subject: tempSubject,
      text: 'This message must survive the soft delete.',
      envelope: {from: 'sender@example.org', to: tempEmail},
    });
    {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        const count = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE subject = ?').get(tempSubject).n;
        if (count === 1) break;
        await sleep(150);
      }
    }
    check('temp mailbox has one message before deletion', db.prepare('SELECT COUNT(*) AS n FROM messages WHERE subject = ?').get(tempSubject).n === 1, 'message not ingested');

    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && location.pathname === '/admin' && document.querySelectorAll('[data-mailbox-row]').length === 4 && !!document.querySelector('[data-mailbox-row="${tempEmail}"]')`,
      'Mailboxes list with temp mailbox',
    );
    await click(cdp, `[data-mailbox-row="${tempEmail}"]`);
    await cdp.waitForJs(
      'temp mailbox detail opened',
      `new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(tempId)} && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(tempEmail)}`,
      12000,
    );
    await click(cdp, '[data-action="delete-mailbox"]');
    await waitForModal(cdp, 'delete-mailbox');
    const confirmRect = await modalRect(cdp, 'delete-mailbox');
    const confirmInfo = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="delete-mailbox"]');
      return {
        title: modal?.querySelector('.modal-head h2')?.textContent.trim() ?? '',
        subtitle: modal?.querySelector('.modal-sub')?.textContent.trim() ?? '',
        text: modal?.innerText ?? '',
        buttons: [...(modal?.querySelectorAll('button') ?? [])].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
      };
    })()`);
    check(
      'Delete opens a centered confirmation modal that explains the soft delete (address, messages kept, re-enable) with Delete + Cancel',
      centered(confirmRect) &&
        confirmInfo.title === 'Delete mailbox?' &&
        confirmInfo.subtitle === tempEmail &&
        confirmInfo.text.includes('soft delete') &&
        confirmInfo.text.includes(tempEmail) &&
        confirmInfo.text.includes('1 message') &&
        confirmInfo.text.includes('kept') &&
        confirmInfo.text.includes('re-enable the mailbox at any time') &&
        confirmInfo.buttons.includes('Delete mailbox') &&
        confirmInfo.buttons.includes('Cancel'),
      JSON.stringify({rect: confirmRect, ...confirmInfo}).slice(0, 700),
    );
    await click(cdp, '[data-modal="delete-mailbox"] [data-action="cancel-delete-mailbox"]');
    await waitModalGone(cdp, 'delete-mailbox');
    const afterCancel = await cdp.evaluate(`(() => ({
      stillDetail: !!document.querySelector('[data-mailbox-detail]'),
      detailId: document.querySelector('[data-mailbox-detail]')?.getAttribute('data-mailbox-detail') ?? '',
      url: location.pathname + location.search,
    }))()`);
    check(
      'Cancel closes the confirmation and keeps the mailbox untouched on its detail view',
      afterCancel.stillDetail === true && afterCancel.detailId === tempId && afterCancel.url === `/admin?mailbox=${tempId}`,
      JSON.stringify(afterCancel),
    );

    await click(cdp, '[data-action="delete-mailbox"]');
    await waitForModal(cdp, 'delete-mailbox');
    await click(cdp, '[data-modal="delete-mailbox"] [data-action="confirm-delete-mailbox"]');
    await cdp.waitForJs(
      'soft-delete returns to the list with a notice',
      `location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 4 && !document.querySelector('[data-mailbox-detail]') && (document.querySelector('[data-notice]')?.innerText.includes('soft-deleted') ?? false)`,
      15000,
    );
    const afterDelete = await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-mailbox-row="${tempEmail}"]');
      return {
        notice: document.querySelector('[data-notice]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        rowText: row?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        activeRows: [...document.querySelectorAll('[data-mailbox-row]')].filter(r => r.querySelector('.badge.ok')).length,
        summary: document.querySelector('[data-mailbox-summary]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      };
    })()`);
    const tempApiAfterDelete = (await api('/api/admin/mailboxes')).body?.items?.find(item => item.id === tempId);
    const tempMessagesAfterDelete = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE subject = ?').get(tempSubject).n;
    check(
      'confirming soft-deletes: returns to the list, row stays visible as disabled, message is kept, and the API marks the mailbox disabled',
      afterDelete.notice.includes('soft-deleted') &&
        afterDelete.notice.includes('every message is kept') &&
        afterDelete.rowText.includes('disabled') &&
        afterDelete.summary === '4 mailboxes · 1 shared · 1 disabled' &&
        tempApiAfterDelete?.disabled === true &&
        tempMessagesAfterDelete === 1,
      JSON.stringify({afterDelete, disabled: tempApiAfterDelete?.disabled, messages: tempMessagesAfterDelete}),
    );
    await click(cdp, `[data-mailbox-row="${tempEmail}"]`);
    await cdp.waitForJs(
      'disabled temp mailbox detail opened',
      `new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(tempId)} && !!document.querySelector('[data-mailbox-detail]')`,
      12000,
    );
    const disabledTemp = await cdp.evaluate(`(() => ({
      deleteDisabled: document.querySelector('[data-action="delete-mailbox"]')?.disabled ?? null,
      toggleText: document.querySelector('[data-action="toggle-disabled"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      text: document.querySelector('[data-mailbox-detail]')?.innerText ?? '',
    }))()`);
    check(
      'a disabled/soft-deleted mailbox detail shows Delete as unavailable with an explanation and offers Enable mailbox',
      disabledTemp.deleteDisabled === true &&
        disabledTemp.toggleText === 'Enable mailbox' &&
        disabledTemp.text.includes('Already disabled') &&
        disabledTemp.text.includes('messages are kept'),
      JSON.stringify({deleteDisabled: disabledTemp.deleteDisabled, toggleText: disabledTemp.toggleText}),
    );
    await click(cdp, '[data-action="back-to-mailboxes"]');
    await cdp.waitForJs(
      'back on the Mailboxes list after the delete test',
      `location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 4`,
      12000,
    );
    // =======================================================================
    console.log('\n[11] Mobile 390px: no horizontal overflow on all five admin views, rows stack into cards');
    // =======================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    await sleep(350);
    const overflowReport = async label => {
      const report = await cdp.evaluate(`(() => {
        const vw = window.innerWidth;
        const admin = document.querySelector('.admin');
        const doc = document.documentElement;
        const offenders = [...document.querySelectorAll('.admin *')]
          .filter(el => {
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return false;
            return rect.right > vw + 0.5 || rect.left < -0.5;
          })
          .slice(0, 8)
          .map(el => ({
            tag: el.tagName,
            cls: typeof el.className === 'string' ? el.className : '',
            right: Math.round(el.getBoundingClientRect().right),
          }));
        return {
          vw,
          docScroll: doc.scrollWidth,
          bodyScroll: document.body.scrollWidth,
          adminScroll: admin?.scrollWidth ?? 0,
          adminClient: admin?.clientWidth ?? 0,
          offenders,
        };
      })()`);
      check(
        `${label}: no horizontal overflow at 390px`,
        report.docScroll <= report.vw + 1 &&
          report.bodyScroll <= report.vw + 1 &&
          report.adminScroll <= report.adminClient + 1 &&
          report.offenders.length === 0,
        JSON.stringify(report),
      );
      return report;
    };

    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && location.pathname === '/admin' && location.search === '' && document.querySelectorAll('[data-mailbox-row]').length === 4`,
      'mobile Mailboxes list',
    );
    await overflowReport('mobile /admin');
    const mobileList = await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-mailbox-row="support@staticlabs.ro"]');
      const head = document.querySelector('.ax-mailboxes .mhead');
      const cta = row?.querySelector('.ax-row-cta');
      const actions = document.querySelector('.ax-head-actions');
      return {
        gridAreas: row ? getComputedStyle(row).gridTemplateAreas : '',
        rowHeight: Math.round(row?.getBoundingClientRect().height ?? 0),
        headDisplay: head ? getComputedStyle(head).display : '',
        ctaRight: Math.round(cta?.getBoundingClientRect().right ?? 0),
        actionsRight: Math.round(actions?.getBoundingClientRect().right ?? 0),
      };
    })()`);
    check(
      'at 390px Mailbox rows stack into cards (no column headers, Manage CTA inside the viewport, header actions wrap)',
      mobileList.gridAreas.includes('address') &&
        mobileList.gridAreas.includes('cta') &&
        mobileList.rowHeight > 90 &&
        mobileList.headDisplay === 'none' &&
        mobileList.ctaRight <= 390 &&
        mobileList.actionsRight <= 391,
      JSON.stringify(mobileList),
    );
    await scrollAdminTop();
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin-mobile.png'));
    const adminMobileShot = path.join(SCREENSHOT_DIR, 'admin-mobile.png');
    check('captured admin-mobile.png (390x844)', existsSync(adminMobileShot) && pngSize(adminMobileShot).width === 390 && pngSize(adminMobileShot).height === 844, JSON.stringify(existsSync(adminMobileShot) ? pngSize(adminMobileShot) : null));

    await navigate(
      `${base}/admin?mailbox=${encodeURIComponent(supportId)}`,
      `document.readyState === 'complete' && new URLSearchParams(location.search).get('mailbox') === ${JSON.stringify(supportId)} && !!document.querySelector('[data-mailbox-detail]') && !!document.querySelector('.ax-card')`,
      'mobile mailbox detail',
    );
    await overflowReport('mobile /admin?mailbox=');
    const mobileDetail = await cdp.evaluate(`(() => {
      const grid = document.querySelector('.ax-detail-grid');
      const back = document.querySelector('[data-action="back-to-mailboxes"]');
      const open = document.querySelector('[data-action="open-mailbox"]');
      return {
        gridColumns: grid ? getComputedStyle(grid).gridTemplateColumns : '',
        backRight: Math.round(back?.getBoundingClientRect().right ?? 0),
        openRight: Math.round(open?.getBoundingClientRect().right ?? 0),
      };
    })()`);
    check(
      'at 390px mailbox detail stacks into one column and keeps Back + actions inside the viewport',
      mobileDetail.gridColumns.split(' ').length === 1 && mobileDetail.backRight <= 390 && mobileDetail.openRight <= 390,
      JSON.stringify(mobileDetail),
    );

    await navigate(
      `${base}/admin/domains`,
      `document.readyState === 'complete' && location.pathname === '/admin/domains' && document.querySelectorAll('[data-domain-row]').length === 1`,
      'mobile Domains list',
    );
    await overflowReport('mobile /admin/domains');
    const mobileDomains = await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-domain-row]');
      const head = document.querySelector('.ax-domains .mhead');
      return {
        gridAreas: row ? getComputedStyle(row).gridTemplateAreas : '',
        rowHeight: Math.round(row?.getBoundingClientRect().height ?? 0),
        headDisplay: head ? getComputedStyle(head).display : '',
      };
    })()`);
    check(
      'at 390px Domain rows stack into cards',
      mobileDomains.gridAreas.includes('host') && mobileDomains.gridAreas.includes('cta') && mobileDomains.rowHeight > 80 && mobileDomains.headDisplay === 'none',
      JSON.stringify(mobileDomains),
    );

    await navigate(
      `${base}/admin/domains?domain=${encodeURIComponent(domainId)}`,
      `document.readyState === 'complete' && new URLSearchParams(location.search).get('domain') === ${JSON.stringify(domainId)} && document.querySelectorAll('.ax-record-row').length === 4`,
      'mobile domain detail',
    );
    await overflowReport('mobile /admin/domains?domain=');
    const mobileDomainDetail = await cdp.evaluate(`(() => {
      const grid = document.querySelector('.ax-detail-grid');
      const head = document.querySelector('.ax-rec-head');
      const rows = [...document.querySelectorAll('.ax-record-row')];
      return {
        gridColumns: grid ? getComputedStyle(grid).gridTemplateColumns : '',
        recHeadDisplay: head ? getComputedStyle(head).display : '',
        rowAreas: rows[0] ? getComputedStyle(rows[0]).gridTemplateAreas : '',
        maxRight: Math.round(Math.max(...rows.map(row => row.getBoundingClientRect().right))),
      };
    })()`);
    check(
      'at 390px domain detail stacks cards and record rows (no column headers, rows fit the viewport)',
      mobileDomainDetail.gridColumns.split(' ').length === 1 &&
        mobileDomainDetail.recHeadDisplay === 'none' &&
        mobileDomainDetail.rowAreas.includes('value') &&
        mobileDomainDetail.maxRight <= 390,
      JSON.stringify(mobileDomainDetail),
    );

    await navigate(
      `${base}/admin/accounts`,
      `document.readyState === 'complete' && location.pathname === '/admin/accounts' && document.querySelectorAll('[data-account-row]').length === 4`,
      'mobile Accounts',
    );
    await overflowReport('mobile /admin/accounts');
    const mobileAccounts = await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-account-row]');
      const head = document.querySelector('.ax-accounts-table .mhead');
      const actions = row?.querySelector('.ax-acct-actions');
      return {
        gridAreas: row ? getComputedStyle(row).gridTemplateAreas : '',
        headDisplay: head ? getComputedStyle(head).display : '',
        actionsRight: Math.round(actions?.getBoundingClientRect().right ?? 0),
        rowHeight: Math.round(row?.getBoundingClientRect().height ?? 0),
      };
    })()`);
    check(
      'at 390px Account rows stack into cards with wrapping actions',
      mobileAccounts.gridAreas.includes('account') &&
        mobileAccounts.gridAreas.includes('actions') &&
        mobileAccounts.headDisplay === 'none' &&
        mobileAccounts.actionsRight <= 390 &&
        mobileAccounts.rowHeight > 100,
      JSON.stringify(mobileAccounts),
    );

    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
    await sleep(350);

    // =======================================================================
    console.log('\n[12] Light + Dark readability: tokens only (no white panels / unreadable text)');
    // =======================================================================
    const LIST_TEXT_SELECTORS = [
      '.ax-head-title h1',
      '.ax-sub',
      '.ax-mailbox-row .nm2',
      '.ax-mb-owner',
      '.ax-mb-messages',
      '.ax-row-cta',
      '.ax-summary',
      '.ax-mailbox-row .badge.ok',
      '.ax-mailbox-row .badge.info',
      '.ax-head-actions .btn.secondary',
      '.ax-head-actions .btn.primary',
      '.qlink',
    ];
    const MAILBOX_DETAIL_TEXT_SELECTORS = [
      '.ax-head-title h1',
      '.ax-sub',
      '.ax-back',
      '.ax-card-title',
      '.ax-card-sub',
      '.ax-stat-label',
      '.ax-stat-value',
      '.ax-stat-sub',
      '.ax-card .btn.secondary',
      '.ax-card .btn.danger-ghost',
      '.ax-hint',
    ];

    // Light theme: list + detail.
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'light' && document.querySelectorAll('[data-mailbox-row]').length === 4`,
      'light admin list',
    );
    const lightApp = await surfaceLuminance(cdp, '.app');
    check('light theme: app surface is light', lightApp.luminance !== null && lightApp.luminance > 0.6, JSON.stringify(lightApp));
    await checkReadable('light /admin', LIST_TEXT_SELECTORS);
    await navigate(
      `${base}/admin?mailbox=${encodeURIComponent(supportId)}`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'light' && !!document.querySelector('[data-mailbox-detail]') && !!document.querySelector('.ax-card')`,
      'light mailbox detail',
    );
    await checkReadable('light /admin?mailbox=', MAILBOX_DETAIL_TEXT_SELECTORS);

    // Switch the acting account to Dark and re-check list, detail, domains, accounts.
    const darkPut = await api('/api/settings/appearance', {method: 'PUT', body: {theme: 'dark'}});
    check('PUT /api/settings/appearance sets Dark for the acting account', darkPut.status === 200 && darkPut.body?.theme === 'dark', JSON.stringify(darkPut.body).slice(0, 200));
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'dark' && document.querySelectorAll('[data-mailbox-row]').length === 4`,
      'dark admin list',
    );
    const darkApp = await surfaceLuminance(cdp, '.app');
    const darkTable = await surfaceLuminance(cdp, '.mtable.mailboxes');
    check(
      'dark theme: app + mailboxes table use dark tokens (not white)',
      darkApp.luminance !== null && darkApp.luminance < 0.12 && darkTable.luminance !== null && darkTable.luminance < 0.12,
      JSON.stringify({app: darkApp, table: darkTable}),
    );
    await checkReadable('dark /admin', LIST_TEXT_SELECTORS);

    await navigate(
      `${base}/admin?mailbox=${encodeURIComponent(supportId)}`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'dark' && !!document.querySelector('[data-mailbox-detail]') && !!document.querySelector('.ax-card')`,
      'dark mailbox detail',
    );
    const darkCard = await surfaceLuminance(cdp, '.ax-card');
    check('dark theme: mailbox detail cards use the dark surface token', darkCard.luminance !== null && darkCard.luminance < 0.12, JSON.stringify(darkCard));
    await checkReadable('dark /admin?mailbox=', MAILBOX_DETAIL_TEXT_SELECTORS);

    await navigate(
      `${base}/admin/domains?domain=${encodeURIComponent(domainId)}`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'dark' && new URLSearchParams(location.search).get('domain') === ${JSON.stringify(domainId)} && document.querySelectorAll('.ax-record-row').length === 4`,
      'dark domain detail',
    );
    const darkDomainCard = await surfaceLuminance(cdp, '.ax-card');
    check('dark theme: domain detail cards use the dark surface token', darkDomainCard.luminance !== null && darkDomainCard.luminance < 0.12, JSON.stringify(darkDomainCard));
    await checkReadable('dark /admin/domains?domain=', [
      '.ax-head-title h1',
      '.ax-sub',
      '.ax-back',
      '.ax-card-title',
      '.ax-card-sub',
      '.ax-info-key',
      '.ax-info-val',
      '.ax-rec-type',
      '.ax-rec-name',
      '.ax-rec-value',
      '.ax-rec-ttl',
      '.ax-head-actions .btn.primary',
      '.ax-head-actions .btn.secondary',
      '.ax-card .btn.ghost',
      '.ax-card .btn.danger-ghost',
    ]);

    await navigate(
      `${base}/admin/accounts`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'dark' && document.querySelectorAll('[data-account-row]').length === 4`,
      'dark Accounts',
    );
    const darkAccountsTable = await surfaceLuminance(cdp, '.ax-accounts-table');
    check('dark theme: Accounts table uses the dark surface token', darkAccountsTable.luminance !== null && darkAccountsTable.luminance < 0.12, JSON.stringify(darkAccountsTable));
    await checkReadable('dark /admin/accounts', [
      '.ax-head-title h1',
      '.ax-sub',
      '.ax-account-row .nm2',
      '.ax-acct-name',
      '.ax-acct-messages',
      '.ax-account-row .badge.ok',
      '.ax-account-row .badge.info',
      '.ax-account-row .btn[data-action="reset"]',
      '.ax-account-row .btn[data-action="switch"]',
      '.ax-head-actions .btn.secondary',
      '.ax-head-actions .btn.primary',
    ]);

    // Back to Light for the remaining checks/screenshots.
    const lightPut = await api('/api/settings/appearance', {method: 'PUT', body: {theme: 'light'}});
    check('restoring the Light theme for the remaining checks succeeds', lightPut.status === 200 && lightPut.body?.theme === 'light', JSON.stringify(lightPut.body).slice(0, 200));
    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelector('.app')?.getAttribute('data-theme') === 'light' && document.querySelectorAll('[data-mailbox-row]').length === 4`,
      'light admin list restored',
    );

    // =======================================================================
    console.log('\n[12b] Mailbox images: Admin lists/detail, Accounts, topbar switcher trigger/popover and account menu');
    // =======================================================================
    const avatarPng = readFileSync(path.join(APP_DIR, 'public', 'apple-touch-icon.png')).toString('base64');
    const ownerAvatarPut = await api('/api/settings/identity', {
      method: 'PUT',
      body: {displayName: 'Staticlabs', signatureText: 'Staticlabs', avatar: {mimeType: 'image/png', contentBase64: avatarPng}},
    });
    check(
      'owner profile image uploaded via PUT /api/settings/identity',
      ownerAvatarPut.status === 200 && ownerAvatarPut.body?.hasAvatar === true,
      JSON.stringify(ownerAvatarPut.body ?? null).slice(0, 200),
    );
    // Support mailbox gets its own image: switch the acting account through the
    // real endpoint to get a signed `morrow_account` cookie for this request.
    const supportSwitch = await fetch(`${base}/api/mail/account`, {
      method: 'POST',
      headers: {cookie: `${SESSION_COOKIE}=${sessionValue}`, 'content-type': 'application/json'},
      body: JSON.stringify({id: supportId}),
    });
    const rawCookies = typeof supportSwitch.headers.getSetCookie === 'function'
      ? supportSwitch.headers.getSetCookie()
      : [supportSwitch.headers.get('set-cookie') ?? ''];
    const supportAccountCookie = rawCookies
      .map(value => value.split(';')[0]?.trim() ?? '')
      .find(value => value.startsWith('morrow_account=')) ?? '';
    check('switching the acting account for the support avatar upload returns a signed cookie', supportSwitch.ok && supportAccountCookie.startsWith('morrow_account='), supportAccountCookie.slice(0, 24));
    const supportAvatarPut = await api('/api/settings/identity', {
      method: 'PUT',
      useCookie: false,
      headers: {cookie: `${SESSION_COOKIE}=${sessionValue}; ${supportAccountCookie}`},
      body: {displayName: 'Support team', signatureText: 'Support', avatar: {mimeType: 'image/png', contentBase64: avatarPng}},
    });
    check(
      'support mailbox profile image uploaded (acting account via morrow_account cookie)',
      supportAvatarPut.status === 200 && supportAvatarPut.body?.hasAvatar === true,
      JSON.stringify(supportAvatarPut.body ?? null).slice(0, 200),
    );

    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelectorAll('[data-mailbox-row]').length === 4 && [...document.querySelectorAll('[data-mailbox-row] img.ac-av-img')].some(img => img.complete && img.naturalWidth > 0)`,
      'admin list with mailbox images',
    );
    const listAvatars = await cdp.evaluate(`(() => {
      const row = email => {
        const el = document.querySelector('[data-mailbox-row="' + email + '"] .ac-av');
        const img = el?.querySelector('img.ac-av-img');
        return {initials: el?.querySelector('.ac-av-initials')?.textContent?.trim() ?? '', hasImg: !!img, loaded: !!img && img.complete && img.naturalWidth > 0, src: img?.getAttribute('src') ?? ''};
      };
      return {owner: row('hello@staticlabs.ro'), support: row('support@staticlabs.ro'), ana: row('ana@staticlabs.ro')};
    })()`);
    check(
      'Admin → Mailboxes list shows the uploaded mailbox image (owner + support) and initials fallback (ana)',
      listAvatars.owner.hasImg && listAvatars.owner.loaded && listAvatars.owner.src.includes('/api/mail/sender-avatar?email=hello%40staticlabs.ro') && listAvatars.owner.src.includes('internal=1') &&
        listAvatars.support.hasImg && listAvatars.support.loaded &&
        !listAvatars.ana.loaded && listAvatars.ana.initials.length > 0,
      JSON.stringify(listAvatars),
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin.png'));

    await navigate(
      `${base}/admin?mailbox=${encodeURIComponent(supportId)}`,
      `document.readyState === 'complete' && document.querySelector('[data-mailbox-detail] h1')?.textContent.trim() === ${JSON.stringify(SUPPORT_EMAIL)} && (() => { const i = document.querySelector('.ax-head-avatar img.ac-av-img'); return !!i && i.complete && i.naturalWidth > 0; })()`,
      'mailbox detail with image',
    );
    const detailAvatar = await cdp.evaluate(`(() => { const el = document.querySelector('.ax-head-avatar'); const img = el?.querySelector('img.ac-av-img'); return {loaded: !!img && img.complete && img.naturalWidth > 0, src: img?.getAttribute('src') ?? '', initials: el?.querySelector('.ac-av-initials')?.textContent?.trim() ?? ''}; })()`);
    check('Mailbox detail header shows the mailbox image', detailAvatar.loaded && detailAvatar.src.includes('support%40staticlabs.ro'), JSON.stringify(detailAvatar));
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'admin-mailbox-detail.png'));

    await navigate(
      `${base}/admin/accounts`,
      `document.readyState === 'complete' && document.querySelectorAll('[data-account-row]').length === 4 && [...document.querySelectorAll('[data-account-row] img.ac-av-img')].some(img => img.complete && img.naturalWidth > 0)`,
      'Accounts with images',
    );
    const accountAvatars = await cdp.evaluate(`(() => {
      const row = email => {
        const el = document.querySelector('[data-account-row="' + email + '"] .ac-av');
        const img = el?.querySelector('img.ac-av-img');
        return {initials: el?.querySelector('.ac-av-initials')?.textContent?.trim() ?? '', loaded: !!img && img.complete && img.naturalWidth > 0};
      };
      return {owner: row('hello@staticlabs.ro'), support: row('support@staticlabs.ro'), ana: row('ana@staticlabs.ro')};
    })()`);
    check(
      'Admin → Accounts shows account images (owner + support) and initials fallback (ana)',
      accountAvatars.owner.loaded && accountAvatars.support.loaded && !accountAvatars.ana.loaded && accountAvatars.ana.initials.length > 0,
      JSON.stringify(accountAvatars),
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'accounts.png'));

    await navigate(
      `${base}/admin`,
      `document.readyState === 'complete' && document.querySelectorAll('[data-mailbox-row]').length === 4`,
      'admin list for topbar images',
    );
    await cdp.waitForJs(
      'topbar switcher trigger shows the acting mailbox image',
      `(() => { const i = document.querySelector('.mb-switch img.ac-av-img'); return !!i && i.complete && i.naturalWidth > 0; })()`,
      8000,
    );
    const triggerAvatar = await cdp.evaluate(`(() => { const img = document.querySelector('.mb-switch img.ac-av-img'); return {loaded: !!img && img.complete && img.naturalWidth > 0, src: img?.getAttribute('src') ?? ''}; })()`);
    check('topbar mailbox switcher trigger shows the current mailbox image', triggerAvatar.loaded && triggerAvatar.src.includes('hello%40staticlabs.ro'), JSON.stringify(triggerAvatar));

    await openSwitcher(cdp);
    await cdp.waitForJs(
      'switcher popover rows show mailbox images',
      `[...document.querySelectorAll('[role="listbox"] .ac-av img.ac-av-img')].filter(i => i.complete && i.naturalWidth > 0).length >= 2`,
      8000,
    );
    const switcherAvatars = await cdp.evaluate(`(() => {
      const out = {};
      for (const btn of document.querySelectorAll('[role="listbox"] button[role="option"]')) {
        const email = btn.querySelector('[data-account-avatar]')?.getAttribute('data-account-avatar') ?? '';
        const el = btn.querySelector('.ac-av');
        const img = el?.querySelector('img.ac-av-img');
        out[email] = {initials: el?.querySelector('.ac-av-initials')?.textContent?.trim() ?? '', loaded: !!img && img.complete && img.naturalWidth > 0, src: img?.getAttribute('src') ?? ''};
      }
      return out;
    })()`);
    const switcherRow = email => Object.entries(switcherAvatars).find(([key]) => key.includes(email))?.[1];
    check(
      'topbar switcher popover shows each mailbox image (owner + support) with initials fallback (ana)',
      switcherRow('hello@staticlabs.ro')?.loaded === true &&
        switcherRow('support@staticlabs.ro')?.loaded === true &&
        switcherRow('ana@staticlabs.ro')?.loaded === false &&
        (switcherRow('ana@staticlabs.ro')?.initials?.length ?? 0) > 0,
      JSON.stringify(switcherAvatars),
    );
    await pressEscape(cdp);
    await cdp.waitForJs('switcher closed after image check', `!document.querySelector('[role="listbox"]')`, 8000);

    await click(cdp, 'button[aria-label^="Cont:"]');
    await cdp.waitForJs(
      'account menu header shows the current mailbox image',
      `(() => { const img = document.querySelector('button[aria-label^="Cont:"] + div img.ac-av-img'); return !!img && img.complete && img.naturalWidth > 0; })()`,
      8000,
    );
    const menuAvatar = await cdp.evaluate(`(() => { const img = document.querySelector('button[aria-label^="Cont:"] + div img.ac-av-img'); return {loaded: !!img && img.complete && img.naturalWidth > 0, src: img?.getAttribute('src') ?? ''}; })()`);
    check('account menu popover header shows the current mailbox image', menuAvatar.loaded, JSON.stringify(menuAvatar));
    await pressEscape(cdp);
    await sleep(300);

    // =======================================================================
    console.log('\n[13] Open the self reset link: form must render even while signed in, then redeem');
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
    console.log('\n[14] Fallback instance: quicklinks fallback, domain detail Apply/Verify/Delete, no-provider reset copy');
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
    const fbApi = await apiFor(fallbackBase, fbCookie);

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
      'without Cloudflare env the Admin quicklinks fall back to https://dash.cloudflare.com/ (Resend links stay exact)',
      fallbackLinks.cloudflare?.href === CLOUDFLARE_FALLBACK_URL &&
        fallbackLinks.cloudflare?.exact === 'false' &&
        fallbackLinks.workers?.href === CLOUDFLARE_FALLBACK_URL &&
        fallbackLinks.workers?.exact === 'false' &&
        fallbackLinks['resend-domains']?.href === RESEND_DOMAINS_URL &&
        fallbackLinks['resend-keys']?.href === RESEND_KEYS_URL,
      JSON.stringify(fallbackLinks),
    );

    // Fallback Domains: empty state → Add domain → separate detail → Apply (manual) → Check DNS (graceful) → Delete (confirm, cancel then confirm).
    await navigate(
      `${fallbackBase}/admin/domains`,
      `document.readyState === 'complete' && location.pathname === '/admin/domains' && document.querySelector('.admin h1')?.textContent.trim() === 'Domains' && !!document.querySelector('[data-empty="domains"]')`,
      'fallback Domains empty state',
    );
    const fallbackDomainsList = await cdp.evaluate(`(() => ({
      cfHref: document.querySelector('.quicklinks [data-qlink="cloudflare"]')?.getAttribute('href') ?? '',
      emptyText: document.querySelector('[data-empty="domains"]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      addButton: !!document.querySelector('[data-action="add-domain-empty"]'),
    }))()`);
    check(
      'Domains list keeps the same quicklinks fallback and a helpful empty state with Add domain',
      fallbackDomainsList.cfHref === CLOUDFLARE_FALLBACK_URL &&
        fallbackDomainsList.emptyText.includes('No domains yet') &&
        fallbackDomainsList.addButton === true,
      JSON.stringify(fallbackDomainsList),
    );
    await click(cdp, '[data-action="add-domain-empty"]');
    await waitForModal(cdp, 'add-domain');
    await setField(cdp, '#domain-hostname', 'fallback.test');
    await click(cdp, '[data-modal="add-domain"] [data-action="submit-add-domain"]');
    await waitModalGone(cdp, 'add-domain', 15000);
    await cdp.waitForJs(
      'fallback domain detail with records',
      `new URLSearchParams(location.search).get('domain') && document.querySelector('[data-domain-detail] h1')?.textContent.trim() === 'fallback.test' && document.querySelectorAll('.ax-record-row').length === 4`,
      15000,
    );
    const fallbackDomainId = await cdp.evaluate(`new URLSearchParams(location.search).get('domain')`);

    await click(cdp, '[data-action="apply-domain"]');
    await cdp.waitForJs(
      'manual Apply result in the domain detail',
      `!!document.querySelector('[data-result="apply"]') && document.querySelector('[data-result="apply"]')?.innerText.includes('Cloudflare is not configured')`,
      20000,
    );
    const fallbackApply = await cdp.evaluate(`(() => ({
      result: document.querySelector('[data-result="apply"]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      notice: document.querySelector('[data-notice]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      modeBadge: [...document.querySelectorAll('.ax-card-tools .badge')].map(b => b.textContent.trim()),
    }))()`);
    check(
      'domain detail Apply without Cloudflare shows the manual instructions/result and a manual mode badge',
      fallbackApply.result.includes('Cloudflare is not configured') &&
        fallbackApply.result.includes('Add the records at your DNS host') &&
        fallbackApply.notice.includes('Cloudflare is not configured') &&
        fallbackApply.modeBadge.includes('manual'),
      JSON.stringify(fallbackApply).slice(0, 700),
    );

    await click(cdp, '[data-action="verify-domain"]');
    await cdp.waitForJs(
      'Check DNS result in the domain detail',
      `!!document.querySelector('[data-result="verify"]') && document.querySelector('[data-result="verify"]')?.innerText.includes('fallback.test')`,
      25000,
    );
    const fallbackVerify = await cdp.evaluate(`(() => ({
      result: document.querySelector('[data-result="verify"]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      notice: document.querySelector('[data-notice]')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      badge: document.querySelector('[data-domain-detail] .ax-head-title .badge')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
    }))()`);
    check(
      'domain detail Check DNS reports the MX check result (expected host resolved or a clear failure) and keeps the pending badge until MX matches',
      fallbackVerify.result.includes('mail.fallback.test') &&
        /MX for fallback\.test|no MX records|Could not confirm/.test(fallbackVerify.result) &&
        fallbackVerify.notice.includes('fallback.test') &&
        fallbackVerify.badge === 'pending',
      JSON.stringify(fallbackVerify).slice(0, 700),
    );

    // Delete: Cancel first (keeps the domain), then confirm.
    await click(cdp, '[data-action="delete-domain"]');
    await waitForModal(cdp, 'delete-domain');
    const deleteDomainInfo = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="delete-domain"]');
      return {
        title: modal?.querySelector('.modal-head h2')?.textContent.trim() ?? '',
        subtitle: modal?.querySelector('.modal-sub')?.textContent.trim() ?? '',
        text: modal?.innerText ?? '',
        buttons: [...(modal?.querySelectorAll('button') ?? [])].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
      };
    })()`);
    check(
      'Delete domain opens a centered confirmation that explains DNS is untouched and mailboxes are kept, with Delete + Cancel',
      deleteDomainInfo.title === 'Delete domain?' &&
        deleteDomainInfo.subtitle === 'fallback.test' &&
        deleteDomainInfo.text.includes('DNS records at your provider are') &&
        deleteDomainInfo.text.includes('not changed') &&
        deleteDomainInfo.text.includes('Existing mailboxes and messages') &&
        deleteDomainInfo.buttons.includes('Delete domain') &&
        deleteDomainInfo.buttons.includes('Cancel'),
      JSON.stringify(deleteDomainInfo).slice(0, 700),
    );
    await click(cdp, '[data-modal="delete-domain"] [data-action="cancel-delete-domain"]');
    await waitModalGone(cdp, 'delete-domain');
    check('Cancel keeps the domain on its detail view', (await cdp.evaluate(`!!document.querySelector('[data-domain-detail]')`)) === true, 'detail disappeared');
    await click(cdp, '[data-action="delete-domain"]');
    await waitForModal(cdp, 'delete-domain');
    await click(cdp, '[data-modal="delete-domain"] [data-action="confirm-delete-domain"]');
    await cdp.waitForJs(
      'domain delete returns to the list with the empty state',
      `location.pathname === '/admin/domains' && location.search === '' && !!document.querySelector('[data-empty="domains"]') && (document.querySelector('[data-notice]')?.innerText.includes('DNS records were left untouched') ?? false)`,
      15000,
    );
    const fallbackAfterDelete = await fbApi('/api/domains');
    check(
      'confirming deletes the domain (list empty state + notice, API has no domains left)',
      fallbackAfterDelete.status === 200 && fallbackAfterDelete.body?.items?.length === 0,
      JSON.stringify(fallbackAfterDelete.body).slice(0, 300),
    );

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
    console.log(`screenshots -> ${SCREENSHOT_DIR}/{admin,admin-mailbox-detail,domains,domain-detail,accounts,admin-mobile,admin-sending,accounts-reset}.png`);
  }
  // The run is complete and cleanup has already stopped Chrome + the disposable
  // servers; exit explicitly so a lingering CDP socket cannot keep Node alive.
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
