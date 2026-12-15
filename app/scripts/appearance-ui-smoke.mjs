#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for per-account appearance: dark mode + extra
 * themes + optional background image.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real auth) on the
 * freshly built client (`pnpm build`, served from dist/client), creates two real
 * accounts (owner A + a member B with its own login), seeds real SMTP mail and
 * calendar events, and drives the actual React UI in headless Chrome:
 *
 *   login page is light with the dark brand mark (no session, no cache)
 *   Settings → Appearance: 5 theme cards, live preview, Save; dark persists on
 *     reload (and the cached theme is applied before the first app render)
 *   dark screens: mail (reader), calendar, admin (+ centered modal), settings —
 *     sampled surfaces are dark, text contrast stays readable, no white panels
 *   background upload: preview + live page compositing (fixed image layer,
 *     theme-tinted scrim, translucent topbar/sidebar/panels), opacity slider,
 *     Save, exact bytes served, ETag/no-store; worst-case white-image contrast
 *   account B: switching accounts in the topbar switches to B's light default,
 *     then Sand; B's own session sees Sand, A's session still sees Dark + bg
 *   switching back to A restores Dark + background; removing the background
 *     clears it (DOM + API 404) while the theme stays
 *   logout returns to the light login page and clears the appearance cache;
 *     reloading stays light; favicon and public brand asset are unchanged
 *
 * Screenshots written to docs/screens/:
 *   appearance.png   Settings → Appearance (light)
 *   dark-mail.png    Mail reader in dark
 *   dark-calendar.png Calendar in dark
 *   dark-admin.png   Admin in dark
 *   theme-sand.png   Mail in the Sand theme (account B)
 *   background.png   Mail in dark + the uploaded background + translucent panels
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/appearance-ui-smoke.mjs
 *
 * Env:
 *   CHROME_PATH       overrides the Chrome binary
 *   SCREENSHOT_DIR    overrides the screenshot directory (default ../docs/screens)
 *   BACKGROUND_FILE   use this PNG/JPEG/WebP as the uploaded background (default:
 *                     a generated 1200x750 sunset PNG, so the test is self-contained)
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
import {deflateSync} from 'node:zlib';
import path from 'node:path';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `appearance-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const MEMBER_LOCAL = 'ana';
const MEMBER_NAME = 'Ana Popescu';
const MEMBER_PASSWORD = 'member-pass-123';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');
const BACKGROUND_FILE = process.env.BACKGROUND_FILE ?? '';

const failures = [];
const screenshots = [];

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

// ---------------------------------------------------------------------------
// Fixtures: a generated sunset PNG (decodable in Chrome, ~80 KB) so the test
// needs no binary assets; BACKGROUND_FILE can swap in a real photo.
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

/** A 1200x750 sunset over two mountain ridges (RGB PNG, ~80 KB). */
function makeBackgroundPng(width = 1200, height = 750) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
  const horizon = Math.round(height * 0.62);
  const sunX = width * 0.72;
  const sunY = height * 0.47;
  const sunR = width * 0.085;
  const ridge = x => {
    const t = x / width;
    return (
      horizon +
      Math.sin(t * Math.PI * 2.1 + 0.6) * height * 0.055 +
      Math.sin(t * Math.PI * 5.3 + 1.4) * height * 0.022 +
      Math.cos(t * Math.PI * 9.1) * height * 0.01
    );
  };
  const ridge2 = x => {
    const t = x / width;
    return (
      height * 0.74 +
      Math.sin(t * Math.PI * 1.7 + 2.4) * height * 0.05 +
      Math.sin(t * Math.PI * 6.2 + 0.3) * height * 0.018
    );
  };
  for (let y = 0; y < height; y += 1) {
    const row = y * stride + 1;
    for (let x = 0; x < width; x += 1) {
      let r;
      let g;
      let b;
      const sk = Math.min(1, y / horizon);
      if (y < horizon) {
        if (sk < 0.55) {
          const k = sk / 0.55;
          r = 20 + (92 - 20) * k;
          g = 26 + (52 - 26) * k;
          b = 64 + (112 - 64) * k;
        } else {
          const k = (sk - 0.55) / 0.45;
          r = 92 + (244 - 92) * k;
          g = 52 + (146 - 52) * k;
          b = 112 + (92 - 112) * k;
        }
      } else {
        const d = Math.min(1, (y - horizon) / (height - horizon));
        r = 244 - (244 - 26) * d;
        g = 146 - (146 - 34) * d;
        b = 92 - (92 - 56) * d;
      }
      if (y < horizon * 0.7) {
        const n = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
        const star = n - Math.floor(n);
        if (star > 0.9985) {
          const s = 210 + 45 * star;
          r = Math.max(r, s);
          g = Math.max(g, s);
          b = Math.max(b, s);
        }
      }
      const dx = x - sunX;
      const dy = y - sunY;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < sunR * 3.2) {
        const glow = Math.pow(Math.max(0, 1 - dist / (sunR * 3.2)), 2.2) * 0.75;
        r = r + (255 - r) * glow;
        g = g + (190 - g) * glow;
        b = b + (130 - b) * glow;
      }
      if (dist < sunR) {
        r = r + (255 - r) * 0.9;
        g = g + (232 - g) * 0.9;
        b = b + (170 - b) * 0.9;
      }
      if (y >= ridge(x)) {
        const depth = Math.min(1, (y - ridge(x)) / (height * 0.2));
        const m = 30 - 10 * depth;
        r = m + 12;
        g = m + 8;
        b = m + 24;
      }
      if (y >= ridge2(x)) {
        r = 16;
        g = 15;
        b = 26;
      }
      raw[row + x * 3] = clamp(r);
      raw[row + x * 3 + 1] = clamp(g);
      raw[row + x * 3 + 2] = clamp(b);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Wall-clock in Europe/Bucharest -> UTC instant (the app's APP_TIMEZONE). */
function bucharestInstant(year, monthIndex, day, hour, minute = 0) {
  const guess = Date.UTC(year, monthIndex, day, hour, minute);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Bucharest',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(new Date(guess))
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return new Date(guess - (asUtc - guess));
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
        if (
          message.method === 'Runtime.exceptionThrown' ||
          message.method === 'Runtime.consoleAPICalled'
        ) {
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
    return withTimeout(call, 30000, `CDP ${method}`).catch(error => {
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

  async waitForJs(label, expression, timeoutMs = 12000) {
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
    screenshots.push(file);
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

/** Moves a React controlled range input. */
async function setRange(cdp, selector, value) {
  const ok = await cdp.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(String(value))});
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  })()`);
  if (!ok) throw new Error(`range input not found: ${selector}`);
  await sleep(180);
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
  await sleep(180);
}

async function clickSelector(cdp, selector) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`element not found: ${selector}`);
  await sleep(180);
}

/** Picks a file through the real <input type=file> change handler. */
async function chooseFile(cdp, selector, {filename, mimeType, base64}) {
  const ok = await cdp.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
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
  if (!ok) throw new Error(`file input not found: ${selector}`);
}

/** Client-side route change (same as router.ts navigate / sidebar clicks). */
async function go(cdp, pathname) {
  await cdp.evaluate(`(() => {
    const url = new URL(${JSON.stringify(pathname)}, window.location.origin);
    if (window.location.pathname !== url.pathname || window.location.search !== url.search) {
      window.history.pushState({}, '', url.pathname + url.search);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  })()`);
  await sleep(250);
}

/** Opens the topbar mailbox switcher and selects the account with this email. */
async function switchAccount(cdp, email) {
  await cdp.evaluate(`document.querySelector('.mb-switch')?.click()`);
  await cdp.waitForJs('mailbox switcher open', `!!document.querySelector('[role="listbox"]')`, 8000);
  const clicked = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[role="listbox"] [role="option"]')];
    const target = rows.find(row => (row.textContent ?? '').includes(${JSON.stringify(email)}));
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`account option not found: ${email}`);
  await cdp.waitForJs(
    `acting account ${email}`,
    `document.querySelector('.mb-switch b')?.textContent?.trim() === ${JSON.stringify(email)}`,
    12000,
  );
  await sleep(350);
}

// ---------------------------------------------------------------------------
// Page-side theme/contrast audit. Composites every ancestor background over the
// page base; in background-image mode the base is the *worst case* of a pure
// white image dimmed only by the theme scrim, so the ratios prove readability
// for any uploaded image. Text colour is composited too (alpha support).
// ---------------------------------------------------------------------------
const AUDIT_SETUP = `(() => {
  const parse = (value) => {
    const m = /rgba?\\(([^)]+)\\)/.exec(value || '');
    if (!m) return [0, 0, 0, 0];
    const parts = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts[3] === undefined ? 1 : parts[3]];
  };
  const blend = (top, bottom) => {
    const a = top[3];
    return [
      top[0] * a + bottom[0] * (1 - a),
      top[1] * a + bottom[1] * (1 - a),
      top[2] * a + bottom[2] * (1 - a),
      1,
    ];
  };
  const channel = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const lum = (c) => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
  const contrast = (a, b) => {
    const la = lum(a);
    const lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  // Tokens + background vars live on .app (the login page has no .app).
  const app = document.querySelector('.app');
  const appStyle = app ? getComputedStyle(app) : getComputedStyle(document.documentElement);
  const hasBg = app?.dataset.hasBg === 'true';
  const bgRgb = (appStyle.getPropertyValue('--bg-rgb') || '0,0,0').split(',').map(Number);
  const scrim = Number(appStyle.getPropertyValue('--app-bg-scrim') || '0');
  const base = hasBg
    ? blend([bgRgb[0] || 0, bgRgb[1] || 0, bgRgb[2] || 0, scrim], [255, 255, 255, 1])
    : parse(getComputedStyle(document.body).backgroundColor);
  const effective = (el) => {
    const chain = [];
    let node = el;
    while (node && node !== document.body) {
      chain.push(node);
      node = node.parentElement;
    }
    chain.reverse();
    let color = base;
    for (const item of chain) {
      const bg = parse(getComputedStyle(item).backgroundColor);
      if (bg[3] > 0) color = blend(bg, color);
    }
    return color;
  };
  window.__auditTheme = (selectors) => selectors.map((selector) => {
    const el = document.querySelector(selector);
    if (!el) return {selector, missing: true};
    const bg = effective(el);
    const own = parse(getComputedStyle(el).backgroundColor);
    const color = parse(getComputedStyle(el).color);
    const colorOnBg = blend(color, bg);
    return {
      selector,
      text: (el.textContent || '').trim().slice(0, 48),
      colorCss: getComputedStyle(el).color,
      ownBg: getComputedStyle(el).backgroundColor,
      ownAlpha: Number(own[3].toFixed(3)),
      effBg: 'rgb(' + bg.slice(0, 3).map((v) => Math.round(v)).join(', ') + ')',
      effLum: Number(lum(bg).toFixed(3)),
      contrast: Number(contrast(colorOnBg, bg).toFixed(2)),
    };
  });
})()`;

async function audit(cdp, selectors) {
  await cdp.evaluate(AUDIT_SETUP);
  return cdp.evaluate(`window.__auditTheme(${JSON.stringify(selectors)})`);
}

/**
 * Asserts every selector reaches its minimum contrast, and (for dark themes)
 * that no sampled panel resolves to a light surface. `min` is per selector:
 * primary text targets ≥ 7, secondary ≥ 4.5, muted captions ≥ 4.
 */
async function checkReadable(cdp, label, expectations, {dark = false} = {}) {
  const selectors = expectations.map(entry => entry.selector);
  const rows = await audit(cdp, selectors);
  const map = Object.fromEntries(rows.map(row => [row.selector, row]));
  const missing = rows.filter(row => row.missing).map(row => row.selector);
  check(`${label}: all sampled elements exist`, missing.length === 0, missing.join(', '));
  for (const entry of expectations) {
    const row = map[entry.selector];
    const ok = row && !row.missing && row.contrast >= entry.min;
    check(
      `${label}: ${entry.selector} readable (contrast ≥ ${entry.min})`,
      ok,
      row ? `contrast=${row.contrast} color=${row.colorCss} effBg=${row.effBg} text=${JSON.stringify(row.text)}` : 'missing',
    );
  }
  if (dark) {
    const bright = rows.filter(row => !row.missing && row.ownAlpha > 0.5 && row.effLum > 0.35);
    check(
      `${label}: no light/white surfaces among the sampled panels`,
      bright.length === 0,
      JSON.stringify(bright.map(row => ({selector: row.selector, ownBg: row.ownBg, effLum: row.effLum}))),
    );
  }
  return rows;
}

function parseAlpha(cssColor) {
  const match = /rgba?\(([^)]+)\)/.exec(cssColor ?? '');
  if (!match) return 0;
  const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return parts.length >= 4 ? parts[3] : 1;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------
async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  const backgroundBytes =
    BACKGROUND_FILE.length > 0 ? readFileSync(BACKGROUND_FILE) : makeBackgroundPng();
  requireCondition(backgroundBytes.length > 0, 'background fixture is empty');
  requireCondition(
    backgroundBytes.length <= 2 * 1024 * 1024,
    `background fixture is larger than 2 MiB (${backgroundBytes.length} bytes)`,
  );
  const backgroundFilename =
    BACKGROUND_FILE.length > 0 ? path.basename(BACKGROUND_FILE) : 'dino-sunset.png';
  const backgroundMime = backgroundFilename.toLowerCase().endsWith('.jpg') ||
    backgroundFilename.toLowerCase().endsWith('.jpeg')
      ? 'image/jpeg'
      : backgroundFilename.toLowerCase().endsWith('.webp')
        ? 'image/webp'
        : 'image/png';
  const backgroundBase64 = backgroundBytes.toString('base64');

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);
  console.log(`background fixture: ${BACKGROUND_FILE || '(generated 1200x750 sunset PNG)'} (${backgroundBytes.length} bytes, ${backgroundMime})`);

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

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-appearance-ui-'));
  let chrome = null;
  let cdp = null;
  let db = null;

  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    // ---- API helpers (Node-side, for assertions outside the browser) --------
    const api = async (pathname, {method = 'GET', body, cookie, headers = {}} = {}) => {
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

    // ---- real setup + login (owner A) ---------------------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(setup.status === 200, `setup failed: HTTP ${setup.status} ${JSON.stringify(setup.body)}`);
    const ownerLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(ownerLogin.status === 200, `owner login failed: HTTP ${ownerLogin.status}`);
    const ownerSession = cookieFromResponse(ownerLogin, SESSION_COOKIE);
    requireCondition(ownerSession.length > 0, 'owner login returned no session cookie');
    const ownerCookie = `${SESSION_COOKIE}=${ownerSession}`;
    const ownerMe = await api('/api/me', {cookie: ownerCookie});
    const ownerId = ownerMe.body?.id;
    requireCondition(typeof ownerId === 'string', 'owner /api/me has no id');

    // ---- account B: real mailbox + real member login -------------------------
    const createB = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: MEMBER_LOCAL, name: MEMBER_NAME, roleType: 'personal'},
    });
    requireCondition(createB.status === 201, `create member mailbox failed: HTTP ${createB.status} ${JSON.stringify(createB.body)}`);
    const memberId = createB.body?.item?.id;
    const memberEmail = createB.body?.item?.address;
    requireCondition(typeof memberId === 'string' && typeof memberEmail === 'string', 'created mailbox has no id/address');
    const tempPass = 'member-temp-123';
    const setPass = await api(`/api/admin/accounts/${memberId}/password`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: tempPass},
    });
    requireCondition(setPass.status === 200, `admin set-password failed: HTTP ${setPass.status}`);
    const memberLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: memberEmail, password: tempPass},
    });
    requireCondition(memberLogin.status === 200, `member login failed: HTTP ${memberLogin.status}`);
    let memberSession = cookieFromResponse(memberLogin, SESSION_COOKIE);
    const changePass = await api('/api/admin/accounts/self/password', {
      method: 'POST',
      cookie: `${SESSION_COOKIE}=${memberSession}`,
      body: {oldPassword: tempPass, newPassword: MEMBER_PASSWORD},
    });
    requireCondition(changePass.status === 200, `member change-password failed: HTTP ${changePass.status}`);
    const renewed = cookieFromResponse(changePass, SESSION_COOKIE);
    if (renewed) memberSession = renewed;
    const memberCookie = `${SESSION_COOKIE}=${memberSession}`;
    const memberMe = await api('/api/me', {cookie: memberCookie});
    requireCondition(memberMe.status === 200 && memberMe.body?.id === memberId, 'member session not usable');
    console.log(`accounts: owner ${OWNER_EMAIL} (${ownerId}) · member ${memberEmail} (${memberId})`);

    // Mail now defaults to the single-column Gmail layout (reader opens
    // full-width with Back). This smoke's mail checks target the split desktop
    // layout (list + reading pane, reader auto-opened for the dark/background
    // reader audits), so pin both accounts to split before Chrome loads /mail.
    // The Gmail layout + Settings → Mail preference are covered by
    // mail-select-mobile-smoke.mjs.
    for (const [label, cookie] of [
      ['owner', ownerCookie],
      ['member', memberCookie],
    ]) {
      const pref = await api('/api/settings/mail', {method: 'PUT', cookie, body: {layout: 'split'}});
      requireCondition(
        pref.status === 200 && pref.body?.layout === 'split',
        `split layout preference for ${label}: ${JSON.stringify(pref.body)}`,
      );
    }

    // ---- seed real SMTP mail (inbox content for screenshots + dark checks) ---
    {
      const transport = nodemailer.createTransport({
        host: '127.0.0.1',
        port: smtpPort,
        secure: false,
        ignoreTLS: true,
        tls: {rejectUnauthorized: false},
        name: 'localhost',
      });
      const send = (to, from, subject, text) =>
        transport.sendMail({
          from,
          to,
          subject,
          text,
          envelope: {from, to},
        });
      await send(
        OWNER_EMAIL,
        'Ana Popescu <ana@acme.studio>',
        'Re: Design review — Monday 10:00',
        'Salut,\n\nAm pregătit noile machete pentru review-ul de luni. Le găsești în Figma.\n\nAna',
      );
      await send(
        OWNER_EMAIL,
        'GitHub <notifications@github.com>',
        '[DinoMail] PR #42 merged',
        'feat: folder-scoped sharing ACL was merged into main.',
      );
      await send(
        OWNER_EMAIL,
        'Stripe <billing@stripe.com>',
        'Your receipt from DinoMail',
        'Receipt: $12.00 — DinoMail Starter. Thanks for your business.',
      );
      await send(
        OWNER_EMAIL,
        'DinoMail Calendar <calendar@mail.staticlabs.ro>',
        'Booking confirmed: Intro call with Ana',
        'A new booking was confirmed for Thursday at 14:00 (Europe/Bucharest).',
      );
      await send(
        memberEmail,
        'Adrian Tuci <adrian@mail.staticlabs.ro>',
        'Welcome to DinoMail',
        'Bun venit! Acesta este mailbox-ul tău cu temă proprie. Schimbă tema din Settings → Appearance.',
      );
      await send(
        memberEmail,
        'Ana Popescu <ana@acme.studio>',
        'Design review notes',
        'Notițele de la review-ul de luni sunt în atașamentul din Figma.',
      );
      await send(
        memberEmail,
        'GitHub <notifications@github.com>',
        '[DinoMail] PR #42 merged',
        'feat: folder-scoped sharing ACL was merged into main.',
      );
    }

    // ---- seed calendar events in the current month --------------------------
    {
      const now = new Date();
      const year = now.getFullYear();
      const month = now.getMonth(); // 0-based, current month
      const events = [
        {day: 5, hour: 10, length: 1, title: 'Design review', location: 'Figma'},
        {day: 12, hour: 14, length: 1, title: 'Intro call with Ana', location: 'Google Meet'},
        {day: 18, hour: 11, length: 1, title: 'Sprint planning', location: 'Office'},
        {day: 24, hour: 16, length: 1, title: 'Invoice follow-up', location: ''},
      ];
      for (const event of events) {
        const startsAt = bucharestInstant(year, month, event.day, event.hour, 0).toISOString();
        const endsAt = bucharestInstant(year, month, event.day, event.hour + event.length, 0).toISOString();
        const created = await api('/api/calendar/events', {
          method: 'POST',
          cookie: ownerCookie,
          body: {
            title: event.title,
            startsAt,
            endsAt,
            timezone: 'Europe/Bucharest',
            ...(event.location ? {location: event.location} : {}),
          },
        });
        requireCondition(created.status === 201 || created.status === 200, `seed calendar event failed: HTTP ${created.status} ${JSON.stringify(created.body)}`);
      }
    }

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

    // Page helpers used by the waits/assertions below, plus first-paint
    // recording: proves the cached appearance is on `.app` before the first app
    // screen renders (no light/plain flash on reload).
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const cacheAtStart = (() => {
          try { return localStorage.getItem('dino-mail:appearance:v1'); } catch { return 'error'; }
        })();
        window.__themeState = () => {
          const app = document.querySelector('.app');
          const root = document.documentElement;
          const style = app ? getComputedStyle(app) : getComputedStyle(root);
          return {
            hasApp: !!app,
            theme: app ? app.dataset.theme ?? null : null,
            hasBg: app ? app.dataset.hasBg ?? null : null,
            surface: style.getPropertyValue('--surface').trim().toUpperCase(),
            bg: style.getPropertyValue('--bg').trim().toUpperCase(),
            brandMark: style.getPropertyValue('--brand-mark').trim().toUpperCase(),
            bgImage: style.getPropertyValue('--app-bg-image').trim(),
            scrim: style.getPropertyValue('--app-bg-scrim').trim(),
            appBg: app ? getComputedStyle(app).backgroundColor : null,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            rootTheme: root.dataset.theme ?? null,
          };
        };
        window.__firstPaint = {seen: false, kind: null, theme: null, hasBg: null, cacheAtStart};
        window.__firstWorkspace = {seen: false, theme: null, hasBg: null};
        const record = () => {
          const app = document.querySelector('.app');
          const login = document.querySelector('form');
          if (!app && !login) return;
          if (!window.__firstPaint.seen) {
            window.__firstPaint.seen = true;
            window.__firstPaint.kind = app ? 'app' : 'login';
            window.__firstPaint.theme = app ? app.dataset.theme ?? null : null;
            window.__firstPaint.hasBg = app ? app.dataset.hasBg ?? null : null;
          }
          const workspace = document.querySelector('.app header.topbar, .app .admin, .app .booking, .app main.reader, .app .calwrap');
          if (workspace && !window.__firstWorkspace.seen) {
            window.__firstWorkspace.seen = true;
            window.__firstWorkspace.theme = app ? app.dataset.theme ?? null : null;
            window.__firstWorkspace.hasBg = app ? app.dataset.hasBg ?? null : null;
          }
        };
        new MutationObserver(record).observe(document, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-theme', 'data-has-bg'],
        });
        document.addEventListener('DOMContentLoaded', record);
      })();`,
    });

    // =========================================================================
    // 1. Login page is light / unaffected (fresh browser, no session, no cache)
    // =========================================================================
    await cdp.send('Page.navigate', {url: `${appUrl}/mail`});
    await cdp.waitForJs(
      'login screen',
      `document.readyState === 'complete' && !!document.querySelector('form input[type="email"]') && !!document.querySelector('form .brand svg')`,
      20000,
    );
    {
      const login = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        const svg = document.querySelector('form .brand svg');
        const path = svg?.querySelector('path');
        const brandBox = svg?.getBoundingClientRect();
        const loginRoot = document.querySelector('form')?.parentElement ?? null;
        return {
          rootTheme: state.rootTheme,
          hasBg: state.hasBg,
          bgImage: state.bgImage,
          surface: state.surface,
          bg: state.bg,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          loginBg: loginRoot ? getComputedStyle(loginRoot).backgroundColor : null,
          brandFill: path ? getComputedStyle(path).fill : null,
          brandColor: svg ? getComputedStyle(svg).color : null,
          brandSize: brandBox ? [Math.round(brandBox.width), Math.round(brandBox.height)] : null,
          hasApp: !!document.querySelector('.app'),
          hasLogin: !!document.querySelector('form input[type="email"]'),
          cache: localStorage.getItem('dino-mail:appearance:v1'),
          firstPaint: window.__firstPaint ?? null,
        };
      })()`);
      check(
        'login page (fresh browser) renders light, with no background image and no app shell',
        login.hasApp === false &&
          login.hasBg === null &&
          login.bgImage === 'none' &&
          login.surface === '#FFFFFF' &&
          login.bg === '#F2F2F3' &&
          login.bodyBg === 'rgb(242, 242, 243)' &&
          login.loginBg === 'rgb(255, 255, 255)' &&
          login.hasLogin === true,
        JSON.stringify(login),
      );
      check(
        'login page shows the dark brand mark (fill #161414) at 26×26',
        login.brandFill === 'rgb(22, 20, 20)' &&
          login.brandSize?.[0] === 26 &&
          login.brandSize?.[1] === 26,
        JSON.stringify({fill: login.brandFill, size: login.brandSize}),
      );
    }

    // ---- attach the owner session cookie and open Settings -------------------
    const cookieResult = await cdp.send('Network.setCookie', {
      name: SESSION_COOKIE,
      value: ownerSession,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');
    // Settings is split into views now: Appearance is its own deep-linked view.
    await cdp.send('Page.navigate', {url: `${appUrl}/settings?view=appearance`});
    await cdp.waitForJs(
      'settings + appearance section',
      `document.readyState === 'complete' && !!document.querySelector('#appearance') && document.querySelectorAll('#appearance [data-theme-id]').length >= 4 && !!document.querySelector('.settings-screen')`,
      25000,
    );
    await cdp.waitForJs(
      'appearance loaded (light for owner)',
      `window.__themeState().theme === 'light' && document.querySelector('#mm-theme-light')?.getAttribute('aria-checked') === 'true'`,
      12000,
    );

    // =========================================================================
    // 2. Appearance section: themes catalogue, background controls, light state
    // =========================================================================
    {
      const info = await cdp.evaluate(`(() => {
        const section = document.querySelector('#appearance');
        const cards = [...section.querySelectorAll('[data-theme-id]')];
        const state = window.__themeState();
        const preview = section.querySelector('[data-bg-preview]');
        return {
          theme: state.theme,
          surface: state.surface,
          bg: state.bg,
          cards: cards.map(card => ({
            id: card.dataset.themeId,
            name: card.querySelector('.theme-card-name')?.textContent.trim() ?? '',
            desc: card.querySelector('.theme-card-desc')?.textContent.trim() ?? '',
            checked: card.getAttribute('aria-checked'),
            role: card.getAttribute('role'),
            on: card.classList.contains('on'),
            hasSwatch: !!card.querySelector('.theme-swatch'),
            checkVisible: card.querySelector('.theme-card-check') ? getComputedStyle(card.querySelector('.theme-card-check')).display !== 'none' : false,
          })),
          previewHasImg: !!preview?.querySelector('img'),
          previewText: preview?.textContent.trim() ?? '',
          opacityValue: document.querySelector('#mm-appearance-opacity')?.value ?? null,
          opacityOut: section.querySelector('.range-val')?.textContent.trim() ?? null,
          hasUpload: !!document.querySelector('#mm-appearance-bg-upload'),
          hasRemove: !!document.querySelector('#mm-appearance-bg-remove'),
          hasSave: !!document.querySelector('#mm-appearance-save'),
          text: section.textContent,
          radiogroup: section.querySelector('[role="radiogroup"]')?.getAttribute('aria-label') ?? null,
        };
      })()`);
      const ids = info.cards.map(card => card.id);
      check(
        'Appearance section lists 5 theme cards (light, dark, sand, ocean, midnight) as a labelled radiogroup',
        info.radiogroup === 'Theme' &&
          ids.length === 5 &&
          ['light', 'dark', 'sand', 'ocean', 'midnight'].every(id => ids.includes(id)),
        JSON.stringify(ids),
      );
      check(
        'every theme card has a name, description, swatch and radio semantics; only light is selected',
        info.cards.every(card => card.role === 'radio' && card.name.length > 0 && card.desc.length > 0 && card.hasSwatch) &&
          info.cards.filter(card => card.checked === 'true').map(card => card.id).join(',') === 'light' &&
          info.cards.find(card => card.id === 'light')?.on === true &&
          info.cards.find(card => card.id === 'dark')?.checkVisible === false &&
          info.cards.find(card => card.id === 'dark')?.name.startsWith('Dark') === true,
        JSON.stringify(info.cards),
      );
      check(
        'Appearance notes that the theme is saved per mailbox and follows account switching',
        /Saved per mailbox/i.test(info.text) &&
          /Switching accounts in the topbar switches the theme and background/i.test(info.text),
        info.text.slice(0, 240),
      );
      check(
        'background controls start empty: no preview image, default 35% opacity, upload + save present, no Remove',
        info.previewHasImg === false &&
          /No background image/i.test(info.previewText) &&
          info.opacityValue === '35' &&
          info.opacityOut === '35%' &&
          info.hasUpload === true &&
          info.hasRemove === false &&
          info.hasSave === true,
        JSON.stringify({preview: info.previewText, opacity: info.opacityValue, out: info.opacityOut, remove: info.hasRemove}),
      );
      check('light theme is active with the original tokens', info.theme === 'light' && info.surface === '#FFFFFF' && info.bg === '#F2F2F3', JSON.stringify({theme: info.theme, surface: info.surface, bg: info.bg}));
    }

    // Screenshot: Settings → Appearance (light). The appearance view is now a
    // focused page (shorter than the old long scroll), so at the top of the
    // settings pane the section already sits under the pinned view tabs.
    await cdp.evaluate(`(() => { const pane = document.querySelector('.admin'); if (pane) pane.scrollTop = 0; return true; })()`);
    await cdp.waitForJs(
      'appearance section at top of the settings pane',
      `(() => {
        const section = document.querySelector('#appearance')?.getBoundingClientRect();
        const save = document.querySelector('#mm-appearance-save')?.getBoundingClientRect();
        return !!section && !!save && section.top >= 52 && section.top < 240 && save.bottom <= window.innerHeight - 4;
      })()`,
      8000,
    );
    await sleep(250);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'appearance.png'));

    // Keyboard: arrow keys move the radio selection and focus (native radiogroup).
    await cdp.evaluate(`document.querySelector('#mm-theme-light')?.focus()`);
    await cdp.evaluate(`(() => {
      const el = document.querySelector('#mm-theme-light');
      el?.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}));
      return true;
    })()`);
    await cdp.waitForJs(
      'ArrowRight selects Dark and moves focus to it',
      `document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true' && document.activeElement?.id === 'mm-theme-dark' && window.__themeState().theme === 'dark'`,
      8000,
    );
    check('keyboard: ArrowRight moves the theme radio selection (and focus) from Light to Dark', true);
    await clickSelector(cdp, '#mm-theme-light');
    await cdp.waitForJs(
      'reset preview back to light',
      `window.__themeState().theme === 'light' && document.querySelector('#mm-theme-light')?.getAttribute('aria-checked') === 'true'`,
      8000,
    );

    // =========================================================================
    // 3. Pick Dark: live preview immediately, nothing saved until Save
    // =========================================================================
    await clickSelector(cdp, '#mm-theme-dark');
    await cdp.waitForJs('dark preview applied', `window.__themeState().theme === 'dark'`, 8000);
    {
      const preview = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        const brandPath = document.querySelector('.topbar .brand svg path');
        return {
          theme: state.theme,
          surface: state.surface,
          bg: state.bg,
          brandMark: state.brandMark,
          brandFill: brandPath ? getComputedStyle(brandPath).fill : null,
          topbarBg: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
          darkChecked: document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked'),
          lightChecked: document.querySelector('#mm-theme-light')?.getAttribute('aria-checked'),
          notice: document.querySelector('[data-appearance-notice]')?.textContent ?? null,
        };
      })()`);
      check(
        'clicking Dark previews immediately: data-theme=dark, dark tokens, dark topbar, light brand mark',
        preview.theme === 'dark' &&
          preview.surface === '#181A1D' &&
          preview.bg === '#101113' &&
          preview.brandMark === '#F2F3F5' &&
          preview.brandFill === 'rgb(242, 243, 245)' &&
          preview.topbarBg === 'rgb(24, 26, 29)',
        JSON.stringify(preview),
      );
      check(
        'Dark card becomes the selected radio; the preview is not persisted before Save',
        preview.darkChecked === 'true' && preview.lightChecked === 'false',
        JSON.stringify({dark: preview.darkChecked, light: preview.lightChecked}),
      );
      const beforeSave = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('before Save, the server still stores light (live preview only)', beforeSave.body?.theme === 'light' && beforeSave.body?.updatedAt === null, JSON.stringify(beforeSave.body));
    }

    // Save dark
    await clickSelector(cdp, '#mm-appearance-save');
    await cdp.waitForJs(
      'saved notice for dark',
      `document.querySelector('[data-appearance-notice]')?.textContent?.includes('Appearance saved: Dark') ?? false`,
      12000,
    );
    {
      const saved = await cdp.evaluate(`(() => {
        const notice = document.querySelector('[data-appearance-notice]');
        return {
          text: notice?.textContent ?? '',
          badge: notice?.querySelector('.badge')?.textContent.trim() ?? '',
          theme: window.__themeState().theme,
          cache: localStorage.getItem('dino-mail:appearance:v1'),
        };
      })()`);
      const cache = saved.cache ? JSON.parse(saved.cache) : null;
      check(
        'Save shows an inline ok notice and the page stays dark',
        saved.badge === 'ok' && /Appearance saved: Dark/.test(saved.text) && saved.theme === 'dark',
        JSON.stringify(saved),
      );
      check(
        'the saved visual is cached per acting account for pre-paint on reload',
        cache?.last === ownerId && cache?.accounts?.[ownerId]?.theme === 'dark',
        JSON.stringify(cache),
      );
      const savedApi = await api('/api/settings/appearance', {cookie: ownerCookie});
      check(
        'Save persists dark for account A (server theme dark, no background yet)',
        savedApi.status === 200 && savedApi.body?.theme === 'dark' && savedApi.body?.hasBackground === false && savedApi.body?.backgroundOpacity === 0.35,
        JSON.stringify(savedApi.body),
      );
    }

    // Reload: dark persists from cache before first render + server confirms
    await cdp.send('Page.reload');
    await cdp.waitForJs(
      'settings reloaded in dark',
      `document.readyState === 'complete' && window.__themeState().theme === 'dark' && !!document.querySelector('#appearance') && document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true'`,
      25000,
    );
    {
      const firstPaint = await cdp.evaluate(`window.__firstPaint ?? null`);
      const firstWorkspace = await cdp.evaluate(`window.__firstWorkspace ?? null`);
      check(
        'reload keeps dark: the cached theme is on `.app` when the first app screen renders (no light flash)',
        firstPaint?.seen === true &&
          firstPaint?.kind === 'app' &&
          firstPaint?.theme === 'dark' &&
          firstPaint?.hasBg === null &&
          firstWorkspace?.seen === true &&
          firstWorkspace?.theme === 'dark' &&
          firstWorkspace?.hasBg === null,
        JSON.stringify({firstPaint, firstWorkspace}),
      );
      const reloaded = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('reload reflects the persisted dark theme from the server', reloaded.body?.theme === 'dark', JSON.stringify(reloaded.body));
    }

    // =========================================================================
    // 4. Dark screens: mail (reader), calendar, admin (+ modal), settings
    // =========================================================================
    // ---- Mail -----------------------------------------------------------------
    await go(cdp, '/mail');
    await cdp.waitForJs('mail list in dark', `document.querySelectorAll('.mailcard').length >= 3 && !!document.querySelector('.list')`, 20000);
    await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.mailcard')].find(row => (row.querySelector('.subj')?.textContent ?? '').includes('Design review'));
      card?.click();
      return !!card;
    })()`);
    await cdp.waitForJs(
      'reader open on Design review',
      `!!document.querySelector('.rsubj') && document.querySelector('.rsubj').textContent.includes('Design review')`,
      15000,
    );
    await cdp.waitForJs('reader body visible', `!!document.querySelector('.reader .rbody')`, 10000);
    {
      const mailRows = await checkReadable(
        cdp,
        'dark mail',
        [
          {selector: '.rsubj', min: 7},
          {selector: '.rbody', min: 7},
          {selector: '.who', min: 7},
          {selector: '.prev', min: 4.5},
          {selector: '.tm', min: 4.5},
          {selector: '.side .nav', min: 4.5},
          {selector: '.ltitle', min: 7},
          {selector: '.search input', min: 7},
          {selector: '.reader .empty, .rmeta b', min: 7},
        ],
        {dark: true},
      );
      const rows = Object.fromEntries(mailRows.map(row => [row.selector, row]));
      check(
        'dark mail: topbar/sidebar/list/cards/reader all resolve to dark surfaces',
        rows['.rsubj']?.effLum < 0.2 &&
          rows['.who']?.effLum < 0.2 &&
          rows['.prev']?.effLum < 0.2 &&
          rows['.side .nav']?.effLum < 0.2 &&
          rows['.ltitle']?.effLum < 0.2,
        JSON.stringify({rsubj: rows['.rsubj']?.effBg, who: rows['.who']?.effBg, nav: rows['.side .nav']?.effBg}),
      );
      const brand = await cdp.evaluate(`(() => {
        const path = document.querySelector('.topbar .brand svg path');
        return {fill: path ? getComputedStyle(path).fill : null, topbar: getComputedStyle(document.querySelector('.topbar')).backgroundColor};
      })()`);
      check(
        'dark mail: BrandMark is light (rgb(242, 243, 245)) and contrasts with the dark topbar',
        brand.fill === 'rgb(242, 243, 245)' && brand.topbar === 'rgb(24, 26, 29)',
        JSON.stringify(brand),
      );
    }
    await sleep(300);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'dark-mail.png'));

    // Compose dialog (bottom-right overlay) in dark: header, inputs and buttons.
    await cdp.evaluate(`document.querySelector('.compose')?.click()`);
    await cdp.waitForJs('compose dialog open', `!!document.querySelector('.composer')`, 8000);
    await sleep(250);
    await checkReadable(
      cdp,
      'dark compose',
      [
        {selector: '.composer', min: 7},
        {selector: '.composer .ch', min: 4.5},
        {selector: '.composer .cb input', min: 7},
        // The primary Send button is the theme's light accent (intentionally
        // bright in dark); audit the footer's secondary action instead.
        {selector: '.composer .cf .btn.ghost', min: 4.5},
      ],
      {dark: true},
    );
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))`);
    await cdp.waitForJs('compose dialog closed on Escape', `!document.querySelector('.composer')`, 8000);
    check('compose dialog opens readable in dark and closes on Escape', true);

    // ---- Calendar -------------------------------------------------------------
    await go(cdp, '/calendar');
    await cdp.waitForJs(
      'calendar in dark with events',
      `!!document.querySelector('.calgrid') && document.querySelectorAll('.day').length >= 28 && document.querySelectorAll('.ev').length >= 1`,
      20000,
    );
    await sleep(300);
    await checkReadable(
      cdp,
      'dark calendar',
      [
        {selector: '.calmonth', min: 7},
        {selector: '.day .n', min: 7},
        {selector: '.dow', min: 4.5},
        {selector: '.ev', min: 4.5},
        {selector: '.upcoming h3', min: 7},
        {selector: '.upcard .t', min: 7},
        {selector: '.upcard .s', min: 4.5},
      ],
      {dark: true},
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'dark-calendar.png'));

    // ---- Booking page (public surface inside the app shell) -------------------
    await go(cdp, '/booking');
    await cdp.waitForJs(
      'booking page in dark',
      `!!document.querySelector('.booking') && !!document.querySelector('.btitle') && !!document.querySelector('.bcard') && window.__themeState().theme === 'dark'`,
      15000,
    );
    await sleep(250);
    await checkReadable(
      cdp,
      'dark booking',
      [
        {selector: '.btitle', min: 7},
        {selector: '.bsub', min: 4.5},
        {selector: '.bsec', min: 4.0},
        {selector: '.bcard', min: 7},
        {selector: '.days button:not(.on) b', min: 7},
      ],
      {dark: true},
    );

    // ---- Admin + centered modal ----------------------------------------------
    await go(cdp, '/admin');
    await cdp.waitForJs(
      'admin mailboxes in dark',
      `!!document.querySelector('.mtable') && document.querySelectorAll('.mrow2').length >= 2 && document.querySelector('.adminhead h1')?.textContent?.includes('Mailboxes')`,
      20000,
    );
    await sleep(350);
    await checkReadable(
      cdp,
      'dark admin',
      [
        {selector: '.adminhead h1', min: 7},
        {selector: '.adminhead .count', min: 4.5},
        {selector: '.mhead', min: 4.5},
        {selector: '.mrow2 .nm2', min: 7},
        {selector: '.badge', min: 4.5},
        {selector: '.adminhead .btn.secondary', min: 4.5},
      ],
      {dark: true},
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'dark-admin.png'));

    // Centered modal (Modal.tsx classes): card, header, footer and inputs dark.
    await clickButton(cdp, 'Sending');
    await cdp.waitForJs('sending modal open', `!!document.querySelector('[data-modal="sending"] .modal-card')`, 10000);
    await sleep(500);
    {
      const modal = await cdp.evaluate(`(() => {
        const card = document.querySelector('[data-modal="sending"] .modal-card');
        const overlay = document.querySelector('[data-modal="sending"]');
        const foot = card?.querySelector('.modal-foot');
        const close = card?.querySelector('.modal-close');
        const input = card?.querySelector('input');
        return {
          cardBg: card ? getComputedStyle(card).backgroundColor : null,
          headBg: card?.querySelector('.modal-head') ? getComputedStyle(card.querySelector('.modal-head')).backgroundColor : null,
          footBg: foot ? getComputedStyle(foot).backgroundColor : null,
          overlayBg: overlay ? getComputedStyle(overlay).backgroundColor : null,
          closeBg: close ? getComputedStyle(close).backgroundColor : null,
          inputBg: input ? getComputedStyle(input).backgroundColor : null,
          titleColor: card?.querySelector('.modal-head h2') ? getComputedStyle(card.querySelector('.modal-head h2')).color : null,
          title: card?.querySelector('.modal-head h2')?.textContent ?? '',
        };
      })()`);
      const modalRows = await checkReadable(
        cdp,
        'dark modal',
        [
          {selector: '[data-modal="sending"] .modal-head h2', min: 7},
          {selector: '[data-modal="sending"] .modal-sub', min: 4.5},
          {selector: '[data-modal="sending"] .modal-body', min: 4.5},
        ],
        {dark: true},
      );
      void modalRows;
      check(
        'dark centered modal: card/header/footer/inputs use dark tokens, not white; overlay is a dark scrim',
        modal.cardBg === 'rgb(24, 26, 29)' &&
          modal.footBg === 'rgb(20, 22, 25)' &&
          modal.closeBg === 'rgb(24, 26, 29)' &&
          (modal.inputBg === null || modal.inputBg === 'rgb(24, 26, 29)' || modal.inputBg === 'rgb(20, 21, 24)') &&
          parseAlpha(modal.overlayBg) >= 0.5 &&
          modal.titleColor === 'rgb(237, 238, 240)',
        JSON.stringify(modal),
      );
      // Escape closes the centered modal (Modal.tsx listener).
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))`);
      await cdp.waitForJs('modal closed on Escape', `!document.querySelector('[data-modal="sending"]')`, 8000);
      check('Escape closes the dark centered modal', true);
    }

    // ---- Admin → Forms (chips, table rows, editor) in dark -------------------
    await go(cdp, '/admin/forms');
    await cdp.waitForJs(
      'forms screen in dark',
      `!!document.querySelector('#mm-forms-screen') && !!document.querySelector('#mm-tab-forms') && !!document.querySelector('#mm-forms-screen .mtable')`,
      15000,
    );
    await sleep(350);
    await checkReadable(
      cdp,
      'dark admin forms',
      [
        {selector: '#mm-forms-screen .adminhead h1', min: 7},
        {selector: '#mm-tab-submissions', min: 4.5},
        {selector: '#mm-forms-screen .mtable.forms-table', min: 7},
        {selector: '#mm-forms-screen .mrow2', min: 4.0},
      ],
      {dark: true},
    );

    // ---- Settings in dark -----------------------------------------------------
    await go(cdp, '/settings?view=appearance');
    await cdp.waitForJs(
      'appearance section in dark',
      `!!document.querySelector('#appearance') && document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true'`,
      15000,
    );
    await sleep(250);
    await checkReadable(
      cdp,
      'dark settings',
      [
        {selector: '.adminhead h1', min: 7},
        {selector: '#appearance .theme-card.on .theme-card-name', min: 7},
        {selector: '#appearance .theme-card.on .theme-card-desc', min: 4.0},
        {selector: '#appearance .range-val', min: 4.5},
      ],
      {dark: true},
    );
    // The view tabs (primary accent pill + secondary chips) are checked for
    // contrast only; the accent surface is intentionally light in dark themes.
    await checkReadable(
      cdp,
      'dark settings tabs',
      [
        {selector: '.settings-tab.on', min: 4.5},
        {selector: '.settings-tab:not(.on)', min: 4.5},
      ],
      {dark: false},
    );
    // Sender identity now lives in its own Signature view; sample it there.
    await go(cdp, '/settings?view=signature');
    await cdp.waitForJs(
      'signature section in dark',
      `!!document.querySelector('#sender-identity') && !!document.querySelector('#mm-identity-display-name')`,
      15000,
    );
    await sleep(250);
    await checkReadable(
      cdp,
      'dark settings signature',
      [
        {selector: '#sender-identity #mm-identity-display-name', min: 7},
        {selector: '#sender-identity .btn.secondary', min: 4.5},
      ],
      {dark: true},
    );
    await go(cdp, '/settings?view=appearance');
    await cdp.waitForJs(
      'appearance section back in dark',
      `!!document.querySelector('#appearance') && document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true'`,
      15000,
    );
    await sleep(250);

    // =========================================================================
    // 5. Background upload: pick → live preview → opacity → Save → compositing
    // =========================================================================
    await chooseFile(cdp, '#mm-appearance-bg-input', {
      filename: backgroundFilename,
      mimeType: backgroundMime,
      base64: backgroundBase64,
    });
    await cdp.waitForJs(
      'background preview picked (data URL) + live page background',
      `(() => {
        const img = document.querySelector('#mm-appearance-bg-preview img');
        return !!img && (img.getAttribute('src') ?? '').startsWith('data:image/') && window.__themeState().hasBg === 'true';
      })()`,
      12000,
    );
    {
      const picked = await cdp.evaluate(`(() => {
        const section = document.querySelector('#appearance');
        const state = window.__themeState();
        const img = section.querySelector('#mm-appearance-bg-preview img');
        return {
          badge: section.querySelector('.bg-preview-badge')?.textContent.trim() ?? '',
          note: section.textContent.includes('Image selected — save to apply.'),
          hasRemove: !!section.querySelector('#mm-appearance-bg-remove'),
          hasBg: state.hasBg,
          bgImageVar: state.bgImage.slice(0, 40),
          appBg: state.appBg,
          hasBgLayer: !!document.querySelector('.app .app-bg'),
          topbarBg: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
          panelBg: getComputedStyle(document.querySelector('.admin')).backgroundColor,
          imgPreview: img?.getAttribute('src')?.slice(0, 22) ?? '',
        };
      })()`);
      check(
        'picking a background previews the image, stages it ("save to apply") and applies it live behind the app',
        picked.badge === 'unsaved' &&
          picked.note === true &&
          picked.hasRemove === true &&
          picked.hasBg === 'true' &&
          picked.hasBgLayer === true &&
          picked.bgImageVar.startsWith('url("data:image/') &&
          parseAlpha(picked.appBg) === 0 &&
          parseAlpha(picked.topbarBg) > 0 &&
          parseAlpha(picked.topbarBg) < 1 &&
          parseAlpha(picked.panelBg) > 0 &&
          parseAlpha(picked.panelBg) < 1,
        JSON.stringify(picked),
      );
      const beforeSave = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('picked background is not persisted before Save', beforeSave.body?.hasBackground === false, JSON.stringify(beforeSave.body));
    }

    // Opacity slider: 65% -> live scrim 0.35; unsaved; then Save.
    await setRange(cdp, '#mm-appearance-opacity', 65);
    await cdp.waitForJs(
      'opacity slider live preview at 65%',
      `document.querySelector('.range-val')?.textContent?.trim() === '65%' && window.__themeState().scrim === '0.35'`,
      8000,
    );
    check('opacity slider 65% updates the live scrim (1 - opacity = 0.35) and the output label', true);

    await clickSelector(cdp, '#mm-appearance-save');
    await cdp.waitForJs(
      'saved notice for dark + background',
      `document.querySelector('[data-appearance-notice]')?.textContent?.includes('Appearance saved: Dark with a background image') ?? false`,
      15000,
    );
    let ownerBackgroundUrl = null;
    {
      const savedApi = await api('/api/settings/appearance', {cookie: ownerCookie});
      ownerBackgroundUrl = savedApi.body?.backgroundUrl;
      check(
        'Save persists dark + background + opacity 0.65 and returns a versioned session URL',
        savedApi.status === 200 &&
          savedApi.body?.theme === 'dark' &&
          savedApi.body?.hasBackground === true &&
          savedApi.body?.backgroundOpacity === 0.65 &&
          typeof ownerBackgroundUrl === 'string' &&
          /^\/api\/settings\/appearance\/background\?v=\d+$/.test(ownerBackgroundUrl),
        JSON.stringify(savedApi.body),
      );
      const bgResponse = await fetch(`${appUrl}${ownerBackgroundUrl}`, {headers: {cookie: ownerCookie}});
      const servedBytes = Buffer.from(await bgResponse.arrayBuffer());
      check(
        'background endpoint serves the exact uploaded bytes with image type + no-store + ETag',
        bgResponse.status === 200 &&
          servedBytes.equals(backgroundBytes) &&
          bgResponse.headers.get('content-type') === backgroundMime &&
          (bgResponse.headers.get('cache-control') ?? '').includes('no-store') &&
          /^"[0-9a-f]{32}"$/.test(bgResponse.headers.get('etag') ?? ''),
        JSON.stringify({status: bgResponse.status, type: bgResponse.headers.get('content-type'), cache: bgResponse.headers.get('cache-control')}),
      );
      const anonBg = await fetch(`${appUrl}${ownerBackgroundUrl}`);
      check('background bytes require the session (anonymous request -> 401)', anonBg.status === 401, `HTTP ${anonBg.status}`);
      check(
        'after Save the preview shows the server URL with the "current" badge and Remove',
        await cdp.evaluate(`(() => {
          const img = document.querySelector('#mm-appearance-bg-preview img');
          return (img?.getAttribute('src') ?? '') === ${JSON.stringify(ownerBackgroundUrl)} &&
            document.querySelector('.bg-preview-badge')?.textContent.trim() === 'current' &&
            !!document.querySelector('#mm-appearance-bg-remove');
        })()`),
      );
    }

    // ---- Mail in dark + background: compositing + worst-case readability ------
    await go(cdp, '/mail');
    await cdp.waitForJs('mail list with background', `document.querySelectorAll('.mailcard').length >= 3 && !!document.querySelector('.reader')`, 20000);
    await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.mailcard')].find(row => (row.querySelector('.subj')?.textContent ?? '').includes('Design review'));
      card?.click();
      return !!card;
    })()`);
    await cdp.waitForJs(
      'reader open with background',
      `!!document.querySelector('.rsubj') && document.querySelector('.rsubj').textContent.includes('Design review') && !!document.querySelector('.reader .rbody')`,
      15000,
    );
    await cdp.waitForJs(
      'background image fetched in background mode',
      `performance.getEntriesByType('resource').some(entry => entry.name.includes('/api/settings/appearance/background')) || getComputedStyle(document.querySelector('.app-bg')).backgroundImage.includes('/api/settings/appearance/background')`,
      10000,
    );
    await sleep(450);
    {
      const dom = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        const bgLayer = document.querySelector('.app .app-bg');
        const bgStyle = bgLayer ? getComputedStyle(bgLayer) : null;
        const bgAfter = bgLayer ? getComputedStyle(bgLayer, '::after') : null;
        const topbar = getComputedStyle(document.querySelector('.topbar'));
        const side = getComputedStyle(document.querySelector('.side'));
        const list = getComputedStyle(document.querySelector('.list'));
        const reader = getComputedStyle(document.querySelector('.reader'));
        const app = getComputedStyle(document.querySelector('.app'));
        return {
          theme: state.theme,
          hasBg: state.hasBg,
          bgImageVar: state.bgImage,
          scrimVar: state.scrim,
          hasLayer: !!bgLayer,
          layerImage: bgStyle?.backgroundImage ?? null,
          layerSize: bgStyle?.backgroundSize ?? null,
          layerPosition: bgStyle?.backgroundPosition ?? null,
          layerColor: bgStyle?.backgroundColor ?? null,
          afterBg: bgAfter?.backgroundColor ?? null,
          appBg: app.backgroundColor,
          topbarBg: topbar.backgroundColor,
          topbarBackdrop: topbar.backdropFilter || topbar.webkitBackdropFilter,
          sideBg: side.backgroundColor,
          listBg: list.backgroundColor,
          listBackdrop: list.backdropFilter || list.webkitBackdropFilter,
          readerBg: reader.backgroundColor,
          readerBackdrop: reader.backdropFilter || reader.webkitBackdropFilter,
        };
      })()`);
      check(
        'background compositing: .app-bg layer (cover image + --bg base) + theme-tinted scrim behind a transparent app',
        dom.theme === 'dark' &&
          dom.hasBg === 'true' &&
          dom.bgImageVar.includes(ownerBackgroundUrl) &&
          dom.scrimVar === '0.35' &&
          dom.hasLayer === true &&
          dom.layerImage.includes(ownerBackgroundUrl) &&
          dom.layerSize === 'cover' &&
          dom.layerColor === 'rgb(16, 17, 19)' &&
          parseAlpha(dom.afterBg) === 0.35 &&
          parseAlpha(dom.appBg) === 0,
        JSON.stringify(dom),
      );
      check(
        'topbar/sidebar/list/reader are translucent glass over the image (visible behind the workspace) with blur',
        parseAlpha(dom.topbarBg) > 0.5 &&
          parseAlpha(dom.topbarBg) < 1 &&
          parseAlpha(dom.sideBg) > 0.5 &&
          parseAlpha(dom.sideBg) < 1 &&
          parseAlpha(dom.listBg) > 0.5 &&
          parseAlpha(dom.listBg) < 1 &&
          parseAlpha(dom.readerBg) > 0.5 &&
          parseAlpha(dom.readerBg) < 1 &&
          dom.readerBackdrop.includes('blur') &&
          dom.topbarBackdrop.includes('blur') &&
          dom.listBackdrop.includes('blur'),
        JSON.stringify({
          topbar: dom.topbarBg,
          side: dom.sideBg,
          list: dom.listBg,
          reader: dom.readerBg,
          readerBackdrop: dom.readerBackdrop,
        }),
      );
      await checkReadable(
        cdp,
        'dark mail + background (worst-case white image)',
        [
          {selector: '.rsubj', min: 7},
          {selector: '.rbody', min: 7},
          {selector: '.who', min: 7},
          {selector: '.prev', min: 4.0},
          {selector: '.tm', min: 4.0},
          {selector: '.side .nav', min: 4.5},
          {selector: '.ltitle', min: 7},
        ],
        {dark: true},
      );
    }

    // ---- Opacity change 80% + reload persistence + first paint ----------------
    await go(cdp, '/settings?view=appearance');
    await cdp.waitForJs(
      'settings appearance reloaded with background',
      `!!document.querySelector('#appearance') && document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true' && !!document.querySelector('#mm-appearance-bg-preview img')`,
      15000,
    );
    await cdp.waitForJs(
      'preview shows saved background and 65% opacity',
      `(() => {
        const img = document.querySelector('#mm-appearance-bg-preview img');
        return (img?.getAttribute('src') ?? '') === ${JSON.stringify(ownerBackgroundUrl)} &&
          document.querySelector('#mm-appearance-opacity')?.value === '65' &&
          document.querySelector('.range-val')?.textContent.trim() === '65%';
      })()`,
      10000,
    );
    await setRange(cdp, '#mm-appearance-opacity', 80);
    await cdp.waitForJs('live scrim at 80% opacity', `window.__themeState().scrim === '0.2'`, 8000);
    {
      const beforeSave = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('opacity 80% is not persisted before Save', beforeSave.body?.backgroundOpacity === 0.65, JSON.stringify({opacity: beforeSave.body?.backgroundOpacity}));
    }
    await clickSelector(cdp, '#mm-appearance-save');
    await cdp.waitForJs(
      'saved notice after opacity 80%',
      `document.querySelector('[data-appearance-notice]')?.textContent?.includes('Appearance saved: Dark with a background image') ?? false`,
      12000,
    );
    {
      const saved = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('opacity 80% persisted; background URL/version unchanged? (theme/background kept)', saved.body?.backgroundOpacity === 0.8 && saved.body?.theme === 'dark' && saved.body?.hasBackground === true, JSON.stringify(saved.body));
      ownerBackgroundUrl = saved.body?.backgroundUrl;
    }
    await cdp.send('Page.reload');
    await cdp.waitForJs(
      'reload keeps dark + background + 80% opacity',
      `document.readyState === 'complete' && window.__themeState().theme === 'dark' && window.__themeState().hasBg === 'true' && document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true' && window.__themeState().scrim === '0.2'`,
      25000,
    );
    {
      const firstPaint = await cdp.evaluate(`window.__firstPaint ?? null`);
      const firstWorkspace = await cdp.evaluate(`window.__firstWorkspace ?? null`);
      check(
        'reload paints dark + background from cache before the first workspace render (no light/plain flash)',
        firstPaint?.seen === true &&
          firstPaint?.kind === 'app' &&
          firstPaint?.theme === 'dark' &&
          firstWorkspace?.seen === true &&
          firstWorkspace?.theme === 'dark' &&
          firstWorkspace?.hasBg === 'true',
        JSON.stringify({firstPaint, firstWorkspace}),
      );
      check(
        'after reload the preview still shows the background + 80% slider',
        await cdp.evaluate(`(() => {
          const img = document.querySelector('#mm-appearance-bg-preview img');
          return (img?.getAttribute('src') ?? '') === ${JSON.stringify(ownerBackgroundUrl)} && document.querySelector('#mm-appearance-opacity')?.value === '80';
        })()`),
      );
    }

    // Screenshot: Mail in dark + the background at 80% (same worst-case audit).
    await go(cdp, '/mail');
    await cdp.waitForJs(
      'mail list with 80% background',
      `document.querySelectorAll('.mailcard').length >= 3 && !!document.querySelector('.reader') && window.__themeState().hasBg === 'true' && window.__themeState().scrim === '0.2'`,
      20000,
    );
    await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.mailcard')].find(row => (row.querySelector('.subj')?.textContent ?? '').includes('Design review'));
      card?.click();
      return !!card;
    })()`);
    await cdp.waitForJs(
      'reader open with 80% background',
      `!!document.querySelector('.rsubj') && document.querySelector('.rsubj').textContent.includes('Design review') && !!document.querySelector('.reader .rbody')`,
      15000,
    );
    await cdp.waitForJs(
      '80% background image fetched',
      `performance.getEntriesByType('resource').some(entry => entry.name.includes('/api/settings/appearance/background')) || getComputedStyle(document.querySelector('.app-bg')).backgroundImage.includes('/api/settings/appearance/background')`,
      10000,
    );
    await sleep(500);
    await checkReadable(
      cdp,
      'dark mail + background at 80% (worst-case white image)',
      [
        {selector: '.rsubj', min: 7},
        {selector: '.rbody', min: 7},
        {selector: '.who', min: 7},
        {selector: '.prev', min: 4.0},
        {selector: '.tm', min: 4.0},
        {selector: '.side .nav', min: 4.5},
        {selector: '.ltitle', min: 7},
      ],
      {dark: true},
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'background.png'));

    // =========================================================================
    // 6. Account B: switching accounts switches appearance (independence)
    // =========================================================================
    await switchAccount(cdp, memberEmail);
    await cdp.waitForJs(
      'account B active: light default, no background',
      `document.querySelector('.mb-switch b')?.textContent?.trim() === ${JSON.stringify(memberEmail)} && window.__themeState().theme === 'light' && window.__themeState().hasBg === null && window.__themeState().bgImage === 'none'`,
      15000,
    );
    {
      const switched = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        return {
          theme: state.theme,
          hasBg: state.hasBg,
          bgImage: state.bgImage,
          surface: state.surface,
          appBg: state.appBg,
          hasBgLayer: !!document.querySelector('.app .app-bg'),
          topbarBg: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
          readerBg: document.querySelector('.reader') ? getComputedStyle(document.querySelector('.reader')).backgroundColor : null,
        };
      })()`);
      check(
        'switching to B drops A\'s dark theme + background: B starts from the light default',
        switched.theme === 'light' &&
          switched.hasBg === null &&
          switched.bgImage === 'none' &&
          switched.surface === '#FFFFFF' &&
          switched.hasBgLayer === false &&
          switched.appBg === 'rgb(255, 255, 255)' &&
          switched.topbarBg === 'rgb(255, 255, 255)' &&
          (switched.readerBg === null || switched.readerBg === 'rgba(0, 0, 0, 0)'),
        JSON.stringify(switched),
      );
      const pageState = await cdp.evaluate(`fetch('/api/settings/appearance').then(r => r.json())`, {awaitPromise: true});
      check(
        'the browser\'s acting account is now B: /api/settings/appearance returns B\'s light defaults',
        pageState?.accountId === memberId && pageState?.theme === 'light' && pageState?.hasBackground === false && pageState?.backgroundUrl === null,
        JSON.stringify({accountId: pageState?.accountId, theme: pageState?.theme, hasBackground: pageState?.hasBackground}),
      );
      const memberDirect = await api('/api/settings/appearance', {cookie: memberCookie});
      check('B\'s own login session sees its own light defaults (independent of A)', memberDirect.body?.accountId === memberId && memberDirect.body?.theme === 'light' && memberDirect.body?.hasBackground === false, JSON.stringify(memberDirect.body));
      const ownerDirect = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('A\'s own login session still sees dark + background (untouched by the switch)', ownerDirect.body?.accountId === ownerId && ownerDirect.body?.theme === 'dark' && ownerDirect.body?.hasBackground === true && ownerDirect.body?.backgroundOpacity === 0.8, JSON.stringify(ownerDirect.body));
    }

    await go(cdp, '/settings?view=appearance');
    await cdp.waitForJs(
      'B settings appearance loaded',
      `!!document.querySelector('#appearance') && document.querySelector('#mm-theme-light')?.getAttribute('aria-checked') === 'true' && document.querySelectorAll('#appearance [data-theme-id]').length === 5`,
      15000,
    );
    await cdp.waitForJs('B appearance shows no background and 35% opacity', `!document.querySelector('#mm-appearance-bg-preview img') && document.querySelector('#mm-appearance-opacity')?.value === '35'`, 10000);
    await cdp.evaluate(`document.querySelector('#appearance')?.scrollIntoView({block: 'start'})`);
    await sleep(250);

    // B picks Sand: live preview + Save
    await clickSelector(cdp, '#mm-theme-sand');
    await cdp.waitForJs('sand preview applied for B', `window.__themeState().theme === 'sand'`, 8000);
    {
      const sand = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        const brand = document.querySelector('.topbar .brand svg path');
        return {
          theme: state.theme,
          surface: state.surface,
          bg: state.bg,
          topbarBg: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
          brandMark: state.brandMark,
          brandFill: brand ? getComputedStyle(brand).fill : null,
          sandChecked: document.querySelector('#mm-theme-sand')?.getAttribute('aria-checked'),
          lightChecked: document.querySelector('#mm-theme-light')?.getAttribute('aria-checked'),
          hasBg: state.hasBg,
        };
      })()`);
      check(
        'Sand preview: warm tokens, warm topbar, dark brand mark on sand, Sand card selected, no background',
        sand.theme === 'sand' &&
          sand.surface === '#FBF8F2' &&
          sand.bg === '#EDE7DC' &&
          sand.topbarBg === 'rgb(251, 248, 242)' &&
          sand.brandMark === '#2B2620' &&
          sand.brandFill === 'rgb(43, 38, 32)' &&
          sand.sandChecked === 'true' &&
          sand.lightChecked === 'false' &&
          sand.hasBg === null,
        JSON.stringify(sand),
      );
      await checkReadable(
        cdp,
        'sand settings',
        [
          {selector: '.adminhead h1', min: 7},
          {selector: '#appearance .theme-card.on .theme-card-name', min: 7},
          {selector: '#appearance .theme-card.on .theme-card-desc', min: 4.0},
          {selector: '.side .nav.on', min: 7},
        ],
        {dark: false},
      );
    }
    await clickSelector(cdp, '#mm-appearance-save');
    await cdp.waitForJs(
      'saved notice for B sand',
      `document.querySelector('[data-appearance-notice]')?.textContent?.includes('Appearance saved: Sand') ?? false`,
      12000,
    );
    {
      const bSaved = await api('/api/settings/appearance', {cookie: memberCookie});
      const aStill = await api('/api/settings/appearance', {cookie: ownerCookie});
      const pageB = await cdp.evaluate(`fetch('/api/settings/appearance').then(r => r.json())`, {awaitPromise: true});
      check(
        'B saves Sand for its own mailbox: B session + acting account show Sand, no background; A session still Dark + background',
        bSaved.body?.accountId === memberId &&
          bSaved.body?.theme === 'sand' &&
          bSaved.body?.hasBackground === false &&
          bSaved.body?.backgroundUrl === null &&
          pageB?.accountId === memberId &&
          pageB?.theme === 'sand' &&
          aStill.body?.accountId === ownerId &&
          aStill.body?.theme === 'dark' &&
          aStill.body?.hasBackground === true &&
          aStill.body?.backgroundOpacity === 0.8,
        JSON.stringify({B: bSaved.body, pageB: {accountId: pageB?.accountId, theme: pageB?.theme}, A: {theme: aStill.body?.theme, hasBackground: aStill.body?.hasBackground}}),
      );
    }

    // Screenshot: Mail in Sand (account B)
    await go(cdp, '/mail');
    await cdp.waitForJs('B mail list in sand', `document.querySelectorAll('.mailcard').length >= 2 && document.querySelector('.mb-switch b')?.textContent?.trim() === ${JSON.stringify(memberEmail)}`, 20000);
    await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.mailcard')].find(row => (row.querySelector('.subj')?.textContent ?? '').includes('Welcome to DinoMail')) ?? document.querySelector('.mailcard');
      card?.click();
      return !!card;
    })()`);
    await cdp.waitForJs(
      'B reader open in sand',
      `!!document.querySelector('.rsubj') && document.querySelector('.rsubj').textContent.includes('Welcome to DinoMail') && !!document.querySelector('.reader .rbody')`,
      15000,
    );
    await sleep(350);
    await checkReadable(
      cdp,
      'sand mail',
      [
        {selector: '.rsubj', min: 7},
        {selector: '.rbody', min: 7},
        {selector: '.who', min: 7},
        {selector: '.prev', min: 4.0},
        {selector: '.tm', min: 4.0},
        {selector: '.side .nav', min: 4.5},
        {selector: '.ltitle', min: 7},
        {selector: '.search input', min: 7},
      ],
      {dark: false},
    );
    {
      const sandMail = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        return {
          theme: state.theme,
          surface: state.surface,
          appBg: state.appBg,
          brandFill: (() => { const p = document.querySelector('.topbar .brand svg path'); return p ? getComputedStyle(p).fill : null; })(),
        };
      })()`);
      check(
        'Sand mail theme applied end-to-end (warm surfaces, dark brand mark, no background)',
        sandMail.theme === 'sand' && sandMail.surface === '#FBF8F2' && sandMail.appBg === 'rgb(251, 248, 242)' && sandMail.brandFill === 'rgb(43, 38, 32)',
        JSON.stringify(sandMail),
      );
      await cdp.screenshot(path.join(SCREENSHOT_DIR, 'theme-sand.png'));
    }

    // =========================================================================
    // 7. Switch back to A: Dark + background return; then remove the background
    // =========================================================================
    await switchAccount(cdp, OWNER_EMAIL);
    await cdp.waitForJs(
      'account A active: dark + background restored',
      `document.querySelector('.mb-switch b')?.textContent?.trim() === ${JSON.stringify(OWNER_EMAIL)} && window.__themeState().theme === 'dark' && window.__themeState().hasBg === 'true' && window.__themeState().scrim === '0.2'`,
      15000,
    );
    await cdp.waitForJs(
      'A appearance fetched: dark + background URL',
      `window.__themeState().bgImage.includes('/api/settings/appearance/background?v=')`,
      10000,
    );
    {
      const aState = await cdp.evaluate(`fetch('/api/settings/appearance').then(r => r.json())`, {awaitPromise: true});
      const dom = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        return {
          bgImageVar: state.bgImage,
          scrimVar: state.scrim,
          appBg: state.appBg,
          hasBgLayer: !!document.querySelector('.app .app-bg'),
          topbarBg: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
          readerBg: document.querySelector('.reader') ? getComputedStyle(document.querySelector('.reader')).backgroundColor : null,
        };
      })()`);
      check(
        'switching back to A restores Dark + the same background (URL in CSS var, 80% opacity, translucent panels)',
        aState?.accountId === ownerId &&
          aState?.theme === 'dark' &&
          aState?.hasBackground === true &&
          aState?.backgroundOpacity === 0.8 &&
          dom.bgImageVar.includes(aState.backgroundUrl) &&
          dom.scrimVar === '0.2' &&
          dom.hasBgLayer === true &&
          parseAlpha(dom.appBg) === 0 &&
          parseAlpha(dom.topbarBg) > 0.5 &&
          parseAlpha(dom.topbarBg) < 1 &&
          (dom.readerBg === null || (parseAlpha(dom.readerBg) > 0.5 && parseAlpha(dom.readerBg) < 1)),
        JSON.stringify({aState: {accountId: aState?.accountId, theme: aState?.theme, hasBackground: aState?.hasBackground, opacity: aState?.backgroundOpacity, url: aState?.backgroundUrl}, dom}),
      );
    }

    // Remove the background in Settings (live preview removes it; Save persists)
    await go(cdp, '/settings?view=appearance');
    await cdp.waitForJs(
      'A settings appearance loaded with background',
      `!!document.querySelector('#appearance') && document.querySelector('#mm-theme-dark')?.getAttribute('aria-checked') === 'true' && !!document.querySelector('#mm-appearance-bg-preview img')`,
      15000,
    );
    await cdp.waitForJs(
      'A preview shows the background + 80% opacity',
      `(() => {
        const img = document.querySelector('#mm-appearance-bg-preview img');
        return (img?.getAttribute('src') ?? '').includes('/api/settings/appearance/background?v=') &&
          document.querySelector('#mm-appearance-opacity')?.value === '80' &&
          window.__themeState().scrim === '0.2';
      })()`,
      10000,
    );
    await clickSelector(cdp, '#mm-appearance-bg-remove');
    await cdp.waitForJs(
      'background removal staged + live preview cleared',
      `(document.querySelector('#mm-appearance-bg-preview')?.textContent ?? '').includes('Background removed — save to apply.') && window.__themeState().hasBg === null && window.__themeState().bgImage === 'none'`,
      8000,
    );
    {
      const beforeSave = await api('/api/settings/appearance', {cookie: ownerCookie});
      check('Remove stages the deletion only (server still has the background before Save)', beforeSave.body?.hasBackground === true, JSON.stringify({hasBackground: beforeSave.body?.hasBackground}));
    }
    await clickSelector(cdp, '#mm-appearance-save');
    await cdp.waitForJs(
      'saved notice for removed background',
      `document.querySelector('[data-appearance-notice]')?.textContent?.includes('Appearance saved: Dark for') ?? false`,
      12000,
    );
    {
      const removed = await api('/api/settings/appearance', {cookie: ownerCookie});
      const bgAfter = await fetch(`${appUrl}${removed.body?.backgroundUrl ?? '/api/settings/appearance/background'}`, {headers: {cookie: ownerCookie}});
      const dom = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        return {
          theme: state.theme,
          hasBg: state.hasBg,
          bgImage: state.bgImage,
          scrim: state.scrim,
          appBg: state.appBg,
          hasBgLayer: !!document.querySelector('.app .app-bg'),
          topbarBg: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
          previewText: document.querySelector('#mm-appearance-bg-preview')?.textContent.trim() ?? '',
          hasRemove: !!document.querySelector('#mm-appearance-bg-remove'),
        };
      })()`);
      check(
        'Remove + Save clears the background (API hasBackground=false, bytes 404, DOM back to opaque dark) while the theme stays dark',
        removed.status === 200 &&
          removed.body?.theme === 'dark' &&
          removed.body?.hasBackground === false &&
          removed.body?.backgroundUrl === null &&
          removed.body?.backgroundOpacity === 0.8 &&
          bgAfter.status === 404 &&
          dom.theme === 'dark' &&
          dom.hasBg === null &&
          dom.bgImage === 'none' &&
          dom.scrim === '0' &&
          dom.hasBgLayer === false &&
          dom.appBg === 'rgb(24, 26, 29)' &&
          dom.topbarBg === 'rgb(24, 26, 29)' &&
          dom.hasRemove === false &&
          /No background image/i.test(dom.previewText),
        JSON.stringify({api: {theme: removed.body?.theme, hasBackground: removed.body?.hasBackground, bg404: bgAfter.status}, dom}),
      );
    }

    // =========================================================================
    // 8. Logout → login page light + cache cleared; reload stays light
    // =========================================================================
    // Sign out lives in the Password view now (Change password + Session).
    await go(cdp, '/settings?view=password');
    await cdp.waitForJs(
      'password view with the Session sign-out button',
      `!!document.querySelector('#session [data-sign-out]')`,
      15000,
    );
    await clickButton(cdp, 'Sign out');
    await cdp.waitForJs(
      'login page after logout',
      `document.readyState === 'complete' && !!document.querySelector('form input[type="email"]') && !!document.querySelector('form .brand svg')`,
      20000,
    );
    {
      const afterLogout = await cdp.evaluate(`(() => {
        const state = window.__themeState();
        const path = document.querySelector('form .brand svg path');
        const loginRoot = document.querySelector('form')?.parentElement ?? null;
        return {
          hasApp: state.hasApp,
          hasBg: state.hasBg,
          surface: state.surface,
          bg: state.bg,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          loginBg: loginRoot ? getComputedStyle(loginRoot).backgroundColor : null,
          brandFill: path ? getComputedStyle(path).fill : null,
          cache: localStorage.getItem('dino-mail:appearance:v1'),
          hasBgLayer: !!document.querySelector('.app .app-bg'),
        };
      })()`);
      check(
        'logout returns to the light login page: default theme, no background, dark brand mark, cache cleared',
        afterLogout.hasApp === false &&
          afterLogout.hasBg === null &&
          afterLogout.hasBgLayer === false &&
          afterLogout.surface === '#FFFFFF' &&
          afterLogout.bg === '#F2F2F3' &&
          afterLogout.bodyBg === 'rgb(242, 242, 243)' &&
          afterLogout.loginBg === 'rgb(255, 255, 255)' &&
          afterLogout.brandFill === 'rgb(22, 20, 20)' &&
          afterLogout.cache === null,
        JSON.stringify(afterLogout),
      );
    }
    await cdp.send('Page.reload');
    await cdp.waitForJs(
      'login page after reload (no session, no cache)',
      `document.readyState === 'complete' && !!document.querySelector('form input[type="email"]') && window.__themeState().hasApp === false`,
      20000,
    );
    {
      const reloadLogin = await cdp.evaluate(`(() => {
        const path = document.querySelector('form .brand svg path');
        const state = window.__themeState();
        return {
          hasApp: state.hasApp,
          hasBg: state.hasBg,
          surface: state.surface,
          bg: state.bg,
          bodyBg: state.bodyBg,
          brandFill: path ? getComputedStyle(path).fill : null,
          firstPaint: window.__firstPaint ?? null,
          firstWorkspace: window.__firstWorkspace ?? null,
        };
      })()`);
      check(
        'reloading the logged-out login page stays light (first paint light, dark brand mark, no background)',
        reloadLogin.hasApp === false &&
          reloadLogin.hasBg === null &&
          reloadLogin.surface === '#FFFFFF' &&
          reloadLogin.bg === '#F2F2F3' &&
          reloadLogin.bodyBg === 'rgb(242, 242, 243)' &&
          reloadLogin.brandFill === 'rgb(22, 20, 20)' &&
          reloadLogin.firstPaint?.kind === 'app' &&
          reloadLogin.firstPaint?.theme === 'light' &&
          reloadLogin.firstWorkspace?.seen === false,
        JSON.stringify(reloadLogin),
      );
    }

    // =========================================================================
    // 9. Favicon / public brand asset unchanged; persisted state matches
    // =========================================================================
    {
      const favicon = await cdp.evaluate(`(() => {
        const link = document.querySelector('link[rel="icon"]');
        const apple = document.querySelector('link[rel="apple-touch-icon"]');
        return {href: link?.getAttribute('href') ?? null, type: link?.getAttribute('type') ?? null, apple: apple?.getAttribute('href') ?? null};
      })()`);
      const markResponse = await fetch(`${appUrl}/dino-mail-mark.svg`);
      const markSvg = await markResponse.text();
      check(
        'favicon stays /dino-mail-mark.svg (svg) and the public mark keeps its dark #161414 fill (unchanged)',
        favicon.href === '/dino-mail-mark.svg' &&
          favicon.type === 'image/svg+xml' &&
          favicon.apple === '/apple-touch-icon.png' &&
          markResponse.status === 200 &&
          markSvg.includes('#161414'),
        JSON.stringify({favicon, status: markResponse.status}),
      );
      // The browser signed out above (which revokes that session), so re-login
      // through the real API to read A's final persisted state.
      const ownerRelogin = await api('/api/auth/login', {
        method: 'POST',
        body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
      });
      const freshOwnerSession = cookieFromResponse(ownerRelogin, SESSION_COOKIE);
      const finalA = await api('/api/settings/appearance', {
        cookie: `${SESSION_COOKIE}=${freshOwnerSession}`,
      });
      const finalB = await api('/api/settings/appearance', {cookie: memberCookie});
      check(
        'final persisted state: A = dark + no background + opacity 0.8; B = sand + no background + opacity 0.35',
        finalA.body?.theme === 'dark' &&
          finalA.body?.hasBackground === false &&
          finalA.body?.backgroundOpacity === 0.8 &&
          finalB.body?.theme === 'sand' &&
          finalB.body?.hasBackground === false &&
          finalB.body?.backgroundOpacity === 0.35,
        JSON.stringify({A: finalA.body, B: finalB.body}),
      );
      db = new DatabaseSync(DB_PATH);
      db.exec('PRAGMA busy_timeout = 5000');
      const rows = db
        .prepare('SELECT account_id, theme, background_mime, background_opacity FROM account_appearance ORDER BY account_id')
        .all();
      const rowA = rows.find(row => row.account_id === ownerId);
      const rowB = rows.find(row => row.account_id === memberId);
      check(
        'account_appearance holds exactly one row per account with independent themes',
        rows.length === 2 && rowA?.theme === 'dark' && rowB?.theme === 'sand' && rowA?.background_mime === null && rowB?.background_mime === null,
        JSON.stringify(rows),
      );
    }

    // ---- no uncaught page errors ---------------------------------------------
    {
      const consoleErrors = cdp.events
        .filter(event => event.method === 'Runtime.exceptionThrown')
        .concat(
          cdp.events.filter(
            event => event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error',
          ),
        );
      check(
        'no uncaught page exceptions while driving themes, backgrounds and account switches',
        consoleErrors.length === 0,
        JSON.stringify(consoleErrors.slice(0, 2)),
      );
    }

    console.log('\nscreenshots:');
    for (const file of screenshots) console.log(`  ${file}`);
    console.log(`\nsmoke run id: ${RUN}`);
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
    console.log(`\nPASS: all appearance UI checks succeeded (${RUN})`);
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
