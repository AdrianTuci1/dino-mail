#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for calendar attendees + invitation notices.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real signed session,
 * SEND_PROVIDER=local) on the freshly built client (`pnpm build`, served from
 * dist/client) and drives the real /calendar React UI:
 *
 *   open the create form, type an invalid invitee -> inline validation error,
 *     nothing created/emailed
 *   fill title + "Invitați" + a future time -> screenshot the form
 *     (docs/screens/calendar-invites.png), submit
 *     -> notice "Event created. Invitation emailed to 2 invitees."
 *     -> Upcoming rail lists the invitees, grid tile has the invitee marker
 *     -> Sent copy has invite.ics (METHOD:REQUEST, ORGANIZER, ATTENDEE)
 *   open the event, retitle + replace one invitee -> notice mentions the
 *     invitation update (2 invitees) and the cancellation (1 removed invitee);
 *     Sent gets REQUEST + CANCEL
 *   delete the event -> notice "Event deleted. Cancellation emailed to 2
 *     invitees."; Sent gets the CANCEL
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
const FORM_SCREENSHOT = path.join(SCREENSHOT_DIR, 'calendar-invites.png');
const SENT_SCREENSHOT = path.join(SCREENSHOT_DIR, 'calendar-invites-sent.png');
const DAY_MS = 24 * 60 * 60 * 1000;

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

function dateKeyUtc(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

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

/** Types into a React controlled input the way a user would (native setter + input event). */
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

    // ---- headless Chrome ------------------------------------------------
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        // The harness sandbox does not let Chrome's own sandbox initialise; this
        // is a disposable headless profile, so run it unsandboxed.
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

    await cdp.send('Page.navigate', {url: `${base}/calendar`});
    await cdp.waitForJs(
      'calendar month grid',
      `document.readyState === 'complete' && !!document.querySelector('.calgrid') && !!document.querySelector('.calhead')`,
      25000,
    );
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
          attachments: (mail.attachments ?? []).map(attachment => ({
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            text: attachmentBytes(attachment.content).toString('utf8'),
          })),
        });
      }
      return parsed;
    }

    // A future day so the event lands in the Upcoming rail (+90 days).
    const futureKey = dateKeyUtc(Date.now() + 7 * DAY_MS);

    // ---- open the create form --------------------------------------------
    await clickButton(cdp, 'Event', 'document.querySelector(".calhead")');
    await cdp.waitForJs('create form', `!!document.querySelector('#cal-title') && !!document.querySelector('#cal-invitees')`, 10000);
    check('create form has a Title and an Invitați input', true);

    // ---- client-side validation: bad invitee -> inline error, no email ----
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
    check('invalid invitee sent no email and created no event', (await newSent()).length === 0 && (await (await fetch(`${base}/api/calendar/events`, {headers: {cookie: cookieHeader}})).json()).items.length === 0);

    // Reopen the form so the screenshot shows a clean create form (no stale error).
    await clickButton(cdp, 'Cancel', 'document.querySelector("form")');
    await cdp.waitForJs('form closed after Cancel', `!document.querySelector('#cal-title')`, 8000);
    await clickButton(cdp, 'Event', 'document.querySelector(".calhead")');
    await cdp.waitForJs('create form reopened', `!!document.querySelector('#cal-title') && !!document.querySelector('#cal-invitees')`, 10000);

    // ---- fill the form with real invitees + a future time -----------------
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
    await cdp.screenshot(FORM_SCREENSHOT);
    check('screenshot of the create form with invitees written', existsSync(FORM_SCREENSHOT), FORM_SCREENSHOT);

    // ---- submit -> notice + Upcoming + grid + Sent copy -------------------
    await clickButton(cdp, 'Create event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'create notice',
      `!document.querySelector('#cal-title') && !!document.querySelector('[role="status"]')`,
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
    await cdp.screenshot(SENT_SCREENSHOT);
    check('screenshot after create (notice + Upcoming invitees) written', existsSync(SENT_SCREENSHOT), SENT_SCREENSHOT);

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

    // ---- edit from the occurrence editor: retitle + replace one invitee ----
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
    await typeInto(cdp, '#occ-title', 'Intro call with Ana (moved)');
    await typeInto(cdp, '#occ-invitees', 'adrian@tuci.dev, bogdan@example.com');
    await clickButton(cdp, 'Save event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'update notice',
      `!document.querySelector('#occ-title') && !!document.querySelector('[role="status"]')`,
      12000,
    );
    const updateNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'update notice mentions the invitation update and the cancellation for the removed invitee',
      updateNotice ===
        'Event updated. Invitation update emailed to 2 invitees; cancellation emailed to 1 invitee.',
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

    // ---- delete from the occurrence editor -> CANCEL ----------------------
    await cdp.evaluate(`(() => {
      const tile = [...document.querySelectorAll('.grid .ev')].find(el => el.textContent.includes('Intro call with Ana (moved)'));
      if (!tile) return false;
      tile.click();
      return true;
    })()`);
    await cdp.waitForJs('occurrence editor for delete', `!!document.querySelector('#occ-title')`, 10000);
    await clickButton(cdp, 'Delete event', 'document.querySelector("form")');
    await cdp.waitForJs(
      'delete notice',
      `!document.querySelector('#occ-title') && !!document.querySelector('[role="status"]')`,
      12000,
    );
    const deleteNotice = await cdp.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`);
    check(
      'delete notice says the cancellation was emailed to both invitees',
      deleteNotice === 'Event deleted. Cancellation emailed to 2 invitees.',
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

    // ---- UI-driven Sent inventory + API state -----------------------------
    const inventory = [];
    for (const row of sentRows()) {
      const mail = await PostalMime.parse(row.raw, {attachmentEncoding: 'arraybuffer'});
      inventory.push({
        subject: mail.subject ?? row.subject,
        to: (mail.to ?? []).map(entry => entry.address).join(','),
        attachment: mail.attachments?.[0]?.filename ?? null,
      });
    }
    check(
      'UI flow produced exactly 4 Sent emails (create, update REQUEST, removed CANCEL, delete CANCEL)',
      inventory.length === 4,
      JSON.stringify(inventory),
    );
    const remaining = await (await fetch(`${base}/api/calendar/events`, {headers: {cookie: cookieHeader}})).json();
    check('event is gone from the API after the UI delete', remaining.items.length === 0);

    console.log('\nobserved payloads:');
    console.log('  create notice ->', JSON.stringify(createNotice));
    console.log('  update notice ->', JSON.stringify(updateNotice));
    console.log('  delete notice ->', JSON.stringify(deleteNotice));
    console.log('  Sent inventory ->', JSON.stringify(inventory));
    console.log(`  screenshots -> ${FORM_SCREENSHOT} , ${SENT_SCREENSHOT}`);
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
    rmSync(chromeProfile, {recursive: true, force: true});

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
    console.log(`\nPASS: all calendar UI / invitation checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
