#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for the two-factor authentication UI.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real setup/login) on
 * the freshly built SPA (`pnpm build`, served from dist/client) and drives the
 * real React UI in headless Chrome while watching for CSP violations and page
 * errors:
 *
 *   login (2FA off)   the password-only login form is unchanged (no code step)
 *   Settings setup    Settings → Two-factor shows status + current-password form;
 *                     wrong password is rejected inline; Set up 2FA renders the
 *                     QR data URL + manual secret + otpauth link + 10 recovery
 *                     codes (copy/download), and a wrong confirmation code is
 *                     rejected before the valid code enables 2FA
 *   Settings disable  enabled status + password/code form; wrong code rejected;
 *                     valid password + TOTP disables, refreshes the status and
 *                     keeps this browser signed in (fresh session cookie)
 *   login step-up     seeded 2FA member: password -> "Autentificare în doi pași"
 *                     with no session yet; autofocus on the single code input;
 *                     wrong code shows attempts-left (Enter submits); a valid
 *                     TOTP lands in the app; a recovery code also works (after
 *                     Back to the password form); challenge is not persisted in
 *                     localStorage/sessionStorage
 *   Admin reset       Admin → Accounts badges the 2FA account, hides Reset 2FA on
 *                     the owner's own row, resets the member's 2FA with an in-app
 *                     notice, removes the badge, revokes the member's old session
 *                     and lets the member sign in with password only
 *   CSP/errors        every page/screen renders with zero CSP violations and no
 *                     uncaught page errors; no CSP console errors
 *
 * Screenshots written to docs/screens/:
 *   settings-two-factor.png   Settings → Two-factor setup panel (QR + codes)
 *   login-two-factor.png      login second step
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/security-2fa-ui-smoke.mjs
 *
 * Env: CHROME_PATH overrides the Chrome binary.
 */

import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {createHmac, randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const APP_DIR = process.cwd();
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `security-2fa-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'owner@example.test';
const OWNER_PASSWORD = 'owner-pass-1234';
const MEMBER_PASSWORD = 'member-pass-1234';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');

const STEP_MS = 30_000;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${String(detail).slice(0, 700)}`;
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

// ---------------------------------------------------------------------------
// Independent TOTP helper (base32 + RFC 6238 SHA-1), validated against the RFC
// test vector and used to drive the real authenticator-code inputs.
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input) {
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/[\s-]+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotp(secretBase32, step) {
  const key = base32Decode(secretBase32);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function stepNow() {
  return Math.floor(Date.now() / STEP_MS);
}

function codeAtStep(secret, step) {
  return hotp(secret, step);
}

function currentCode(secret) {
  return codeAtStep(secret, stepNow());
}

function wrongTotpCode(secret) {
  const window = new Set([-1, 0, 1].map(offset => codeAtStep(secret, stepNow() + offset)));
  for (let candidate = 0; candidate < 1000; candidate += 1) {
    const code = String(candidate).padStart(6, '0');
    if (!window.has(code)) return code;
  }
  return '000000';
}

async function sleepUntilNextStep() {
  const next = (Math.floor(Date.now() / STEP_MS) + 1) * STEP_MS;
  await sleep(Math.max(0, next - Date.now()) + 100);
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

async function typeInto(cdp, selector, value) {
  const ok = await cdp.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    input.focus();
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

async function pressEnter(cdp) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: '\r',
    unmodifiedText: '\r',
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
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

async function clearCookies(cdp) {
  await cdp.send('Network.clearBrowserCookies');
  await sleep(150);
}

async function setSessionCookie(cdp, sessionValue) {
  const result = await cdp.send('Network.setCookie', {
    name: SESSION_COOKIE,
    value: sessionValue,
    domain: '127.0.0.1',
    path: '/',
    httpOnly: true,
  });
  requireCondition(result.success !== false, 'Network.setCookie failed');
  await sleep(120);
}

async function pageJson(cdp, pathname) {
  return cdp.evaluate(
    `fetch(${JSON.stringify(pathname)}).then(async response => ({status: response.status, body: await response.json().catch(() => null)}))`,
    {awaitPromise: true},
  );
}

/** Asserts the current document has no CSP violations and no page errors. */
async function assertClean(cdp, label) {
  const state = await cdp.evaluate(`({csp: window.__csp ?? [], errors: window.__pageErrors ?? []})`);
  return check(
    `${label}: zero CSP violations / uncaught page errors`,
    state.csp.length === 0 && state.errors.length === 0,
    JSON.stringify(state),
  );
}

async function main() {
  check(
    'smoke TOTP helper matches the RFC 6238 SHA-1 test vector (T=59 -> 287082)',
    hotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1) === '287082',
    hotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1),
  );

  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(DATA_DIR, {recursive: true});
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);

  const env = {...process.env};
  delete env.AUTH_DISABLED;
  delete env.IMAP_TLS_MODE;
  delete env.IMAP_STARTTLS;
  delete env.IMAP_TLS_KEY;
  delete env.IMAP_TLS_CERT;
  Object.assign(env, {
    PORT: String(httpPort),
    SMTP_IN_PORT: String(smtpPort),
    IMAP_PORT: String(imapPort),
    SUBMISSION_PORT: String(submissionPort),
    MAIL_DB_PATH: DB_PATH,
    ADMIN_EMAIL: OWNER_EMAIL,
    ADMIN_NAME: 'Owner',
    SESSION_SECRET,
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    MAIL_FROM: OWNER_EMAIL,
    RESEND_API_KEY: '',
    SMTP_URL: '',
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
  const exited = new Promise(resolve => server.once('exit', (code, signal) => resolve({code, signal})));

  let chrome = null;
  let cdp = null;
  let profile = null;
  let db = null;
  let stage = 'boot';

  try {
    await waitForHttp(`${appUrl}/api/health`);
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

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

    async function passwordLoginApi(email, password) {
      const result = await api('/api/auth/login', {method: 'POST', body: {email, password}});
      const session = cookieFromResponse(result.response, SESSION_COOKIE);
      return {...result, session, cookie: session ? `${SESSION_COOKIE}=${session}` : ''};
    }

    async function enableTwoFactorApi(cookie, accountId, password) {
      const setup = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie,
        body: {password},
      });
      requireCondition(
        setup.status === 200 && typeof setup.body?.secret === 'string',
        `2FA setup failed: HTTP ${setup.status} ${JSON.stringify(setup.body)}`,
      );
      const secret = setup.body.secret;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const current = stepNow();
        const step = current - 1;
        const enabled = await api('/api/auth/2fa/enable', {
          method: 'POST',
          cookie,
          body: {code: codeAtStep(secret, step)},
        });
        if (enabled.status === 200) {
          return {secret, recoveryCodes: setup.body.recoveryCodes};
        }
        if (enabled.status === 401 && stepNow() > current) continue;
        throw new Error(`2FA enable failed: HTTP ${enabled.status} ${JSON.stringify(enabled.body)}`);
      }
      throw new Error('2FA enable retry loop exhausted');
    }

    // =========================================================================
    stage = 'seed';
    console.log('\n[0] Seed: owner + 2FA-enabled member (via the real API)');
    // =========================================================================
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Owner'},
    });
    requireCondition(setup.status === 200, `owner setup failed: ${JSON.stringify(setup.body)}`);
    let ownerLogin = await passwordLoginApi(OWNER_EMAIL, OWNER_PASSWORD);
    requireCondition(ownerLogin.status === 200 && ownerLogin.session, 'owner API login failed');
    let ownerSession = ownerLogin.session;
    let ownerCookie = ownerLogin.cookie;

    const createdMember = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'member', name: '2FA Member'},
    });
    requireCondition(
      createdMember.status === 201,
      `member mailbox failed: HTTP ${createdMember.status} ${JSON.stringify(createdMember.body)}`,
    );
    const memberId = createdMember.body.item.id;
    const memberEmail = createdMember.body.item.address;

    const setMemberPassword = await api(`/api/admin/accounts/${memberId}/password`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: MEMBER_PASSWORD},
    });
    requireCondition(setMemberPassword.status === 200, 'setting member password failed');
    db.prepare('UPDATE accounts SET first_login = 0 WHERE id = ?').run(memberId);

    // Member's first session (pre-2FA) is kept to prove Admin Reset revokes it.
    const memberSeedLogin = await passwordLoginApi(memberEmail, MEMBER_PASSWORD);
    requireCondition(memberSeedLogin.status === 200 && memberSeedLogin.cookie, 'member seed login failed');
    const memberOldSessionCookie = memberSeedLogin.cookie;
    const memberTotp = await enableTwoFactorApi(memberSeedLogin.cookie, memberId, MEMBER_PASSWORD);
    check(
      'seeded member has 2FA enabled (10 recovery codes) before the UI run',
      typeof memberTotp.secret === 'string' &&
        memberTotp.secret.length === 32 &&
        memberTotp.recoveryCodes.length === 10,
      JSON.stringify({secretLength: memberTotp.secret?.length, codes: memberTotp.recoveryCodes?.length}),
    );

    // ---- Chrome --------------------------------------------------------------
    profile = mkdtempSync(path.join(tmpdir(), 'dino-mail-2fa-ui-'));
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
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
    const activePortFile = path.join(profile, 'DevToolsActivePort');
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
    stage = 'owner-login';
    console.log('\n[1] Password-only login is unchanged when 2FA is off');
    // =========================================================================
    await clearCookies(cdp);
    await navigateTo(
      cdp,
      `${appUrl}/`,
      `!!document.querySelector('form input[type="email"]') && !!document.querySelector('form input[type="password"]') && !document.querySelector('[data-login-step="two-factor"]')`,
      'login page',
    );
    const loginFormShape = await cdp.evaluate(`(() => ({
      email: !!document.querySelector('form input[type="email"]'),
      password: !!document.querySelector('form input[type="password"]'),
      code: !!document.querySelector('#mm-login-code'),
      step: document.querySelector('form[data-login-step]')?.dataset.loginStep ?? null,
      title: document.querySelector('form h1')?.textContent?.trim() ?? null,
    }))()`);
    check(
      'login page shows the classic email + password form (no code field, step=login)',
      loginFormShape.email &&
        loginFormShape.password &&
        loginFormShape.code === false &&
        loginFormShape.step === 'login' &&
        loginFormShape.title === 'Autentificare',
      JSON.stringify(loginFormShape),
    );
    await typeInto(cdp, 'form input[type="email"]', OWNER_EMAIL);
    await typeInto(cdp, 'form input[type="password"]', OWNER_PASSWORD);
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      'owner lands in the app',
      `!!document.querySelector('.app') && !!document.querySelector('.side') && location.pathname !== '/'`,
      25000,
    );
    {
      const state = await cdp.evaluate(`({
        hasApp: !!document.querySelector('.app'),
        alert: document.querySelector('form [role="alert"]')?.textContent ?? null,
        path: location.pathname,
      })`);
      check(
        'owner (2FA off) signs in with the password only and lands in the app',
        state.hasApp === true && state.alert === null,
        JSON.stringify(state),
      );
    }
    await assertClean(cdp, 'login → app');

    // =========================================================================
    stage = 'settings-setup';
    console.log('\n[2] Settings → Two-factor: setup, QR/codes, wrong code, enable');
    // =========================================================================
    await navigateTo(
      cdp,
      `${appUrl}/settings?view=two-factor`,
      `!!document.querySelector('#two-factor') && !!document.querySelector('[data-two-factor-setup-form]') && !!document.querySelector('#mm-2fa-setup-password')`,
      'Settings Two-factor view',
    );
    {
      const info = await cdp.evaluate(`(() => ({
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
        enabled: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-enabled') ?? null,
        stateText: document.querySelector('[data-two-factor-state]')?.textContent?.trim() ?? null,
        setupForm: !!document.querySelector('[data-two-factor-setup-form]'),
        setupPanel: !!document.querySelector('[data-two-factor-setup-panel]'),
        tabActive: document.querySelector('[data-settings-tab][aria-selected="true"]')?.dataset.settingsTab ?? null,
        viewParam: new URLSearchParams(location.search).get('view'),
        noPasswordView: !document.querySelector('#change-password'),
        noProfile: !document.querySelector('#profile'),
      }))()`);
      check(
        'Two-factor view opens disabled with the setup form only (tabs/URL/status right)',
        info.status === 'disabled' &&
          info.enabled === 'false' &&
          info.stateText === 'disabled' &&
          info.setupForm === true &&
          info.setupPanel === false &&
          info.tabActive === 'two-factor' &&
          info.viewParam === 'two-factor' &&
          info.noPasswordView &&
          info.noProfile,
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'Settings Two-factor (disabled)');

    // Wrong current password -> inline field error, no setup panel.
    await typeInto(cdp, '#mm-2fa-setup-password', 'not-the-password');
    await clickSelector(cdp, '[data-two-factor-setup]');
    await cdp.waitForJs(
      'wrong current password error',
      `!!document.querySelector('[data-two-factor-error="password"]')`,
      10000,
    );
    {
      const info = await cdp.evaluate(`(() => ({
        error: document.querySelector('[data-two-factor-error="password"]')?.textContent?.trim() ?? '',
        setupPanel: !!document.querySelector('[data-two-factor-setup-panel]'),
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
      }))()`);
      check(
        'setup with the wrong current password shows an inline error and stays disabled',
        /incorrect/i.test(info.error) && info.setupPanel === false && info.status === 'disabled',
        JSON.stringify(info),
      );
    }

    // Correct password -> QR + secret + otpauth link + 10 recovery codes.
    await typeInto(cdp, '#mm-2fa-setup-password', OWNER_PASSWORD);
    await clickSelector(cdp, '[data-two-factor-setup]');
    await cdp.waitForJs(
      'setup panel with QR + codes',
      `!!document.querySelector('[data-two-factor-setup-panel]') && !!document.querySelector('[data-two-factor-qr]') && !!document.querySelector('[data-two-factor-secret]') && document.querySelectorAll('[data-two-factor-codes] .settings-recovery-code').length === 10`,
      15000,
    );
    await sleep(300);
    const ownerSetup = await cdp.evaluate(`(() => {
      const qr = document.querySelector('[data-two-factor-qr]');
      return {
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
        secret: document.querySelector('[data-two-factor-secret]')?.textContent?.trim() ?? '',
        codes: [...document.querySelectorAll('[data-two-factor-codes] .settings-recovery-code')].map(el => el.textContent.trim()),
        qrSrc: qr?.getAttribute('src') ?? '',
        qrLoaded: !!qr && qr.complete && qr.naturalWidth > 0 && qr.naturalHeight > 0,
        uri: document.querySelector('[data-two-factor-uri]')?.getAttribute('href') ?? '',
        uriText: document.querySelector('[data-two-factor-uri]')?.textContent?.trim() ?? '',
        copyCodes: !!document.querySelector('[data-two-factor-copy-codes]'),
        downloadCodes: !!document.querySelector('[data-two-factor-download-codes]'),
        copySecret: !!document.querySelector('[data-two-factor-copy-secret]'),
        enableForm: !!document.querySelector('[data-two-factor-enable-form]'),
        enableCode: !!document.querySelector('#mm-2fa-enable-code'),
      };
    })()`);
    check(
      'setup shows a loaded QR data URL, manual secret and otpauth link',
      ownerSetup.qrSrc.startsWith('data:image/png;base64,') &&
        ownerSetup.qrLoaded === true &&
        /^[A-Z2-7]{32}$/.test(ownerSetup.secret) &&
        ownerSetup.uri.startsWith(`otpauth://totp/DinoMail:${OWNER_EMAIL}?`) &&
        ownerSetup.uri.includes(`secret=${ownerSetup.secret}`) &&
        ownerSetup.uri.includes('issuer=DinoMail') &&
        ownerSetup.uri.includes('algorithm=SHA1') &&
        ownerSetup.uri.includes('digits=6') &&
        ownerSetup.uri.includes('period=30') &&
        ownerSetup.copySecret === true,
      JSON.stringify({...ownerSetup, qrSrc: ownerSetup.qrSrc.slice(0, 60)}),
    );
    check(
      'setup lists 10 recovery codes with copy + download controls and an enable-code form',
      ownerSetup.codes.length === 10 &&
        ownerSetup.codes.every(code => /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(code)) &&
        ownerSetup.copyCodes === true &&
        ownerSetup.downloadCodes === true &&
        ownerSetup.enableForm === true &&
        ownerSetup.enableCode === true &&
        ownerSetup.status === 'pending',
      JSON.stringify({codes: ownerSetup.codes, status: ownerSetup.status}),
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'settings-two-factor.png'));
    check(
      'screenshot settings-two-factor.png written (setup panel with QR + recovery codes)',
      existsSync(path.join(SCREENSHOT_DIR, 'settings-two-factor.png')) &&
        readFileSync(path.join(SCREENSHOT_DIR, 'settings-two-factor.png')).readUInt32BE(16) === 1440,
      'missing screenshot',
    );
    await assertClean(cdp, 'Settings Two-factor (setup panel)');

    // Wrong confirmation code -> inline error, still pending, panel stays.
    await typeInto(cdp, '#mm-2fa-enable-code', wrongTotpCode(ownerSetup.secret));
    await clickSelector(cdp, '[data-two-factor-enable]');
    await cdp.waitForJs(
      'wrong enable code error',
      `!!document.querySelector('[data-two-factor-error="code"]')`,
      10000,
    );
    {
      const info = await cdp.evaluate(`(() => ({
        error: document.querySelector('[data-two-factor-error="code"]')?.textContent?.trim() ?? '',
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
        panel: !!document.querySelector('[data-two-factor-setup-panel]'),
      }))()`);
      check(
        'a wrong confirmation code shows an inline error and keeps the enrolment pending',
        /not valid/i.test(info.error) && info.status === 'pending' && info.panel === true,
        JSON.stringify(info),
      );
    }

    // Valid code -> enabled; recovery codes disappear from the DOM.
    await typeInto(cdp, '#mm-2fa-enable-code', currentCode(ownerSetup.secret));
    await clickSelector(cdp, '[data-two-factor-enable]');
    await cdp.waitForJs(
      '2FA enabled',
      `document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') === 'enabled' && !!document.querySelector('[data-two-factor-disable-form]') && !document.querySelector('[data-two-factor-setup-panel]')`,
      15000,
    );
    await sleep(250);
    {
      const info = await cdp.evaluate(`(() => ({
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
        stateText: document.querySelector('[data-two-factor-state]')?.textContent?.trim() ?? null,
        recoveryCount: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-recovery-count') ?? null,
        codesGone: !document.querySelector('[data-two-factor-codes]'),
        qrGone: !document.querySelector('[data-two-factor-qr]'),
        notice: document.querySelector('[data-two-factor-notice]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
        noticeTone: document.querySelector('[data-two-factor-notice]')?.getAttribute('data-tone') ?? null,
        disableForm: !!document.querySelector('[data-two-factor-disable-form]'),
        regenerate: !!document.querySelector('[data-two-factor-regenerate]'),
      }))()`);
      check(
        'valid code enables 2FA: status enabled, 10 codes remaining, plaintext codes/QR removed, notice shown',
        info.status === 'enabled' &&
          info.stateText === 'enabled' &&
          info.recoveryCount === '10' &&
          info.codesGone === true &&
          info.qrGone === true &&
          info.noticeTone === 'ok' &&
          /enabled/i.test(info.notice) &&
          info.disableForm === true &&
          info.regenerate === true,
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'Settings Two-factor (enabled)');

    // =========================================================================
    stage = 'settings-disable';
    console.log('\n[3] Settings → Two-factor: wrong code, then disable with password + TOTP');
    // =========================================================================
    await typeInto(cdp, '#mm-2fa-password', OWNER_PASSWORD);
    await typeInto(cdp, '#mm-2fa-code', wrongTotpCode(ownerSetup.secret));
    await clickSelector(cdp, '[data-two-factor-disable]');
    await cdp.waitForJs(
      'wrong disable code error',
      `!!document.querySelector('[data-two-factor-error="code"]')`,
      10000,
    );
    {
      const info = await cdp.evaluate(`(() => ({
        error: document.querySelector('[data-two-factor-error="code"]')?.textContent?.trim() ?? '',
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
      }))()`);
      check(
        'disable with the wrong code shows an inline error and leaves 2FA enabled',
        /not valid/i.test(info.error) && info.status === 'enabled',
        JSON.stringify(info),
      );
    }

    await typeInto(cdp, '#mm-2fa-password', OWNER_PASSWORD);
    await typeInto(cdp, '#mm-2fa-code', currentCode(ownerSetup.secret));
    await clickSelector(cdp, '[data-two-factor-disable]');
    await cdp.waitForJs(
      '2FA disabled',
      `document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') === 'disabled' && !!document.querySelector('[data-two-factor-setup-form]')`,
      15000,
    );
    await sleep(350);
    {
      const info = await cdp.evaluate(`(() => ({
        status: document.querySelector('[data-two-factor-status]')?.getAttribute('data-two-factor-status') ?? null,
        notice: document.querySelector('[data-two-factor-notice]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
        noticeTone: document.querySelector('[data-two-factor-notice]')?.getAttribute('data-tone') ?? null,
        setupForm: !!document.querySelector('[data-two-factor-setup-form]'),
        stillSettings: !!document.querySelector('.settings-screen') && new URLSearchParams(location.search).get('view') === 'two-factor',
      }))()`);
      check(
        'valid password + TOTP disables 2FA, updates the status and keeps this browser signed in',
        info.status === 'disabled' &&
          info.setupForm === true &&
          info.noticeTone === 'ok' &&
          /disabled/i.test(info.notice) &&
          /signed out/i.test(info.notice) &&
          info.stillSettings === true,
        JSON.stringify(info),
      );
    }
    {
      // The disable response rotates the session cookie: the current page must
      // still be authenticated without a reload.
      const me = await pageJson(cdp, '/api/me');
      const status = await pageJson(cdp, '/api/auth/2fa/status');
      check(
        'after disable the browser session still works and the API reports 2FA off',
        me.status === 200 && me.body?.email === OWNER_EMAIL && status.status === 200 && status.body?.enabled === false,
        JSON.stringify({me: me.status, status: status.body}),
      );
    }
    await assertClean(cdp, 'Settings Two-factor (disabled again)');

    // Re-login the owner through the API for later Admin Reset checks: the
    // disable call signed out the seed session and issued a fresh browser one.
    ownerLogin = await passwordLoginApi(OWNER_EMAIL, OWNER_PASSWORD);
    requireCondition(ownerLogin.status === 200 && ownerLogin.session, 'owner API re-login failed');
    ownerSession = ownerLogin.session;
    ownerCookie = ownerLogin.cookie;

    // =========================================================================
    stage = 'member-login';
    console.log('\n[4] Member login step-up: wrong code, Enter submit, valid TOTP, recovery code');
    // =========================================================================
    await clearCookies(cdp);
    await navigateTo(
      cdp,
      `${appUrl}/`,
      `!!document.querySelector('form input[type="email"]') && !!document.querySelector('form input[type="password"]')`,
      'login page for member',
    );
    await typeInto(cdp, 'form input[type="email"]', memberEmail);
    await typeInto(cdp, 'form input[type="password"]', MEMBER_PASSWORD);
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      '2FA step appears after the password',
      `!!document.querySelector('form[data-login-step="two-factor"]') && !!document.querySelector('#mm-login-code') && !document.querySelector('.app')`,
      20000,
    );
    await sleep(250);
    {
      const info = await cdp.evaluate(`(() => {
        const code = document.querySelector('#mm-login-code');
        const label = code?.closest('label')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '';
        return {
          step: document.querySelector('form[data-login-step]')?.dataset.loginStep ?? null,
          title: document.querySelector('form h1')?.textContent?.trim() ?? null,
          description: document.querySelector('form p')?.textContent ?? '',
          label,
          type: code?.getAttribute('type') ?? null,
          autocomplete: code?.getAttribute('autocomplete') ?? null,
          placeholder: code?.getAttribute('placeholder') ?? null,
          focused: document.activeElement?.id ?? null,
          emailFieldGone: !document.querySelector('form input[type="email"]'),
          passwordFieldGone: !document.querySelector('form input[type="password"]'),
          hasApp: !!document.querySelector('.app'),
          backButton: document.querySelector('[data-action="login-back"]')?.textContent?.trim() ?? null,
        };
      })()`);
      check(
        'password step-up opens the code step (title, single labeled input, autofocus, Back) with no app/session',
        info.step === 'two-factor' &&
          info.title === 'Autentificare în doi pași' &&
          /cod/i.test(info.description) &&
          /autentificare|recuperare/i.test(info.label) &&
          info.type === 'text' &&
          info.autocomplete === 'one-time-code' &&
          info.placeholder === '123456 sau XXXXX-XXXXX' &&
          info.focused === 'mm-login-code' &&
          info.emailFieldGone === true &&
          info.passwordFieldGone === true &&
          info.hasApp === false &&
          info.backButton === 'Înapoi la autentificare',
        JSON.stringify(info),
      );
      const me = await pageJson(cdp, '/api/me');
      check('no session exists while the 2FA challenge is pending (/api/me -> 401)', me.status === 401, JSON.stringify(me));
      const storage = await cdp.evaluate(`({
        local: Object.keys(localStorage),
        session: Object.keys(sessionStorage),
        localValues: Object.values(localStorage).map(value => String(value)),
        sessionValues: Object.values(sessionStorage).map(value => String(value)),
      })`);
      const storageText = JSON.stringify(storage);
      check(
        'the challenge is not persisted in localStorage/sessionStorage',
        !/challenge/i.test(storageText) && !/twofactor|two-factor|totp/i.test(storageText),
        storageText.slice(0, 500),
      );
    }
    await cdp.screenshot(path.join(SCREENSHOT_DIR, 'login-two-factor.png'));
    check(
      'screenshot login-two-factor.png written (second login step)',
      existsSync(path.join(SCREENSHOT_DIR, 'login-two-factor.png')),
      'missing screenshot',
    );

    // Wrong code, submitted with Enter: inline alert with attempts left.
    await typeInto(cdp, '#mm-login-code', wrongTotpCode(memberTotp.secret));
    await cdp.evaluate(`document.querySelector('#mm-login-code')?.focus()`);
    await pressEnter(cdp);
    await cdp.waitForJs(
      'wrong code alert',
      `!!document.querySelector('form [role="alert"]')`,
      10000,
    );
    {
      const info = await cdp.evaluate(`(() => ({
        alert: document.querySelector('form [role="alert"]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
        step: document.querySelector('form[data-login-step]')?.dataset.loginStep ?? null,
        hasApp: !!document.querySelector('.app'),
        code: document.querySelector('#mm-login-code')?.value ?? '',
      }))()`);
      check(
        'Enter submits the code; a wrong code shows the localized error with attempts left and stays on the step',
        info.step === 'two-factor' &&
          info.hasApp === false &&
          /nu este valid/i.test(info.alert) &&
          /Încercări rămase: 4/.test(info.alert),
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'login 2FA step (wrong code)');

    // Valid TOTP -> app.
    await typeInto(cdp, '#mm-login-code', currentCode(memberTotp.secret));
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      'member lands in the app after valid TOTP',
      `!!document.querySelector('.app') && !!document.querySelector('.side') && location.pathname !== '/'`,
      25000,
    );
    {
      const me = await pageJson(cdp, '/api/me');
      check(
        'valid TOTP completes the login: the app opens and the session belongs to the member',
        me.status === 200 && me.body?.email === memberEmail && me.body?.role === 'member',
        JSON.stringify(me),
      );
    }
    await assertClean(cdp, 'login 2FA step → app (valid TOTP)');

    // ---- recovery code, with Back tested first --------------------------------
    await clearCookies(cdp);
    await navigateTo(
      cdp,
      `${appUrl}/`,
      `!!document.querySelector('form input[type="email"]') && !!document.querySelector('form input[type="password"]')`,
      'login page for recovery-code flow',
    );
    await typeInto(cdp, 'form input[type="email"]', memberEmail);
    await typeInto(cdp, 'form input[type="password"]', MEMBER_PASSWORD);
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      '2FA step for recovery-code flow',
      `!!document.querySelector('form[data-login-step="two-factor"]') && !!document.querySelector('#mm-login-code')`,
      20000,
    );
    await clickSelector(cdp, '[data-action="login-back"]');
    await cdp.waitForJs(
      'Back returns to the password form',
      `!!document.querySelector('form input[type="email"]') && !!document.querySelector('form input[type="password"]') && !document.querySelector('#mm-login-code') && !document.querySelector('form [role="alert"]')`,
      10000,
    );
    check('Back on the code step returns to the email + password form (challenge discarded)', true);
    await typeInto(cdp, 'form input[type="email"]', memberEmail);
    await typeInto(cdp, 'form input[type="password"]', MEMBER_PASSWORD);
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      '2FA step after back + resubmit',
      `!!document.querySelector('#mm-login-code')`,
      20000,
    );
    // Lowercase + no hyphen: the single code input accepts recovery codes too.
    const recoveryCode = memberTotp.recoveryCodes[0].toLowerCase().replace('-', '');
    await typeInto(cdp, '#mm-login-code', recoveryCode);
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      'member lands in the app with a recovery code',
      `!!document.querySelector('.app') && !!document.querySelector('.side') && location.pathname !== '/'`,
      25000,
    );
    {
      const me = await pageJson(cdp, '/api/me');
      const status = await pageJson(cdp, '/api/auth/2fa/status');
      check(
        'a recovery code works in the same code input and starts a member session; one code is spent',
        me.status === 200 &&
          me.body?.email === memberEmail &&
          status.status === 200 &&
          status.body?.enabled === true &&
          status.body?.recoveryCodesRemaining === 9,
        JSON.stringify({me: me.status, status: status.body}),
      );
    }
    await assertClean(cdp, 'login 2FA step → app (recovery code)');

    // =========================================================================
    stage = 'admin-reset';
    console.log('\n[5] Admin → Accounts: 2FA badge, owner protection, Reset 2FA, session revocation');
    // =========================================================================
    await clearCookies(cdp);
    await setSessionCookie(cdp, ownerSession);
    await navigateTo(
      cdp,
      `${appUrl}/admin/accounts`,
      `!!document.querySelector('.admin') && document.querySelectorAll('[data-account-row]').length >= 2`,
      'Admin Accounts',
    );
    await cdp.waitForJs(
      'accounts rows loaded',
      `!!document.querySelector('[data-account-row="${memberEmail}"]') && !!document.querySelector('[data-account-row="${OWNER_EMAIL}"]')`,
      15000,
    );
    await sleep(250);
    {
      const info = await cdp.evaluate(`(() => {
        const memberRow = document.querySelector('[data-account-row="${memberEmail}"]');
        const ownerRow = document.querySelector('[data-account-row="${OWNER_EMAIL}"]');
        const actions = row => [...(row?.querySelectorAll('[data-action]') ?? [])].map(b => ({
          action: b.getAttribute('data-action'),
          text: b.textContent.replace(/\\s+/g, ' ').trim(),
          disabled: b.disabled,
          title: b.getAttribute('title') ?? '',
        }));
        return {
          memberTwoFactor: memberRow?.getAttribute('data-two-factor') ?? null,
          ownerTwoFactor: ownerRow?.getAttribute('data-two-factor') ?? null,
          memberBadge: memberRow?.querySelector('[data-two-factor-badge]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
          memberActions: actions(memberRow),
          ownerActions: actions(ownerRow),
          memberRowText: memberRow?.innerText?.replace(/\\s+/g, ' ').trim() ?? '',
        };
      })()`);
      const memberReset = info.memberActions.find(action => action.action === 'reset-2fa');
      check(
        'Admin → Accounts marks the 2FA account with a badge and offers an enabled Reset 2FA action',
        info.memberTwoFactor === 'true' &&
          /2FA/.test(info.memberBadge ?? '') &&
          !!memberReset &&
          memberReset.disabled === false &&
          info.memberRowText.includes('Reset 2FA'),
        JSON.stringify({badge: info.memberBadge, actions: info.memberActions}),
      );
      check(
        'the owner row (self) has no Reset 2FA action (self-reset is refused; disable via Settings)',
        info.ownerTwoFactor === 'false' &&
          !info.ownerActions.some(action => action.action === 'reset-2fa'),
        JSON.stringify(info.ownerActions),
      );
    }
    await assertClean(cdp, 'Admin Accounts (2FA badge)');

    await clickSelector(cdp, `[data-account-row="${memberEmail}"] [data-action="reset-2fa"]`);
    await cdp.waitForJs(
      'reset-2fa notice + badge cleared',
      `!!document.querySelector('[data-notice="ok"]') && document.querySelector('[data-account-row="${memberEmail}"]')?.getAttribute('data-two-factor') === 'false' && !document.querySelector('[data-account-row="${memberEmail}"] [data-two-factor-badge]')`,
      15000,
    );
    {
      const info = await cdp.evaluate(`(() => ({
        notice: document.querySelector('[data-notice="ok"]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
        memberRow: document.querySelector('[data-account-row="${memberEmail}"]')?.innerText?.replace(/\\s+/g, ' ').trim() ?? '',
        resetButtonGone: !document.querySelector('[data-account-row="${memberEmail}"] [data-action="reset-2fa"]'),
      }))()`);
      check(
        'Reset 2FA shows an in-app confirmation notice and removes the badge/action',
        /two-factor reset/i.test(info.notice) &&
          /signed out/i.test(info.notice) &&
          /app passwords are unchanged/i.test(info.notice) &&
          info.resetButtonGone === true,
        JSON.stringify(info),
      );
    }
    await assertClean(cdp, 'Admin Accounts (after Reset 2FA)');

    {
      const accounts = await api('/api/accounts', {cookie: ownerCookie});
      const memberSummary = accounts.body?.items?.find(item => item.id === memberId);
      const oldSession = await api('/api/me', {cookie: memberOldSessionCookie});
      check(
        'server state after Reset 2FA: twoFactorEnabled false and the member’s old session is revoked',
        accounts.status === 200 &&
          memberSummary?.twoFactorEnabled === false &&
          oldSession.status === 401,
        JSON.stringify({summary: memberSummary, oldSession: oldSession.status}),
      );
    }

    // =========================================================================
    stage = 'post-reset-login';
    console.log('\n[6] Lost-device recovery: member signs in with password only after Reset 2FA');
    // =========================================================================
    await clearCookies(cdp);
    await navigateTo(
      cdp,
      `${appUrl}/`,
      `!!document.querySelector('form input[type="email"]') && !!document.querySelector('form input[type="password"]')`,
      'login page after reset',
    );
    await typeInto(cdp, 'form input[type="email"]', memberEmail);
    await typeInto(cdp, 'form input[type="password"]', MEMBER_PASSWORD);
    await clickSelector(cdp, 'form button[type="submit"]');
    await cdp.waitForJs(
      'member lands in the app without a 2FA step after reset',
      `!!document.querySelector('.app') && !!document.querySelector('.side') && location.pathname !== '/'`,
      25000,
    );
    {
      const state = await cdp.evaluate(`({
        hasApp: !!document.querySelector('.app'),
        codeStep: !!document.querySelector('#mm-login-code'),
        alert: document.querySelector('form [role="alert"]')?.textContent ?? null,
      })`);
      const me = await pageJson(cdp, '/api/me');
      check(
        'after Reset 2FA the member logs in with the unchanged password only (no code step)',
        state.hasApp === true && state.codeStep === false && state.alert === null && me.status === 200 && me.body?.email === memberEmail,
        JSON.stringify({state, me}),
      );
    }
    await assertClean(cdp, 'post-reset login → app');

    // ---- browser-wide CSP console errors --------------------------------------
    const cspEvents = cdp.events.filter(event => {
      const text =
        event.method === 'Log.entryAdded'
          ? event.params?.entry?.text ?? ''
          : event.method === 'Runtime.consoleAPICalled'
            ? (event.params?.args ?? []).map(arg => arg.value ?? arg.description ?? '').join(' ')
            : event.params?.exceptionDetails?.text ?? '';
      return /content security policy|refused to (load|execute|apply|frame|connect)/i.test(text);
    });
    check('browser reported no Content-Security-Policy console errors', cspEvents.length === 0, JSON.stringify(cspEvents).slice(0, 600));

    const uncaught = cdp.events.filter(event => event.method === 'Runtime.exceptionThrown');
    check('browser reported no uncaught exceptions', uncaught.length === 0, JSON.stringify(uncaught).slice(0, 600));
  } catch (error) {
    failures.push(`[${stage}] ${error?.stack ?? error}`);
    console.error(`\nFAILED at stage ${stage}:`, error);
    if (serverLog) console.error('--- server log tail ---\n' + serverLog.slice(-6000));
  } finally {
    try {
      db?.close();
    } catch {
      // already closed
    }
    try {
      cdp?.close();
    } catch {
      // already closed
    }
    if (chrome && chrome.exitCode === null) chrome.kill('SIGTERM');
    await sleep(400);
    if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
    if (server.exitCode === null) server.kill('SIGTERM');
    const exit = await Promise.race([exited, sleep(5000).then(() => ({timeout: true}))]);
    if (exit?.timeout) server.kill('SIGKILL');
    if (profile) {
      try {
        rmSync(profile, {recursive: true, force: true});
      } catch {
        // best effort
      }
    }
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  console.log('');
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} check(s) failed`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log('All 2FA UI smoke checks passed.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
