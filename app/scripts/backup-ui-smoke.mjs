#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for Settings → Backup (owner-only).
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real auth) on the
 * freshly built SPA (`pnpm build`, served from dist/client), with a temp
 * `BACKUP_DIR` seeded with encrypted archives, a temp `BACKUP_CONTROL_DIR` and
 * a display-only `BACKUP_KEY_PATH`, then drives the real React UI while a
 * host-trigger simulator watches `request.json` and writes `status.json` +
 * a new archive (mirroring deploy/…/backup-trigger.sh):
 *
 *   visibility   owner sees a "Backup" chip in Settings (10 tabs), the Profile
 *                "Jump to" card opens `/settings?view=backup`; the view shows
 *                schedule, latest name/age/size, count/total, dir, key path +
 *                escrow warning (key contents never rendered), 2 seeded
 *                archives newest first with correct sizes + download hrefs,
 *                the NDJSON export link (`/api/admin/backup`) and the restore
 *                hint/docs link; zero warnings on a healthy mount;
 *   on-demand    "Create backup now" → POST /api/admin/backup/run (request.json
 *                with UUID/requestedAt/requestedBy; 202) → notice "Backup
 *                requested — it starts within a minute", button disabled,
 *                poll shows pending → running → done, host writes a new
 *                archive + done status with a full-path file, UI shows the
 *                success notice, the request state "done", button re-enabled,
 *                and the archive list refreshes to 3 (newest first) — all
 *                without a page reload; a manual Refresh picks up an archive
 *                added on disk and its removal;
 *   deep links   aliases `backups`, `export`, `restore` canonicalise to
 *                `?view=backup`; reload stays on the view;
 *   responsive   backup view has no horizontal overflow at 768×900 and
 *                390×844 (archives stack into cards on mobile);
 *   member       a non-owner member gets no Backup tab/Profile card; deep
 *                linking to `?view=backup` shows the owner-only notice (no
 *                controls, no crash), and its API call is 403;
 *   CSP/errors   zero CSP violations and uncaught page errors across the run.
 *
 * Screenshot written to docs/screens/:
 *   settings-backup.png   Settings → Backup (light, owner, archives + done run)
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/backup-ui-smoke.mjs
 *
 * Env: CHROME_PATH overrides the Chrome binary; SCREENSHOT_DIR overrides the
 * screenshot directory (default ../docs/screens).
 */

import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `backup-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const CONTROL_DIR = path.join(DATA_DIR, 'control');
const KEY_PATH = path.join(DATA_DIR, 'backup.key');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const KEY_CANARY = `CANARY-UI-BACKUP-KEY-${randomBytes(8).toString('hex')}`;
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');

const OWNER_EMAIL = 'owner@backup-ui.test';
const OWNER_PASSWORD = 'owner-pass-1234';
const MEMBER_EMAIL_LOCAL = 'member';
const MEMBER_PASSWORD = 'member-pass-1234';
const MEMBER_TEMP_PASSWORD = 'member-temp-1234';
const SCHEDULE = 'daily at 03:17 server time';
const KEEP = '14';

/** How long the simulated host backup runs (UI polls every 3 s). */
const HOST_BACKUP_MS = 7000;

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

/** `YYYYMMDDTHHMMSSZ`: the stamp both host backup scripts use in archive names. */
function stampFor(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function pngSize(file) {
  const buffer = readFileSync(file);
  return {width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20)};
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
          message.method === 'Runtime.consoleAPICalled' ||
          message.method === 'Log.entryAdded'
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

  async waitForJs(label, expression, timeoutMs = 20000) {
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

/** The CSP + page-error probe injected into every new document. */
const CSP_PROBE = `
  window.__csp = [];
  window.__pageErrors = [];
  document.addEventListener('securitypolicyviolation', event => {
    window.__csp.push({
      directive: event.violatedDirective,
      blocked: event.blockedURI,
      source: event.sourceFile,
      line: event.lineNumber,
      sample: event.sample,
    });
  });
  window.addEventListener('error', event => {
    const message = String(event.message);
    if (!/ResizeObserver loop/i.test(message)) window.__pageErrors.push(message);
  });
  window.addEventListener('unhandledrejection', event =>
    window.__pageErrors.push('rejection: ' + String(event.reason)),
  );
`;

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------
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

/** Marks the current document, navigates, and waits for the NEW document. */
async function navigateTo(cdp, url, condition, label, timeoutMs = 25000) {
  await cdp.evaluate(`window.__docSentinel = ${JSON.stringify(`nav:${url}:${Date.now()}`)}`);
  await cdp.send('Page.navigate', {url});
  await cdp.waitForJs(
    label,
    `typeof window.__docSentinel === 'undefined' && document.readyState === 'complete' && (${condition})`,
    timeoutMs,
  );
}

async function reloadPage(cdp, condition, label, timeoutMs = 25000) {
  await cdp.evaluate(`window.__docSentinel = 'reload'`);
  await cdp.send('Page.reload');
  await cdp.waitForJs(
    label,
    `typeof window.__docSentinel === 'undefined' && document.readyState === 'complete' && (${condition})`,
    timeoutMs,
  );
}

async function clearCookies(cdp) {
  await cdp.send('Network.clearBrowserCookies');
  await sleep(160);
}

async function setSessionCookie(cdp, sessionValue) {
  await clearCookies(cdp);
  const result = await cdp.send('Network.setCookie', {
    name: SESSION_COOKIE,
    value: sessionValue,
    domain: '127.0.0.1',
    path: '/',
    httpOnly: true,
  });
  requireCondition(result.success !== false, 'Network.setCookie failed');
  await sleep(140);
}

async function pageJson(cdp, pathname, init) {
  return cdp.evaluate(
    `fetch(${JSON.stringify(pathname)}, ${JSON.stringify(init ?? {})}).then(async response => ({status: response.status, body: await response.json().catch(() => null)}))`,
    {awaitPromise: true},
  );
}

/** Asserts the current document has no CSP violations and no page errors. */
async function assertClean(cdp, label) {
  const state = await cdp.evaluate(
    `({csp: window.__csp ?? [], errors: window.__pageErrors ?? []})`,
  );
  return check(
    `${label}: zero CSP violations / uncaught page errors`,
    state.csp.length === 0 && state.errors.length === 0,
    JSON.stringify(state),
  );
}

const BACKUP_VIEW_READY = `
  !!document.querySelector('#backup[data-backup-view][data-backup-available="true"]') &&
  !!document.querySelector('[data-backup-archive]') &&
  document.querySelector('[data-settings-panel]')?.dataset.settingsPanel === 'backup'
`;

async function main() {
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(DATA_DIR, {recursive: true});
  mkdirSync(BACKUP_DIR, {recursive: true});
  mkdirSync(CONTROL_DIR, {recursive: true});
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  // ---- seed fixtures --------------------------------------------------------
  const nowSec = Math.floor(Date.now() / 1000) * 1000;
  const newestDate = new Date(nowSec - 60 * 60 * 1000); // 1 h ago
  const olderDate = new Date(nowSec - 2 * 24 * 60 * 60 * 1000); // 2 d ago
  const newestName = `morrow-backup-${stampFor(newestDate)}.tar.gz.enc`;
  const olderName = `dino-mail-backup-${stampFor(olderDate)}.tar.gz.enc`;
  const newestBytes = Buffer.alloc(6144, 0x41); // 6.00 KB
  const olderBytes = Buffer.alloc(3072, 0x42); // 3.00 KB
  writeFileSync(path.join(BACKUP_DIR, newestName), newestBytes);
  utimesSync(path.join(BACKUP_DIR, newestName), newestDate, newestDate);
  writeFileSync(path.join(BACKUP_DIR, olderName), olderBytes);
  utimesSync(path.join(BACKUP_DIR, olderName), olderDate, olderDate);
  // A symlink + stray file must not show up in the UI.
  symlinkSync(path.join(BACKUP_DIR, newestName), path.join(BACKUP_DIR, `${newestName}.link`));
  writeFileSync(path.join(BACKUP_DIR, 'notes.txt'), 'not an archive');
  // Display-only escrow key: the UI must show the path but never its contents.
  writeFileSync(KEY_PATH, `${KEY_CANARY}\n`, {mode: 0o600});

  const seededNames = [newestName, olderName];
  const expectedTotalBytes = newestBytes.length + olderBytes.length;

  // The archive the simulated host trigger creates when the UI asks for a run.
  const onDemandDate = new Date(Math.floor(Date.now() / 1000) * 1000);
  const onDemandName = `morrow-backup-${stampFor(onDemandDate)}.tar.gz.enc`;
  const onDemandBytes = Buffer.alloc(12288, 0x43); // 12.0 KB
  const manualName = `morrow-backup-${stampFor(new Date(nowSec - 30 * 60 * 1000))}.tar.gz.enc`;
  const manualBytes = Buffer.alloc(2048, 0x44);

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
    ADMIN_NAME: 'Backup Owner',
    SESSION_SECRET,
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    BACKUP_DIR,
    BACKUP_CONTROL_DIR: CONTROL_DIR,
    BACKUP_KEY_PATH: KEY_PATH,
    BACKUP_SCHEDULE: SCHEDULE,
    BACKUP_ARCHIVES_KEEP: KEEP,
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

  let chrome = null;
  let cdp = null;
  let chromeProfile = null;
  const host = {
    interval: null,
    timers: new Set(),
    request: null,
    statusWrites: [],
    completedName: null,
  };

  function stopHostSimulator() {
    if (host.interval !== null) {
      clearInterval(host.interval);
      host.interval = null;
    }
    for (const timer of host.timers) clearTimeout(timer);
    host.timers.clear();
  }

  function writeStatus(payload) {
    const target = path.join(CONTROL_DIR, 'status.json');
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, {mode: 0o600});
    renameSync(tmp, target);
    host.statusWrites.push({state: payload.state, id: payload.id, file: payload.file ?? null});
  }

  /** Mirrors deploy/…/backup-trigger.sh: consume request.json, running → backup → done. */
  function startHostSimulator() {
    if (host.interval !== null) return;
    host.interval = setInterval(() => {
      if (host.request !== null) return;
      const requestPath = path.join(CONTROL_DIR, 'request.json');
      if (!existsSync(requestPath)) return;
      let request;
      try {
        request = JSON.parse(readFileSync(requestPath, 'utf8'));
      } catch {
        return; // the app writes atomically, so this is only a partial read
      }
      host.request = request;
      // The trigger consumes the request before writing "running".
      rmSync(requestPath, {force: true});
      const startedAt = new Date().toISOString();
      writeStatus({
        id: request.id,
        state: 'running',
        startedAt,
        finishedAt: null,
        file: null,
        error: null,
      });
      const timer = setTimeout(() => {
        host.timers.delete(timer);
        writeFileSync(path.join(BACKUP_DIR, onDemandName), onDemandBytes);
        const finishedAt = new Date().toISOString();
        // The real trigger reports the full archive path; the API normalises it.
        writeStatus({
          id: request.id,
          state: 'done',
          startedAt,
          finishedAt,
          file: path.join(BACKUP_DIR, onDemandName),
          error: null,
        });
        host.completedName = onDemandName;
      }, HOST_BACKUP_MS);
      host.timers.add(timer);
    }, 100);
  }

  try {
    await waitForHttp(`${appUrl}/api/health`);

    const api = async (pathname, {method = 'GET', body, cookie} = {}) => {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(`${appUrl}${pathname}`, {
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
      return {status: response.status, body: parsed, headers: response.headers, response};
    };

    async function login(email, password) {
      const result = await api('/api/auth/login', {method: 'POST', body: {email, password}});
      const session = cookieFromResponse(result.response, SESSION_COOKIE);
      return {...result, session, cookie: session ? `${SESSION_COOKIE}=${session}` : ''};
    }

    // ---- seed owner + member through the real API ----------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Backup Owner'},
    });
    requireCondition(setup.status === 200, `owner setup failed: ${JSON.stringify(setup.body)}`);
    const ownerLogin = await login(OWNER_EMAIL, OWNER_PASSWORD);
    requireCondition(ownerLogin.status === 200 && ownerLogin.session, 'owner login failed');
    const ownerSession = ownerLogin.session;
    const ownerCookie = ownerLogin.cookie;

    const createdMember = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: MEMBER_EMAIL_LOCAL, name: 'Backup Member', roleType: 'personal'},
    });
    requireCondition(
      createdMember.status === 201,
      `member mailbox failed: HTTP ${createdMember.status} ${JSON.stringify(createdMember.body)}`,
    );
    const memberId = createdMember.body.item.id;
    const memberEmail = createdMember.body.item.address;
    const setMemberPass = await api(`/api/admin/accounts/${memberId}/password`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: MEMBER_TEMP_PASSWORD},
    });
    requireCondition(setMemberPass.status === 200, 'setting member password failed');
    const memberTempLogin = await login(memberEmail, MEMBER_TEMP_PASSWORD);
    requireCondition(
      memberTempLogin.status === 200 && memberTempLogin.cookie,
      `member temp login failed: ${JSON.stringify(memberTempLogin.body)}`,
    );
    const memberSelfChange = await api('/api/admin/accounts/self/password', {
      method: 'POST',
      cookie: memberTempLogin.cookie,
      body: {oldPassword: MEMBER_TEMP_PASSWORD, newPassword: MEMBER_PASSWORD},
    });
    requireCondition(
      memberSelfChange.status === 200,
      `member self password change failed: HTTP ${memberSelfChange.status} ${JSON.stringify(memberSelfChange.body)}`,
    );
    const memberLogin = await login(memberEmail, MEMBER_PASSWORD);
    requireCondition(
      memberLogin.status === 200 && memberLogin.session,
      `member login failed: ${JSON.stringify(memberLogin.body)}`,
    );
    const memberSession = memberLogin.session;

    // ---- Chrome --------------------------------------------------------------
    chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-backup-ui-'));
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
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: CSP_PROBE});
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // =========================================================================
    console.log('\n[1] Owner: Profile Jump-to card + Backup chip deep link');
    // =========================================================================
    await setSessionCookie(cdp, ownerSession);
    await navigateTo(
      cdp,
      `${appUrl}/settings`,
      `!!document.querySelector('#profile') && !!document.querySelector('[data-settings-tabs]')`,
      'owner Settings Profile',
    );
    {
      const info = await cdp.evaluate(`(() => ({
        tabs: [...document.querySelectorAll('[data-settings-tab]')].map(tab => ({
          id: tab.dataset.settingsTab,
          label: tab.textContent.trim(),
        })),
        backupCard: !!document.querySelector('[data-settings-link="backup"]'),
        backupCardText: document.querySelector('[data-settings-link="backup"]')?.textContent ?? '',
        activeTab: document.querySelector('[data-settings-tab][aria-selected="true"]')?.dataset.settingsTab ?? null,
        backupInDom: !!document.querySelector('#backup'),
      }))()`);
      check(
        'owner sees 10 Settings tabs including "Backup" (last) and a Profile Jump-to Backup card',
        info.tabs.length === 10 &&
          info.tabs[9]?.id === 'backup' &&
          info.tabs[9]?.label === 'Backup' &&
          info.backupCard === true &&
          /Backup/.test(info.backupCardText) &&
          info.activeTab === 'profile' &&
          info.backupInDom === false,
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'Settings Profile');
    await clickSelector(cdp, '[data-settings-link="backup"]');
    await cdp.waitForJs('Backup view via Profile card', BACKUP_VIEW_READY, 15000);
    await sleep(300);
    {
      const info = await cdp.evaluate(`(() => ({
        viewParam: new URLSearchParams(location.search).get('view'),
        activeTab: document.querySelector('[data-settings-tab][aria-selected="true"]')?.dataset.settingsTab ?? null,
        crumb: (document.querySelector('[data-settings-crumb]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        panel: document.querySelector('[data-settings-panel]')?.dataset.settingsPanel ?? null,
        settingsView: document.querySelector('.settings-screen')?.dataset.settingsView ?? null,
        available: document.querySelector('#backup')?.dataset.backupAvailable ?? null,
        runtime: document.querySelector('#backup')?.dataset.backupRuntime ?? null,
        trigger: document.querySelector('#backup')?.dataset.backupTriggerAvailable ?? null,
        rows: [...document.querySelectorAll('[data-backup-archive]')].map(row => row.dataset.backupArchive),
      }))()`);
      check(
        'Backup view opens on /settings?view=backup: active tab, "Settings Backup" crumb, node/available/trigger flags, 2 archives newest first',
        info.viewParam === 'backup' &&
          info.activeTab === 'backup' &&
          info.crumb === 'Settings Backup' &&
          info.panel === 'backup' &&
          info.settingsView === 'backup' &&
          info.available === 'true' &&
          info.runtime === 'node' &&
          info.trigger === 'true' &&
          JSON.stringify(info.rows) === JSON.stringify(seededNames),
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'Settings Backup (owner)');

    // =========================================================================
    console.log('\n[2] Backup view content: schedule/latest/archives/key path/export');
    // =========================================================================
    {
      const info = await cdp.evaluate(`(() => {
        const section = document.querySelector('#backup');
        const text = section?.textContent ?? '';
        const auto = document.querySelector('[data-backup-auto]');
        const rows = [...document.querySelectorAll('[data-backup-archive]')].map(row => {
          const name = row.dataset.backupArchive;
          const link = row.querySelector('[data-backup-download]');
          return {
            name,
            text: (row.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            size: row.querySelector('[data-backup-archive-size]')?.getAttribute('data-backup-archive-size') ?? null,
            href: link?.getAttribute('href') ?? null,
            download: link?.getAttribute('download') ?? null,
            aria: link?.getAttribute('aria-label') ?? null,
            isLink: link?.tagName === 'A',
          };
        });
        const exportLink = document.querySelector('[data-backup-export]');
        const docsLink = document.querySelector('[data-backup-docs]');
        return {
          text,
          autoText: auto?.textContent ?? '',
          rows,
          escrow: !!document.querySelector('[data-backup-escrow]'),
          warnings: document.querySelectorAll('[data-backup-warning]').length,
          emptyUnavailable: !!document.querySelector('[data-backup-empty="unavailable"]'),
          run: !!document.querySelector('[data-backup-run]'),
          runDisabled: document.querySelector('[data-backup-run]')?.disabled ?? null,
          runText: document.querySelector('[data-backup-run]')?.textContent?.trim() ?? '',
          refresh: !!document.querySelector('[data-backup-refresh]'),
          exportHref: exportLink?.getAttribute('href') ?? null,
          exportDownload: exportLink?.hasAttribute('download') ?? false,
          docsHref: docsLink?.getAttribute('href') ?? null,
          keyPathShown: text.includes(${JSON.stringify(KEY_PATH)}),
          canaryLeaked: text.includes(${JSON.stringify(KEY_CANARY)}),
        };
      })()`);
      check(
        'Automatic card shows schedule + retention, latest name/relative age/size, count/total, backup dir and key path',
        info.autoText.includes(SCHEDULE) &&
          info.autoText.includes(`keep ${KEEP} archives`) &&
          info.autoText.includes(newestName) &&
          /1 h ago/.test(info.autoText) &&
          info.autoText.includes('6.00 KB') &&
          info.autoText.includes('2 archives') &&
          info.autoText.includes('9.00 KB') &&
          info.autoText.includes(BACKUP_DIR) &&
          info.keyPathShown === true,
        info.autoText.slice(0, 500),
      );
      check(
        'escrow warning is shown and the key contents never reach the page (path only)',
        info.escrow === true &&
          /not/i.test(info.autoText) &&
          /offline/i.test(info.autoText) &&
          /offsite/i.test(info.autoText) &&
          info.canaryLeaked === false,
        JSON.stringify({escrow: info.escrow, canaryLeaked: info.canaryLeaked}),
      );
      check(
        'healthy mount → no warning rows and no unavailable empty state',
        info.warnings === 0 && info.emptyUnavailable === false,
        JSON.stringify({warnings: info.warnings, unavailable: info.emptyUnavailable}),
      );
      check(
        'archives table lists both archives newest first with exact rows, sizes and Download anchors',
        info.rows.length === 2 &&
          info.rows[0].name === newestName &&
          info.rows[1].name === olderName &&
          info.rows[0].size === String(newestBytes.length) &&
          info.rows[1].size === String(olderBytes.length) &&
          info.rows[0].text.includes('6.00 KB') &&
          info.rows[1].text.includes('3.00 KB') &&
          info.rows[0].text.includes('1 h ago') &&
          info.rows[1].text.includes('2 d ago') &&
          info.rows.every((row, index) => {
            const name = seededNames[index];
            return (
              row.isLink === true &&
              row.href === `/api/admin/backup/archives/${encodeURIComponent(name)}` &&
              row.download === name &&
              row.aria === `Download ${name}`
            );
          }),
        JSON.stringify(info.rows),
      );
      check(
        '"Create backup now" + Refresh are visible/enabled; export link targets /api/admin/backup with download; restore hint links docs/storage.md',
        info.run === true &&
          info.runDisabled === false &&
          info.runText === 'Create backup now' &&
          info.refresh === true &&
          info.exportHref === '/api/admin/backup' &&
          info.exportDownload === true &&
          typeof info.docsHref === 'string' &&
          info.docsHref.includes('docs/storage.md') &&
          info.text.includes('/api/admin/restore') &&
          info.text.includes('scripts/restore.mjs') &&
          info.text.includes('Portable export (NDJSON)'),
        JSON.stringify({
          run: info.run,
          runText: info.runText,
          exportHref: info.exportHref,
          docsHref: info.docsHref,
        }),
      );
      const statusFromPage = await pageJson(cdp, '/api/admin/backup/status');
      check(
        'owner session can read /api/admin/backup/status from the page (200, 2 archives)',
        statusFromPage.status === 200 &&
          statusFromPage.body?.count === 2 &&
          statusFromPage.body?.latest?.name === newestName,
        JSON.stringify({status: statusFromPage.status, count: statusFromPage.body?.count}),
      );
    }

    // =========================================================================
    console.log('\n[3] Create backup now: 202 → request pending/running → done + new archive');
    // =========================================================================
    {
      requireCondition(
        !existsSync(path.join(CONTROL_DIR, 'request.json')) &&
          !existsSync(path.join(CONTROL_DIR, 'status.json')),
        'control dir should be empty before the run',
      );
      startHostSimulator();
      await clickSelector(cdp, '[data-backup-run]');
      await cdp.waitForJs(
        'request element appears and button is disabled',
        `!!document.querySelector('[data-backup-request]') && document.querySelector('[data-backup-run]')?.disabled === true`,
        8000,
      );
      {
        const early = await cdp.evaluate(`(() => ({
          state: document.querySelector('[data-backup-request]')?.dataset.backupRequestState ?? null,
          requestText: document.querySelector('[data-backup-request]')?.textContent?.trim() ?? '',
          notice: document.querySelector('[data-backup-notice]')?.textContent?.trim() ?? '',
          noticeTone: document.querySelector('[data-backup-notice]')?.dataset.tone ?? null,
          disabled: document.querySelector('[data-backup-run]')?.disabled ?? null,
          label: document.querySelector('[data-backup-run]')?.textContent?.trim() ?? '',
        }))()`);
        check(
          'after clicking: queued/running request is shown, "Backup requested — it starts within a minute" notice appears, button disabled',
          ['pending', 'running'].includes(early.state) &&
            /Backup requested — it starts within a minute/.test(early.notice) &&
            early.noticeTone === 'ok' &&
            early.disabled === true &&
            /Backup in progress/.test(early.label),
          JSON.stringify(early),
        );
      }
      // Wait for the polled status to show the host running the backup (first
      // poll ~3 s; the simulator reports done after ~7 s).
      await cdp.waitForJs(
        'poll observes the running state',
        `document.querySelector('[data-backup-request]')?.dataset.backupRequestState === 'running'`,
        12000,
      );
      {
        const running = await cdp.evaluate(`(() => ({
          state: document.querySelector('[data-backup-request]')?.dataset.backupRequestState ?? null,
          text: document.querySelector('[data-backup-request]')?.textContent?.trim() ?? '',
          disabled: document.querySelector('[data-backup-run]')?.disabled ?? null,
          rows: document.querySelectorAll('[data-backup-archive]').length,
        }))()`);
        check(
          'while running: request state "running", button still disabled, archive list still 2',
          running.state === 'running' &&
            /running the backup/i.test(running.text) &&
            running.disabled === true &&
            running.rows === 2,
          JSON.stringify(running),
        );
      }
      // The host writes the new archive + done; the next poll must finish and
      // refresh the list without a page reload.
      await cdp.waitForJs(
        'poll observes done and the new archive appears',
        `document.querySelector('[data-backup-request]')?.dataset.backupRequestState === 'done' &&
         document.querySelectorAll('[data-backup-archive]').length === 3 &&
         [...document.querySelectorAll('[data-backup-archive]')].some(row => row.dataset.backupArchive === ${JSON.stringify(onDemandName)}) &&
         document.querySelector('[data-backup-notice]')?.dataset.tone === 'ok' &&
         (document.querySelector('[data-backup-notice]')?.textContent ?? '').includes('Backup completed') &&
         document.querySelector('[data-backup-run]')?.disabled === false`,
        25000,
      );
      await sleep(250);
      {
        const done = await cdp.evaluate(`(() => ({
          rows: [...document.querySelectorAll('[data-backup-archive]')].map(row => row.dataset.backupArchive),
          requestState: document.querySelector('[data-backup-request]')?.dataset.backupRequestState ?? null,
          requestText: document.querySelector('[data-backup-request]')?.textContent?.trim() ?? '',
          requestTone: document.querySelector('[data-backup-request]')?.dataset.tone ?? null,
          notice: document.querySelector('[data-backup-notice]')?.textContent?.trim() ?? '',
          noticeTone: document.querySelector('[data-backup-notice]')?.dataset.tone ?? null,
          disabled: document.querySelector('[data-backup-run]')?.disabled ?? null,
          label: document.querySelector('[data-backup-run]')?.textContent?.trim() ?? '',
          latestText: document.querySelector('[data-backup-auto]')?.textContent ?? '',
          newHref: document.querySelector('[data-backup-download]')?.getAttribute('href') ?? null,
          count: document.querySelector('[data-backup-archives-card] .count')?.textContent?.trim() ?? null,
        }))()`);
        check(
          'done: archive list refreshed to 3 newest-first (new archive at top) with its Download link, no reload',
          JSON.stringify(done.rows) === JSON.stringify([onDemandName, newestName, olderName]) &&
            done.newHref === `/api/admin/backup/archives/${encodeURIComponent(onDemandName)}` &&
            done.count === '3',
          JSON.stringify({rows: done.rows, href: done.newHref, count: done.count}),
        );
        check(
          'done: request state "done" + success notice name the new archive; button re-enabled as "Create backup now"',
          done.requestState === 'done' &&
            done.requestTone === 'ok' &&
            done.requestText.includes(onDemandName) &&
            /Backup completed/.test(done.notice) &&
            done.notice.includes(onDemandName) &&
            done.noticeTone === 'ok' &&
            done.disabled === false &&
            done.label === 'Create backup now' &&
            done.latestText.includes(onDemandName) &&
            /(just now|\d+ s ago)/.test(done.latestText),
          JSON.stringify({
            requestState: done.requestState,
            requestText: done.requestText,
            notice: done.notice,
            disabled: done.disabled,
            label: done.label,
          }),
        );
        check(
          'host protocol: request.json had a UUID + requestedAt + requestedBy owner; consumed; running → done with full-path file normalised',
          host.request !== null &&
            UUID_RE.test(host.request.id ?? '') &&
            Number.isFinite(Date.parse(host.request.requestedAt ?? '')) &&
            host.request.requestedBy === OWNER_EMAIL &&
            host.statusWrites.map(entry => entry.state).join(',') === 'running,done' &&
            host.statusWrites[1]?.file === path.join(BACKUP_DIR, onDemandName) &&
            !existsSync(path.join(CONTROL_DIR, 'request.json')) &&
            JSON.parse(readFileSync(path.join(CONTROL_DIR, 'status.json'), 'utf8')).state === 'done',
          JSON.stringify({
            request: host.request,
            writes: host.statusWrites,
            requestExists: existsSync(path.join(CONTROL_DIR, 'request.json')),
          }),
        );
      }
    }
    await assertClean(cdp, 'Settings Backup after on-demand run');

    // =========================================================================
    console.log('\n[4] In-view Refresh picks up an archive added/removed on disk');
    // =========================================================================
    {
      writeFileSync(path.join(BACKUP_DIR, manualName), manualBytes);
      await clickSelector(cdp, '[data-backup-refresh]');
      await cdp.waitForJs(
        'Refresh shows the archive added on disk',
        `document.querySelectorAll('[data-backup-archive]').length === 4 &&
         [...document.querySelectorAll('[data-backup-archive]')].some(row => row.dataset.backupArchive === ${JSON.stringify(manualName)})`,
        10000,
      );
      rmSync(path.join(BACKUP_DIR, manualName), {force: true});
      await clickSelector(cdp, '[data-backup-refresh]');
      await cdp.waitForJs(
        'Refresh drops the archive removed from disk',
        `document.querySelectorAll('[data-backup-archive]').length === 3 &&
         ![...document.querySelectorAll('[data-backup-archive]')].some(row => row.dataset.backupArchive === ${JSON.stringify(manualName)})`,
        10000,
      );
      check(
        'the in-view Refresh button re-reads the host status in place (added archive appears, removed archive disappears)',
        true,
      );
    }

    // =========================================================================
    console.log('\n[4b] Unavailable mounts: explanatory empty state + export, no run button');
    // =========================================================================
    {
      const backupHidden = `${BACKUP_DIR}.hidden`;
      const controlHidden = `${CONTROL_DIR}.hidden`;
      renameSync(BACKUP_DIR, backupHidden);
      renameSync(CONTROL_DIR, controlHidden);
      await clickSelector(cdp, '[data-backup-refresh]');
      await cdp.waitForJs(
        'unavailable state renders after refresh',
        `document.querySelector('#backup')?.getAttribute('data-backup-available') === 'false' &&
         document.querySelector('#backup')?.getAttribute('data-backup-trigger-available') === 'false' &&
         !!document.querySelector('[data-backup-empty="unavailable"]') &&
         !!document.querySelector('[data-backup-trigger-unavailable]') &&
         !document.querySelector('[data-backup-run]')`,
        10000,
      );
      {
        const info = await cdp.evaluate(`(() => {
          const text = document.querySelector('#backup')?.textContent ?? '';
          return {
            warnings: [...document.querySelectorAll('[data-backup-warning]')].map(el => el.textContent.trim()),
            emptyUnavailable: !!document.querySelector('[data-backup-empty="unavailable"]'),
            emptyArchives: !!document.querySelector('[data-backup-empty="archives"]'),
            run: !!document.querySelector('[data-backup-run]'),
            triggerUnavailable: !!document.querySelector('[data-backup-trigger-unavailable]'),
            exportHref: document.querySelector('[data-backup-export]')?.getAttribute('href') ?? null,
            rows: document.querySelectorAll('[data-backup-archive]').length,
            state: document.querySelector('[data-backup-state]')?.textContent?.trim() ?? null,
            hasRequest: !!document.querySelector('[data-backup-request]'),
            mentionsDir: text.includes(${JSON.stringify(BACKUP_DIR)}),
            mentionsTrigger: /trigger control directory/i.test(text),
            mentionsExport: /Portable export \\(NDJSON\\)/.test(text),
          };
        })()`);
        check(
          'missing backup + trigger dirs: "unavailable" empty state + warnings, no run button/archives/request, NDJSON export still offered',
          info.emptyUnavailable === true &&
            info.emptyArchives === true &&
            info.run === false &&
            info.triggerUnavailable === true &&
            info.exportHref === '/api/admin/backup' &&
            info.rows === 0 &&
            info.state === 'unavailable' &&
            info.hasRequest === false &&
            info.warnings.length >= 2 &&
            info.warnings.some(warning => /not mounted/i.test(warning)) &&
            info.warnings.some(warning => /On-demand backups are unavailable/.test(warning)) &&
            info.mentionsDir === true &&
            info.mentionsTrigger === true &&
            info.mentionsExport === true,
          JSON.stringify(info),
        );
      }
      await assertClean(cdp, 'Settings Backup (unavailable mounts)');
      renameSync(backupHidden, BACKUP_DIR);
      renameSync(controlHidden, CONTROL_DIR);
      await clickSelector(cdp, '[data-backup-refresh]');
      await cdp.waitForJs(
        'remounting restores the available state',
        `document.querySelector('#backup')?.getAttribute('data-backup-available') === 'true' &&
         document.querySelector('#backup')?.getAttribute('data-backup-trigger-available') === 'true' &&
         !!document.querySelector('[data-backup-run]') &&
         document.querySelectorAll('[data-backup-archive]').length === 3`,
        10000,
      );
      check(
        'remounting the backup + trigger dirs restores available state, run button and the 3 archives',
        true,
      );
    }

    // =========================================================================
    console.log('\n[5] Screenshot + reload + deep-link aliases');
    // =========================================================================
    await cdp.evaluate(`(() => { const el = document.querySelector('.admin'); if (el) el.scrollTop = 0; return true; })()`);
    await sleep(300);
    const shotPath = path.join(SCREENSHOT_DIR, 'settings-backup.png');
    await cdp.screenshot(shotPath);
    screenshots.push(shotPath);
    {
      const size = existsSync(shotPath) ? pngSize(shotPath) : null;
      check(
        'screenshot settings-backup.png written (Backup view, 1440x900)',
        size?.width === 1440 && size?.height === 900,
        JSON.stringify(size),
      );
    }

    await reloadPage(cdp, BACKUP_VIEW_READY, 'reload on ?view=backup');
    await sleep(300);
    {
      const info = await cdp.evaluate(`(() => ({
        viewParam: new URLSearchParams(location.search).get('view'),
        activeTab: document.querySelector('[data-settings-tab][aria-selected="true"]')?.dataset.settingsTab ?? null,
        rows: [...document.querySelectorAll('[data-backup-archive]')].map(row => row.dataset.backupArchive),
        requestState: document.querySelector('[data-backup-request]')?.dataset.backupRequestState ?? null,
      }))()`);
      check(
        'reload keeps the Backup view, its 3 archives and the last "done" request state',
        info.viewParam === 'backup' &&
          info.activeTab === 'backup' &&
          JSON.stringify(info.rows) === JSON.stringify([onDemandName, newestName, olderName]) &&
          info.requestState === 'done',
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'Settings Backup reload');

    for (const alias of ['backups', 'export', 'restore']) {
      await navigateTo(
        cdp,
        `${appUrl}/settings?view=${alias}`,
        BACKUP_VIEW_READY,
        `deep link ?view=${alias}`,
      );
      await cdp.waitForJs(
        `?view=${alias} canonicalises to ?view=backup`,
        `new URLSearchParams(location.search).get('view') === 'backup' &&
         document.querySelector('[data-settings-tab][aria-selected="true"]')?.dataset.settingsTab === 'backup'`,
        8000,
      );
      check(`deep link /settings?view=${alias} canonicalises to the Backup view`, true);
    }

    // =========================================================================
    console.log('\n[6] Responsive 768×900 and 390×844: no overflow, cards stack');
    // =========================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 768,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(350);
    {
      const report = await cdp.evaluate(`(() => {
        const vw = window.innerWidth;
        const admin = document.querySelector('.admin');
        const cards = [...document.querySelectorAll('#backup .settings-backup-card')];
        const rows = [...document.querySelectorAll('#backup [data-backup-archive]')];
        return {
          vw,
          docScroll: document.documentElement.scrollWidth,
          bodyScroll: document.body.scrollWidth,
          adminScroll: admin?.scrollWidth ?? 0,
          adminClient: admin?.clientWidth ?? 0,
          cardsInViewport: cards.every(card => {
            const r = card.getBoundingClientRect();
            return r.left >= -1 && r.right <= vw + 1;
          }),
          rowsInViewport: rows.every(row => {
            const r = row.getBoundingClientRect();
            return r.left >= -1 && r.right <= vw + 1;
          }),
          rowCount: rows.length,
        };
      })()`);
      check(
        'tablet 768×900: Backup cards/table stay inside the viewport with no horizontal overflow',
        report.docScroll <= report.vw + 1 &&
          report.bodyScroll <= report.vw + 1 &&
          report.adminScroll <= report.adminClient + 1 &&
          report.cardsInViewport === true &&
          report.rowsInViewport === true &&
          report.rowCount === 3,
        JSON.stringify(report),
      );
    }

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await sleep(350);
    {
      const report = await cdp.evaluate(`(() => {
        const vw = window.innerWidth;
        const admin = document.querySelector('.admin');
        const cards = [...document.querySelectorAll('#backup .settings-backup-card')];
        const rows = [...document.querySelectorAll('#backup [data-backup-archive]')];
        const head = document.querySelector('#backup .mhead');
        const firstRow = rows[0];
        return {
          vw,
          docScroll: document.documentElement.scrollWidth,
          bodyScroll: document.body.scrollWidth,
          adminScroll: admin?.scrollWidth ?? 0,
          adminClient: admin?.clientWidth ?? 0,
          cardsInViewport: cards.every(card => {
            const r = card.getBoundingClientRect();
            return r.left >= -1 && r.right <= vw + 1;
          }),
          rowsInViewport: rows.every(row => {
            const r = row.getBoundingClientRect();
            return r.left >= -1 && r.right <= vw + 1;
          }),
          rowCount: rows.length,
          headDisplay: head ? getComputedStyle(head).display : '',
          rowColumns: firstRow
            ? getComputedStyle(firstRow).gridTemplateColumns.split(' ').filter(Boolean).length
            : 0,
        };
      })()`);
      check(
        'mobile 390×844: no horizontal overflow, archive rows stack into 2-column cards (header hidden)',
        report.docScroll <= report.vw + 1 &&
          report.bodyScroll <= report.vw + 1 &&
          report.adminScroll <= report.adminClient + 1 &&
          report.cardsInViewport === true &&
          report.rowsInViewport === true &&
          report.rowCount === 3 &&
          report.headDisplay === 'none' &&
          report.rowColumns === 2,
        JSON.stringify(report),
      );
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(250);

    // =========================================================================
    console.log('\n[7] Non-owner member: no Backup tab/card, deep link shows owner-only notice');
    // =========================================================================
    await setSessionCookie(cdp, memberSession);
    await navigateTo(
      cdp,
      `${appUrl}/settings`,
      `!!document.querySelector('#profile') && !!document.querySelector('[data-settings-tabs]')`,
      'member Settings Profile',
    );
    {
      const info = await cdp.evaluate(`(() => ({
        tabs: [...document.querySelectorAll('[data-settings-tab]')].map(tab => tab.dataset.settingsTab),
        backupCard: !!document.querySelector('[data-settings-link="backup"]'),
        roleBadge: document.querySelector('.adminhead .badge')?.textContent?.trim() ?? null,
      }))()`);
      check(
        'member Profile: 9 tabs (no Backup) and no Backup Jump-to card; role badge says member',
        info.tabs.length === 9 &&
          !info.tabs.includes('backup') &&
          info.backupCard === false &&
          info.roleBadge === 'member',
        JSON.stringify(info),
      );
    }
    await navigateTo(
      cdp,
      `${appUrl}/settings?view=backup`,
      `!!document.querySelector('#backup[data-backup-view]') && !!document.querySelector('[data-backup-owner-only]')`,
      'member deep link ?view=backup',
    );
    await sleep(300);
    {
      const info = await cdp.evaluate(`(() => {
        const section = document.querySelector('#backup');
        return {
          forbidden: section?.hasAttribute('data-backup-forbidden') ?? false,
          noticeText: (document.querySelector('[data-backup-owner-only]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          tabs: [...document.querySelectorAll('[data-settings-tab]')].map(tab => tab.dataset.settingsTab),
          activeTab: document.querySelector('[data-settings-tab][aria-selected="true"]')?.dataset.settingsTab ?? null,
          hasRun: !!document.querySelector('[data-backup-run]'),
          hasArchives: !!document.querySelector('[data-backup-archives]'),
          hasExport: !!document.querySelector('[data-backup-export]'),
          hasEscrow: !!document.querySelector('[data-backup-escrow]'),
          hasKeyPath: (section?.textContent ?? '').includes(${JSON.stringify(KEY_PATH)}),
          hasCanary: (section?.textContent ?? '').includes(${JSON.stringify(KEY_CANARY)}),
          crumb: (document.querySelector('[data-settings-crumb]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        };
      })()`);
      check(
        'member deep link: owner-only notice (role named), no Backup tab, no run/archive/export/key controls or key contents, crumb stays Settings Backup',
        info.forbidden === true &&
          /Only the installation owner can view or manage backups/.test(info.noticeText) &&
          /member/.test(info.noticeText) &&
          info.tabs.length === 9 &&
          !info.tabs.includes('backup') &&
          info.activeTab === null &&
          info.hasRun === false &&
          info.hasArchives === false &&
          info.hasExport === false &&
          info.hasEscrow === false &&
          info.hasKeyPath === false &&
          info.hasCanary === false &&
          info.crumb === 'Settings Backup',
        JSON.stringify(info),
      );
      const apiAsMember = await pageJson(cdp, '/api/admin/backup/status');
      const apiRunAsMember = await pageJson(cdp, '/api/admin/backup/run', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: '{}',
      });
      check(
        'member API calls are refused: status 403 forbidden, run 403 forbidden',
        apiAsMember.status === 403 &&
          apiAsMember.body?.error === 'forbidden' &&
          apiRunAsMember.status === 403 &&
          apiRunAsMember.body?.error === 'forbidden',
        JSON.stringify({status: apiAsMember.status, run: apiRunAsMember.status}),
      );
    }
    await assertClean(cdp, 'Settings Backup (member deep link)');

    // =========================================================================
    console.log('\n[8] No uncaught page exceptions / CSP violations overall');
    // =========================================================================
    {
      const consoleErrors = cdp.events
        .filter(event => event.method === 'Runtime.exceptionThrown')
        .concat(
          cdp.events.filter(
            event => event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error',
          ),
        );
      check(
        'no uncaught page exceptions or console errors while driving Settings → Backup (owner + member)',
        consoleErrors.length === 0,
        JSON.stringify(consoleErrors.slice(0, 2)),
      );
    }

    console.log('\nscreenshots:');
    for (const file of screenshots) console.log(`  ${file}`);
    console.log(`\nsmoke run id: ${RUN}`);
  } finally {
    stopHostSimulator();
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
      if (chromeProfile) rmSync(chromeProfile, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all backup UI checks succeeded (${RUN})`);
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
