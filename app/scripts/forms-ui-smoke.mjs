#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for Admin → Forms (forms + submissions +
 * reply via email) and its routes/nav/palette integration.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real setup + login,
 * SEND_PROVIDER=local) on the freshly built client (`pnpm build`, served from
 * dist/client), seeds a domain, mailboxes, aliases, two forms and four
 * submissions through the real API, signs in through the login endpoint and
 * drives the actual React UI:
 *
 *   /admin/forms       sidebar Admin nav (Domains, Mailboxes, Forms, Accounts)
 *                      + Forms tab: list (counts/status), select contact form,
 *                      endpoint + embed snippet, datalist suggestions, copy
 *                      endpoint, Inbox category field + list tag badge
 *                      (form-contact / Mail → Categories), create "Press
 *                      inquiry" with custom token "press" (default category
 *                      form-press), edit it (name/recipient/store toggle,
 *                      category validation + press-media), "Tag existing
 *                      notifications" (tags 2 old contact notifications with
 *                      forms + form-contact, idempotent, external no-op),
 *                      rotate token (old endpoint 404, new token works),
 *                      two-step delete
 *   /mail categories   real loopback contact notifications delivered through
 *                      SMTP are tagged at ingest; after Tag existing
 *                      notifications the sidebar Categories lists forms (5) +
 *                      form-contact (5); clicking form-contact filters the
 *                      list to only contact notifications
 *   Submissions tab    newest-first list, unread dots, filter by form, opening
 *                      Maria's submission marks it read (API PATCH), detail
 *                      fields + reply box prefilled with \n\n---\n + quote,
 *                      Send disabled until text is typed above the quote, send
 *                      reply -> notice + Replied state, API replied_at/
 *                      reply_message_id, Sent copy to visitor with Reply-To
 *                      absent, quoted original once, branding footer
 *   back-compat        /admin (Mailboxes), /admin/domains, /admin/accounts,
 *                      /mail still render; command palette "Admin · Forms"
 *   responsive         1280x800: no horizontal page overflow, list/editor
 *                      within the viewport; screenshots at 1440x900
 *
 * Screenshots (docs/screens by default, override SCREENSHOT_DIR):
 *   forms.png             Admin → Forms list + contact form editor, full editor
 *                         height at 1440 width (Inbox category + endpoint +
 *                         embed snippet visible)
 *   forms-submission.png  submission detail with reply typed above the quote
 *   forms-replied.png     after sending: Replied state + notice
 *   forms-categories.png  Mail → Categories sidebar (forms, form-contact) +
 *                         list filtered by form-contact
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/forms-ui-smoke.mjs
 *
 * Env:
 *   CHROME_PATH     overrides the Chrome binary
 *   SCREENSHOT_DIR  overrides the screenshot directory (default ../docs/screens)
 */

import {createHmac, randomBytes} from 'node:crypto';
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

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `forms-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const ADDED_DOMAIN = 'staticlabs.ro';
const APP_ORIGIN = 'https://staticlabs.ro';
const WWW_ORIGIN = 'https://www.staticlabs.ro';
const REDIRECT_URL = 'https://staticlabs.ro/thanks';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');
const SHOT_FORMS = path.join(SCREENSHOT_DIR, 'forms.png');
const SHOT_SUBMISSION = path.join(SCREENSHOT_DIR, 'forms-submission.png');
const SHOT_REPLIED = path.join(SCREENSHOT_DIR, 'forms-replied.png');
const SHOT_CATEGORIES = path.join(SCREENSHOT_DIR, 'forms-categories.png');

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

function cookieFromResponse(response) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = /morrow_session=([^;]+)/.exec(value);
    if (match) return `${SESSION_COOKIE}=${match[1]}`;
  }
  return '';
}

function rawHeader(raw, name) {
  const headerBlock = raw.split(/\r?\n\r?\n/)[0] ?? '';
  const line = headerBlock
    .split(/\r?\n/)
    .find(candidate => candidate.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line ? line.slice(line.indexOf(':') + 1).trim() : null;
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

/** Sets a React-controlled input/textarea/select through the native setter. */
async function setField(cdp, selector, value) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? window.HTMLSelectElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  })()`);
  if (!ok) throw new Error(`field not found: ${selector}`);
  await sleep(140);
}

async function clickSelector(cdp, selector) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`element not found: ${selector}`);
  await sleep(160);
}

/** Shorthand for reading a field's current value in the page. */
async function valueOf(cdp, selector) {
  return cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.value ?? null`);
}

async function textOf(cdp, selector) {
  return cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
}

async function waitSettled(cdp) {
  await cdp.evaluate(`document.fonts?.ready ?? Promise.resolve()`, {awaitPromise: true}).catch(() => {});
  await sleep(300);
}

function replySubjectText(formName) {
  const trimmed = formName.trim() || 'Form submission';
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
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
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);
  console.log(`screenshots: ${SCREENSHOT_DIR}`);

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
    'DKIM_DOMAIN',
    'DKIM_SELECTOR',
    'DKIM_PRIVATE_KEY',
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
    // Display name only (no signature): replies/notifications show "Adrian <address>".
    MAIL_FROM_NAME: OWNER_NAME,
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

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-forms-ui-'));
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
    const sessionToken = cookieFromResponse(login).replace(`${SESSION_COOKIE}=`, '');
    requireCondition(sessionToken.length > 0, 'login did not return a session cookie');
    const sessionCookie = `${SESSION_COOKIE}=${sessionToken}`;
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
    const formPost = async (token, options = {}) => {
      const headers = {'content-type': options.contentType ?? 'application/json'};
      if (options.origin) headers.origin = options.origin;
      if (options.accept) headers.accept = options.accept;
      headers['x-forwarded-for'] = options.ip ?? `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
      const response = await fetch(`${appUrl}/api/forms/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers,
        body: options.raw ?? JSON.stringify(options.json),
        redirect: 'manual',
      });
      const text = await response.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return {status: response.status, body, text};
    };

    // ---- seed fixtures: domain, mailboxes, aliases, forms, submissions -----
    console.log('\n[seed] fixtures via the real API');
    requireCondition((await api('/api/domains', {method: 'POST', body: {hostname: ADDED_DOMAIN}})).status === 201, 'add domain failed');
    requireCondition(
      (await api('/api/admin/mailboxes', {
        method: 'POST',
        body: {localPart: 'hello', name: 'Staticlabs', roleType: 'personal', domain: ADDED_DOMAIN},
      })).status === 201,
      'create hello mailbox failed',
    );
    requireCondition(
      (await api('/api/aliases', {method: 'POST', body: {address: `support@mail.staticlabs.ro`, accountId: owner.id}})).status === 201,
      'create support alias failed',
    );
    requireCondition(
      (await api('/api/aliases', {method: 'POST', body: {address: `*@${ADDED_DOMAIN}`, accountId: owner.id}})).status === 201,
      'create catch-all alias failed',
    );
    const contactForm = (
      await api('/api/admin/forms', {
        method: 'POST',
        body: {
          name: 'Contact staticlabs.ro',
          recipient_address: OWNER_EMAIL,
          allowed_origins: [APP_ORIGIN, WWW_ORIGIN],
          success_redirect: REDIRECT_URL,
          public_token: 'contact',
        },
      })
    ).body?.item;
    requireCondition(contactForm, 'contact form seed failed');
    const supportForm = (
      await api('/api/admin/forms', {
        method: 'POST',
        body: {
          name: 'Support',
          recipient_address: `hello@${ADDED_DOMAIN}`,
          allowed_origins: [APP_ORIGIN],
          public_token: 'support',
        },
      })
    ).body?.item;
    requireCondition(supportForm, 'support form seed failed');

    const seedSubmissions = [
      {form: 'contact', json: {name: 'Ana Popescu', email: 'ana@example.com', company: 'ACME SRL', message: 'Question about a new project.', source: 'staticlabs.ro/contact'}},
      {form: 'contact', json: {name: 'Ion Ionescu', email: 'ion@example.com', company: 'Beta Studio', message: 'Would like a quote for a redesign.', source: 'staticlabs.ro/contact'}},
      {form: 'contact', json: {name: 'Maria Popescu', email: 'maria@example.com', company: 'Nordic Labs', message: 'We need a landing page and a booking flow by next month. Can we schedule a call?', source: 'staticlabs.ro/contact'}},
      {form: 'support', json: {name: 'Support Visitor', email: 'support-visitor@example.com', message: 'Need help with pricing.'}},
    ];
    const seededIds = [];
    for (const [index, seed] of seedSubmissions.entries()) {
      const result = await formPost(seed.form, {
        json: seed.json,
        origin: APP_ORIGIN,
        ip: `198.51.100.${20 + index}`,
      });
      requireCondition(result.status === 200 && result.body?.ok === true, `seed submission ${index} failed: ${JSON.stringify(result.body)}`);
      seededIds.push(result.body.submissionId);
    }
    // Ana is read; the other three stay unread.
    requireCondition((await api(`/api/admin/forms/submissions/${seededIds[0]}`, {method: 'PATCH', body: {read: true}})).status === 200, 'seed mark-read failed');
    const allSeeded = (await api('/api/admin/forms/submissions')).body.items;
    const subByEmail = new Map(allSeeded.map(item => [item.visitor_email, item]));
    const maria = subByEmail.get('maria@example.com');
    const ion = subByEmail.get('ion@example.com');
    const ana = subByEmail.get('ana@example.com');
    const supportVisitor = subByEmail.get('support-visitor@example.com');
    requireCondition(maria && ion && ana && supportVisitor, 'seeded submission ids missing');

    // ---- loopback delivery: the seeded contact notifications come back
    // through the local SMTP listener exactly like MX would deliver them
    // (forms + form-contact tagged at ingest); two old-style copies without
    // X-DinoMail-* headers stand in for notifications received before this
    // feature (to be tagged by the "Tag existing notifications" button). The
    // support form's recipient is hello@staticlabs.ro (a different account), so
    // its notification belongs to that mailbox and is not delivered here.
    const smtpLoopback = async raw => {
      const transport = nodemailer.createTransport({
        host: '127.0.0.1',
        port: smtpPort,
        secure: false,
        ignoreTLS: true,
      });
      try {
        await transport.sendMail({envelope: {from: OWNER_EMAIL, to: OWNER_EMAIL}, raw});
      } finally {
        transport.close();
      }
    };
    const inboxRows = () =>
      db
        .prepare(
          `SELECT m.id, m.subject, m.message_id, m.from_email
             FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
            WHERE m.account_id = ? AND mb.role = 'inbox'
            ORDER BY m.uid ASC`,
        )
        .all(owner.id);
    const waitInboxCount = async expected => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const rows = inboxRows();
        if (rows.length >= expected) return rows;
        await sleep(100);
      }
      throw new Error(`expected ${expected} inbox message(s), got ${inboxRows().length}`);
    };
    const sentBox = db.prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'sent'").get(owner.id);
    requireCondition(sentBox, 'owner Sent mailbox missing');
    const contactNotifs = db
      .prepare(
        `SELECT message_id, raw FROM messages
          WHERE mailbox_id = ? AND subject LIKE 'New form submission: Contact staticlabs.ro — %'
          ORDER BY uid ASC`,
      )
      .all(sentBox.id);
    requireCondition(contactNotifs.length === 3, `expected 3 seeded contact notifications, got ${contactNotifs.length}`);
    for (const row of contactNotifs) await smtpLoopback(row.raw);
    await waitInboxCount(3);
    const oldRaw = (index, visitor) =>
      [
        `From: Adrian <${OWNER_EMAIL}>`,
        `To: ${OWNER_EMAIL}`,
        `Subject: New form submission: Contact staticlabs.ro — ${visitor}`,
        `Message-ID: <old-notification-${index}-${RUN}@loopback.test>`,
        'Date: Tue, 15 Dec 2026 20:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        `Old notification ${index} for the contact form`,
        '',
      ].join('\r\n');
    for (const [index, visitor] of ['old-one@example.com', 'old-two@example.com'].entries()) {
      await smtpLoopback(oldRaw(index, visitor));
    }
    const seededInbox = await waitInboxCount(5);
    const oldInboxRows = seededInbox.filter(row => /old-one@example\.com|old-two@example\.com/.test(row.subject));
    requireCondition(oldInboxRows.length === 2, `expected 2 old-style inbox notifications, got ${oldInboxRows.length}`);
    const oldInboxIds = oldInboxRows.map(row => row.id);
    console.log(`seeded 3 loopback contact notifications + 2 old-style notifications (untagged) in the owner Inbox`);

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
    const cookieResult = await cdp.send('Network.setCookie', {
      name: SESSION_COOKIE,
      value: sessionCookieValue,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');
    try {
      await cdp.send('Browser.grantPermissions', {
        origin: appUrl,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
    } catch {
      // clipboard assertions degrade gracefully below
    }
    console.log('chrome connected, session cookie set');

    // =======================================================================
    // 1. /admin/forms loads: nav, list, editor for the contact form
    // =======================================================================
    console.log('\n[1] Admin → Forms: nav + list + editor');
    await cdp.send('Page.navigate', {url: `${appUrl}/admin/forms`});
    await cdp.waitForJs(
      'Admin → Forms screen + contact row',
      `document.readyState === 'complete' && !!document.querySelector('#mm-forms-screen') && !!document.querySelector('#mm-form-row-contact') && !!document.querySelector('#mm-form-row-support')`,
      25000,
    );
    await waitSettled(cdp);
    check('headless Chrome renders Admin → Forms with both seeded forms', true);

    const navInfo = await cdp.evaluate(`(() => {
      const navs = [...document.querySelectorAll('aside.side .nav')].map(n => ({text: n.textContent.trim(), on: n.classList.contains('on')}));
      return {navs, active: navs.filter(n => n.on).map(n => n.text)};
    })()`);
    const adminNavTexts = navInfo.navs.map(item => item.text);
    check(
      'sidebar Admin nav has Domains, Mailboxes, Forms, Accounts with Forms active',
      ['Domains', 'Mailboxes', 'Forms', 'Accounts'].every(label => adminNavTexts.includes(label)) &&
        navInfo.active.includes('Forms') &&
        navInfo.active.includes('Admin'),
      JSON.stringify(navInfo),
    );
    const listText = await textOf(cdp, '.forms-table');
    check(
      'forms list shows name, endpoint path, recipient, submissions count and active status',
      listText.includes('Contact staticlabs.ro') &&
        listText.includes('/api/forms/contact') &&
        listText.includes(OWNER_EMAIL) &&
        listText.includes('active') &&
        listText.includes('Support') &&
        listText.includes(`hello@${ADDED_DOMAIN}`) &&
        listText.includes('/api/forms/support'),
      listText,
    );
    const tagBadges = await cdp.evaluate(`[...document.querySelectorAll('[id^="mm-form-tag-"]')].map(el => ({id: el.id, text: el.textContent.trim()}))`);
    check(
      'forms list shows the inbox-category badge per form (form-contact, form-support) + Mail → Categories hint',
      tagBadges.some(badge => badge.id === 'mm-form-tag-contact' && badge.text === 'form-contact') &&
        tagBadges.some(badge => badge.id === 'mm-form-tag-support' && badge.text === 'form-support') &&
        /Mail → Categories/.test(listText),
      JSON.stringify({tagBadges, listText: listText.slice(0, 500)}),
    );

    await clickSelector(cdp, '#mm-form-row-contact');
    await cdp.waitForJs('contact editor values', `document.querySelector('#mm-form-name')?.value === 'Contact staticlabs.ro'`);
    await cdp.waitForJs(
      'recipient suggestions in editor',
      `document.querySelectorAll('#mm-form-recipient-options option').length >= 3`,
    );
    await sleep(200);
    const editorValues = await cdp.evaluate(`(() => ({
      name: document.querySelector('#mm-form-name')?.value,
      recipient: document.querySelector('#mm-form-recipient')?.value,
      inboxTag: document.querySelector('#mm-form-inbox-tag')?.value,
      origins: document.querySelector('#mm-form-origins')?.value,
      redirect: document.querySelector('#mm-form-redirect')?.value,
      emailField: document.querySelector('#mm-form-email-field')?.value,
      active: document.querySelector('#mm-form-active')?.checked,
      store: document.querySelector('#mm-form-store')?.checked,
      endpoint: document.querySelector('#mm-form-endpoint')?.value,
      embed: document.querySelector('#mm-form-embed')?.value,
      datalist: [...document.querySelectorAll('#mm-form-recipient-options option')].map(o => o.value),
    }))()`);
    const expectedEndpoint = `${appUrl}/api/forms/contact`;
    check(
      'selecting a form fills the editor (name, recipient, origins, redirect, email field, toggles)',
      editorValues.name === 'Contact staticlabs.ro' &&
        editorValues.recipient === OWNER_EMAIL &&
        editorValues.inboxTag === 'form-contact' &&
        editorValues.origins === `${APP_ORIGIN}\n${WWW_ORIGIN}` &&
        editorValues.redirect === REDIRECT_URL &&
        editorValues.emailField === 'email' &&
        editorValues.active === true &&
        editorValues.store === true,
      JSON.stringify(editorValues),
    );
    const inboxHint = await cdp.evaluate(`(() => {
      const input = document.querySelector('#mm-form-inbox-tag');
      const hint = input?.parentElement?.querySelector('div')?.textContent ?? '';
      return {label: input?.parentElement?.querySelector('label')?.textContent?.trim() ?? '', hint};
    })()`);
    check(
      'editor has the "Inbox category" field with Mail → Categories / forms + form-contact hint and tag-existing button',
      inboxHint.label.toLowerCase().includes('inbox category') &&
        inboxHint.hint.includes('Mail → Categories') &&
        inboxHint.hint.includes('forms') &&
        inboxHint.hint.includes('form-contact') &&
        Boolean(await cdp.evaluate(`!!document.querySelector('#mm-form-tag-existing')`)),
      JSON.stringify(inboxHint),
    );
    check(
      'editor shows the public endpoint (location.origin) and embed snippet with honeypot + email field',
      editorValues.endpoint === expectedEndpoint &&
        editorValues.embed.includes(`<form action="${expectedEndpoint}" method="post">`) &&
        editorValues.embed.includes('name="_gotcha"') &&
        editorValues.embed.includes('name="email"') &&
        editorValues.embed.includes('name="message"') &&
        editorValues.embed.includes('name="name"'),
      JSON.stringify({endpoint: editorValues.endpoint, embed: editorValues.embed}),
    );
    check(
      'recipient suggestions list accounts + aliases, exclude catch-all from selectable options',
      editorValues.datalist.includes(OWNER_EMAIL) &&
        editorValues.datalist.includes(`hello@${ADDED_DOMAIN}`) &&
        editorValues.datalist.includes('support@mail.staticlabs.ro') &&
        !editorValues.datalist.includes(`*@${ADDED_DOMAIN}`),
      JSON.stringify(editorValues.datalist),
    );

    await waitSettled(cdp);
    // Full editor height at 1440 width so the endpoint + embed snippet are visible.
    const formsShotHeight = await cdp.evaluate(`(() => {
      const admin = document.querySelector('.admin');
      return admin ? Math.min(1400, Math.max(900, admin.scrollHeight + 64)) : 900;
    })()`);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: formsShotHeight,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitSettled(cdp);
    await cdp.screenshot(SHOT_FORMS);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitSettled(cdp);
    check(
      `screenshot forms.png written (1440x${formsShotHeight}, full editor incl. endpoint + embed)`,
      existsSync(SHOT_FORMS) && readFileSync(SHOT_FORMS).length > 5000,
      SHOT_FORMS,
    );

    // Copy endpoint (clipboard permission may be unavailable; notice is required).
    await clickSelector(cdp, '#mm-form-copy-endpoint');
    await cdp.waitForJs(
      'copy endpoint notice',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('Endpoint copied to clipboard') || document.querySelector('#mm-forms-screen')?.textContent.includes('Copy failed')`,
    );
    const clipboardText = await cdp
      .evaluate(`navigator.clipboard?.readText ? navigator.clipboard.readText().catch(() => null) : Promise.resolve(null)`, {awaitPromise: true})
      .catch(() => null);
    check(
      'Copy endpoint copies the public endpoint URL (or shows a notice if the clipboard is blocked)',
      clipboardText === null ? true : clipboardText === expectedEndpoint,
      JSON.stringify({clipboardText, expectedEndpoint}),
    );

    // =======================================================================
    // 2. Create a form with a custom token via the UI
    // =======================================================================
    console.log('\n[2] create form (custom token) via UI');
    await clickSelector(cdp, '#mm-form-new');
    await cdp.waitForJs('new form editor', `!!document.querySelector('#mm-form-name') && !!document.querySelector('#mm-form-token')`);
    const newInbox = await cdp.evaluate(`(() => {
      const el = document.querySelector('#mm-form-inbox-tag');
      return {exists: !!el, value: el?.value ?? null, placeholder: el?.placeholder ?? null};
    })()`);
    check(
      'new form editor has an empty Inbox category field defaulting to form-<public token>',
      newInbox.exists && newInbox.value === '' && /form-<public token>/.test(newInbox.placeholder ?? ''),
      JSON.stringify(newInbox),
    );
    await setField(cdp, '#mm-form-name', 'Press inquiry');
    await setField(cdp, '#mm-form-recipient', 'press@example.com');
    await setField(cdp, '#mm-form-token', 'press');
    await setField(cdp, '#mm-form-origins', `${APP_ORIGIN}\nhttp://localhost:5173`);
    await clickSelector(cdp, '#mm-form-save');
    await cdp.waitForJs(
      'press form created',
      `!!document.querySelector('#mm-form-row-press') && document.querySelector('#mm-forms-screen')?.textContent.includes('Form created')`,
    );
    await cdp.waitForJs('press endpoint shown', `document.querySelector('#mm-form-endpoint')?.value === ${JSON.stringify(`${appUrl}/api/forms/press`)}`);
    await cdp.waitForJs('press inbox tag shown', `document.querySelector('#mm-form-inbox-tag')?.value === 'form-press'`);
    const pressForm = (await api('/api/admin/forms')).body.items.find(item => item.public_token === 'press');
    check(
      'UI created form "Press inquiry" with custom token "press" + default inbox_tag form-press (external recipient, origins normalized)',
      Boolean(pressForm) &&
        pressForm.name === 'Press inquiry' &&
        pressForm.recipient_address === 'press@example.com' &&
        JSON.stringify(pressForm.allowed_origins) === JSON.stringify([APP_ORIGIN, 'http://localhost:5173']) &&
        pressForm.inbox_tag === 'form-press' &&
        pressForm.active === true &&
        pressForm.store_submissions === true,
      JSON.stringify(pressForm),
    );
    const rowsAfterCreate = await cdp.evaluate(`[...document.querySelectorAll('.forms-table .mrow2')].map(r => r.id)`);
    check('forms list now has 3 rows (press selected)', rowsAfterCreate.length === 3 && rowsAfterCreate.includes('mm-form-row-press'), JSON.stringify(rowsAfterCreate));
    const pressBadge = await textOf(cdp, '#mm-form-tag-press');
    check('new row shows the derived form-press category badge', pressBadge?.trim() === 'form-press', String(pressBadge));
    // External recipient: Tag existing notifications is a no-op with a clear notice.
    await clickSelector(cdp, '#mm-form-tag-existing');
    await cdp.waitForJs(
      'external tag-existing notice',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('external address') && document.querySelector('#mm-forms-screen')?.textContent.includes('nothing to tag')`,
    );
    const createdPressExternal = (await api('/api/admin/forms')).body.items.find(item => item.public_token === 'press');
    const pressExternalExisting = await api(`/api/admin/forms/${createdPressExternal.id}/tag-existing`, {
      method: 'POST',
    });
    check(
      'Tag existing notifications for the external-recipient press form is a no-op (tagged 0, reason external_recipient)',
      pressExternalExisting.status === 200 &&
        pressExternalExisting.body?.tagged === 0 &&
        pressExternalExisting.body?.matched === 0 &&
        pressExternalExisting.body?.reason === 'external_recipient',
      JSON.stringify(pressExternalExisting.body),
    );

    // =======================================================================
    // 3. Edit the form: name, recipient from suggestions, store toggle
    // =======================================================================
    console.log('\n[3] edit form via UI');
    await clickSelector(cdp, '#mm-form-row-press');
    await cdp.waitForJs('press editor', `document.querySelector('#mm-form-name')?.value === 'Press inquiry'`);
    await setField(cdp, '#mm-form-name', 'Press & media');
    await setField(cdp, '#mm-form-recipient', `hello@${ADDED_DOMAIN}`);
    await clickSelector(cdp, '#mm-form-store');
    const storeChecked = await cdp.evaluate(`document.querySelector('#mm-form-store')?.checked`);
    check('store submissions toggle unchecked', storeChecked === false, String(storeChecked));
    await clickSelector(cdp, '#mm-form-save');
    await cdp.waitForJs('press form saved', `document.querySelector('#mm-forms-screen')?.textContent.includes('Changes saved')`);
    const pressEdited = (await api('/api/admin/forms')).body.items.find(item => item.public_token === 'press');
    check(
      'PATCH from the UI persisted name, recipient and store_submissions=false',
      pressEdited?.name === 'Press & media' &&
        pressEdited?.recipient_address === `hello@${ADDED_DOMAIN}` &&
        pressEdited?.store_submissions === false &&
        pressEdited?.active === true,
      JSON.stringify(pressEdited),
    );
    const rowAfterEdit = await textOf(cdp, '#mm-form-row-press');
    check('list row reflects the edited name/recipient', rowAfterEdit.includes('Press & media') && rowAfterEdit.includes(`hello@${ADDED_DOMAIN}`), rowAfterEdit);
    // Inbox category: invalid value rejected by the server, valid value saved and
    // reflected in the list badge.
    await setField(cdp, '#mm-form-inbox-tag', '!!!');
    await clickSelector(cdp, '#mm-form-save');
    await cdp.waitForJs(
      'invalid inbox category error',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('inbox_tag must contain at least one character')`,
    );
    const pressInvalidTag = (await api('/api/admin/forms')).body.items.find(item => item.public_token === 'press');
    check(
      'UI rejects an invalid Inbox category with the server message (stored category unchanged)',
      pressInvalidTag?.inbox_tag === 'form-press',
      JSON.stringify(pressInvalidTag),
    );
    await setField(cdp, '#mm-form-inbox-tag', 'press-media');
    await clickSelector(cdp, '#mm-form-save');
    await cdp.waitForJs(
      'press inbox category saved',
      `document.querySelector('#mm-form-tag-press')?.textContent?.trim() === 'press-media' && document.querySelector('#mm-form-inbox-tag')?.value === 'press-media'`,
    );
    const pressRetagged = (await api('/api/admin/forms')).body.items.find(item => item.public_token === 'press');
    check(
      'UI saved inbox_tag press-media (normalised, persisted) and the list badge shows it',
      pressRetagged?.inbox_tag === 'press-media',
      JSON.stringify(pressRetagged),
    );
    // Local recipient without matching mail: the UI reports "no existing
    // notifications found" for the recipient account (hello@staticlabs.ro).
    await clickSelector(cdp, '#mm-form-tag-existing');
    await cdp.waitForJs(
      'no-match tag-existing notice',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('No existing notifications found') && document.querySelector('#mm-forms-screen')?.textContent.includes('hello@${ADDED_DOMAIN}')`,
    );
    const pressNoMatch = await api(`/api/admin/forms/${pressRetagged.id}/tag-existing`, {
      method: 'POST',
    });
    check(
      'Tag existing notifications for the press form (recipient hello@) scans the hello mailbox: matched 0, tagged 0, account hello@',
      pressNoMatch.status === 200 &&
        pressNoMatch.body?.tagged === 0 &&
        pressNoMatch.body?.matched === 0 &&
        pressNoMatch.body?.reason === null &&
        pressNoMatch.body?.account === `hello@${ADDED_DOMAIN}`,
      JSON.stringify(pressNoMatch.body),
    );

    // =======================================================================
    // 3b. Inbox categories + "Tag existing notifications" (contact form) and
    //     the Mail → Categories sidebar / filter the notifications land in.
    // =======================================================================
    console.log('\n[3b] Inbox categories: ingest tagging + Tag existing notifications + Mail → Categories');
    const tagsBefore = await api('/api/mail/tags');
    const beforeMap = new Map((tagsBefore.body?.items ?? []).map(item => [item.tag, item]));
    check(
      'loopback contact notifications are already tagged at ingest: forms 3, form-contact 3; old copies untagged',
      tagsBefore.status === 200 &&
        beforeMap.get('forms')?.count === 3 &&
        beforeMap.get('form-contact')?.count === 3 &&
        tagsBefore.body?.total === 3 &&
        oldInboxIds.every(id => db.prepare('SELECT COUNT(*) AS c FROM message_tags WHERE message_id = ?').get(id)?.c === 0),
      JSON.stringify({tags: tagsBefore.body, old: oldInboxIds.map(id => db.prepare('SELECT COUNT(*) AS c FROM message_tags WHERE message_id = ?').get(id)?.c)}),
    );

    await clickSelector(cdp, '#mm-form-row-contact');
    await cdp.waitForJs(
      'contact editor with inbox category',
      `document.querySelector('#mm-form-name')?.value === 'Contact staticlabs.ro' && document.querySelector('#mm-form-inbox-tag')?.value === 'form-contact'`,
    );
    await clickSelector(cdp, '#mm-form-tag-existing');
    await cdp.waitForJs(
      'tag-existing notice',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('Tagged 2 existing notifications') && document.querySelector('#mm-forms-screen')?.textContent.includes('Mail → Categories')`,
      15000,
    );
    const tagsAfter = await api('/api/mail/tags');
    const afterMap = new Map((tagsAfter.body?.items ?? []).map(item => [item.tag, item]));
    const oldTagRows = oldInboxIds.map(id =>
      db.prepare('SELECT tag FROM message_tags WHERE message_id = ? ORDER BY tag').all(id).map(row => row.tag),
    );
    check(
      'Tag existing notifications (UI button) tags the 2 old contact notifications with forms + form-contact',
      tagsAfter.status === 200 &&
        afterMap.get('forms')?.count === 5 &&
        afterMap.get('form-contact')?.count === 5 &&
        !afterMap.has('form-support') &&
        tagsAfter.body?.total === 5 &&
        oldTagRows.every(tags => JSON.stringify(tags) === JSON.stringify(['form-contact', 'forms'])),
      JSON.stringify({tags: tagsAfter.body, oldTagRows}),
    );
    await clickSelector(cdp, '#mm-form-tag-existing');
    await cdp.waitForJs(
      'idempotent tag-existing notice',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('already carry') && document.querySelector('#mm-forms-screen')?.textContent.includes('nothing new to tag')`,
    );
    const tagsAfterAgain = await api('/api/mail/tags');
    check(
      'clicking Tag existing notifications again is idempotent (counts unchanged)',
      tagsAfterAgain.status === 200 &&
        new Map(tagsAfterAgain.body.items.map(item => [item.tag, item.count])).get('forms') === 5 &&
        new Map(tagsAfterAgain.body.items.map(item => [item.tag, item.count])).get('form-contact') === 5,
      JSON.stringify(tagsAfterAgain.body),
    );

    // Mail → Categories: sidebar lists forms + form-contact; clicking
    // form-contact shows only the contact notifications. (form-support belongs
    // to the hello@ account, not the owner's.)
    await cdp.send('Page.navigate', {url: `${appUrl}/mail`});
    await cdp.waitForJs(
      'Mail categories sidebar',
      `document.readyState === 'complete' && [...document.querySelectorAll('.side .nav .cat-label')].length >= 2`,
      25000,
    );
    await waitSettled(cdp);
    const sidebarCategories = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.side .nav')].filter(row => row.querySelector('.cat-label'));
      return rows.map(row => ({
        tag: row.querySelector('.cat-label').textContent.trim(),
        count: row.querySelector('.cnt')?.textContent.trim() ?? '',
      }));
    })()`);
    check(
      'Mail sidebar Categories lists forms (5) and form-contact (5) for the owner account (form-support lives in the hello@ account)',
      sidebarCategories.some(row => row.tag === 'forms' && row.count === '5') &&
        sidebarCategories.some(row => row.tag === 'form-contact' && row.count === '5') &&
        !sidebarCategories.some(row => row.tag === 'form-support'),
      JSON.stringify(sidebarCategories),
    );
    const clickedCategory = await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.side .nav')].find(item => item.querySelector('.cat-label')?.textContent.trim() === 'form-contact');
      if (!row) return false;
      row.click();
      return true;
    })()`);
    requireCondition(clickedCategory, 'form-contact category row not found');
    await cdp.waitForJs(
      'form-contact category filter applied',
      `(() => {
        const cards = [...document.querySelectorAll('.mailcard')];
        if (cards.length !== 5) return false;
        const subjects = cards.map(card => card.querySelector('.subj')?.textContent ?? '');
        return subjects.every(subject => subject.includes('New form submission: Contact staticlabs.ro')) &&
          !subjects.some(subject => subject.includes('New form submission: Support'));
      })()`,
      20000,
    );
    const categoryView = await cdp.evaluate(`({
      cards: [...document.querySelectorAll('.mailcard')].map(card => card.querySelector('.subj')?.textContent ?? ''),
      active: [...document.querySelectorAll('.side .nav.on .cat-label')].map(el => el.textContent.trim()),
      header: document.querySelector('.maintop')?.textContent ?? document.querySelector('.content')?.textContent?.slice(0, 200) ?? '',
    })`);
    check(
      'clicking Mail → Categories "form-contact" filters to only the 5 contact notifications (support excluded)',
      categoryView.cards.length === 5 &&
        categoryView.cards.every(subject => subject.includes('New form submission: Contact staticlabs.ro')) &&
        categoryView.active.includes('form-contact'),
      JSON.stringify(categoryView),
    );
    await waitSettled(cdp);
    await cdp.screenshot(SHOT_CATEGORIES);
    check(
      'screenshot forms-categories.png written (Mail → Categories + form-contact filter)',
      existsSync(SHOT_CATEGORIES) && readFileSync(SHOT_CATEGORIES).length > 5000,
      SHOT_CATEGORIES,
    );
    // Back to Admin → Forms with the press form selected for the rotate step.
    await cdp.send('Page.navigate', {url: `${appUrl}/admin/forms`});
    await cdp.waitForJs(
      'Admin → Forms after Mail categories',
      `document.readyState === 'complete' && !!document.querySelector('#mm-forms-screen') && !!document.querySelector('#mm-form-row-press')`,
      25000,
    );
    await clickSelector(cdp, '#mm-form-row-press');
    await cdp.waitForJs(
      'press editor reselected',
      `document.querySelector('#mm-form-name')?.value === 'Press & media' && document.querySelector('#mm-form-inbox-tag')?.value === 'press-media'`,
    );

    // =======================================================================
    // 4. Rotate token: old endpoint 404, new token works, nothing stored
    // =======================================================================
    console.log('\n[4] rotate token via UI');
    await clickSelector(cdp, '#mm-form-rotate');
    await cdp.waitForJs('rotate notice', `document.querySelector('#mm-forms-screen')?.textContent.includes('Token rotated')`);
    const rotatedEndpoint = await valueOf(cdp, '#mm-form-endpoint');
    const oldPost = await formPost('press', {json: {email: 'old@example.com', message: 'old token'}, origin: APP_ORIGIN});
    const newToken = rotatedEndpoint?.split('/').pop() ?? '';
    const newPost = await formPost(newToken, {
      raw: new URLSearchParams({name: 'Press Person', email: 'press@example.com', message: 'New token post'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      origin: APP_ORIGIN,
    });
    const pressAfterRotate = (await api('/api/admin/forms')).body.items.find(item => item.id === pressForm.id);
    check(
      'rotate replaces the endpoint; old token 404; new token 200; store=true rows only (store is off -> no submission)',
      rotatedEndpoint !== `${appUrl}/api/forms/press` &&
        rotatedEndpoint.startsWith(`${appUrl}/api/forms/`) &&
        newToken.length >= 24 &&
        oldPost.status === 404 &&
        newPost.status === 200 &&
        newPost.body?.ok === true &&
        pressAfterRotate?.public_token === newToken &&
        pressAfterRotate?.endpoint === rotatedEndpoint &&
        pressAfterRotate?.inbox_tag === 'press-media',
      JSON.stringify({rotatedEndpoint, oldPost: oldPost.status, newPost: newPost.body, token: pressAfterRotate?.public_token}),
    );
    const pressStored = db.prepare('SELECT COUNT(*) AS c FROM form_submissions WHERE form_id = ?').get(pressForm.id).c;
    check('store_submissions=false from the UI toggle: the public post was not stored', pressStored === 0, String(pressStored));

    // =======================================================================
    // 5. Two-step delete of the form
    // =======================================================================
    console.log('\n[5] delete form via UI (two-step confirm)');
    await clickSelector(cdp, '#mm-form-delete');
    await cdp.waitForJs('confirm delete shown', `!!document.querySelector('#mm-form-delete-confirm') && document.querySelector('#mm-forms-screen')?.textContent.includes('cannot be undone')`);
    check('first Delete click asks for confirmation (no form deleted yet)', (await api('/api/admin/forms')).body.items.length === 3);
    await clickSelector(cdp, '#mm-form-delete-confirm');
    await cdp.waitForJs(
      'press form deleted',
      `!document.querySelector('#mm-form-row-press') && document.querySelector('#mm-forms-screen')?.textContent.includes('Form deleted')`,
    );
    const formsAfterDelete = (await api('/api/admin/forms')).body.items;
    check(
      'confirm delete removes the form; list back to the two seeded forms',
      formsAfterDelete.length === 2 &&
        !formsAfterDelete.some(item => item.id === pressForm.id) &&
        (await cdp.evaluate(`document.querySelectorAll('.forms-table .mrow2').length`)) === 2,
      JSON.stringify(formsAfterDelete.map(item => item.name)),
    );

    // =======================================================================
    // 6. Submissions tab: list, unread dots, filter
    // =======================================================================
    console.log('\n[6] Submissions tab: list + filter');
    await clickSelector(cdp, '#mm-tab-submissions');
    await cdp.waitForJs(
      'submissions list',
      `document.querySelectorAll('.forms-table .mrow2').length === 4 && !!document.querySelector('#mm-sub-form-filter')`,
    );
    await waitSettled(cdp);
    const subRows = await cdp.evaluate(`[...document.querySelectorAll('.forms-table .mrow2')].map(row => ({id: row.id, text: row.textContent, dot: row.querySelector('span[aria-label="unread"]') !== null}))`);
    check(
      'submissions list is newest first with all 4 seeded submissions',
      subRows.length === 4 &&
        subRows[0].text.includes('Support Visitor') &&
        subRows[0].text.includes('support-visitor@example.com') &&
        subRows[1].text.includes('Maria Popescu') &&
        subRows[2].text.includes('Ion Ionescu') &&
        subRows[3].text.includes('Ana Popescu') &&
        subRows[0].text.includes('Support') &&
        subRows[1].text.includes('Contact staticlabs.ro'),
      JSON.stringify(subRows.map(row => row.text.slice(0, 80))),
    );
    check(
      'unread dots show for the 3 unread rows, none for the read Ana row',
      subRows.filter(row => row.dot).length === 3 &&
        subRows.find(row => row.id === `mm-sub-row-${ana.id}`)?.dot === false &&
        subRows.find(row => row.id === `mm-sub-row-${maria.id}`)?.dot === true,
      JSON.stringify(subRows.map(row => ({id: row.id, dot: row.dot}))),
    );
    const tabsText = await textOf(cdp, '.chips');
    check('Submissions tab shows the unread badge (3)', /Submissions\s*3/.test(tabsText.replace(/\s+/g, ' ')), tabsText);

    await setField(cdp, '#mm-sub-form-filter', supportForm.id);
    await cdp.waitForJs('support filter applied', `document.querySelectorAll('.forms-table .mrow2').length === 1`);
    const filteredText = await textOf(cdp, '.forms-table');
    check('filter by form shows only that form\'s submissions', filteredText.includes('Support Visitor') && !filteredText.includes('Maria Popescu'), filteredText);
    await setField(cdp, '#mm-sub-form-filter', '');
    await cdp.waitForJs('all forms again', `document.querySelectorAll('.forms-table .mrow2').length === 4`);

    // =======================================================================
    // 7. Open a submission: auto-read, detail fields, reply prefill
    // =======================================================================
    console.log('\n[7] open submission: auto-read + detail + reply prefill');
    await clickSelector(cdp, `#mm-sub-row-${maria.id}`);
    await cdp.waitForJs(
      'maria detail + reply prefill',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('Maria Popescu') && (document.querySelector('#mm-sub-reply')?.value ?? '').startsWith('\\n\\n---\\nOriginal form submission — Contact staticlabs.ro')`,
      15000,
    );
    await sleep(250);
    const mariaDetail = (await api(`/api/admin/forms/submissions/${maria.id}`)).body.item;
    check('opening a submission marks it read (PATCH persisted)', mariaDetail.read === true && typeof mariaDetail.read_at === 'number', JSON.stringify({read: mariaDetail.read, read_at: mariaDetail.read_at}));
    const rowStates = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.forms-table .mrow2')];
      const mariaRow = document.querySelector(${JSON.stringify(`#mm-sub-row-${maria.id}`)});
      return {unreadDots: rows.filter(r => r.querySelector('span[aria-label="unread"]')).length, mariaDot: mariaRow?.querySelector('span[aria-label="unread"]') !== null};
    })()`);
    check('unread dot cleared for Maria; 2 unread dots remain', rowStates.unreadDots === 2 && rowStates.mariaDot === false, JSON.stringify(rowStates));
    const panelText = await textOf(cdp, '.form-editor');
    check(
      'detail panel shows visitor, form, metadata and field table (name/email/company/message/source)',
      panelText.includes('Maria Popescu') &&
        panelText.includes('maria@example.com') &&
        panelText.includes('Contact staticlabs.ro') &&
        panelText.includes('Received') &&
        panelText.includes('IP') &&
        panelText.includes('Fields') &&
        panelText.includes('Company') &&
        panelText.includes('Nordic Labs') &&
        panelText.includes('Message') &&
        panelText.includes('Source') &&
        panelText.includes('staticlabs.ro/contact') &&
        panelText.includes('Reply via email'),
      panelText,
    );
    const replyPrefill = await cdp.evaluate(`(() => ({
      value: document.querySelector('#mm-sub-reply')?.value,
      disabled: document.querySelector('#mm-sub-reply-send')?.disabled,
      form: document.querySelector('#mm-sub-reply')?.closest('aside')?.textContent ?? '',
    }))()`);
    check(
      'reply box is prefilled with \\n\\n---\\n + quoted submission and Send is disabled until text is typed',
      replyPrefill.value.startsWith('\n\n---\nOriginal form submission — Contact staticlabs.ro\nFrom: Maria Popescu <maria@example.com>\nSubmitted: ') &&
        replyPrefill.value.includes('Message: We need a landing page and a booking flow by next month. Can we schedule a call?') &&
        replyPrefill.value.includes('Source: staticlabs.ro/contact') &&
        replyPrefill.disabled === true,
      JSON.stringify({start: replyPrefill.value.slice(0, 160), disabled: replyPrefill.disabled}),
    );

    // =======================================================================
    // 8. Type a reply above the quote, screenshot, send, verify Replied state
    // =======================================================================
    console.log('\n[8] reply via email from the UI');
    const replyTyped = 'Hi Maria,\n\nThanks for getting in touch — we can schedule a call tomorrow at 10:00 and send a proposal right after.';
    const currentPrefill = await valueOf(cdp, '#mm-sub-reply');
    requireCondition(currentPrefill.startsWith('\n\n---\n'), 'unexpected reply prefill');
    await setField(cdp, '#mm-sub-reply', `${replyTyped}${currentPrefill}`);
    await cdp.waitForJs('reply send enabled', `document.querySelector('#mm-sub-reply-send')?.disabled === false`);
    const sendLabel = await cdp.evaluate(`document.querySelector('#mm-sub-reply-send')?.textContent.trim()`);
    check('typing above the quote enables Send ("Send reply")', sendLabel === 'Send reply', sendLabel);
    await waitSettled(cdp);
    await cdp.screenshot(SHOT_SUBMISSION);
    check('screenshot forms-submission.png written (reply typed above the quote)', existsSync(SHOT_SUBMISSION) && readFileSync(SHOT_SUBMISSION).length > 5000, SHOT_SUBMISSION);

    await clickSelector(cdp, '#mm-sub-reply-send');
    await cdp.waitForJs(
      'reply sent notice + Replied state',
      `document.querySelector('#mm-forms-screen')?.textContent.includes('Reply sent to maria@example.com') && document.querySelector('#mm-forms-screen')?.textContent.includes('Replied')`,
      15000,
    );
    await cdp.waitForJs(
      'replied state settled (row badge, reset reply box, button label)',
      `document.querySelector(${JSON.stringify(`#mm-sub-row-${maria.id}`)})?.textContent.includes('replied') && document.querySelector('#mm-sub-reply-send')?.textContent.trim() === 'Send another reply' && (document.querySelector('#mm-sub-reply')?.value ?? '').startsWith('\\n\\n---\\nOriginal form submission')`,
      12000,
    );
    await sleep(300);
    const afterReply = (await api(`/api/admin/forms/submissions/${maria.id}`)).body.item;
    check(
      'submission marked replied: replied_at, reply_message_id and reply history',
      afterReply.read === true &&
        afterReply.replied === true &&
        typeof afterReply.replied_at === 'number' &&
        typeof afterReply.reply_message_id === 'string' &&
        afterReply.reply?.subject === replySubjectText('Contact staticlabs.ro') &&
        (afterReply.reply?.text ?? '').startsWith(replyTyped) &&
        Array.isArray(afterReply.reply?.to) &&
        afterReply.reply.to[0] === 'maria@example.com',
      JSON.stringify({replied: afterReply.replied, replied_at: afterReply.replied_at, reply_message_id: afterReply.reply_message_id, reply: afterReply.reply}).slice(0, 600),
    );
    const sentRow = db
      .prepare(
        `SELECT m.id, m.subject, m.raw, m.to_json, m.from_email, m.body_text
           FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE mb.account_id = ? AND mb.role = 'sent' AND m.subject = ? ORDER BY m.uid DESC LIMIT 1`,
      )
      .get(owner.id, 'Re: Contact staticlabs.ro');
    requireCondition(sentRow, 'reply Sent copy missing');
    check(
      'reply Sent copy: To = visitor, Reply-To absent, From = account display name, no HTML part',
      sentRow.id === afterReply.reply_message_id &&
        sentRow.to_json === JSON.stringify(['maria@example.com']) &&
        rawHeader(sentRow.raw, 'to') === 'maria@example.com' &&
        rawHeader(sentRow.raw, 'reply-to') === null &&
        /^Adrian <adrian@mail\.staticlabs\.ro>$/.test(rawHeader(sentRow.raw, 'from') ?? '') &&
        sentRow.from_email === OWNER_EMAIL,
      JSON.stringify({id: sentRow.id, replyId: afterReply.reply_message_id, to: sentRow.to_json, replyTo: rawHeader(sentRow.raw, 'reply-to'), from: rawHeader(sentRow.raw, 'from')}),
    );
    const sentText = sentRow.body_text ?? '';
    check(
      'reply body: typed text, `---`, quoted original once, in the Sent copy',
      sentText.startsWith(replyTyped) &&
        sentText.includes('\n\n---\nOriginal form submission — Contact staticlabs.ro') &&
        sentText.includes('From: Maria Popescu <maria@example.com>') &&
        sentText.includes('Message: We need a landing page and a booking flow by next month. Can we schedule a call?') &&
        (sentText.match(/Original form submission — Contact staticlabs.ro/g) ?? []).length === 1,
      JSON.stringify(sentText),
    );

    const uiAfterReply = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.forms-table .mrow2')];
      const mariaRow = document.querySelector(${JSON.stringify(`#mm-sub-row-${maria.id}`)});
      return {
        panel: document.querySelector('.form-editor')?.textContent ?? '',
        replyValue: document.querySelector('#mm-sub-reply')?.value ?? '',
        sendDisabled: document.querySelector('#mm-sub-reply-send')?.disabled,
        sendLabel: document.querySelector('#mm-sub-reply-send')?.textContent.trim(),
        mariaRowText: mariaRow?.textContent ?? '',
        unreadDots: rows.filter(r => r.querySelector('span[aria-label="unread"]')).length,
      };
    })()`);
    check(
      'UI shows Replied state + notice, resets the reply box, keeps unread count at 2',
      uiAfterReply.panel.includes('replied') &&
        uiAfterReply.panel.includes('Replied') &&
        uiAfterReply.panel.includes('Re: Contact staticlabs.ro') &&
        uiAfterReply.replyValue.startsWith('\n\n---\nOriginal form submission — Contact staticlabs.ro') &&
        !uiAfterReply.replyValue.includes(replyTyped) &&
        uiAfterReply.sendDisabled === true &&
        uiAfterReply.sendLabel === 'Send another reply' &&
        uiAfterReply.mariaRowText.includes('replied') &&
        uiAfterReply.unreadDots === 2,
      JSON.stringify(uiAfterReply).slice(0, 900),
    );
    // Scroll the panel to its bottom so the Replied metadata + "Reply sent" notice
    // are visible in forms-replied.png.
    await cdp.evaluate(`(() => {
      const admin = document.querySelector('.admin');
      if (admin) admin.scrollTop = admin.scrollHeight;
      const editor = document.querySelector('.form-editor');
      if (editor) editor.scrollTop = editor.scrollHeight;
      return true;
    })()`);
    await waitSettled(cdp);
    await cdp.screenshot(SHOT_REPLIED);
    check('screenshot forms-replied.png written (Replied state + notice)', existsSync(SHOT_REPLIED) && readFileSync(SHOT_REPLIED).length > 5000, SHOT_REPLIED);

    // =======================================================================
    // 9. Back-compat routes + command palette
    // =======================================================================
    console.log('\n[9] back-compat routes + command palette');
    await cdp.send('Page.navigate', {url: `${appUrl}/admin`});
    await cdp.waitForJs('Mailboxes admin screen', `document.readyState === 'complete' && document.querySelector('.adminhead h1')?.textContent === 'Mailboxes' && !document.querySelector('#mm-forms-screen')`, 20000);
    check('/admin still renders Mailboxes (existing route preserved)', true);
    const adminNavStill = await cdp.evaluate(`[...document.querySelectorAll('aside.side .nav')].map(n => n.textContent.trim())`);
    check('sidebar still lists Forms under Admin on /admin', ['Domains', 'Mailboxes', 'Forms', 'Accounts'].every(label => adminNavStill.includes(label)), JSON.stringify(adminNavStill));

    await cdp.send('Page.navigate', {url: `${appUrl}/admin/domains`});
    await cdp.waitForJs('Domains screen', `document.querySelector('.adminhead h1')?.textContent === 'Domains'`, 20000);
    check('/admin/domains still renders Domains', true);
    await cdp.send('Page.navigate', {url: `${appUrl}/admin/accounts`});
    await cdp.waitForJs('Accounts screen', `document.querySelector('.adminhead h1')?.textContent === 'Accounts'`, 20000);
    check('/admin/accounts still renders Accounts', true);

    await cdp.send('Page.navigate', {url: `${appUrl}/mail`});
    await cdp.waitForJs('Mail screen', `document.readyState === 'complete' && !!document.querySelector('aside.side') && !!document.querySelector('.list, .cards')`, 20000);
    check('/mail still renders', true);

    // Command palette: "Admin · Forms" row navigates to /admin/forms.
    await clickSelector(cdp, 'button[title="Command palette (⌘K)"]');
    await cdp.waitForJs('palette open', `!!document.querySelector('.palette .pal-inputrow input')`);
    await setField(cdp, '.palette .pal-inputrow input', 'forms');
    await cdp.waitForJs(
      'palette forms row',
      `[...document.querySelectorAll('.palette .pal-item')].some(el => el.textContent.includes('Admin · Forms'))`,
    );
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.palette .pal-item')].find(el => el.textContent.includes('Admin · Forms'));
      row?.click();
      return Boolean(row);
    })()`);
    await cdp.waitForJs('navigated to /admin/forms from palette', `window.location.pathname === '/admin/forms' && !!document.querySelector('#mm-forms-screen') && !!document.querySelector('#mm-form-row-contact')`, 20000);
    check('command palette "Admin · Forms" navigates to /admin/forms', true);

    // =======================================================================
    // 10. Responsive checks at 1280 and 1440
    // =======================================================================
    console.log('\n[10] responsive layout at 1280 and 1440');
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 800, deviceScaleFactor: 1, mobile: false});
    await sleep(350);
    await clickSelector(cdp, '#mm-form-row-contact');
    await cdp.waitForJs('contact editor at 1280', `document.querySelector('#mm-form-name')?.value === 'Contact staticlabs.ro'`);
    await sleep(250);
    const layout1280 = await cdp.evaluate(`(() => {
      const table = document.querySelector('.forms-table')?.getBoundingClientRect();
      const editor = document.querySelector('.form-editor')?.getBoundingClientRect();
      const side = document.querySelector('aside.side')?.getBoundingClientRect();
      return {
        win: window.innerWidth,
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        tableRight: table?.right,
        editorLeft: editor?.left,
        editorRight: editor?.right,
        sideRight: side?.right,
      };
    })()`);
    check(
      '1280px: Forms tab has no horizontal overflow and list/editor sit side by side inside the viewport',
      layout1280.doc <= 1280 &&
        layout1280.body <= 1280 &&
        layout1280.tableRight <= 1280 &&
        layout1280.editorRight <= 1280 &&
        layout1280.editorLeft >= layout1280.sideRight &&
        layout1280.tableRight <= layout1280.editorLeft,
      JSON.stringify(layout1280),
    );
    await clickSelector(cdp, '#mm-tab-submissions');
    await cdp.waitForJs('submissions at 1280', `document.querySelectorAll('.forms-table .mrow2').length === 4`);
    await clickSelector(cdp, `#mm-sub-row-${maria.id}`);
    await cdp.waitForJs('maria detail at 1280', `(document.querySelector('#mm-sub-reply')?.value ?? '').startsWith('\\n\\n---\\nOriginal form submission')`);
    await sleep(250);
    const subLayout1280 = await cdp.evaluate(`(() => {
      const table = document.querySelector('.forms-table')?.getBoundingClientRect();
      const editor = document.querySelector('.form-editor')?.getBoundingClientRect();
      return {win: window.innerWidth, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, tableRight: table?.right, editorLeft: editor?.left, editorRight: editor?.right};
    })()`);
    check(
      '1280px: Submissions tab has no horizontal overflow and detail panel stays in the viewport',
      subLayout1280.doc <= 1280 &&
        subLayout1280.body <= 1280 &&
        subLayout1280.tableRight <= 1280 &&
        subLayout1280.editorRight <= 1280 &&
        subLayout1280.tableRight <= subLayout1280.editorLeft,
      JSON.stringify(subLayout1280),
    );
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
    await sleep(250);
    const layout1440 = await cdp.evaluate(`({win: window.innerWidth, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth})`);
    check('1440px: no horizontal page overflow', layout1440.doc <= 1440 && layout1440.body <= 1440, JSON.stringify(layout1440));

    console.log('\n--- screenshots ---');
    console.log(`forms:             ${SHOT_FORMS}`);
    console.log(`submission/reply:  ${SHOT_SUBMISSION}`);
    console.log(`replied:           ${SHOT_REPLIED}`);
    console.log(`categories:        ${SHOT_CATEGORIES}`);
    console.log(`categories API:    ${JSON.stringify((await api('/api/mail/tags')).body)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
    }
    if (cdp) cdp.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGTERM');
      await sleep(350);
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    if (server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([serverExited, sleep(5000)]);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    try {
      rmSync(chromeProfile, {recursive: true, force: true});
    } catch {
      // best effort
    }
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all forms UI checks succeeded (${RUN})`);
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
