#!/usr/bin/env node
/**
 * Headless-Chrome CSP/headers verification for the built client.
 *
 * Starts a DISPOSABLE server on the freshly built SPA (run `pnpm build` first),
 * signs in, and drives the real UI while listening for
 * `securitypolicyviolation` (in every document and in the email `srcdoc`
 * iframe) and uncaught page errors. Covered:
 *
 *   login        `/` renders the login form under the CSP
 *   mail         `/mail` renders (Gmail layout), split layout renders, the
 *                compose dialog opens
 *   email HTML   a Sent HTML message renders in the sandboxed iframe: an inline
 *                <style> block and a style attribute apply, a remote `http:`
 *                image and a `data:` image load, no CSP violation in the frame
 *                or the parent
 *   screens      `/calendar`, `/booking` (slots load via connect-src), `/admin`,
 *                `/admin/accounts`, `/admin/domains`, `/admin/forms`, `/settings`
 *                all render with zero CSP violations / page errors
 *
 * Run from the app directory:
 *
 *   node scripts/security-ui-smoke.mjs
 *
 * Env: CHROME_PATH overrides the Chrome binary.
 */

import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import {randomBytes} from 'node:crypto';

const APP_DIR = process.cwd();
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `security-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const OWNER_EMAIL = 'owner@example.test';
const OWNER_PASSWORD = 'owner-pass-1234';
const EMAIL_SUBJECT = 'CSP iframe check';

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${String(detail).slice(0, 600)}`;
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

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)),
  ]);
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
        this.ws.addEventListener('error', () => reject(new Error('CDP socket error')));
      }),
      15000,
      'CDP socket open',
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

/** The CSP + page-error probe injected into every new document (incl. srcdoc frames). */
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
  // The reader's auto-height ResizeObserver emits a benign browser warning on
  // some layouts; it is not a page error and not related to CSP.
  window.addEventListener('error', event => {
    const message = String(event.message);
    if (!/ResizeObserver loop/i.test(message)) window.__pageErrors.push(message);
  });
  window.addEventListener('unhandledrejection', event =>
    window.__pageErrors.push('rejection: ' + String(event.reason)),
  );
`;

async function main() {
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  requireCondition(existsSync(path.join(APP_DIR, 'public/apple-touch-icon.png')), 'fixture image missing');

  const png = readFileSync(path.join(APP_DIR, 'public/apple-touch-icon.png'));
  const fixture = http.createServer((request, response) => {
    if (request.url?.startsWith('/logo.png')) {
      response.writeHead(200, {'content-type': 'image/png', 'content-length': String(png.length)});
      response.end(png);
      return;
    }
    response.writeHead(404, {'content-type': 'text/plain'});
    response.end('not found');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const fixturePort = fixture.address().port;
  const fixtureBase = `http://127.0.0.1:${fixturePort}`;

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} fixture=${fixturePort}`);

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
    // Plain-HTTP local origin: CSP/headers are always emitted; HSTS is covered
    // by security-api-smoke.mjs (no HSTS pinning for localhost here).
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    MAIL_FROM: OWNER_EMAIL,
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

  try {
    await waitForHttp(`${appUrl}/api/health`);

    // Seed: owner account + session + one Sent HTML email with a remote image,
    // an inline <style> block, an inline style attribute and a data: image.
    const setup = await fetch(`${appUrl}/api/setup`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Owner'}),
    });
    requireCondition(setup.status === 200, `setup failed: HTTP ${setup.status}`);

    const login = await fetch(`${appUrl}/api/auth/login`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD}),
    });
    requireCondition(login.status === 200, `login failed: HTTP ${login.status}`);
    const cookieHeader = (login.headers.getSetCookie?.() ?? [])
      .map(value => value.split(';')[0])
      .join('; ');
    const session = /morrow_session=([^;]+)/.exec(cookieHeader)?.[1];
    requireCondition(typeof session === 'string', 'session cookie missing');

    const html = `<!doctype html><html><head><style>
        .hero { color: rgb(255, 0, 0); font-weight: 700; }
      </style></head><body>
        <div class="hero" id="styled">Styled by an email style block</div>
        <p id="inline" style="color: rgb(0, 128, 0)">Styled by an inline style attribute</p>
        <img id="remote" src="${fixtureBase}/logo.png" width="64" height="64" alt="remote fixture">
        <img id="dataimg" src="data:image/png;base64,${png.toString('base64')}" width="16" height="16" alt="data image">
      </body></html>`;
    const send = await fetch(`${appUrl}/api/mail/send`, {
      method: 'POST',
      headers: {'content-type': 'application/json', cookie: cookieHeader},
      body: JSON.stringify({
        to: 'csp@example.com',
        subject: EMAIL_SUBJECT,
        text: 'plain fallback',
        html,
      }),
    });
    requireCondition(send.status === 200, `seed send failed: HTTP ${send.status}`);

    // ---- Chrome --------------------------------------------------------------
    profile = mkdtempSync(path.join(tmpdir(), 'dino-mail-security-ui-'));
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

    // ---- login page (no cookie yet) -----------------------------------------
    console.log('\n[1] Login page under CSP');
    await cdp.send('Page.navigate', {url: `${appUrl}/`});
    await cdp.waitForJs(
      'login form renders',
      `document.readyState === 'complete' && !!document.querySelector('input[type="password"]') && document.getElementById('root')?.children.length > 0`,
      20000,
    );
    let pageState = await cdp.evaluate(`({
      csp: window.__csp ?? [],
      errors: window.__pageErrors ?? [],
      hasRoot: document.getElementById('root')?.children.length > 0,
    })`);
    check('login page renders under the CSP with no violations/page errors', pageState.csp.length === 0 && pageState.errors.length === 0, JSON.stringify(pageState));

    // Set the session cookie, then exercise the authenticated app.
    const cookieResult = await cdp.send('Network.setCookie', {
      name: 'morrow_session',
      value: session,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');

    const resetProbe = () =>
      cdp.evaluate(`(() => { const before = {csp: window.__csp ?? [], errors: window.__pageErrors ?? []}; window.__csp = []; window.__pageErrors = []; return before; })()`);

    async function visit(label, pathname, readyExpression) {
      await cdp.send('Page.navigate', {url: `${appUrl}${pathname}`});
      await cdp.waitForJs(`${label} renders`, `document.readyState === 'complete' && (${readyExpression})`, 25000);
      await sleep(600);
      const state = await cdp.evaluate(`({csp: window.__csp ?? [], errors: window.__pageErrors ?? []})`);
      check(`${label} (${pathname}) renders with zero CSP violations / page errors`, state.csp.length === 0 && state.errors.length === 0, JSON.stringify(state));
      return state;
    }

    console.log('\n[2] App screens under CSP');
    await visit('mail (Gmail layout)', '/mail', `!!document.querySelector('.side') && !!document.querySelector('.list')`);
    const gmailLayout = await cdp.evaluate(`document.querySelector('.list')?.classList.contains('gmail') ?? false`);
    check('mail renders in the default Gmail layout', gmailLayout === true, `gmail=${gmailLayout}`);

    // Compose dialog.
    await cdp.evaluate(`document.querySelector('.side .compose')?.click()`);
    await cdp.waitForJs(
      'compose dialog opens',
      `!!document.querySelector('.overlay.compose-overlay.on .composer') && !!document.querySelector('.composer textarea')`,
      10000,
    );
    let state = await resetProbe();
    check('compose dialog opens with zero CSP violations / page errors', state.csp.length === 0 && state.errors.length === 0, JSON.stringify(state));
    await cdp.evaluate(`document.querySelector('.overlay.compose-overlay.on .composer-close, .overlay.compose-overlay.on .composer button[aria-label]')?.click()`);
    await cdp.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27});
    await cdp.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27});
    await sleep(500);

    // Split layout: switch via the account preference endpoint and reload.
    const setSplit = await fetch(`${appUrl}/api/settings/mail`, {
      method: 'PUT',
      headers: {'content-type': 'application/json', cookie: cookieHeader},
      body: JSON.stringify({layout: 'split'}),
    });
    requireCondition(setSplit.status === 200, `set split layout failed: HTTP ${setSplit.status}`);
    await visit('mail (split layout)', '/mail', `!!document.querySelector('.side') && !!document.querySelector('.list') && !!document.querySelector('.reader')`);
    const splitLayout = await cdp.evaluate(`({
      gmail: document.querySelector('.list')?.classList.contains('gmail') ?? false,
      readerDisplay: document.querySelector('.reader') ? getComputedStyle(document.querySelector('.reader')).display : null,
      readerWidth: document.querySelector('.reader')?.getBoundingClientRect().width ?? 0,
    })`);
    check(
      'split layout renders list + reading pane',
      splitLayout.gmail === false && splitLayout.readerDisplay !== 'none' && splitLayout.readerWidth > 300,
      JSON.stringify(splitLayout),
    );

    // ---- Sent HTML email in the sandboxed iframe ------------------------------
    console.log('\n[3] HTML email iframe: remote image + inline CSS under CSP');
    await cdp.evaluate(`
      window.__clickNav = label => {
        const item = [...document.querySelectorAll('.side .nav')].find(nav => nav.textContent.replace(/\\s+/g, ' ').trim() === label || nav.textContent.trim().startsWith(label));
        if (!item) return false;
        item.click();
        return true;
      };
    `);
    await cdp.evaluate(`window.__clickNav('Sent')`);
    await cdp.waitForJs(
      'Sent folder lists the HTML email',
      `[...document.querySelectorAll('.mailcard')].some(card => card.textContent.includes(${JSON.stringify(EMAIL_SUBJECT)}))`,
      15000,
    );
    await cdp.evaluate(
      `[...document.querySelectorAll('.mailcard')].find(card => card.textContent.includes(${JSON.stringify(EMAIL_SUBJECT)}))?.click()`,
    );
    const frame = await cdp.waitForJs(
      'email iframe renders styled content and remote image',
      `(() => {
        const frame = document.querySelector('.mv-html-frame');
        const doc = frame?.contentDocument;
        if (!frame || !doc || doc.readyState !== 'complete') return null;
        const styled = doc.getElementById('styled');
        const inline = doc.getElementById('inline');
        const remote = doc.getElementById('remote');
        const dataimg = doc.getElementById('dataimg');
        if (!styled || !inline || !remote || !dataimg) return null;
        if (!remote.complete || !(remote.naturalWidth > 0)) return null;
        if (!dataimg.complete || !(dataimg.naturalWidth > 0)) return null;
        return {
          sandbox: frame.getAttribute('sandbox') ?? '',
          styledColor: getComputedStyle(styled).color,
          styledWeight: getComputedStyle(styled).fontWeight,
          inlineColor: getComputedStyle(inline).color,
          remoteSize: [remote.naturalWidth, remote.naturalHeight],
          dataSize: [dataimg.naturalWidth, dataimg.naturalHeight],
          frameCsp: doc.defaultView?.__csp ?? null,
          frameErrors: doc.defaultView?.__pageErrors ?? null,
        };
      })()`,
      25000,
    );
    check(
      'email iframe: <style> block applies (red, bold) and inline style applies (green)',
      frame.styledColor === 'rgb(255, 0, 0)' &&
        frame.styledWeight === '700' &&
        frame.inlineColor === 'rgb(0, 128, 0)',
      JSON.stringify(frame),
    );
    check(
      'email iframe: remote http: image and data: image load under the CSP',
      frame.remoteSize[0] > 0 && frame.remoteSize[1] > 0 && frame.dataSize[0] > 0,
      JSON.stringify(frame),
    );
    check(
      'email iframe stays sandboxed without allow-scripts/allow-forms/allow-top-navigation',
      frame.sandbox.includes('allow-same-origin') &&
        frame.sandbox.includes('allow-popups') &&
        !frame.sandbox.includes('allow-scripts') &&
        !frame.sandbox.includes('allow-forms') &&
        !frame.sandbox.includes('allow-top-navigation'),
      frame.sandbox,
    );
    await sleep(500);
    state = await resetProbe();
    check(
      'email iframe + parent page: zero CSP violations and zero page errors',
      (frame.frameCsp?.length ?? 0) === 0 &&
        (frame.frameErrors?.length ?? 0) === 0 &&
        state.csp.length === 0 &&
        state.errors.length === 0,
      JSON.stringify({frameCsp: frame.frameCsp, frameErrors: frame.frameErrors, parent: state}),
    );

    // ---- Remaining screens ----------------------------------------------------
    console.log('\n[4] Calendar, booking, admin, settings under CSP');
    await visit('calendar', '/calendar', `document.body.innerText.includes('CALENDAR') && !!document.querySelector('.side, .cal, .cal-grid, main')`);
    await visit(
      'booking',
      '/booking',
      `document.body.innerText.includes('Book a call') && document.body.innerText.includes('min')`,
    );
    const bookingText = await cdp.evaluate(`document.body.innerText.slice(0, 1200)`);
    check(
      'booking page loads availability over connect-src \'self\' (no "Could not reach/load" error)',
      !/Could not reach|Could not load availability|network error/i.test(bookingText),
      bookingText.slice(0, 400),
    );
    await visit('admin mailboxes', '/admin', `document.body.innerText.includes('Mailboxes') && document.body.innerText.includes('Domains')`);
    await visit('admin accounts', '/admin/accounts', `document.body.innerText.includes('Accounts')`);
    await visit('admin domains', '/admin/domains', `document.body.innerText.includes('Domains')`);
    await visit('admin forms', '/admin/forms', `document.body.innerText.includes('Forms')`);
    await visit('settings', '/settings', `document.body.innerText.includes('Account settings')`);

    // Collect browser error events (exclude expected resource 401/404 noise).
    const cspEvents = cdp.events.filter(event => {
      const text =
        event.method === 'Log.entryAdded'
          ? event.params?.entry?.text ?? ''
          : event.method === 'Runtime.consoleAPICalled'
            ? (event.params?.args ?? []).map(arg => arg.value ?? arg.description ?? '').join(' ')
            : event.params?.exceptionDetails?.text ?? '';
      return /content security policy|refused to (load|execute|apply|frame|connect)/i.test(text);
    });
    check('browser reported no Content-Security-Policy console errors', cspEvents.length === 0, JSON.stringify(cspEvents).slice(0, 500));
  } catch (error) {
    failures.push(`aborted: ${error?.stack ?? error}`);
    console.error(error);
  } finally {
    try {
      cdp?.close();
    } catch {
      // already closed
    }
    if (chrome && chrome.exitCode === null) chrome.kill('SIGTERM');
    await sleep(500);
    if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
    fixture.close();
    fixture.closeAllConnections?.();

    if (server.exitCode === null) server.kill('SIGTERM');
    await Promise.race([exited, sleep(5000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    await Promise.race([exited, sleep(2000)]);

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
    if (failures.length > 0 && serverLog.length > 0) {
      console.error('\n--- server log (tail) ---');
      console.error(serverLog.split('\n').slice(-60).join('\n'));
    }
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: CSP/headers UI checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
