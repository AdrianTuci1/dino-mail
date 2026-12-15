#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for the Calendar + Booking workspace.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real signed session,
 * SEND_PROVIDER=local) on the freshly built client (`pnpm build`, served from
 * dist/client) and drives the real /calendar and /booking React UI:
 *
 *   create form: template selector + email note + invitees; invalid invitee ->
 *     inline error, nothing created/emailed; valid event -> notice, Upcoming,
 *     grid tile, Sent invite.ics
 *   edit event: retitle + replace one invitee -> REQUEST + CANCEL
 *   delete event: confirmation dialog ("Delete event", notify checkbox checked)
 *     -> notice "Event deleted — cancellation sent to 2 invitees" + CANCEL mail
 *   content templates: create via the modal, apply in the new-event form
 *     (title/description/location/note/duration prefill, note in the invite
 *     body and not in the ICS DESCRIPTION), "Save as template" from the event
 *     editor, edit + two-step delete, silent delete (untick "Notify attendees")
 *   recurring series: "Cancel this occurrence" hides only one instance and
 *     keeps the series; "Delete entire series" removes it + overrides and sends
 *     one CANCEL
 *   Week / Day views: Month · Week · Day switcher, Monday-first week grid with
 *     all-day row + overlap layout + dynamic hour range, click empty slot ->
 *     prefilled New event -> creates, click event -> editor, prev/next/today
 *   booking page: title/location/description editable + saved; visual
 *     availability picker (clear, drag-paint, preset, drag-erase, 45-min chip,
 *     slot preview, save) persists across reload; /booking shows the custom
 *     title/description/duration/hours, 45-min slots, books one, closed day
 *   mobile (390x844): calendar month/week and booking have no page overflow
 *
 * Screenshots: ../docs/screens/calendar-invites.png, calendar-invites-sent.png,
 * calendar-delete-confirm.png, calendar-delete-series.png, calendar-templates.png,
 * calendar-template-applied.png, calendar-week.png, calendar-day.png,
 * calendar-availability.png, calendar-booking-settings.png, booking-custom.png,
 * booking-confirmed.png, calendar-mobile.png.
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/calendar-ui-smoke.mjs
 *
 * Env: CHROME_PATH overrides the Chrome binary; SCREENSHOT_DIR overrides the
 * screenshot output directory (default: ../docs/screens next to the app).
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
import path from 'node:path';
import PostalMime from 'postal-mime';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `calendar-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@tuci.dev';
const OWNER_NAME = 'Adrian';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');
const SHOTS = {
  calendarMain: path.join(SCREENSHOT_DIR, 'calendar.png'),
  form: path.join(SCREENSHOT_DIR, 'calendar-invites.png'),
  sent: path.join(SCREENSHOT_DIR, 'calendar-invites-sent.png'),
  deleteConfirm: path.join(SCREENSHOT_DIR, 'calendar-delete-confirm.png'),
  deleteSeries: path.join(SCREENSHOT_DIR, 'calendar-delete-series.png'),
  templateEditor: path.join(SCREENSHOT_DIR, 'calendar-templates.png'),
  templateApplied: path.join(SCREENSHOT_DIR, 'calendar-template-applied.png'),
  week: path.join(SCREENSHOT_DIR, 'calendar-week.png'),
  day: path.join(SCREENSHOT_DIR, 'calendar-day.png'),
  availability: path.join(SCREENSHOT_DIR, 'calendar-availability.png'),
  bookingSettings: path.join(SCREENSHOT_DIR, 'calendar-booking-settings.png'),
  bookingCustom: path.join(SCREENSHOT_DIR, 'booking-custom.png'),
  bookingMain: path.join(SCREENSHOT_DIR, 'booking.png'),
  bookingConfirmed: path.join(SCREENSHOT_DIR, 'booking-confirmed.png'),
  mobile: path.join(SCREENSHOT_DIR, 'calendar-mobile.png'),
};
const DAY_MS = 24 * 60 * 60 * 1000;
const TZ = 'Europe/Bucharest';

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${detail}`;
  failures.push(`${name}${suffix}`);
  console.log(`  FAIL ${name}${suffix}`);
  return false;
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 8000, interval = 150) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${label} (last=${JSON.stringify(last)})`);
}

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

function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    accountId,
    createHash('sha256').update(token).digest('hex'),
    now,
    now + 24 * 60 * 60 * 1000,
    '127.0.0.1',
    'calendar-ui-smoke',
  );
  return `${token}.${signature}`;
}

/* ---------- date/time helpers (Bucharest wall clock, like the app) ---------- */

const TZ_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function tzParts(ms = Date.now()) {
  const values = new Map();
  for (const part of TZ_PARTS.formatToParts(ms)) {
    if (part.type !== 'literal') values.set(part.type, part.value);
  }
  return {
    year: Number(values.get('year')),
    month: Number(values.get('month')),
    day: Number(values.get('day')),
    hour: Number(values.get('hour')),
    minute: Number(values.get('minute')),
    second: Number(values.get('second')),
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function todayKeyBucharest() {
  const p = tzParts();
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function addDaysKey(key, days) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Monday-first weekday index of a YYYY-MM-DD key (0=Mon … 6=Sun). */
function weekdayMon0(key) {
  const [year, month, day] = key.split('-').map(Number);
  return (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
}

function zoneOffsetMs(ms, timeZone = TZ) {
  const whole = ms - (((ms % 1000) + 1000) % 1000);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const values = new Map();
  for (const part of formatter.formatToParts(whole)) {
    if (part.type !== 'literal') values.set(part.type, part.value);
  }
  const wall = Date.UTC(
    Number(values.get('year')),
    Number(values.get('month')) - 1,
    Number(values.get('day')),
    Number(values.get('hour')),
    Number(values.get('minute')),
    Number(values.get('second')),
  );
  return wall - whole;
}

/** UTC ISO instant of a Bucharest wall-clock time on a YYYY-MM-DD key. */
function atLocal(key, hour, minute = 0) {
  const [year, month, day] = key.split('-').map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const first = wall - zoneOffsetMs(wall);
  return new Date(wall - zoneOffsetMs(first)).toISOString();
}

function longDateLabel(key) {
  const [year, month, day] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** The public booking page's day heading: e.g. `Thursday 17 December`. */
function bookingDayLabel(key) {
  const [year, month, day] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

function weekRangeLabelFor(key) {
  const startKey = addDaysKey(key, -weekdayMon0(key));
  const endKey = addDaysKey(startKey, 6);
  const [sy, sm, sd] = startKey.split('-').map(Number);
  const [ey, em, ed] = endKey.split('-').map(Number);
  const shortMonth = month =>
    new Intl.DateTimeFormat('en-US', {month: 'short', timeZone: 'UTC'}).format(
      new Date(Date.UTC(2020, month - 1, 1)),
    );
  if (sy === ey && sm === em) return `${sd}–${ed} ${shortMonth(sm)} ${sy}`;
  if (sy === ey) return `${sd} ${shortMonth(sm)} – ${ed} ${shortMonth(em)} ${sy}`;
  return `${sd} ${shortMonth(sm)} ${sy} – ${ed} ${shortMonth(em)} ${ey}`;
}

function monthLabelFor(key) {
  const [year, month] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {month: 'long', year: 'numeric', timeZone: 'UTC'}).format(
    new Date(Date.UTC(year, month - 1, 1)),
  );
}

function nextDaysKeys(startKey, count) {
  return Array.from({length: count}, (_, index) => addDaysKey(startKey, index));
}

/* ---------- Sent-mail helpers ---------- */

function unfold(ics) {
  return ics.replace(/\r?\n[ \t]/g, '');
}

function icsLines(ics) {
  return unfold(ics).replace(/\r\n/g, '\n').split('\n');
}

function icsLine(ics, name) {
  return (
    icsLines(ics).find(
      line => line === name || line.startsWith(`${name}:`) || line.startsWith(`${name};`),
    ) ?? null
  );
}

function icsAttendees(ics) {
  return icsLines(ics)
    .filter(line => line.startsWith('ATTENDEE'))
    .map(line => /:mailto:(.+)$/.exec(line)?.[1] ?? line);
}

function sorted(values) {
  return [...values].sort();
}

function sameList(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function attachmentBytes(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (content instanceof ArrayBuffer) return Buffer.from(new Uint8Array(content));
  return Buffer.from(content ?? '');
}

/** `YYYYMMDDTHHMMSSZ` for an epoch-ms instant (ICS UTC value). */
function icsUtc(ms) {
  const date = new Date(ms);
  return (
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  );
}

/** Rejects instead of hanging forever when Chrome dies mid-test. */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Minimal Chrome DevTools Protocol client over the built-in WebSocket. */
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
  await sleep(140);
}

/** Selects an option in a React controlled <select> (native setter + change). */
async function selectOption(cdp, selector, value) {
  const ok = await cdp.evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)});
    if (!select) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, ${JSON.stringify(value)});
    select.dispatchEvent(new Event('input', {bubbles: true}));
    select.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  })()`);
  if (!ok) throw new Error(`select not found: ${selector}`);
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
  await sleep(150);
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

async function setCheckbox(cdp, selector, checked) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    if (el.checked !== ${checked}) el.click();
    return el.checked === ${checked};
  })()`);
  if (!ok) throw new Error(`checkbox not found or not set: ${selector}`);
  await sleep(160);
}

async function rectOf(cdp, selector) {
  const rect = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {left: r.left, top: r.top, width: r.width, height: r.height};
  })()`);
  if (!rect) throw new Error(`element not found for rect: ${selector}`);
  return rect;
}

async function scrollIntoView(cdp, selector) {
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block: 'center', inline: 'center'})`);
  await sleep(220);
}

async function mouseClick(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(240);
}

async function mouseDrag(cdp, from, to) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: from.x, y: from.y});
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: from.x,
    y: from.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await sleep(70);
  const steps = 7;
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x + ((to.x - from.x) * i) / steps,
      y: from.y + ((to.y - from.y) * i) / steps,
      button: 'left',
      buttons: 1,
    });
    await sleep(35);
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: to.x,
    y: to.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(220);
}

async function go(cdp, url) {
  await cdp.send('Page.navigate', {url});
  await cdp.waitForJs('page load', `document.readyState === 'complete'`, 20000);
  await sleep(200);
}

async function setViewport(cdp, width, height, mobile = false) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
  });
  await sleep(250);
}

async function clearViewport(cdp) {
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await sleep(250);
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);
  console.log(`disposable DB: ${DB_PATH}`);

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
    APP_URL: `http://127.0.0.1:${httpPort}`,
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
  const serverExited = new Promise(resolve =>
    server.once('exit', (code, signal) => resolve({code, signal})),
  );

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-cal-ui-'));
  let chrome = null;
  let cdp = null;
  let db = null;
  try {
    await waitForHttp(`http://127.0.0.1:${httpPort}/api/health`);
    await waitForTcp(smtpPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');
    const owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, `seeded account ${OWNER_EMAIL} missing`);
    const sessionCookie = issueSession(db, owner.id);
    const base = `http://127.0.0.1:${httpPort}`;
    const cookieHeader = `${SESSION_COOKIE}=${sessionCookie}`;
    const api = async (pathname, {method = 'GET', body} = {}) => {
      const headers = {cookie: cookieHeader};
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(`${base}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, text};
    };
    const listEvents = async (fromMs = Date.now() - 30 * DAY_MS, toMs = Date.now() + 150 * DAY_MS) =>
      (
        await api(
          `/api/calendar/events?from=${encodeURIComponent(new Date(fromMs).toISOString())}&to=${encodeURIComponent(new Date(toMs).toISOString())}`,
        )
      ).body?.items ?? [];
    const listTemplates = async () => (await api('/api/calendar/templates')).body?.items ?? [];

    // ---- headless Chrome ------------------------------------------------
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
      value: sessionCookie,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');
    console.log('chrome connected, session cookie set');

    // Dates relative to today's Bucharest wall clock. The created events live
    // 7 days ahead; if that crosses a month boundary, the month grid is moved
    // there first so the tiles are visible for the click tests.
    const today = todayKeyBucharest();
    const futureKey = addDaysKey(today, 7);
    const futureMonthLabel = monthLabelFor(futureKey);
    const todayMonthLabel = monthLabelFor(today);

    await go(cdp, `${base}/calendar`);
    await cdp.waitForJs(
      'calendar month grid',
      `document.readyState === 'complete' && !!document.querySelector('.calgrid') && !!document.querySelector('.calhead')`,
      25000,
    );
    if (futureMonthLabel !== todayMonthLabel) {
      await clickSelector(cdp, '#cal-next');
      await cdp.waitForJs(
        'month grid on the future event month',
        `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(futureMonthLabel)}`,
        10000,
      );
    }
    check('headless Chrome renders the Calendar workspace', true);

    // ---- Sent helpers (raw MIME through postal-mime + API list) -----------
    const sentRows = () => {
      const mailbox = db
        .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'sent'")
        .get(owner.id);
      if (!mailbox) return [];
      return db
        .prepare('SELECT id, uid, raw, subject FROM messages WHERE mailbox_id = ? ORDER BY uid')
        .all(mailbox.id);
    };
    const seenSentIds = new Set();
    async function newSent() {
      const rows = sentRows().filter(row => !seenSentIds.has(row.id));
      for (const row of rows) seenSentIds.add(row.id);
      const list = await fetch(`${base}/api/mail/list?folder=sent`, {headers: {cookie: cookieHeader}});
      const listed = list.ok ? (await list.json()).items ?? [] : [];
      const apiIds = new Set(listed.map(item => item.id));
      const parsed = [];
      for (const row of rows) {
        const mail = await PostalMime.parse(row.raw, {attachmentEncoding: 'arraybuffer'});
        parsed.push({
          id: row.id,
          visibleInApi: apiIds.has(row.id),
          subject: mail.subject ?? row.subject,
          to: (mail.to ?? []).map(entry => (entry.address ?? '').toLowerCase()).filter(Boolean),
          from: (mail.from?.address ?? '').toLowerCase(),
          text: mail.text ?? '',
          attachments: (mail.attachments ?? []).map(attachment => ({
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            text: attachmentBytes(attachment.content).toString('utf8'),
          })),
        });
      }
      return parsed;
    }

    // =====================================================================
    // 1. New event form: validation, invitees, screenshot, create
    // =====================================================================
    await clickButton(cdp, 'Event', 'document.querySelector(".calhead")');
    await cdp.waitForJs('create form', `!!document.querySelector('#cal-title') && !!document.querySelector('#cal-invitees')`, 10000);
    const formFields = await cdp.evaluate(`(() => ({
      hasTemplate: !!document.querySelector('#cal-template'),
      hasDescription: !!document.querySelector('#cal-description'),
      hasLocation: !!document.querySelector('#cal-location'),
      hasNote: !!document.querySelector('#cal-email-note'),
      hasSaveTemplate: !!document.querySelector('#cal-save-template'),
    }))()`);
    check(
      'create form has Title, Invitați, content template, location, description, invitation note + Save as template',
      formFields.hasTemplate && formFields.hasDescription && formFields.hasLocation && formFields.hasNote && formFields.hasSaveTemplate,
      JSON.stringify(formFields),
    );

    // Client-side validation: bad invitee -> inline error, no email.
    await typeInto(cdp, '#cal-title', 'Bad invitee check');
    await typeInto(cdp, '#cal-invitees', 'not-an-email');
    await clickButton(cdp, 'Create event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'inline invitee validation error',
      `document.querySelector('form')?.textContent.includes('is not a valid email address')`,
      8000,
    );
    check('invalid invitee shows the inline validation error', true);
    check('form stays open after invalid invitee', await cdp.evaluate(`!!document.querySelector('#cal-title')`));
    check(
      'invalid invitee sent no email and created no event',
      (await newSent()).length === 0 && (await listEvents()).length === 0,
    );

    // Reopen a clean form and fill it for the real create.
    await clickButton(cdp, 'Cancel', 'document.querySelector("form")');
    await cdp.waitForJs('form closed after Cancel', `!document.querySelector('#cal-title')`, 8000);
    await clickButton(cdp, 'Event', 'document.querySelector(".calhead")');
    await cdp.waitForJs('create form reopened', `!!document.querySelector('#cal-title') && !!document.querySelector('#cal-invitees')`, 10000);
    await typeInto(cdp, '#cal-title', 'Intro call with Ana');
    await typeInto(cdp, '#cal-invitees', 'adrian@tuci.dev, ana@acme.studio');
    await typeInto(cdp, '#cal-start', `${futureKey}T09:00`);
    await typeInto(cdp, '#cal-end', `${futureKey}T09:30`);
    await sleep(200);
    const formState = await cdp.evaluate(`(() => ({
      title: document.querySelector('#cal-title')?.value ?? '',
      invitees: document.querySelector('#cal-invitees')?.value ?? '',
      start: document.querySelector('#cal-start')?.value ?? '',
      end: document.querySelector('#cal-end')?.value ?? '',
      label: document.querySelector('label[for="cal-invitees"]')?.textContent?.trim() ?? '',
    }))()`);
    check(
      'create form shows the "Invitați" label with the typed emails',
      formState.label === 'Invitați' &&
        formState.title === 'Intro call with Ana' &&
        formState.invitees === 'adrian@tuci.dev, ana@acme.studio' &&
        formState.start === `${futureKey}T09:00` &&
        formState.end === `${futureKey}T09:30`,
      JSON.stringify(formState),
    );
    await cdp.screenshot(SHOTS.form);
    check('screenshot of the create form with invitees written', existsSync(SHOTS.form), SHOTS.form);

    await clickButton(cdp, 'Create event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'create notice',
      `!document.querySelector('#cal-title') && document.querySelector('[role="status"]')?.textContent === 'Event created. Invitation emailed to 2 invitees.'`,
      12000,
    );
    const createNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'create notice says the invitation was emailed to both invitees',
      createNotice === 'Event created. Invitation emailed to 2 invitees.',
      createNotice,
    );
    await cdp.waitForJs(
      'Upcoming card for the new event',
      `[...document.querySelectorAll('.upcoming .upcard')].some(card => card.textContent.includes('Intro call with Ana'))`,
      12000,
    );
    const upcomingCard = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.upcoming .upcard')].find(c => c.textContent.includes('Intro call with Ana'));
      return {
        title: card?.querySelector('.t')?.textContent?.trim() ?? '',
        lines: [...(card?.querySelectorAll('.s') ?? [])].map(el => el.textContent.trim()),
        icon: !!card?.querySelector('svg'),
      };
    })()`);
    check(
      'Upcoming rail lists the invitees under the event',
      upcomingCard.lines.some(line => line.includes('Invitați: adrian@tuci.dev, ana@acme.studio')) && upcomingCard.icon,
      JSON.stringify(upcomingCard),
    );
    const tile = await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Intro call with Ana'));
      return {
        found: !!tile,
        title: tile?.getAttribute('title') ?? '',
        icons: tile ? tile.querySelectorAll('svg').length : 0,
      };
    })()`);
    check(
      'grid tile marks the event as having invitees (icon + tooltip)',
      tile.found && tile.title.includes('2 invitees') && tile.icons >= 1,
      JSON.stringify(tile),
    );
    await cdp.screenshot(SHOTS.sent);
    check('screenshot after create (notice + Upcoming invitees) written', existsSync(SHOTS.sent), SHOTS.sent);

    const createSends = await newSent();
    const createMail = createSends[0];
    const createIcs = createMail?.attachments?.[0]?.text ?? '';
    check(
      'create emailed one Sent copy with invite.ics (METHOD:REQUEST, ORGANIZER, both ATTENDEEs)',
      createSends.length === 1 &&
        createMail.visibleInApi &&
        createMail.from === OWNER_EMAIL &&
        createMail.subject === 'Invitation: Intro call with Ana' &&
        sameList(sorted(createMail.to), ['adrian@tuci.dev', 'ana@acme.studio']) &&
        createMail.attachments.length === 1 &&
        createMail.attachments[0].filename === 'invite.ics' &&
        createMail.attachments[0].mimeType === 'text/calendar' &&
        icsLine(createIcs, 'METHOD') === 'METHOD:REQUEST' &&
        icsLine(createIcs, 'ORGANIZER') === `ORGANIZER;CN=${OWNER_NAME}:mailto:${OWNER_EMAIL}` &&
        sameList(sorted(icsAttendees(createIcs)), ['adrian@tuci.dev', 'ana@acme.studio']) &&
        icsLine(createIcs, 'SEQUENCE') === 'SEQUENCE:0',
      JSON.stringify({
        subject: createMail?.subject,
        to: createMail?.to,
        attachment: createMail?.attachments?.[0]?.filename,
        method: icsLine(createIcs, 'METHOD'),
        sequence: icsLine(createIcs, 'SEQUENCE'),
      }),
    );

    // =====================================================================
    // 2. Edit from the occurrence editor: retitle + replace one invitee
    // =====================================================================
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Intro call with Ana'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('occurrence editor', `!!document.querySelector('#occ-title') && !!document.querySelector('#occ-invitees')`, 10000);
    const editorPrefill = await cdp.evaluate(`document.querySelector('#occ-invitees')?.value ?? ''`);
    check(
      'event editor pre-fills Invitați with the stored invitees',
      editorPrefill === 'adrian@tuci.dev, ana@acme.studio',
      editorPrefill,
    );
    const editorFields = await cdp.evaluate(`(() => ({
      hasTemplate: !!document.querySelector('#occ-template'),
      hasDescription: !!document.querySelector('#occ-description'),
      hasLocation: !!document.querySelector('#occ-location'),
      hasNote: !!document.querySelector('#occ-email-note'),
      hasSaveTemplate: !!document.querySelector('#occ-save-template'),
    }))()`);
    check(
      'event editor exposes content template, description, location, invitation note + Save as template',
      editorFields.hasTemplate && editorFields.hasDescription && editorFields.hasLocation && editorFields.hasNote && editorFields.hasSaveTemplate,
      JSON.stringify(editorFields),
    );
    await typeInto(cdp, '#occ-title', 'Intro call with Ana (moved)');
    await typeInto(cdp, '#occ-invitees', 'adrian@tuci.dev, bogdan@example.com');
    await clickButton(cdp, 'Save event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'update notice',
      `!document.querySelector('#occ-title') && document.querySelector('[role="status"]')?.textContent === 'Event updated. Invitation update emailed to 2 invitees; cancellation emailed to 1 invitee.'`,
      12000,
    );
    const updateNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'update notice mentions the invitation update and the cancellation for the removed invitee',
      updateNotice === 'Event updated. Invitation update emailed to 2 invitees; cancellation emailed to 1 invitee.',
      updateNotice,
    );
    await cdp.waitForJs(
      'grid tile retitled',
      `[...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Intro call with Ana (moved)'))`,
      12000,
    );
    const updateSends = await newSent();
    const requestMail = updateSends.find(mail => mail.subject.startsWith('Invitation:'));
    const cancelMail = updateSends.find(mail => mail.subject.startsWith('Cancelled:'));
    const requestIcs = requestMail?.attachments?.[0]?.text ?? '';
    const cancelIcs = cancelMail?.attachments?.[0]?.text ?? '';
    check(
      'edit emailed REQUEST (SEQUENCE 1) to the new list + CANCEL (SEQUENCE 1) to the removed invitee',
      updateSends.length === 2 &&
        requestMail?.subject === 'Invitation: Intro call with Ana (moved)' &&
        sameList(sorted(requestMail?.to ?? []), ['adrian@tuci.dev', 'bogdan@example.com']) &&
        requestMail?.attachments?.[0]?.filename === 'invite.ics' &&
        icsLine(requestIcs, 'METHOD') === 'METHOD:REQUEST' &&
        icsLine(requestIcs, 'SEQUENCE') === 'SEQUENCE:1' &&
        sameList(sorted(icsAttendees(requestIcs)), ['adrian@tuci.dev', 'bogdan@example.com']) &&
        cancelMail?.subject === 'Cancelled: Intro call with Ana (moved)' &&
        sameList(cancelMail?.to ?? [], ['ana@acme.studio']) &&
        cancelMail?.attachments?.[0]?.filename === 'cancel.ics' &&
        icsLine(cancelIcs, 'METHOD') === 'METHOD:CANCEL' &&
        icsLine(cancelIcs, 'STATUS') === 'STATUS:CANCELLED' &&
        icsLine(cancelIcs, 'SEQUENCE') === 'SEQUENCE:1' &&
        sameList(icsAttendees(cancelIcs), ['ana@acme.studio']),
      JSON.stringify(updateSends.map(mail => ({subject: mail.subject, to: mail.to, attachment: mail.attachments[0]?.filename}))),
    );

    // =====================================================================
    // 3. Delete with a confirmation dialog + notify checkbox (default on)
    // =====================================================================
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Intro call with Ana (moved)'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('occurrence editor for delete', `!!document.querySelector('#occ-title')`, 10000);
    await clickSelector(cdp, '#occ-delete-event');
    await cdp.waitForJs('delete confirmation dialog', `!!document.querySelector('[data-modal="delete-event"]')`, 8000);
    const deleteDialog = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="delete-event"]');
      return {
        heading: modal?.querySelector('.modal-head h2')?.textContent?.trim() ?? '',
        text: modal?.textContent ?? '',
        notify: modal?.querySelector('#delete-notify')?.checked ?? null,
        hasSeriesWarning: modal?.textContent?.includes('whole series') ?? false,
        eventStillInGrid: [...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Intro call with Ana')),
      };
    })()`);
    check(
      'Delete event opens a confirmation dialog: single-event copy, notify checkbox checked by default, event still present until confirmed',
      deleteDialog.heading === 'Delete event' &&
        deleteDialog.text.includes('permanently deletes the event') &&
        deleteDialog.notify === true &&
        deleteDialog.hasSeriesWarning === false &&
        deleteDialog.eventStillInGrid === true,
      JSON.stringify(deleteDialog),
    );
    await cdp.screenshot(SHOTS.deleteConfirm);
    check('screenshot of the delete confirmation dialog', existsSync(SHOTS.deleteConfirm), SHOTS.deleteConfirm);
    await clickSelector(cdp, '#delete-confirm');
    await cdp.waitForJs(
      'delete notice',
      `!document.querySelector('#occ-title') && !document.querySelector('[data-modal="delete-event"]') && document.querySelector('[role="status"]')?.textContent === 'Event deleted — cancellation sent to 2 invitees'`,
      12000,
    );
    const deleteNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'delete notice says the cancellation was sent to both invitees',
      deleteNotice === 'Event deleted — cancellation sent to 2 invitees',
      deleteNotice,
    );
    await cdp.waitForJs(
      'tile gone',
      `![...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Intro call with Ana'))`,
      12000,
    );
    const deleteSends = await newSent();
    const deleteMail = deleteSends[0];
    const deleteIcs = deleteMail?.attachments?.[0]?.text ?? '';
    check(
      'delete emailed CANCEL (SEQUENCE 2, cancel.ics) to both current invitees',
      deleteSends.length === 1 &&
        deleteMail?.subject === 'Cancelled: Intro call with Ana (moved)' &&
        sameList(sorted(deleteMail?.to ?? []), ['adrian@tuci.dev', 'bogdan@example.com']) &&
        deleteMail?.attachments?.[0]?.filename === 'cancel.ics' &&
        icsLine(deleteIcs, 'METHOD') === 'METHOD:CANCEL' &&
        icsLine(deleteIcs, 'STATUS') === 'STATUS:CANCELLED' &&
        icsLine(deleteIcs, 'SEQUENCE') === 'SEQUENCE:2' &&
        sameList(sorted(icsAttendees(deleteIcs)), ['adrian@tuci.dev', 'bogdan@example.com']),
      JSON.stringify({count: deleteSends.length, subject: deleteMail?.subject, to: deleteMail?.to, sequence: icsLine(deleteIcs, 'SEQUENCE')}),
    );
    check('deleted event is gone from the API', (await listEvents()).every(item => !item.title.includes('Intro call with Ana')));

    // =====================================================================
    // 4. Content templates: create, apply, invitation note, save from editor
    // =====================================================================
    console.log('\ncontent templates UI');
    await clickSelector(cdp, '#new-template');
    await cdp.waitForJs('template editor modal', `!!document.querySelector('[data-modal="template-editor"]')`, 8000);
    const templateModalEmpty = await cdp.evaluate(`(() => ({
      heading: document.querySelector('[data-modal="template-editor"] .modal-head h2')?.textContent?.trim() ?? '',
      name: document.querySelector('#tpl-name')?.value ?? '',
      fields: ['#tpl-name','#tpl-title','#tpl-location','#tpl-description','#tpl-email-note','#tpl-duration'].every(sel => !!document.querySelector(sel)),
    }))()`);
    check(
      'New template opens the template editor modal with all fields empty',
      templateModalEmpty.heading === 'New content template' && templateModalEmpty.fields && templateModalEmpty.name === '',
      JSON.stringify(templateModalEmpty),
    );
    await typeInto(cdp, '#tpl-name', 'Intro call — 45 min');
    await typeInto(cdp, '#tpl-title', 'Intro call (template)');
    await typeInto(cdp, '#tpl-location', 'Google Meet');
    await typeInto(cdp, '#tpl-description', 'Quick intro call.');
    await typeInto(cdp, '#tpl-email-note', 'Please share your domain before the call.');
    await typeInto(cdp, '#tpl-duration', '45');
    await cdp.screenshot(SHOTS.templateEditor);
    check('screenshot of the content template editor', existsSync(SHOTS.templateEditor), SHOTS.templateEditor);
    await clickSelector(cdp, '#tpl-save');
    await cdp.waitForJs('template modal closed', `!document.querySelector('[data-modal="template-editor"]')`, 8000);
    await waitFor(async () => (await listTemplates()).some(t => t.name === 'Intro call — 45 min'), 'template saved via API');
    await cdp.waitForJs(
      'template row in aside',
      `[...document.querySelectorAll('.tpl-row')].some(el => el.textContent.includes('Intro call — 45 min'))`,
      8000,
    );
    const savedTemplate = (await listTemplates()).find(t => t.name === 'Intro call — 45 min');
    check(
      'template saved with title/description/location/emailNote/duration and listed in the side panel',
      savedTemplate?.title === 'Intro call (template)' &&
        savedTemplate?.description === 'Quick intro call.' &&
        savedTemplate?.location === 'Google Meet' &&
        savedTemplate?.emailNote === 'Please share your domain before the call.' &&
        savedTemplate?.durationMinutes === 45,
      JSON.stringify(savedTemplate),
    );

    // New event with the template applied.
    await clickSelector(cdp, '#cal-new-event');
    await cdp.waitForJs('create form for template event', `!!document.querySelector('#cal-template')`, 10000);
    await selectOption(cdp, '#cal-template', savedTemplate.id);
    const afterApply = await cdp.evaluate(`(() => ({
      title: document.querySelector('#cal-title')?.value ?? '',
      location: document.querySelector('#cal-location')?.value ?? '',
      description: document.querySelector('#cal-description')?.value ?? '',
      note: document.querySelector('#cal-email-note')?.value ?? '',
    }))()`);
    check(
      'selecting a content template prefills title, location, description and invitation note',
      afterApply.title === 'Intro call (template)' &&
        afterApply.location === 'Google Meet' &&
        afterApply.description === 'Quick intro call.' &&
        afterApply.note === 'Please share your domain before the call.',
      JSON.stringify(afterApply),
    );
    // Selecting Custom keeps the current values (does not wipe them).
    await selectOption(cdp, '#cal-template', '');
    const afterCustom = await cdp.evaluate(`document.querySelector('#cal-title')?.value ?? ''`);
    check('selecting "Custom" keeps the prefilled values', afterCustom === 'Intro call (template)', afterCustom);
    await selectOption(cdp, '#cal-template', savedTemplate.id);
    await typeInto(cdp, '#cal-start', `${futureKey}T09:00`);
    const templateEnd = await cdp.evaluate(`document.querySelector('#cal-end')?.value ?? ''`);
    check(
      'template duration sets the end time from the start (45 min -> 09:45)',
      templateEnd === `${futureKey}T09:45`,
      templateEnd,
    );
    await typeInto(cdp, '#cal-invitees', 'tpl@example.com');
    await cdp.screenshot(SHOTS.templateApplied);
    check('screenshot of the create form with a template applied', existsSync(SHOTS.templateApplied), SHOTS.templateApplied);
    await clickButton(cdp, 'Create event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'template event notice',
      `!document.querySelector('#cal-title') && document.querySelector('[role="status"]')?.textContent === 'Event created. Invitation emailed to 1 invitee.'`,
      12000,
    );
    await cdp.waitForJs(
      'template event tile',
      `[...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Intro call (template)'))`,
      12000,
    );
    const templateSend = (await newSent())[0];
    const templateIcs = templateSend?.attachments?.[0]?.text ?? '';
    const templateStartMs = Date.parse(atLocal(futureKey, 9, 0));
    check(
      'template event invite carries the note in the email body (after the description) and NOT in ICS DESCRIPTION; duration 45 min',
      templateSend?.subject === 'Invitation: Intro call (template)' &&
        sameList(templateSend?.to ?? [], ['tpl@example.com']) &&
        templateSend?.text?.includes('Quick intro call.') === true &&
        templateSend?.text?.includes('Note: Please share your domain before the call.') === true &&
        templateSend.text.indexOf('Quick intro call.') < templateSend.text.indexOf('Note: Please share your domain') &&
        icsLine(templateIcs, 'DESCRIPTION') === 'DESCRIPTION:Quick intro call.' &&
        !templateIcs.includes('Please share your domain before the call.') &&
        icsLine(templateIcs, 'DTSTART') === `DTSTART:${icsUtc(templateStartMs)}` &&
        icsLine(templateIcs, 'DTEND') === `DTEND:${icsUtc(templateStartMs + 45 * 60 * 1000)}`,
      JSON.stringify({
        subject: templateSend?.subject,
        to: templateSend?.to,
        text: templateSend?.text?.slice(0, 300),
        description: icsLine(templateIcs, 'DESCRIPTION'),
        dtstart: icsLine(templateIcs, 'DTSTART'),
        dtend: icsLine(templateIcs, 'DTEND'),
      }),
    );

    // Edit the event: fields prefilled, save as template from the editor.
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Intro call (template)'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('template event editor', `!!document.querySelector('#occ-title') && !!document.querySelector('#occ-email-note')`, 10000);
    const editorTemplatePrefill = await cdp.evaluate(`(() => ({
      title: document.querySelector('#occ-title')?.value ?? '',
      location: document.querySelector('#occ-location')?.value ?? '',
      description: document.querySelector('#occ-description')?.value ?? '',
      note: document.querySelector('#occ-email-note')?.value ?? '',
    }))()`);
    check(
      'event editor pre-fills location, description and invitation note from the saved event',
      editorTemplatePrefill.title === 'Intro call (template)' &&
        editorTemplatePrefill.location === 'Google Meet' &&
        editorTemplatePrefill.description === 'Quick intro call.' &&
        editorTemplatePrefill.note === 'Please share your domain before the call.',
      JSON.stringify(editorTemplatePrefill),
    );
    await clickSelector(cdp, '#occ-save-template');
    await cdp.waitForJs('inline save-template input', `!!document.querySelector('#occ-template-name')`, 6000);
    await typeInto(cdp, '#occ-template-name', 'Follow-up call');
    await clickSelector(cdp, '#occ-template-save');
    const followUpTemplate = await waitFor(
      async () => (await listTemplates()).find(t => t.name === 'Follow-up call'),
      'template saved from the event editor',
    );
    check(
      '"Save as template" from the event editor stores the event content + duration',
      followUpTemplate?.title === 'Intro call (template)' &&
        followUpTemplate?.description === 'Quick intro call.' &&
        followUpTemplate?.location === 'Google Meet' &&
        followUpTemplate?.emailNote === 'Please share your domain before the call.' &&
        followUpTemplate?.durationMinutes === 45,
      JSON.stringify(followUpTemplate),
    );
    await cdp.waitForJs(
      'applied template selected after saving',
      `document.querySelector('#occ-template')?.value === ${JSON.stringify(followUpTemplate.id)}`,
      8000,
    );
    check('saving a template from the editor selects it as the applied template', true);
    // Close the editor without saving.
    await cdp.evaluate(`document.querySelector('#occ-title')?.closest('form')?.querySelector('button[aria-label="Close"]')?.click()`);
    await cdp.waitForJs('editor closed', `!document.querySelector('#occ-title')`, 8000);

    // Manage templates: edit then two-step delete the first template.
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.tpl-row')].find(el => el.textContent.includes('Intro call — 45 min'));
      if (!row) return false;
      row.click();
      return true;
    })()`);
    await cdp.waitForJs('edit template modal', `!!document.querySelector('[data-modal="template-editor"]') && document.querySelector('#tpl-name')?.value === 'Intro call — 45 min'`, 8000);
    await typeInto(cdp, '#tpl-name', 'Intro call — 45 min (edited)');
    await clickSelector(cdp, '#tpl-save');
    await cdp.waitForJs('template edit modal closed', `!document.querySelector('[data-modal="template-editor"]')`, 8000);
    await waitFor(
      async () => (await listTemplates()).some(t => t.name === 'Intro call — 45 min (edited)'),
      'template renamed via API',
    );
    await cdp.waitForJs(
      'renamed template row',
      `[...document.querySelectorAll('.tpl-row')].some(el => el.textContent.includes('Intro call — 45 min (edited)'))`,
      8000,
    );
    check('editing a template from the side panel saves the new name', true);
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.tpl-row')].find(el => el.textContent.includes('Intro call — 45 min (edited)'));
      if (!row) return false;
      row.click();
      return true;
    })()`);
    await cdp.waitForJs('delete template modal', `!!document.querySelector('#tpl-delete')`, 8000);
    await clickSelector(cdp, '#tpl-delete');
    await cdp.waitForJs('template delete confirmation', `!!document.querySelector('#tpl-delete-confirm')`, 6000);
    await clickSelector(cdp, '#tpl-delete-confirm');
    await cdp.waitForJs('template delete modal closed', `!document.querySelector('[data-modal="template-editor"]')`, 8000);
    await waitFor(
      async () => (await listTemplates()).every(t => !t.name.startsWith('Intro call — 45 min')),
      'template deleted via API',
    );
    await cdp.waitForJs(
      'deleted template row gone',
      `![...document.querySelectorAll('.tpl-row')].some(el => el.textContent.includes('Intro call — 45 min'))`,
      8000,
    );
    check('two-step delete removes the template from the list and API (Follow-up call kept)', (await listTemplates()).some(t => t.name === 'Follow-up call'));

    // Silent delete: open the template event, untick "Notify attendees".
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Intro call (template)'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('editor for silent delete', `!!document.querySelector('#occ-title')`, 10000);
    await clickSelector(cdp, '#occ-delete-event');
    await cdp.waitForJs('delete dialog for silent delete', `!!document.querySelector('#delete-notify')`, 8000);
    await setCheckbox(cdp, '#delete-notify', false);
    const silentDialog = await cdp.evaluate(`(() => ({
      checked: document.querySelector('#delete-notify')?.checked ?? null,
      hint: document.querySelector('[data-modal="delete-event"]')?.textContent ?? '',
    }))()`);
    check(
      'delete dialog lets the owner untick "Notify attendees"',
      silentDialog.checked === false && silentDialog.hint.includes('Untick to delete silently'),
      JSON.stringify(silentDialog),
    );
    await clickSelector(cdp, '#delete-confirm');
    await cdp.waitForJs(
      'silent delete notice',
      `!document.querySelector('#occ-title') && !document.querySelector('[data-modal="delete-event"]') && document.querySelector('[role="status"]')?.textContent === 'Event deleted'`,
      12000,
    );
    const silentNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check('silent delete notice is exactly "Event deleted"', silentNotice === 'Event deleted', silentNotice);
    check('silent delete sent no CANCEL email', (await newSent()).length === 0);
    await cdp.waitForJs(
      'template event tile gone',
      `![...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Intro call (template)'))`,
      12000,
    );

    // =====================================================================
    // 5. Recurring series: cancel one occurrence vs delete entire series
    // =====================================================================
    console.log('\nrecurring series UI');
    const seriesStart = atLocal(futureKey, 11, 0);
    const seriesEnd = atLocal(futureKey, 11, 30);
    const seriesCreate = await api('/api/calendar/events', {
      method: 'POST',
      body: {
        title: 'Weekly sync',
        startsAt: seriesStart,
        endsAt: seriesEnd,
        timezone: TZ,
        rrule: 'FREQ=WEEKLY;COUNT=3',
        attendees: ['team@example.com'],
      },
    });
    requireCondition(seriesCreate.status === 201, `series create failed: ${JSON.stringify(seriesCreate.body)}`);
    const seriesId = seriesCreate.body.id;
    const seriesInvite = (await newSent())[0];
    check('recurring series create emailed one invite', seriesInvite?.subject === 'Invitation: Weekly sync');
    // The series was created through the API (not the form), so reload the
    // calendar to pick it up, then move the month grid to the event's month.
    await go(cdp, `${base}/calendar`);
    await cdp.waitForJs(
      'calendar reloaded for the series',
      `!!document.querySelector('.calgrid') && !!document.querySelector('.calhead')`,
      20000,
    );
    if (futureMonthLabel !== todayMonthLabel) {
      await clickSelector(cdp, '#cal-next');
      await cdp.waitForJs(
        'month grid on the future event month',
        `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(futureMonthLabel)}`,
        10000,
      );
    }
    await cdp.waitForJs(
      'series tile in the grid',
      `[...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Weekly sync'))`,
      12000,
    );
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Weekly sync'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('recurring occurrence editor', `!!document.querySelector('#occ-title') && !!document.querySelector('#occ-cancel-instance') && !!document.querySelector('#occ-delete-series')`, 10000);
    const recurringEditor = await cdp.evaluate(`(() => ({
      hasCancelOccurrence: !!document.querySelector('#occ-cancel-instance'),
      hasDeleteSeries: !!document.querySelector('#occ-delete-series'),
      hasDeleteEvent: !!document.querySelector('#occ-delete-event'),
      cancelLabel: document.querySelector('#occ-cancel-instance')?.textContent?.trim() ?? '',
      deleteLabel: document.querySelector('#occ-delete-series')?.textContent?.trim() ?? '',
      hint: document.querySelector('#occ-title')?.closest('form')?.textContent ?? '',
    }))()`);
    check(
      'recurring occurrence editor separates "Cancel this occurrence" from "Delete entire series"',
      recurringEditor.hasCancelOccurrence &&
        recurringEditor.hasDeleteSeries &&
        recurringEditor.hasDeleteEvent === false &&
        recurringEditor.cancelLabel === 'Cancel this occurrence' &&
        recurringEditor.deleteLabel === 'Delete entire series' &&
        recurringEditor.hint.includes('hides only this date') &&
        recurringEditor.hint.includes('permanently removes every occurrence'),
      JSON.stringify({cancelLabel: recurringEditor.cancelLabel, deleteLabel: recurringEditor.deleteLabel, hasDeleteEvent: recurringEditor.hasDeleteEvent}),
    );
    await clickSelector(cdp, '#occ-cancel-instance');
    await cdp.waitForJs(
      'cancel occurrence notice',
      `!document.querySelector('#occ-title') && document.querySelector('[role="status"]')?.textContent === 'Occurrence cancelled — the rest of the series stays.'`,
      12000,
    );
    const cancelOccurrenceNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'Cancel this occurrence hides the instance and says the rest of the series stays',
      cancelOccurrenceNotice === 'Occurrence cancelled — the rest of the series stays.',
      cancelOccurrenceNotice,
    );
    const afterCancelOccurrences = await waitFor(async () => {
      const items = (await listEvents()).filter(item => item.id === seriesId);
      return items.length === 2 ? items : null;
    }, 'series continues with 2 occurrences after cancelling one');
    check(
      'cancelling one occurrence keeps the series (2 of 3 occurrences, cancelled date gone, no email)',
      afterCancelOccurrences.length === 2 &&
        afterCancelOccurrences.every(item => item.startsAt !== seriesStart) &&
        (await newSent()).length === 0,
      JSON.stringify(afterCancelOccurrences.map(item => item.startsAt)),
    );
    // Open a remaining occurrence (navigate to the next month if the other
    // occurrences live there) and delete the whole series.
    let openedSeries = false;
    for (let attempt = 0; attempt < 2 && !openedSeries; attempt += 1) {
      openedSeries = await cdp.evaluate(`(() => {
        const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Weekly sync'));
        if (!tile) return false;
        tile.click();
        return true;
      })()`);
      if (!openedSeries) {
        await clickSelector(cdp, '#cal-next');
        await sleep(500);
        await cdp.waitForJs('next month grid', `!!document.querySelector('.grid')`, 8000);
        await sleep(500);
      }
    }
    requireCondition(openedSeries, 'could not find a remaining series occurrence tile in the grid');
    await cdp.waitForJs('series occurrence editor for series delete', `!!document.querySelector('#occ-delete-series')`, 10000);
    await clickSelector(cdp, '#occ-delete-series');
    await cdp.waitForJs('series delete dialog', `!!document.querySelector('[data-modal="delete-event"]')`, 8000);
    const seriesDialog = await cdp.evaluate(`(() => {
      const modal = document.querySelector('[data-modal="delete-event"]');
      return {
        heading: modal?.querySelector('.modal-head h2')?.textContent?.trim() ?? '',
        text: modal?.textContent ?? '',
        notify: modal?.querySelector('#delete-notify')?.checked ?? null,
        hasCancelShortcut: !!modal?.querySelector('#delete-cancel-occurrence'),
      };
    })()`);
    check(
      'Delete entire series dialog warns about the whole series, points to "Cancel this occurrence instead" and keeps notify checked',
      seriesDialog.heading === 'Delete entire series' &&
        seriesDialog.text.includes('whole series') &&
        seriesDialog.text.includes('every occurrence, including cancelled or modified ones') &&
        seriesDialog.hasCancelShortcut &&
        seriesDialog.notify === true,
      JSON.stringify(seriesDialog),
    );
    await cdp.screenshot(SHOTS.deleteSeries);
    check('screenshot of the delete-series confirmation dialog', existsSync(SHOTS.deleteSeries), SHOTS.deleteSeries);
    await clickSelector(cdp, '#delete-confirm');
    await cdp.waitForJs(
      'series delete notice',
      `!document.querySelector('#occ-title') && !document.querySelector('[data-modal="delete-event"]') && document.querySelector('[role="status"]')?.textContent === 'Series deleted — cancellation sent to 1 invitee'`,
      12000,
    );
    const seriesDeleteNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'series delete notice says the cancellation was sent to the invitee',
      seriesDeleteNotice === 'Series deleted — cancellation sent to 1 invitee',
      seriesDeleteNotice,
    );
    const seriesDeleteSends = await newSent();
    const seriesCancel = seriesDeleteSends[0];
    check(
      'delete entire series emitted one CANCEL to the series invitee and removed every occurrence + override row',
      seriesDeleteSends.length === 1 &&
        seriesCancel?.subject === 'Cancelled: Weekly sync' &&
        sameList(seriesCancel?.to ?? [], ['team@example.com']) &&
        seriesCancel?.attachments?.[0]?.filename === 'cancel.ics' &&
        icsLine(seriesCancel?.attachments?.[0]?.text ?? '', 'METHOD') === 'METHOD:CANCEL' &&
        (await listEvents()).every(item => item.id !== seriesId) &&
        db.prepare('SELECT COUNT(*) AS n FROM event_overrides WHERE event_id = ?').get(seriesId).n === 0 &&
        db.prepare('SELECT COUNT(*) AS n FROM events WHERE id = ?').get(seriesId).n === 0,
      JSON.stringify({
        sends: seriesDeleteSends.map(mail => ({subject: mail.subject, to: mail.to, attachment: mail.attachments[0]?.filename})),
        overrides: db.prepare('SELECT COUNT(*) AS n FROM event_overrides WHERE event_id = ?').get(seriesId).n,
      }),
    );
    await cdp.waitForJs(
      'no Weekly sync tiles left',
      `![...document.querySelectorAll('.grid .ev')].some(el => el.textContent.includes('Weekly sync'))`,
      10000,
    );

    // =====================================================================
    // 6. Week + Day views
    // =====================================================================
    console.log('\nweek + day views');
    await clickSelector(cdp, '#cal-today');
    await cdp.waitForJs(
      'back on the current month',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(todayMonthLabel)}`,
      10000,
    );
    // Seed today's events (two overlapping timed events, an all-day event, and
    // one past the default 20:00 grid end to prove the hour range expands).
    const weekSeed = [
      {title: 'Week standup', startsAt: atLocal(today, 10, 0), endsAt: atLocal(today, 11, 0)},
      {title: 'Week overlap', startsAt: atLocal(today, 10, 30), endsAt: atLocal(today, 11, 30)},
      {
        title: 'Week offsite',
        startsAt: atLocal(today, 0, 0),
        endsAt: atLocal(addDaysKey(today, 1), 0, 0),
        allDay: true,
        timezone: TZ,
      },
      {title: 'Evening call', startsAt: atLocal(today, 19, 0), endsAt: atLocal(today, 20, 30)},
    ];
    for (const event of weekSeed) {
      const created = await api('/api/calendar/events', {method: 'POST', body: {...event, timezone: TZ}});
      requireCondition(created.status === 201, `week seed failed: ${JSON.stringify(created.body)}`);
    }
    await clickSelector(cdp, '#view-week');
    await cdp.waitForJs(
      'week time grid with events',
      `!!document.querySelector('.tg-shell') && document.querySelectorAll('.tg-col').length === 7 && document.querySelectorAll('.tg-ev').length >= 3`,
      15000,
    );
    const weekState = await cdp.evaluate(`(() => {
      const cols = [...document.querySelectorAll('.tg-col')];
      const heads = [...document.querySelectorAll('.tg-dayhead')];
      const evs = [...document.querySelectorAll('.tg-ev')];
      const standup = evs.find(el => el.textContent.includes('Week standup'));
      const overlap = evs.find(el => el.textContent.includes('Week overlap'));
      const evening = evs.find(el => el.textContent.includes('Evening call'));
      const allDay = [...document.querySelectorAll('.tg-allday-ev')].find(el => el.textContent.includes('Week offsite'));
      const rect = el => { const r = el.getBoundingClientRect(); return {left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)}; };
      return {
        title: document.querySelector('#cal-title-label')?.textContent ?? '',
        dayHeads: heads.length,
        todayHeads: heads.filter(el => el.classList.contains('today')).length,
        cols: cols.length,
        todayCols: cols.filter(el => el.classList.contains('today')).length,
        standup: standup ? rect(standup) : null,
        overlap: overlap ? rect(overlap) : null,
        evening: evening ? rect(evening) : null,
        standupCol: standup?.closest('.tg-col')?.getBoundingClientRect().left ?? null,
        allDay: !!allDay,
        times: [...document.querySelectorAll('.tg-time')].map(el => el.textContent.trim()),
        hint: document.querySelector('.tg-hint')?.textContent ?? '',
      };
    })()`);
    check(
      'Week view: 7 Monday-first columns, today highlighted, week range title, all-day row + events visible',
      weekState.title === weekRangeLabelFor(today) &&
        weekState.dayHeads === 7 &&
        weekState.todayHeads === 1 &&
        weekState.cols === 7 &&
        weekState.todayCols === 1 &&
        weekState.allDay === true &&
        !!weekState.standup &&
        !!weekState.overlap &&
        !!weekState.evening,
      JSON.stringify(weekState),
    );
    check(
      'Week view positions events by start/end and lays overlaps side-by-side (10:00 vs 10:30 shifted 24px, different left edges)',
      weekState.standup &&
        weekState.overlap &&
        Math.abs(weekState.overlap.top - weekState.standup.top - 24) <= 2 &&
        weekState.standup.width < 140 &&
        weekState.overlap.width < 140 &&
        weekState.overlap.left > weekState.standup.left + weekState.standup.width - 4,
      JSON.stringify({standup: weekState.standup, overlap: weekState.overlap}),
    );
    check(
      'Week view hour range expands to include an 19:00–20:30 event (08:00 … 20:00 rows)',
      weekState.times[0] === '08:00' && weekState.times.includes('20:00') && weekState.times.length === 13,
      JSON.stringify(weekState.times),
    );
    await cdp.screenshot(SHOTS.week);
    check('screenshot of the Week view', existsSync(SHOTS.week), SHOTS.week);

    // Click an empty slot (Monday 14:00) -> prefilled New event -> create.
    const mondayKey = addDaysKey(today, -weekdayMon0(today));
    await scrollIntoView(cdp, `.tg-col[data-day="${mondayKey}"]`);
    const mondayCol = await rectOf(cdp, `.tg-col[data-day="${mondayKey}"]`);
    // Default grid starts at 08:00; 14:00 is 6 hours down, +12px into the row.
    await mouseClick(cdp, mondayCol.left + mondayCol.width / 2, mondayCol.top + 6 * 48 + 12);
    await cdp.waitForJs('prefilled New event from week slot', `!!document.querySelector('#cal-title') && !!document.querySelector('#cal-start')`, 10000);
    const prefilled = await cdp.evaluate(`(() => ({
      title: document.querySelector('#cal-title')?.value ?? '',
      start: document.querySelector('#cal-start')?.value ?? '',
      end: document.querySelector('#cal-end')?.value ?? '',
    }))()`);
    check(
      'clicking an empty week slot pre-fills New event with that day + snapped time and a 1-hour default',
      prefilled.title === '' &&
        prefilled.start === `${mondayKey}T14:00` &&
        prefilled.end === `${mondayKey}T15:00`,
      JSON.stringify({mondayKey, ...prefilled}),
    );
    await typeInto(cdp, '#cal-title', 'Week slot event');
    await clickButton(cdp, 'Create event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'week slot event created',
      `!document.querySelector('#cal-title') && document.querySelector('[role="status"]')?.textContent === 'Event created.' && [...document.querySelectorAll('.tg-ev')].some(el => el.textContent.includes('Week slot event'))`,
      12000,
    );
    const weekSlotEvent = (await listEvents()).find(item => item.title === 'Week slot event');
    check(
      'week slot click created a real 60-min event at Monday 14:00 and it appears in the week grid',
      weekSlotEvent?.startsAt === atLocal(mondayKey, 14, 0) &&
        weekSlotEvent?.endsAt === atLocal(mondayKey, 15, 0),
      JSON.stringify(weekSlotEvent),
    );

    // Click an event tile -> existing occurrence editor.
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.tg-ev')].find(el => el.textContent.includes('Week standup'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('week event editor', `!!document.querySelector('#occ-title')`, 10000);
    const weekEditorTitle = await cdp.evaluate(`document.querySelector('#occ-title')?.value ?? ''`);
    check('clicking a week event opens the existing occurrence editor', weekEditorTitle === 'Week standup', weekEditorTitle);
    await cdp.evaluate(`document.querySelector('#occ-title')?.closest('form')?.querySelector('button[aria-label="Close"]')?.click()`);
    await cdp.waitForJs('week editor closed', `!document.querySelector('#occ-title')`, 8000);

    // Prev / Next / Today in Week view.
    const weekTitle = weekState.title;
    await clickSelector(cdp, '#cal-next');
    await cdp.waitForJs(
      'next week',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(weekRangeLabelFor(addDaysKey(today, 7)))}`,
      10000,
    );
    await cdp.waitForJs(
      'next week has no seeded events',
      `![...document.querySelectorAll('.tg-ev')].some(el => el.textContent.includes('Week standup'))`,
      10000,
    );
    check('Week view Next moves one week forward and loads that week’s events', true);
    await clickSelector(cdp, '#cal-today');
    await cdp.waitForJs(
      'today restores the current week',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(weekTitle)} && [...document.querySelectorAll('.tg-ev')].some(el => el.textContent.includes('Week standup'))`,
      10000,
    );
    await clickSelector(cdp, '#cal-prev');
    await cdp.waitForJs(
      'previous week',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(weekRangeLabelFor(addDaysKey(today, -7)))}`,
      10000,
    );
    check('Week view Today + Prev navigate correctly', true);
    await clickSelector(cdp, '#cal-today');
    await cdp.waitForJs(
      'back to current week',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(weekTitle)}`,
      10000,
    );

    // Day view: click today's header in the week grid.
    await clickSelector(cdp, '.tg-dayhead.today');
    await cdp.waitForJs(
      'day view',
      `!!document.querySelector('.tg-shell') && document.querySelectorAll('.tg-col').length === 1 && document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(longDateLabel(today))}`,
      12000,
    );
    await cdp.waitForJs(
      'day view events',
      `[...document.querySelectorAll('.tg-ev')].some(el => el.textContent.includes('Week standup')) && [...document.querySelectorAll('.tg-ev')].some(el => el.textContent.includes('Evening call')) && [...document.querySelectorAll('.tg-allday-ev')].some(el => el.textContent.includes('Week offsite'))`,
      10000,
    );
    const dayState = await cdp.evaluate(`(() => ({
      title: document.querySelector('#cal-title-label')?.textContent ?? '',
      cols: document.querySelectorAll('.tg-col').length,
      heads: document.querySelectorAll('.tg-dayhead').length,
      hasStandup: [...document.querySelectorAll('.tg-ev')].some(el => el.textContent.includes('Week standup')),
      hasOffsite: [...document.querySelectorAll('.tg-allday-ev')].some(el => el.textContent.includes('Week offsite')),
    }))()`);
    check(
      'Day view shows one day column with its timed + all-day events and the day title',
      dayState.title === longDateLabel(today) &&
        dayState.cols === 1 &&
        dayState.heads === 1 &&
        dayState.hasStandup &&
        dayState.hasOffsite,
      JSON.stringify(dayState),
    );
    await cdp.screenshot(SHOTS.day);
    check('screenshot of the Day view', existsSync(SHOTS.day), SHOTS.day);

    // Day view: click an empty slot at 15:00 -> prefilled -> Cancel; click event -> editor.
    await scrollIntoView(cdp, '.tg-col');
    const dayCol = await rectOf(cdp, '.tg-col');
    await mouseClick(cdp, dayCol.left + dayCol.width / 2, dayCol.top + 7 * 48 + 12);
    await cdp.waitForJs('prefilled New event from day slot', `!!document.querySelector('#cal-title') && !!document.querySelector('#cal-start')`, 10000);
    const dayPrefill = await cdp.evaluate(`(() => ({
      start: document.querySelector('#cal-start')?.value ?? '',
      end: document.querySelector('#cal-end')?.value ?? '',
      dayTitle: document.querySelector('form')?.textContent?.includes(${JSON.stringify(longDateLabel(today))}) ?? false,
    }))()`);
    check(
      'clicking an empty day slot pre-fills New event with that day + snapped time (1 h default)',
      dayPrefill.start === `${today}T15:00` && dayPrefill.end === `${today}T16:00`,
      JSON.stringify(dayPrefill),
    );
    await clickButton(cdp, 'Cancel', 'document.querySelector("form")');
    await cdp.waitForJs('day create form closed', `!document.querySelector('#cal-title')`, 8000);
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.tg-ev')].find(el => el.textContent.includes('Week standup'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('day event editor', `!!document.querySelector('#occ-title')`, 10000);
    check('clicking a day event opens the occurrence editor', (await cdp.evaluate(`document.querySelector('#occ-title')?.value ?? ''`)) === 'Week standup');
    await cdp.evaluate(`document.querySelector('#occ-title')?.closest('form')?.querySelector('button[aria-label="Close"]')?.click()`);
    await cdp.waitForJs('day editor closed', `!document.querySelector('#occ-title')`, 8000);

    // Day view prev / next / today.
    await clickSelector(cdp, '#cal-next');
    await cdp.waitForJs(
      'next day',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(longDateLabel(addDaysKey(today, 1)))}`,
      10000,
    );
    await clickSelector(cdp, '#cal-today');
    await cdp.waitForJs(
      'today restores the day',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(longDateLabel(today))}`,
      10000,
    );
    await clickSelector(cdp, '#cal-prev');
    await cdp.waitForJs(
      'previous day',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(longDateLabel(addDaysKey(today, -1)))}`,
      10000,
    );
    check('Day view Next / Today / Prev navigate correctly', true);
    await clickSelector(cdp, '#cal-today');
    await cdp.waitForJs(
      'back to today in day view',
      `document.querySelector('#cal-title-label')?.textContent === ${JSON.stringify(longDateLabel(today))}`,
      10000,
    );

    // Back to Month.
    await clickSelector(cdp, '#view-month');
    await cdp.waitForJs('month view restored', `!!document.querySelector('.calgrid') && !!document.querySelector('.grid .ev')`, 12000);
    check('Month · Week · Day switcher returns to the Month grid', true);

    // =====================================================================
    // 7. Booking page content + visual availability picker + /booking
    // =====================================================================
    console.log('\nbooking page content + availability picker');
    await typeInto(cdp, '#booking-title', 'Book a call with Staticlabs');
    await typeInto(cdp, '#booking-location', 'Google Meet');
    await typeInto(cdp, '#booking-description', 'A 45-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.');
    await clickSelector(cdp, '#save-booking-settings');
    await cdp.waitForJs(
      'booking settings saved note',
      `document.querySelector('#booking-settings-note')?.textContent?.includes('Booking page saved') ?? false`,
      10000,
    );
    const savedContent = (await api('/api/calendar/settings')).body;
    check(
      'booking page title/location/description saved from the side panel',
      savedContent?.bookingTitle === 'Book a call with Staticlabs' &&
        savedContent?.bookingLocation === 'Google Meet' &&
        savedContent?.bookingDescription === 'A 45-minute intro call about mail, calendar and forms on your domain.\n\nPick a slot that works for you.',
      JSON.stringify(savedContent).slice(0, 300),
    );

    // Open the visual availability picker from the header button.
    await clickSelector(cdp, '#booking-availability-button');
    await cdp.waitForJs('availability picker modal', `!!document.querySelector('[data-modal="booking-availability"]') && !!document.querySelector('.avail-cell')`, 10000);
    const initialAvail = await cdp.evaluate(`(() => ({
      summary: document.querySelector('#avail-summary')?.textContent ?? '',
      cells: document.querySelectorAll('.avail-cell').length,
      rows: document.querySelectorAll('.avail-time').length,
      painted: document.querySelectorAll('.avail-cell.on').length,
      preview: document.querySelector('#avail-preview')?.textContent ?? '',
      dayHeads: [...document.querySelectorAll('.avail-dayhead')].map(el => el.textContent.trim()),
    }))()`);
    check(
      'availability modal opens with the current schedule (Mon–Fri 09:00–17:00, 30 min), 7 day columns and a 30-min grid',
      initialAvail.summary.includes('Mon–Fri 09:00–17:00') &&
        initialAvail.summary.includes('30 min slots') &&
        initialAvail.cells === 7 * 24 &&
        initialAvail.rows === 24 &&
        initialAvail.painted === 5 * 16 &&
        initialAvail.dayHeads.length === 7 &&
        initialAvail.dayHeads[0].startsWith('Mon') &&
        initialAvail.preview.includes('09:00, 09:30'),
      JSON.stringify({summary: initialAvail.summary, cells: initialAvail.cells, rows: initialAvail.rows, painted: initialAvail.painted, preview: initialAvail.preview.slice(0, 120)}),
    );

    // Clear, then drag-paint Monday 09:00–12:00.
    await clickSelector(cdp, '#avail-clear');
    await cdp.waitForJs('cleared availability', `document.querySelectorAll('.avail-cell.on').length === 0 && document.querySelector('#avail-summary')?.textContent?.includes('No availability painted')`, 6000);
    check('Clear removes every painted cell and the save button is disabled until something is painted', await cdp.evaluate(`document.querySelector('#avail-save')?.disabled === true`));
    await scrollIntoView(cdp, '[data-day="0"][data-slot="18"]');
    const monStart = await rectOf(cdp, '[data-day="0"][data-slot="18"]');
    const monEnd = await rectOf(cdp, '[data-day="0"][data-slot="23"]');
    await mouseDrag(
      cdp,
      {x: monStart.left + monStart.width / 2, y: monStart.top + monStart.height / 2},
      {x: monEnd.left + monEnd.width / 2, y: monEnd.top + monEnd.height / 2},
    );
    const afterPaint = await cdp.evaluate(`(() => ({
      summary: document.querySelector('#avail-summary')?.textContent ?? '',
      painted: document.querySelectorAll('.avail-cell.on').length,
      preview: document.querySelector('#avail-preview')?.textContent ?? '',
    }))()`);
    check(
      'dragging across Monday 09:00–12:00 paints 6 half-hour cells and the summary/preview update live',
      afterPaint.summary.includes('Mon 09:00–12:00') &&
        afterPaint.summary.includes('30 min slots') &&
        afterPaint.painted === 6 &&
        afterPaint.preview.includes('09:00, 09:30, 10:00, 10:30, 11:00, 11:30') &&
        afterPaint.preview.includes('6 slots'),
      JSON.stringify(afterPaint),
    );

    // Preset Mon–Fri 09–17, then drag-erase Friday 13:00–17:00 (so Friday ends 13:00).
    await clickButton(cdp, 'Mon–Fri 09–17', `document.querySelector('[data-modal="booking-availability"]')`);
    await cdp.waitForJs('preset painted', `document.querySelector('#avail-summary')?.textContent?.includes('Mon–Fri 09:00–17:00')`, 6000);
    await scrollIntoView(cdp, '[data-day="4"][data-slot="26"]');
    const friStart = await rectOf(cdp, '[data-day="4"][data-slot="26"]');
    const friEnd = await rectOf(cdp, '[data-day="4"][data-slot="33"]');
    await mouseDrag(
      cdp,
      {x: friStart.left + friStart.width / 2, y: friStart.top + friStart.height / 2},
      {x: friEnd.left + friEnd.width / 2, y: friEnd.top + friEnd.height / 2},
    );
    const afterErase = await cdp.evaluate(`(() => ({
      summary: document.querySelector('#avail-summary')?.textContent ?? '',
      painted: document.querySelectorAll('.avail-cell.on').length,
    }))()`);
    check(
      'dragging over painted Friday cells erases 13:00–17:00: Mon–Thu 09:00–17:00, Fri 09:00–13:00',
      afterErase.summary.includes('Mon–Thu 09:00–17:00 · Fri 09:00–13:00') && afterErase.painted === 64 + 8,
      JSON.stringify(afterErase),
    );

    // Duration chip 45 + Friday preview.
    await clickSelector(cdp, '[data-modal="booking-availability"] [data-duration="45"]');
    const afterDuration = await cdp.evaluate(`(() => {
      const friHead = [...document.querySelectorAll('.avail-dayhead')].find(el => el.textContent.trim().startsWith('Fri'));
      friHead?.click();
      return {summary: document.querySelector('#avail-summary')?.textContent ?? ''};
    })()`);
    await sleep(250);
    const previewState = await cdp.evaluate(`(() => ({
      preview: document.querySelector('#avail-preview')?.textContent ?? '',
      friHead: [...document.querySelectorAll('.avail-dayhead')].find(el => el.textContent.includes('5 slots'))?.textContent ?? '',
      custom: document.querySelector('#avail-duration-custom')?.value ?? '',
      saveDisabled: document.querySelector('#avail-save')?.disabled ?? null,
    }))()`);
    check(
      '45-min chip updates the summary, preview (Fri 09:00, 09:45, … 5 slots) and the duration input',
      afterDuration.summary.includes('45 min slots') &&
        previewState.custom === '45' &&
        previewState.preview.includes('09:00, 09:45, 10:30, 11:15, 12:00') &&
        previewState.preview.includes('5 slots') &&
        previewState.friHead.includes('5 slots') &&
        previewState.saveDisabled === false,
      JSON.stringify({summary: afterDuration.summary, ...previewState}),
    );
    // Return the modal + grid to the top so the screenshot shows the presets,
    // summary, painted week and slot preview together.
    await cdp.evaluate(`(() => {
      document.querySelector('[data-modal="booking-availability"] .modal-body')?.scrollTo(0, 0);
      document.querySelector('.avail-scroll')?.scrollTo(0, 0);
    })()`);
    await sleep(250);
    await cdp.screenshot(SHOTS.availability);
    check('screenshot of the painted availability picker', existsSync(SHOTS.availability), SHOTS.availability);

    await clickSelector(cdp, '#avail-save');
    await cdp.waitForJs(
      'availability saved',
      `!document.querySelector('[data-modal="booking-availability"]') && document.querySelector('[role="status"]')?.textContent?.startsWith('Booking availability saved: Mon–Thu 09:00–17:00 · Fri 09:00–13:00 · 45 min slots')`,
      12000,
    );
    const savedAvail = (await api('/api/calendar/settings')).body;
    const friRange = savedAvail?.bookingDayHours?.[4];
    check(
      'Save PATCHes settings: 45-min slots, Mon–Thu 09:00–17:00, Fri 09:00–13:00; side-panel summary updates',
      savedAvail?.bookingDurationMinutes === 45 &&
        savedAvail?.bookingDayStart === '09:00' &&
        savedAvail?.bookingDayEnd === '17:00' &&
        sameList(savedAvail?.bookingWeekdays, [0, 1, 2, 3, 4]) &&
        savedAvail?.bookingDayHours?.[0]?.start === '09:00' &&
        savedAvail?.bookingDayHours?.[0]?.end === '17:00' &&
        friRange?.start === '09:00' &&
        friRange?.end === '13:00' &&
        savedAvail?.bookingDayHours?.[5] === null &&
        (await cdp.evaluate(`document.querySelector('#booking-availability-summary')?.textContent ?? ''`)) === 'Mon–Thu 09:00–17:00 · Fri 09:00–13:00 · 45 min slots',
      JSON.stringify({duration: savedAvail?.bookingDurationMinutes, fri: friRange, days: savedAvail?.bookingWeekdays}),
    );

    // Screenshot the Booking page side panel (content + availability summary).
    await scrollIntoView(cdp, '#booking-title');
    await sleep(250);
    await cdp.screenshot(SHOTS.bookingSettings);
    check('screenshot of the booking page settings side panel', existsSync(SHOTS.bookingSettings), SHOTS.bookingSettings);

    // Reload persistence.
    await go(cdp, `${base}/calendar`);
    await cdp.waitForJs(
      'calendar reloaded with persisted availability + content',
      `!!document.querySelector('.calgrid') && document.querySelector('#booking-availability-summary')?.textContent === 'Mon–Thu 09:00–17:00 · Fri 09:00–13:00 · 45 min slots' && document.querySelector('#booking-title')?.value === 'Book a call with Staticlabs'`,
      15000,
    );
    const reloadState = await cdp.evaluate(`(() => ({
      summary: document.querySelector('#booking-availability-summary')?.textContent ?? '',
      title: document.querySelector('#booking-title')?.value ?? '',
      description: document.querySelector('#booking-description')?.value ?? '',
      pill: document.querySelector('.tpl-row')?.textContent ?? '',
    }))()`);
    check(
      'reloading /calendar persists booking availability + page content (and the template list)',
      reloadState.summary === 'Mon–Thu 09:00–17:00 · Fri 09:00–13:00 · 45 min slots' &&
        reloadState.title === 'Book a call with Staticlabs' &&
        reloadState.description.includes('45-minute intro call') &&
        reloadState.pill.includes('Follow-up call'),
      JSON.stringify(reloadState),
    );
    // Refresh the README's main calendar screenshot with the current month view
    // (Week/Day switcher, Booking availability button, templates + booking rail).
    await sleep(250);
    await cdp.screenshot(SHOTS.calendarMain);
    check('screenshot of the current month calendar (README showcase)', existsSync(SHOTS.calendarMain), SHOTS.calendarMain);

    // ---- public booking page ------------------------------------------------
    console.log('\npublic booking page');
    const stripDays = nextDaysKeys(today, 5);
    const stripHasClosedDay = stripDays.some(key => [5, 6].includes(weekdayMon0(key)));
    // Pick a future Mon–Thu within the day strip: 10 slots of 45 min (09:00–15:45).
    // Today is deliberately not used because the seeded all-day "Week offsite"
    // event blocks today's slots (a realistic "No open slots left" state).
    const openDay = stripDays.find(key => key > today && [0, 1, 2, 3].includes(weekdayMon0(key)));
    requireCondition(openDay, `no future Mon–Thu in the next 5 days: ${stripDays.join(', ')}`);
    await go(cdp, `${base}/booking?date=${openDay}`);
    await cdp.waitForJs(
      'booking page with custom content',
      `!!document.querySelector('.btitle') && !!document.querySelector('.bcard') && document.querySelector('#booking-title')?.textContent === 'Book a call with Staticlabs'`,
      15000,
    );
    await cdp.waitForJs(
      'booking slots loaded',
      `!!document.querySelector('#booking-hours') && (document.querySelectorAll('.slot').length > 0 || !!document.querySelector('#booking-closed'))`,
      12000,
    );
    const bookingPage = await cdp.evaluate(`(() => ({
      title: document.querySelector('#booking-title')?.textContent ?? '',
      subtitle: document.querySelector('#booking-subtitle')?.textContent ?? '',
      hours: document.querySelector('#booking-hours')?.textContent ?? '',
      paras: [...document.querySelectorAll('#booking-description p')].map(el => el.textContent.trim()),
      docTitle: document.title,
      meta: document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '',
      bullets: [...document.querySelectorAll('.brow ul li')].map(el => el.textContent.trim()),
      offDays: document.querySelectorAll('.days button.off').length,
      selectedDay: document.querySelector('.days button.on')?.getAttribute('aria-label') ?? '',
    }))()`);
    check(
      'booking page renders custom title, subtitle (duration · location · tz), description paragraphs and availability hours',
      bookingPage.title === 'Book a call with Staticlabs' &&
        bookingPage.subtitle === '45 min · Google Meet · Europe/Bucharest' &&
        bookingPage.hours === 'Bookable Mon–Thu 09:00–17:00 · Fri 09:00–13:00 · Europe/Bucharest' &&
        bookingPage.paras.length === 2 &&
        bookingPage.paras[0].includes('A 45-minute intro call about mail, calendar and forms on your domain.') &&
        bookingPage.paras[1] === 'Pick a slot that works for you.',
      JSON.stringify(bookingPage),
    );
    check(
      'booking page updates document.title + meta description, "What you get" uses duration/location, and closed days are marked in the day strip',
      bookingPage.docTitle === 'Book a call with Staticlabs' &&
        bookingPage.meta.includes('A 45-minute intro call') &&
        bookingPage.bullets.some(text => text === '45-minute call on Google Meet') &&
        bookingPage.bullets.some(text => text.includes('Calendar invite as an .ics download')) &&
        bookingPage.bullets.some(text => text.includes('slot is blocked on the calendar right away')) &&
        (!stripHasClosedDay || bookingPage.offDays >= 1),
      JSON.stringify({docTitle: bookingPage.docTitle, meta: bookingPage.meta.slice(0, 120), bullets: bookingPage.bullets, offDays: bookingPage.offDays}),
    );
    await cdp.screenshot(SHOTS.bookingCustom);
    check('screenshot of the custom booking page', existsSync(SHOTS.bookingCustom), SHOTS.bookingCustom);
    // Refresh the README's main booking screenshot too (it used to show the old
    // hardcoded "Book a call with Adrian" copy).
    await cdp.screenshot(SHOTS.bookingMain);

    // The day links (already on ?date=<openDay>) keep the 10-slot 45-min grid.
    await cdp.waitForJs(
      'booking day with 45-min slots',
      `document.querySelectorAll('.slot').length === 10 && !!document.querySelector('#booking-hours')`,
      15000,
    );
    const slotState = await cdp.evaluate(`(() => ({
      labels: [...document.querySelectorAll('.slot')].map(el => el.textContent.trim()),
      available: [...document.querySelectorAll('.slot')].filter(el => !el.disabled).length,
      today: document.querySelector('.days button.on')?.getAttribute('aria-label') ?? '',
      url: location.pathname + location.search,
      closed: !!document.querySelector('#booking-closed'),
    }))()`);
    check(
      'custom 45-min schedule on an open day: 10 slots 09:00–15:45, all bookable, selected day honours ?date=',
      sameList(slotState.labels, ['09:00', '09:45', '10:30', '11:15', '12:00', '12:45', '13:30', '14:15', '15:00', '15:45']) &&
        slotState.available === 10 &&
        slotState.closed === false &&
        slotState.today === bookingDayLabel(openDay),
      JSON.stringify(slotState),
    );
    // Book the first slot through the UI.
    await cdp.evaluate(`(() => {
      const slot = [...document.querySelectorAll('.slot')].find(el => !el.disabled);
      if (!slot) return false;
      slot.click();
      return true;
    })()`);
    await sleep(200);
    await typeInto(cdp, '#booking-name', 'Ana Pop');
    await typeInto(cdp, '#booking-email', 'ana@acme.studio');
    await clickSelector(cdp, '.confirm');
    await cdp.waitForJs('booking confirmed', `!!document.querySelector('.badge.ok') && document.querySelector('.bcard')?.textContent.includes('Confirmed')`, 12000);
    const confirmed = await cdp.evaluate(`(() => ({
      card: document.querySelector('.bcard')?.textContent ?? '',
      icsHref: document.querySelector('.bcard a[download]')?.getAttribute('download') ?? '',
      icsLink: !!document.querySelector('.bcard a[download]'),
    }))()`);
    check(
      'booking a 45-min slot confirms with "45 min" + "Google Meet" and offers the .ics download',
        confirmed.card.includes('45 min') &&
        confirmed.card.includes('Google Meet') &&
        confirmed.card.includes('09:00–09:45') &&
        confirmed.icsLink &&
        confirmed.icsHref.includes('ana-pop') &&
        confirmed.icsHref.includes(openDay) &&
        confirmed.icsHref.endsWith('.ics'),
      JSON.stringify({card: confirmed.card.slice(0, 260), icsHref: confirmed.icsHref}),
    );
    await cdp.screenshot(SHOTS.bookingConfirmed);
    check('screenshot of the booking confirmation', existsSync(SHOTS.bookingConfirmed), SHOTS.bookingConfirmed);
    const bookedEvent = (await listEvents()).find(item => item.title === 'Book a call with Staticlabs · Ana Pop');
    check(
      'booking wrote a real 45-min calendar event with the configured title/location',
      bookedEvent?.location === 'Google Meet' &&
        Date.parse(bookedEvent?.endsAt ?? '') - Date.parse(bookedEvent?.startsAt ?? '') === 45 * 60 * 1000 &&
        bookedEvent?.startsAt === atLocal(openDay, 9, 0) &&
        bookedEvent?.timezone === TZ,
      JSON.stringify(bookedEvent),
    );

    // Closed day in the day strip (weekend): clear "not taking bookings" message.
    const closedDay = stripDays.find(key => [5, 6].includes(weekdayMon0(key)));
    if (closedDay) {
      await go(cdp, `${base}/booking?date=${closedDay}`);
      await cdp.waitForJs('closed-day booking message', `!!document.querySelector('#booking-closed')`, 15000);
      const closedState = await cdp.evaluate(`(() => ({
        text: document.querySelector('#booking-closed')?.textContent ?? '',
        offSelected: document.querySelector('.days button.on')?.classList.contains('off') ?? false,
        selected: document.querySelector('.days button.on')?.getAttribute('aria-label') ?? '',
      }))()`);
      check(
        'closed weekday shows "Not taking bookings on <weekday>" and the day strip marks it unavailable',
        closedState.text.includes('Not taking bookings on') &&
          (closedState.text.includes('Saturday') || closedState.text.includes('Sunday')) &&
          closedState.offSelected === true &&
          closedState.selected === `${bookingDayLabel(closedDay)} — not available`,
        JSON.stringify(closedState),
      );
    } else {
      check('closed weekday check skipped (no weekend in the next 5 days)', true);
    }

    // =====================================================================
    // 8. Mobile sanity (390 x 844)
    // =====================================================================
    console.log('\nmobile sanity (390x844)');
    await setViewport(cdp, 390, 844, true);
    await go(cdp, `${base}/calendar`);
    await cdp.waitForJs('mobile calendar', `!!document.querySelector('.calhead') && !!document.querySelector('.calgrid')`, 20000);
    await sleep(400);
    const mobileMonth = await cdp.evaluate(`(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      head: !!document.querySelector('.calhead'),
      viewButtons: ['#view-month', '#view-week', '#view-day'].every(sel => !!document.querySelector(sel)),
      availabilityButton: !!document.querySelector('#booking-availability-button'),
    }))()`);
    check(
      'mobile calendar (month): no horizontal page overflow, view switcher + booking availability buttons present',
      mobileMonth.overflow <= 1 && mobileMonth.head && mobileMonth.viewButtons && mobileMonth.availabilityButton,
      JSON.stringify(mobileMonth),
    );
    await clickSelector(cdp, '#view-week');
    await cdp.waitForJs('mobile week grid', `!!document.querySelector('.tg-shell') && document.querySelectorAll('.tg-col').length === 7`, 12000);
    await sleep(300);
    const mobileWeek = await cdp.evaluate(`(() => {
      const scroll = document.querySelector('.tg-scroll');
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        innerScrollable: !!scroll && scroll.scrollWidth > scroll.clientWidth,
        cols: document.querySelectorAll('.tg-col').length,
      };
    })()`);
    check(
      'mobile week view: week grid scrolls horizontally inside its container without page overflow',
      mobileWeek.overflow <= 1 && mobileWeek.innerScrollable && mobileWeek.cols === 7,
      JSON.stringify(mobileWeek),
    );
    await cdp.screenshot(SHOTS.mobile);
    check('screenshot of the mobile week view', existsSync(SHOTS.mobile), SHOTS.mobile);
    await go(cdp, `${base}/booking`);
    await cdp.waitForJs('mobile booking page', `!!document.querySelector('.btitle') && !!document.querySelector('.bcard')`, 15000);
    await sleep(350);
    const mobileBooking = await cdp.evaluate(`(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      title: document.querySelector('#booking-title')?.textContent ?? '',
      card: !!document.querySelector('.bcard'),
    }))()`);
    check(
      'mobile booking page: no horizontal page overflow, title + booking card render',
      mobileBooking.overflow <= 1 && mobileBooking.title === 'Book a call with Staticlabs' && mobileBooking.card,
      JSON.stringify(mobileBooking),
    );
    await clearViewport(cdp);

    // =====================================================================
    // 9. Final Sent inventory + API state
    // =====================================================================
    const inventory = [];
    for (const row of sentRows()) {
      const mail = await PostalMime.parse(row.raw, {attachmentEncoding: 'arraybuffer'});
      inventory.push({
        subject: mail.subject ?? row.subject,
        to: (mail.to ?? []).map(entry => entry.address).join(','),
        attachment: mail.attachments?.[0]?.filename ?? null,
      });
    }
    const expectedSubjects = [
      'Invitation: Intro call with Ana',
      'Invitation: Intro call with Ana (moved)',
      'Cancelled: Intro call with Ana (moved)',
      'Cancelled: Intro call with Ana (moved)',
      'Invitation: Intro call (template)',
      'Invitation: Weekly sync',
      'Cancelled: Weekly sync',
    ];
    check(
      'UI flow produced exactly 7 Sent emails (create, update REQUEST, removed CANCEL, delete CANCEL, template invite, series invite, series CANCEL)',
      sameList(inventory.map(mail => mail.subject), expectedSubjects),
      JSON.stringify(inventory),
    );
    const remaining = await listEvents();
    check(
      'final API state: deleted events and series are gone; week/booking events remain',
      remaining.every(item => !item.title.includes('Intro call') && !item.title.includes('Weekly sync')) &&
        ['Week standup', 'Week overlap', 'Week offsite', 'Evening call', 'Week slot event'].every(title =>
          remaining.some(item => item.title === title),
        ) &&
        remaining.some(item => item.title === 'Book a call with Staticlabs · Ana Pop'),
      JSON.stringify(remaining.map(item => item.title)),
    );

    console.log('\nobserved payloads:');
    console.log('  create notice ->', JSON.stringify(createNotice));
    console.log('  update notice ->', JSON.stringify(updateNotice));
    console.log('  delete notice ->', JSON.stringify(deleteNotice));
    console.log('  silent delete notice ->', JSON.stringify(silentNotice));
    console.log('  cancel occurrence notice ->', JSON.stringify(cancelOccurrenceNotice));
    console.log('  series delete notice ->', JSON.stringify(seriesDeleteNotice));
    console.log('  Sent inventory ->', JSON.stringify(inventory));
    console.log('  screenshots ->', Object.values(SHOTS).join(' , '));
  } catch (error) {
    failures.push(`aborted: ${error?.stack ?? error}`);
    console.error(error);
  } finally {
    try {
      cdp?.close();
    } catch {
      // already closed
    }
    try {
      chrome?.kill('SIGTERM');
    } catch {
      // already gone
    }
    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
    server.kill('SIGTERM');
    await Promise.race([serverExited, sleep(5000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    await Promise.race([serverExited, sleep(2000)]);
    // Chrome may still be flushing its profile for a moment after SIGTERM;
    // retry the temp-profile cleanup instead of failing the whole run on it.
    await sleep(350);
    try {
      rmSync(chromeProfile, {recursive: true, force: true, maxRetries: 8, retryDelay: 250});
    } catch {
      // a leftover temp profile is harmless; the test result is already decided
    }

    if (failures.length > 0 && serverLog.length > 0) {
      console.error('\n--- server log (tail) ---');
      console.error(serverLog.split('\n').slice(-60).join('\n'));
    }
    console.log(`\ncleanup: removing ${DATA_DIR}`);
    rmSync(DATA_DIR, {recursive: true, force: true});
    check('server process stopped', server.exitCode !== null || server.signalCode !== null, `exitCode=${server.exitCode} signal=${server.signalCode}`);
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all calendar UI / booking checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
