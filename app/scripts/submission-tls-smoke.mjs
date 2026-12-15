#!/usr/bin/env node
/**
 * End-to-end smoke test for SMTP submission TLS + inbound STARTTLS (the Apple
 * Mail path):
 *
 *   - implicit TLS submission (SUBMISSION_TLS_PORT, 465 in production)
 *   - STARTTLS submission (SUBMISSION_PORT, 587 in production) with AUTH
 *   - plaintext AUTH refused when TLS is available (allowInsecureAuth off)
 *   - inbound SMTP offers STARTTLS (and still accepts plain mail from MTAs)
 *   - no-certificate fallback: plaintext submission keeps working locally
 *
 * Runs disposable servers with a self-signed certificate and a scratch SQLite
 * file; the dev stack on 3000/2525/1143/2587 is never touched.
 *
 *   node scripts/submission-tls-smoke.mjs
 */

import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `submission-tls-smoke-${RUN}`);
const OWNER_EMAIL = 'you@localhost';
const OWNER_PASSWORD = 'owner-pass-123';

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

function makeCert(dir) {
  const key = path.join(dir, 'mail.key');
  const cert = path.join(dir, 'mail.crt');
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost',
  ], {stdio: 'ignore'});
  if (result.status !== 0 || !existsSync(key) || !existsSync(cert)) {
    throw new Error('openssl could not generate the test certificate');
  }
  return {key, cert};
}

function startServer({env, appDir, logRef}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/node.ts'], {
    cwd: appDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = chunk => {
    logRef.text += chunk.toString();
    if (logRef.text.length > 200000) logRef.text = logRef.text.slice(-100000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));
  return {child, exited};
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return;
  server.child.kill('SIGTERM');
  await Promise.race([server.exited, sleep(5000)]);
  if (server.child.exitCode === null) server.child.kill('SIGKILL');
}

function baseEnv(ports, dbPath) {
  const env = {...process.env};
  for (const key of [
    'AUTH_DISABLED', 'IMAP_TLS_MODE', 'IMAP_STARTTLS', 'IMAP_TLS_KEY', 'IMAP_TLS_CERT',
    'SUBMISSION_TLS_MODE', 'SUBMISSION_TLS_KEY', 'SUBMISSION_TLS_CERT', 'SUBMISSION_TLS_PORT',
    'SMTP_TLS_KEY', 'SMTP_TLS_CERT', 'DKIM_DOMAIN', 'DKIM_SELECTOR', 'DKIM_PRIVATE_KEY',
    'SEND_PROVIDER', 'SMTP_URL', 'RESEND_API_KEY', 'MAIL_FROM',
    // Sender identity env fallbacks (branding feature): keep this smoke hermetic.
    'MAIL_FROM_NAME', 'MAIL_SIGNATURE_TEXT',
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    PORT: String(ports.http),
    SMTP_IN_PORT: String(ports.smtp),
    IMAP_PORT: String(ports.imap),
    SUBMISSION_PORT: String(ports.submission),
    MAIL_DB_PATH: dbPath,
    ADMIN_EMAIL: OWNER_EMAIL,
    ADMIN_NAME: 'Owner',
    SESSION_SECRET: randomBytes(24).toString('hex'),
    APP_URL: `http://127.0.0.1:${ports.http}`,
    SEND_PROVIDER: 'local',
    MAIL_FROM: OWNER_EMAIL,
  });
  return env;
}

async function api(base, pathname, {method = 'GET', body, cookie} = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return {status: response.status, data, headers: response.headers};
}

function cookieFrom(headers, name) {
  const all = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const entry of all) {
    const pair = entry.split(';')[0].trim();
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

/** EHLO + AUTH in clear text, before STARTTLS; expects the server to refuse. */
async function tryPlainAuth(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({host: '127.0.0.1', port});
    let buffer = '';
    let stage = 0;
    const finish = value => {
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish({ok: false, reply: 'timeout'}), 8000);
    socket.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split('\r\n').filter(Boolean);
      const last = lines[lines.length - 1] ?? '';
      if (stage === 0 && /^220 /.test(last)) {
        stage = 1;
        socket.write('EHLO plain-check\r\n');
        return;
      }
      if (stage === 1 && /^250 /.test(last)) {
        stage = 2;
        const token = Buffer.from(`\u0000${OWNER_EMAIL}\u0000${OWNER_PASSWORD}`).toString('base64');
        socket.write(`AUTH PLAIN ${token}\r\n`);
        return;
      }
      if (stage === 2 && /^\d{3} /.test(last)) {
        clearTimeout(timer);
        finish({ok: /^235 /.test(last), reply: last});
      }
    });
    socket.on('error', error => {
      clearTimeout(timer);
      finish({ok: false, reply: error.message});
    });
  });
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  const {key, cert} = makeCert(DATA_DIR);

  // ---------------------------------------------------------------- with TLS
  const ports = {
    http: await freePort(),
    smtp: await freePort(),
    imap: await freePort(),
    submission: await freePort(),
    submissionTls: await freePort(),
  };
  console.log(`disposable server: http=${ports.http} smtp=${ports.smtp} imap=${ports.imap} submission=${ports.submission} submission-tls=${ports.submissionTls}`);
  const dbPath = path.join(DATA_DIR, 'mail.db');
  const env = baseEnv(ports, dbPath);
  Object.assign(env, {
    SUBMISSION_TLS_MODE: 'both',
    SUBMISSION_TLS_KEY: key,
    SUBMISSION_TLS_CERT: cert,
    SUBMISSION_TLS_PORT: String(ports.submissionTls),
    SMTP_TLS_KEY: key,
    SMTP_TLS_CERT: cert,
    IMAP_TLS_KEY: key,
    IMAP_TLS_CERT: cert,
    IMAP_TLS_MODE: 'off',
  });
  const log = {text: ''};
  let server = startServer({env, appDir: APP_DIR, logRef: log});
  const base = `http://127.0.0.1:${ports.http}`;

  try {
    await waitForHttp(`${base}/api/health`);
    await waitForTcp(ports.smtp);
    await waitForTcp(ports.submission);
    await waitForTcp(ports.submissionTls);

    check('submission logs STARTTLS on the plain listener', /listening on .*:\d+ \(STARTTLS available/.test(log.text), log.text.slice(-500));
    check('submission logs implicit TLS listener', /listening on .*:\d+ \(implicit TLS/.test(log.text));
    check('inbound SMTP advertises STARTTLS', /\[smtp\] listening on .* \(STARTTLS available\)/.test(log.text));

    const setup = await api(base, '/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    check('owner setup succeeds', setup.status === 200, JSON.stringify(setup.data));
    const cookie = cookieFrom(setup.headers, 'morrow_session');
    check('setup returns a session cookie', typeof cookie === 'string' && cookie.length > 0);

    // 1. implicit TLS submission (465 in production)
    const implicit = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.submissionTls,
      secure: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    let implicitResult = {ok: false};
    try {
      implicitResult = {ok: true, info: await implicit.sendMail({
        from: OWNER_EMAIL,
        to: 'ana@example.com',
        subject: 'Implicit TLS submission',
        text: 'via port 465',
      })};
    } catch (error) {
      implicitResult = {ok: false, error: error.message};
    }
    check('implicit TLS submission accepted (465)', implicitResult.ok, implicitResult.error ?? '');
    if (implicitResult.ok) {
      check('implicit TLS submission reply', /Message accepted as/.test(implicitResult.info.response), implicitResult.info.response);
    }

    // 2. STARTTLS submission (587 in production)
    const starttls = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.submission,
      secure: false,
      requireTLS: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    let starttlsResult = {ok: false};
    try {
      starttlsResult = {ok: true, info: await starttls.sendMail({
        from: OWNER_EMAIL,
        to: 'ana@example.com',
        subject: 'STARTTLS submission',
        text: 'via port 587 with STARTTLS',
      })};
    } catch (error) {
      starttlsResult = {ok: false, error: error.message};
    }
    check('STARTTLS submission accepted (587)', starttlsResult.ok, starttlsResult.error ?? '');

    // 3. AUTH in clear text before STARTTLS must be refused
    const plainAuth = await tryPlainAuth(ports.submission);
    check('clear-text AUTH refused when TLS is available', !plainAuth.ok && /^53[0-8] /.test(plainAuth.reply), plainAuth.reply);

    // 4. Sent copies land in the authenticated account's Sent folder
    const sent = await api(base, '/api/mail/list?folder=sent', {cookie});
    const sentItems = sent.data?.items ?? [];
    check('both submissions stored in Sent', sentItems.length === 2, `got ${sentItems.length}`);
    check(
      'Sent copies carry subjects',
      sentItems.some(item => item.subject === 'Implicit TLS submission') &&
        sentItems.some(item => item.subject === 'STARTTLS submission'),
      sentItems.map(item => item.subject).join(', '),
    );
    const sentFrom = sentItems[0]?.email ?? sentItems[0]?.from?.email ?? null;
    check('Sent copy From is the authenticated account', sentFrom === OWNER_EMAIL, String(sentFrom));

    // 5. inbound SMTP: STARTTLS and plain both accepted (port 25 in production)
    const inboundTls = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.smtp,
      secure: false,
      requireTLS: true,
      tls: {rejectUnauthorized: false},
    });
    let inboundTlsOk = false;
    let inboundTlsError = '';
    try {
      const info = await inboundTls.sendMail({
        from: 'Ana <ana@example.com>',
        to: OWNER_EMAIL,
        subject: 'Inbound over STARTTLS',
        text: 'from an MTA that upgraded',
      });
      inboundTlsOk = /Message stored/.test(info.response);
    } catch (error) {
      inboundTlsError = error.message;
    }
    check('inbound SMTP accepts mail over STARTTLS', inboundTlsOk, inboundTlsError);

    const inboundPlain = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.smtp,
      secure: false,
      ignoreTLS: true,
    });
    let inboundPlainOk = false;
    let inboundPlainError = '';
    try {
      const info = await inboundPlain.sendMail({
        from: 'Mihai <mihai@example.com>',
        to: OWNER_EMAIL,
        subject: 'Inbound plain',
        text: 'from an MTA that did not upgrade',
      });
      inboundPlainOk = /Message stored/.test(info.response);
    } catch (error) {
      inboundPlainError = error.message;
    }
    check('inbound SMTP still accepts plain mail', inboundPlainOk, inboundPlainError);

    const inbox = await api(base, '/api/mail/list?folder=inbox', {cookie});
    const inboxSubjects = (inbox.data?.items ?? []).map(item => item.subject);
    check(
      'both inbound messages stored in Inbox',
      inboxSubjects.includes('Inbound over STARTTLS') && inboxSubjects.includes('Inbound plain'),
      inboxSubjects.join(', '),
    );
  } finally {
    await stopServer(server);
  }

  // ---------------------------------------------------------- without certs
  const plainPorts = {
    http: await freePort(),
    smtp: await freePort(),
    imap: await freePort(),
    submission: await freePort(),
  };
  const plainDb = path.join(DATA_DIR, 'plain.db');
  const plainEnv = baseEnv(plainPorts, plainDb);
  const plainLog = {text: ''};
  server = startServer({env: plainEnv, appDir: APP_DIR, logRef: plainLog});
  const plainBase = `http://127.0.0.1:${plainPorts.http}`;
  try {
    await waitForHttp(`${plainBase}/api/health`);
    await waitForTcp(plainPorts.submission);
    check('no certs: submission logs no STARTTLS', /\(no STARTTLS;/.test(plainLog.text), plainLog.text.slice(-400));

    const setup = await api(plainBase, '/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    check('no certs: owner setup succeeds', setup.status === 200);

    const plain = nodemailer.createTransport({
      host: '127.0.0.1',
      port: plainPorts.submission,
      secure: false,
      ignoreTLS: true,
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    let plainOk = false;
    let plainError = '';
    try {
      const info = await plain.sendMail({
        from: OWNER_EMAIL,
        to: 'ana@example.com',
        subject: 'Plain submission fallback',
        text: 'no certificates configured',
      });
      plainOk = /Message accepted as/.test(info.response);
    } catch (error) {
      plainError = error.message;
    }
    check('no certs: plaintext submission still works (local fallback)', plainOk, plainError);
  } finally {
    await stopServer(server);
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all submission TLS checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`\nFAILED ${failures.length}:`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  try {
    rmSync(DATA_DIR, {recursive: true, force: true});
  } catch {
    // best effort
  }
  process.exit(1);
});
