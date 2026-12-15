#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for manual category editing in the reader.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file) on the freshly built
 * client (`pnpm build`, served from dist/client), seeds real SMTP mail, sets a
 * real signed session cookie through the DevTools Protocol and drives the actual
 * React UI in headless Chrome:
 *
 *   open a message in the reader
 *   type "Projects" in the inline "Add category" chip + Enter
 *     -> reader chip appears, sidebar Categories row appears with count 1,
 *        command palette row "Open category projects" with hint 1
 *   click the chip's ×
 *     -> chip disappears, sidebar row (and palette row) disappears
 *   open the you+news@ message, remove its plus-addressing chip, add "News!" back
 *     -> normalisation: "News!" becomes the "news" category again
 *
 * Run from the app directory after `pnpm build` (the Node entry serves dist/client):
 *
 *   node scripts/tag-ui-smoke.mjs
 *
 * Env: CHROME_PATH overrides the Chrome binary.
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {rmSync, mkdirSync, existsSync, readFileSync, writeFileSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `tag-ui-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'you@localhost';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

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

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'tag-ui-smoke');
  return `${token}.${signature}`;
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
        this.ws.addEventListener('error', event => reject(new Error(`CDP socket error: ${event.message ?? 'unknown'}`)));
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

/** Reads the DevTools websocket URL of the page target Chrome opened. */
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

function sameSet(left, right) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);
  console.log(`disposable DB: ${DB_PATH}`);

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
    ADMIN_NAME: 'Local user',
    SESSION_SECRET,
    APP_URL: `http://127.0.0.1:${httpPort}`,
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

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-tag-ui-'));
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

    // Real SMTP mail: one plus-addressed copy (category "news") + one plain copy.
    const transport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    const plusSubject = `UI plus ${RUN}`;
    const plainSubject = `UI plain ${RUN}`;
    await transport.sendMail({
      from: 'sender@example.org',
      to: 'you+news@localhost',
      subject: plusSubject,
      text: 'plus addressed body',
      envelope: {from: 'sender@example.org', to: 'you+news@localhost'},
    });
    await transport.sendMail({
      from: 'sender@example.org',
      to: 'you@localhost',
      subject: plainSubject,
      text: 'plain body',
      envelope: {from: 'sender@example.org', to: 'you@localhost'},
    });

    // ---- headless Chrome ------------------------------------------------
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        // The harness sandbox does not let Chrome's own sandbox initialise
        // ("sandbox initialization failed: Operation not permitted"); this is a
        // disposable headless profile, so run it unsandboxed.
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
        '--window-size=1500,950',
        'about:blank',
      ],
      {stdio: ['ignore', 'ignore', 'pipe']},
    );
    let chromeLog = '';
    chrome.stderr.on('data', chunk => {
      chromeLog += chunk.toString();
      if (chromeLog.length > 40000) chromeLog = chromeLog.slice(-20000);
    });
    const chromeExited = new Promise(resolve => chrome.once('exit', (code, signal) => resolve({code, signal})));

    // Chrome writes "<port>\n<browser ws path>" once the debugging server is up.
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

    const base = `http://127.0.0.1:${httpPort}`;
    await cdp.send('Page.navigate', {url: `${base}/mail`});

    // ---- UI helpers ------------------------------------------------------
    const sidebarCategories = () =>
      cdp.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.side .nav')].filter(row => row.querySelector('.cat-label'));
        return rows.map(row => ({
          tag: row.querySelector('.cat-label').textContent.trim(),
          count: row.querySelector('.cnt')?.textContent.trim() ?? '',
        }));
      })()`);
    const readerChips = () =>
      cdp.evaluate(`[...document.querySelectorAll('.reader .cat-chip .cat-chip-label')].map(el => el.textContent.trim())`);
    const clickCard = async subject =>
      cdp.evaluate(`(() => {
        const card = [...document.querySelectorAll('.mailcard')].find(row =>
          (row.querySelector('.subj')?.textContent ?? '').includes(${JSON.stringify(subject)}));
        if (!card) return false;
        card.click();
        return true;
      })()`);
    const typeIntoAddCategory = async value => {
      const typed = await cdp.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="Add category"]');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      if (!typed) throw new Error('Add category input not found');
      // Let React commit its controlled value before the Enter handler runs.
      await sleep(120);
      await cdp.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="Add category"]');
        if (!input) return false;
        input.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
        }));
        return true;
      })()`);
    };
    const paletteCategories = () =>
      cdp.evaluate(`(() => {
        return [...document.querySelectorAll('.pal-item')]
          .map(item => item.querySelector('.pal-label')?.textContent ?? '')
          .filter(label => label.startsWith('Open category '))
          .map(label => label.replace('Open category ', ''));
      })()`);

    // ---- shell + inbox ---------------------------------------------------
    await cdp.waitForJs('workspace shell', `document.readyState === 'complete' && !!document.querySelector('.compose')`, 20000);
    await cdp.waitForJs('inbox rows', `document.querySelectorAll('.mailcard').length >= 2`, 20000);
    check('headless Chrome renders the Mail workspace', true);

    const initialSidebar = await sidebarCategories();
    check(
      'sidebar lists the plus-addressing category (news) before any edit',
      sameSet(initialSidebar.map(row => row.tag), ['news']),
      JSON.stringify(initialSidebar),
    );

    // ---- add a manual category from the reader ---------------------------
    requireCondition(await clickCard(plainSubject), 'plain message row not found');
    await cdp.waitForJs(
      'reader for the plain message',
      `!!document.querySelector('.rsubj') && document.querySelector('.rsubj').textContent.includes(${JSON.stringify(plainSubject)})`,
      15000,
    );
    await cdp.waitForJs('Add category input', `!!document.querySelector('input[aria-label="Add category"]')`, 10000);
    check('reader shows the inline "Add category" input for a writable message', true);
    check(
      'plain message starts without category chips',
      sameSet(await readerChips(), []),
      JSON.stringify(await readerChips()),
    );

    await typeIntoAddCategory('Projects');
    await cdp.waitForJs(
      'projects chip in the reader',
      `[...document.querySelectorAll('.reader .cat-chip .cat-chip-label')].some(el => el.textContent.trim() === 'projects')`,
      15000,
    );
    check('typing a new category + Enter adds the chip to the reader', true);
    const afterAddChips = await readerChips();
    check('reader chip shows the server-normalised tag ("Projects" -> "projects")', sameSet(afterAddChips, ['projects']), JSON.stringify(afterAddChips));
    await cdp.waitForJs(
      'projects in the sidebar',
      `[...document.querySelectorAll('.side .nav .cat-label')].some(el => el.textContent.trim() === 'projects')`,
      15000,
    );
    const afterAddSidebar = await sidebarCategories();
    const projectsRow = afterAddSidebar.find(row => row.tag === 'projects');
    check('sidebar refreshes with the new category and count 1', projectsRow?.count === '1', JSON.stringify(afterAddSidebar));

    // Palette rows come from the same tag list, so they refresh too.
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {key: 'k', ctrlKey: true, bubbles: true, cancelable: true}))`);
    await cdp.waitForJs('command palette', `!!document.querySelector('.palette')`, 10000);
    const paletteAfterAdd = await paletteCategories();
    const paletteProjectsHint = await cdp.evaluate(
      `(() => {
        const row = [...document.querySelectorAll('.pal-item')].find(item =>
          (item.querySelector('.pal-label')?.textContent ?? '') === 'Open category projects');
        return row ? (row.querySelector('.pal-hint')?.textContent ?? '') : null;
      })()`,
    );
    check('command palette lists the new category', paletteAfterAdd.includes('projects'), JSON.stringify(paletteAfterAdd));
    check('palette category row shows the refreshed count hint (1)', paletteProjectsHint === '1', `hint=${paletteProjectsHint}`);
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))`);
    await cdp.waitForJs('palette closed', `!document.querySelector('.palette')`, 10000);

    await cdp.screenshot(path.join(tmpdir(), `dino-mail-tag-ui-added-${RUN}.png`));

    // ---- remove the manual category with the chip × ----------------------
    await cdp.evaluate(
      `(() => {
        const button = document.querySelector('button[aria-label="Remove category projects"]');
        if (!button) return false;
        button.click();
        return true;
      })()`,
    );
    await cdp.waitForJs(
      'projects chip removed',
      `!document.querySelector('button[aria-label="Remove category projects"]')`,
      15000,
    );
    await cdp.waitForJs(
      'projects category disappears from the sidebar',
      `![...document.querySelectorAll('.side .nav .cat-label')].some(el => el.textContent.trim() === 'projects')`,
      15000,
    );
    check('clicking the chip × removes the category from the reader and the sidebar', true);

    // ---- a plus-addressing category is editable the same way -------------
    requireCondition(await clickCard(plusSubject), 'plus message row not found');
    await cdp.waitForJs(
      'reader for the plus message',
      `!!document.querySelector('.rsubj') && document.querySelector('.rsubj').textContent.includes(${JSON.stringify(plusSubject)})`,
      15000,
    );
    await cdp.waitForJs(
      'news chip in the reader',
      `[...document.querySelectorAll('.reader .cat-chip .cat-chip-label')].some(el => el.textContent.trim() === 'news')`,
      10000,
    );
    check('a plus-addressing "news" category renders as an editable reader chip', true);
    await cdp.evaluate(
      `(() => {
        const button = document.querySelector('button[aria-label="Remove category news"]');
        if (!button) return false;
        button.click();
        return true;
      })()`,
    );
    await cdp.waitForJs(
      'news category gone from the sidebar',
      `![...document.querySelectorAll('.side .nav .cat-label')].some(el => el.textContent.trim() === 'news')`,
      15000,
    );
    check('removing the plus-addressing chip drops the sidebar category row', true);

    await typeIntoAddCategory('News!');
    await cdp.waitForJs(
      'news chip back in the reader',
      `[...document.querySelectorAll('.reader .cat-chip .cat-chip-label')].some(el => el.textContent.trim() === 'news')`,
      15000,
    );
    await cdp.waitForJs(
      'news category back in the sidebar',
      `[...document.querySelectorAll('.side .nav .cat-label')].some(el => el.textContent.trim() === 'news')`,
      15000,
    );
    const finalSidebar = await sidebarCategories();
    check(
      'adding "News!" back normalises to the "news" category (one row, count 1)',
      finalSidebar.length === 1 && finalSidebar[0]?.tag === 'news' && finalSidebar[0]?.count === '1',
      JSON.stringify(finalSidebar),
    );
    await cdp.screenshot(path.join(tmpdir(), `dino-mail-tag-ui-final-${RUN}.png`));

    // ---- the server agrees with what the UI shows ------------------------
    const tagsApi = await fetch(`${base}/api/mail/tags`, {headers: {cookie: `${SESSION_COOKIE}=${sessionCookie}`}});
    const tagsBody = await tagsApi.json();
    check(
      'GET /api/mail/tags matches the rendered sidebar (news only, count 1)',
      tagsApi.status === 200 &&
        tagsBody.items.length === 1 &&
        tagsBody.items[0].tag === 'news' &&
        tagsBody.items[0].count === 1,
      JSON.stringify(tagsBody),
    );

    console.log('\nobserved DOM values:');
    console.log(`  sidebar before edit -> ${JSON.stringify(initialSidebar)}`);
    console.log(`  sidebar after add -> ${JSON.stringify(afterAddSidebar)}`);
    console.log(`  reader chips after add -> ${JSON.stringify(afterAddChips)}`);
    console.log(`  palette categories after add -> ${JSON.stringify(paletteAfterAdd)} (hint ${paletteProjectsHint})`);
    console.log(`  sidebar after re-adding "News!" -> ${JSON.stringify(finalSidebar)}`);
    console.log(`  GET /api/mail/tags -> ${JSON.stringify(tagsBody)}`);
    console.log(`  screenshots -> ${path.join(tmpdir(), `dino-mail-tag-ui-added-${RUN}.png`)}, ${path.join(tmpdir(), `dino-mail-tag-ui-final-${RUN}.png`)}`);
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
    server.kill('SIGTERM');
    await Promise.race([serverExited, sleep(5000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    await Promise.race([serverExited, sleep(2000)]);

    if (failures.length > 0 && serverLog.length > 0) {
      console.error('\n--- server log (tail) ---');
      console.error(serverLog.split('\n').slice(-60).join('\n'));
    }
    console.log(`\ncleanup: removing ${DATA_DIR}`);
    rmSync(DATA_DIR, {recursive: true, force: true});
    console.log(`server alive before cleanup: ${existsSync(DB_PATH) ? 'yes (removed)' : 'no'}`);
    check('server process stopped', server.exitCode !== null || server.signalCode !== null, `exitCode=${server.exitCode} signal=${server.signalCode}`);
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all headless-Chrome manual category checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
