#!/usr/bin/env node
/**
 * End-to-end security smoke test for DinoMail's mail listeners.
 *
 * Covers the hardening added on top of IMAP/SMTP submission/inbound:
 *
 *   A. IMAP TLS (`IMAP_TLS_MODE=both`, self-signed cert)
 *      - pre-STARTTLS connections advertise LOGINDISABLED + STARTTLS, no
 *        AUTH=PLAIN/SASL-IR, and refuse LOGIN / AUTHENTICATE with
 *        `NO [PRIVACYREQUIRED]`
 *      - STARTTLS upgrades, capability updates, LOGIN/AUTHENTICATE succeed
 *      - implicit TLS (993) and STARTTLS (143) both work with imapflow
 *      - APPEND > pre-auth literal cap works after auth; an announced literal
 *        above the post-auth cap (32 MiB default) is refused with BAD and the
 *        socket is closed; an unauthenticated literal above 8 KiB is refused
 *   B. SMTP submission TLS modes
 *      - `both`: plaintext AUTH refused before STARTTLS; STARTTLS + implicit
 *        submission both accepted
 *      - `starttls`: STARTTLS listener works, no implicit listener
 *      - `implicit`: plaintext listener is not started; implicit TLS works
 *   C. Auth brute-force throttle (shared IMAP + submission limiter)
 *      - 10 failures per IP+username lock the key; the 11th returns
 *        `NO [UNAVAILABLE] Too many failed attempts` (IMAP) / `454` (SMTP)
 *      - a successful login resets the counters
 *      - a locked IMAP account is also refused by SMTP submission (shared key)
 *   D. Inbound SMTP limits (no-cert disposable server with small env overrides)
 *      - per-IP connection cap -> `421 4.7.0 Too many connections...`
 *      - per-IP message rate cap -> `451 4.7.0 Too many messages...`
 *      - IMAP per-IP connection cap -> `* BYE [UNAVAILABLE] Too many connections`
 *      - IMAP pre-auth timeout -> `* BYE [UNAVAILABLE] Pre-authentication timeout`
 *      - command line > 128 KiB -> `* BAD Command line too long` + close
 *      - pre-auth literal > 8 KiB -> BAD + close
 *      - configurable post-auth literal cap (16 KiB here): a 12 KiB APPEND
 *        succeeds (proving the cap rose above the 8 KiB pre-auth cap), a 20 KiB
 *        announcement is refused
 *   E. Reserved form categories in plus addressing
 *      - `you+forms@`, `you+form-contact@` deliver to the base address with no
 *        tag; `you+form@` (not reserved) and `you+news@` still tag normally
 *   F. Unit checks (tsx child)
 *      - auth limiter: per-user and per-IP lockouts, exponential lockout,
 *        reset on success, case/spacing normalisation
 *      - connection limiter: IPv4-mapped IPv6 collapse + release semantics
 *      - parser: literal/line caps, configurable literal cap, tag preservation
 *      - routing: reserved form tags ignored in plus addressing only (normalizeTag
 *        still allows them for trusted form/IMAP category use)
 *
 * Runs disposable servers with random ports and scratch SQLite files; the dev
 * stack is never touched. Run from the app directory:
 *
 *   node scripts/mail-security-smoke.mjs
 */

import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import nodemailer from 'nodemailer';
import {ImapFlow} from 'imapflow';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `mail-security-smoke-${RUN}`);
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
/** JSON.stringify that renders BigInt UIDs (imapflow returns BigInt for UIDs). */
const jsonSafe = value => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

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

/** True when a plain TCP connection to the port succeeds. */
function canConnect(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({host: '127.0.0.1', port});
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    setTimeout(() => finish(false), 2000).unref?.();
  });
}

function makeCert(dir) {
  const key = path.join(dir, 'mail.key');
  const cert = path.join(dir, 'mail.crt');
  const result = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
    ],
    {stdio: 'ignore'},
  );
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
    if (logRef.text.length > 300000) logRef.text = logRef.text.slice(-150000);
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
    'AUTH_DISABLED',
    'IMAP_TLS_MODE', 'IMAP_STARTTLS', 'IMAP_TLS_KEY', 'IMAP_TLS_CERT', 'IMAP_TLS_PORT',
    'IMAP_MAX_CONNECTIONS', 'IMAP_MAX_CONNECTIONS_PER_IP', 'IMAP_PREAUTH_TIMEOUT_MS',
    'IMAP_MAX_LINE_BYTES', 'IMAP_MAX_LITERAL_PREAUTH_BYTES', 'IMAP_MAX_LITERAL_BYTES',
    'SUBMISSION_TLS_MODE', 'SUBMISSION_TLS_KEY', 'SUBMISSION_TLS_CERT', 'SUBMISSION_TLS_PORT',
    'SUBMISSION_MAX_CONNECTIONS', 'SUBMISSION_MAX_CONNECTIONS_PER_IP',
    'SMTP_TLS_KEY', 'SMTP_TLS_CERT', 'SMTP_IN_MAX_CONNECTIONS_PER_IP',
    'SMTP_IN_MAX_CONNECTIONS', 'SMTP_IN_RATE_LIMIT_MAX', 'SMTP_IN_RATE_LIMIT_WINDOW_MS',
    'DKIM_DOMAIN', 'DKIM_SELECTOR', 'DKIM_PRIVATE_KEY',
    'SEND_PROVIDER', 'SMTP_URL', 'RESEND_API_KEY', 'MAIL_FROM',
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

async function setupOwner(base) {
  const response = await fetch(`${base}/api/setup`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`owner setup failed: HTTP ${response.status} ${text}`);
  return text;
}

// ---------------------------------------------------------------------------
// Raw socket helpers
// ---------------------------------------------------------------------------

function connectPlain(port, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host: '127.0.0.1', port});
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timed out connecting to 127.0.0.1:${port}`));
    }, timeout);
    timer.unref?.();
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function connectTls(port, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      rejectUnauthorized: false,
      servername: 'localhost',
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timed out TLS connecting to 127.0.0.1:${port}`));
    }, timeout);
    timer.unref?.();
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function upgradeToTls(rawSocket) {
  return new Promise((resolve, reject) => {
    const secureSocket = tls.connect(
      {socket: rawSocket, servername: 'localhost', rejectUnauthorized: false},
      () => resolve(secureSocket),
    );
    secureSocket.once('error', reject);
  });
}

/** Line-oriented socket reader with predicate waits; works for plain and TLS sockets. */
class LineSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.lines = [];
    this.waiters = [];
    this.closed = false;
    this.closeWaiters = [];
    this.onData = chunk => {
      this.buffer += chunk.toString('utf8');
      let index;
      while ((index = this.buffer.indexOf('\r\n')) >= 0) {
        this.lines.push(this.buffer.slice(0, index));
        this.buffer = this.buffer.slice(index + 2);
      }
      this.drain();
    };
    this.onClose = () => {
      this.closed = true;
      this.drain();
    };
    socket.on('data', this.onData);
    socket.once('close', this.onClose);
    socket.once('error', this.onClose);
  }

  drain() {
    for (let i = 0; i < this.waiters.length; i += 1) {
      const waiter = this.waiters[i];
      const index = this.lines.findIndex(waiter.predicate);
      if (index >= 0) {
        const [line] = this.lines.splice(index, 1);
        this.waiters.splice(i, 1);
        i -= 1;
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      } else if (this.closed) {
        this.waiters.splice(i, 1);
        i -= 1;
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(`connection closed while waiting for ${waiter.label}; recent=${JSON.stringify(this.lines.slice(-6))}`),
        );
      }
    }
    if (this.closed && this.closeWaiters.length > 0) {
      for (const entry of this.closeWaiters.splice(0)) entry();
    }
  }

  waitFor(predicate, {label = 'line', timeout = 8000} = {}) {
    const existing = this.lines.findIndex(predicate);
    if (existing >= 0) return Promise.resolve(this.lines.splice(existing, 1)[0]);
    if (this.closed) {
      return Promise.reject(new Error(`connection closed while waiting for ${label}`));
    }
    return new Promise((resolve, reject) => {
      const waiter = {predicate, label, resolve, reject, timer: null};
      waiter.timer = setTimeout(() => {
        const position = this.waiters.indexOf(waiter);
        if (position >= 0) this.waiters.splice(position, 1);
        reject(new Error(`timeout waiting for ${label}; recent=${JSON.stringify(this.lines.slice(-6))}`));
      }, timeout);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
      this.drain();
    });
  }

  waitForClose({timeout = 6000} = {}) {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer;
      const entry = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        const index = this.closeWaiters.indexOf(entry);
        if (index >= 0) this.closeWaiters.splice(index, 1);
        reject(new Error('timeout waiting for connection close'));
      }, timeout);
      timer.unref?.();
      this.closeWaiters.push(entry);
    });
  }

  send(data) {
    this.socket.write(data);
  }

  /** Detaches from the raw socket so a STARTTLS upgrade can wrap it. */
  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('close', this.onClose);
    this.socket.removeListener('error', this.onClose);
    this.closed = true;
  }

  destroy() {
    this.socket.destroy();
  }
}

async function openImap(port, {secure = false} = {}) {
  const socket = secure ? await connectTls(port) : await connectPlain(port);
  const lines = new LineSocket(socket);
  const greeting = await lines.waitFor(line => line.startsWith('* OK '), {label: 'IMAP greeting'});
  return {socket, lines, greeting, destroy: () => socket.destroy()};
}

async function imapLogin(conn, tag, user, pass) {
  conn.lines.send(`${tag} LOGIN ${user} ${pass}\r\n`);
  return conn.lines.waitFor(line => line.startsWith(`${tag} `), {label: `IMAP ${tag} LOGIN reply`});
}

function plainToken(user, pass) {
  return Buffer.from(`\0${user}\0${pass}`).toString('base64');
}

async function imapAuthenticatePlain(conn, tag, user, pass) {
  conn.lines.send(`${tag} AUTHENTICATE PLAIN ${plainToken(user, pass)}\r\n`);
  return conn.lines.waitFor(line => line.startsWith(`${tag} `), {label: `IMAP ${tag} AUTHENTICATE reply`});
}

async function openSmtp(port, {secure = false} = {}) {
  const socket = secure ? await connectTls(port) : await connectPlain(port);
  const lines = new LineSocket(socket);
  const greeting = await lines.waitFor(line => /^220 /.test(line), {label: 'SMTP greeting', timeout: 10000});
  return {socket, lines, greeting, destroy: () => socket.destroy()};
}

async function smtpEhlo(conn, name = 'smoke.example') {
  conn.lines.send(`EHLO ${name}\r\n`);
  return conn.lines.waitFor(line => /^250 /.test(line), {label: 'EHLO reply', timeout: 10000});
}

function mailFlagsLine(text) {
  const match = /\[CAPABILITY ([^\]]*)\]/i.exec(text);
  return match ? match[1] : '';
}

// ---------------------------------------------------------------------------
// A/B/E/C: main TLS server (`IMAP_TLS_MODE=both`, `SUBMISSION_TLS_MODE=both`)
// ---------------------------------------------------------------------------

async function runMainTlsPhase() {
  console.log('\n== A/B/C/E. TLS both mode: IMAP + submission + reserved tags + auth throttle ==');
  const dir = path.join(DATA_DIR, 'tls-both');
  mkdirSync(dir, {recursive: true});
  const {key, cert} = makeCert(dir);
  const dbPath = path.join(dir, 'mail.db');
  const ports = {
    http: await freePort(),
    smtp: await freePort(),
    imap: await freePort(),
    imapTls: await freePort(),
    submission: await freePort(),
    submissionTls: await freePort(),
  };
  console.log(
    `disposable server: http=${ports.http} smtp=${ports.smtp} imap=${ports.imap} imap-tls=${ports.imapTls} submission=${ports.submission} submission-tls=${ports.submissionTls}`,
  );
  const env = baseEnv(ports, dbPath);
  Object.assign(env, {
    IMAP_TLS_MODE: 'both',
    IMAP_TLS_KEY: key,
    IMAP_TLS_CERT: cert,
    IMAP_TLS_PORT: String(ports.imapTls),
    SUBMISSION_TLS_MODE: 'both',
    SUBMISSION_TLS_KEY: key,
    SUBMISSION_TLS_CERT: cert,
    SUBMISSION_TLS_PORT: String(ports.submissionTls),
    // Inbound SMTP reuses the IMAP cert via fallback; it advertises STARTTLS but
    // still accepts plain mail (used below for reserved-tag delivery).
  });
  const log = {text: ''};
  const server = startServer({env, appDir: APP_DIR, logRef: log});
  const base = `http://127.0.0.1:${ports.http}`;
  let db = null;

  try {
    await waitForHttp(`${base}/api/health`);
    await waitForTcp(ports.smtp);
    await waitForTcp(ports.imap);
    await waitForTcp(ports.imapTls);
    await waitForTcp(ports.submission);
    await waitForTcp(ports.submissionTls);
    check('IMAP logs STARTTLS + implicit TLS listeners', /listening on .*plain TCP \+ STARTTLS \(plus implicit TLS\)/.test(log.text), log.text.slice(-600));
    check('submission logs implicit TLS listener', /listening on .*\(implicit TLS;/.test(log.text), log.text.slice(-600));
    await setupOwner(base);

    // ---- IMAP pre-TLS capability + LOGIN/AUTHENTICATE refusal + STARTTLS ----
    console.log('\n[IMAP pre-TLS + STARTTLS]');
    const raw = await openImap(ports.imap);
    const preGreetingCaps = mailFlagsLine(raw.greeting);
    check(
      'pre-TLS greeting advertises LOGINDISABLED + STARTTLS (no AUTH=PLAIN, no SASL-IR)',
      /LOGINDISABLED/.test(preGreetingCaps) &&
        /STARTTLS/.test(preGreetingCaps) &&
        !/AUTH=PLAIN/.test(preGreetingCaps) &&
        !/SASL-IR/.test(preGreetingCaps),
      preGreetingCaps,
    );
    raw.lines.send('a1 CAPABILITY\r\n');
    const preCap = await raw.lines.waitFor(line => line.startsWith('* CAPABILITY '), {label: 'pre-TLS CAPABILITY'});
    const preCapTagged = await raw.lines.waitFor(line => line.startsWith('a1 '), {label: 'a1 CAPABILITY reply'});
    check(
      'CAPABILITY pre-TLS: LOGINDISABLED/STARTTLS only, no AUTH=PLAIN/SASL-IR',
      /LOGINDISABLED/.test(preCap) &&
        /STARTTLS/.test(preCap) &&
        !/AUTH=PLAIN/.test(preCap) &&
        !/SASL-IR/.test(preCap) &&
        /^a1 OK/i.test(preCapTagged),
      preCap,
    );
    raw.lines.send(`a2 LOGIN ${OWNER_EMAIL} ${OWNER_PASSWORD}\r\n`);
    const plainLogin = await raw.lines.waitFor(line => line.startsWith('a2 '), {label: 'plain LOGIN reply'});
    check(
      'plaintext LOGIN refused with NO [PRIVACYREQUIRED]',
      /^a2 NO \[PRIVACYREQUIRED\]/i.test(plainLogin),
      plainLogin,
    );
    raw.lines.send(`a3 AUTHENTICATE PLAIN ${plainToken(OWNER_EMAIL, OWNER_PASSWORD)}\r\n`);
    const plainAuth = await raw.lines.waitFor(line => line.startsWith('a3 '), {label: 'plain AUTHENTICATE reply'});
    check(
      'plaintext AUTHENTICATE PLAIN refused with NO [PRIVACYREQUIRED]',
      /^a3 NO \[PRIVACYREQUIRED\]/i.test(plainAuth),
      plainAuth,
    );
    raw.lines.send('a4 STARTTLS\r\n');
    const starttlsReply = await raw.lines.waitFor(line => line.startsWith('a4 '), {label: 'STARTTLS reply'});
    check('STARTTLS accepted', /^a4 OK/i.test(starttlsReply), starttlsReply);
    raw.lines.detach();
    const secureSocket = await upgradeToTls(raw.socket);
    const secureLines = new LineSocket(secureSocket);
    secureLines.send('a5 CAPABILITY\r\n');
    const tlsCap = await secureLines.waitFor(line => line.startsWith('* CAPABILITY '), {label: 'post-STARTTLS CAPABILITY'});
    await secureLines.waitFor(line => line.startsWith('a5 '), {label: 'a5 CAPABILITY reply'});
    check(
      'post-STARTTLS capability advertises AUTH=PLAIN + SASL-IR, not LOGINDISABLED/STARTTLS',
      /AUTH=PLAIN/.test(tlsCap) && /SASL-IR/.test(tlsCap) && !/LOGINDISABLED/.test(tlsCap) && !/STARTTLS/.test(tlsCap),
      tlsCap,
    );
    secureLines.send(`a6 LOGIN ${OWNER_EMAIL} ${OWNER_PASSWORD}\r\n`);
    const tlsLogin = await secureLines.waitFor(line => line.startsWith('a6 '), {label: 'post-STARTTLS LOGIN reply'});
    check('LOGIN succeeds after STARTTLS', /^a6 OK/i.test(tlsLogin), tlsLogin);
    secureLines.send('a7 LOGOUT\r\n');
    await secureLines.waitFor(line => line.startsWith('a7 '), {label: 'LOGOUT reply'});
    secureSocket.end();
    await sleep(100);

    // ---- imapflow: STARTTLS path (port 143 style) and implicit TLS (993) -----
    console.log('\n[IMAP imapflow: STARTTLS + implicit TLS]');
    const starttlsClient = new ImapFlow({
      host: '127.0.0.1',
      port: ports.imap,
      secure: false,
      doSTARTTLS: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
      logger: false,
    });
    starttlsClient.on('error', error => console.log(`  [imapflow starttls error] ${error.message}`));
    await starttlsClient.connect();
    const starttlsList = await starttlsClient.list();
    check('imapflow STARTTLS: connect + LIST works', starttlsList.some(mailbox => mailbox.path === 'INBOX'));
    const bigSubject = `sec-big-append-${RUN}`;
    const bigRaw = Buffer.from(
      [
        `From: ${OWNER_EMAIL}`,
        'To: friend@example.com',
        `Subject: ${bigSubject}`,
        'Date: Wed, 16 Dec 2026 01:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'L'.repeat(20_000),
        '',
      ].join('\r\n'),
    );
    const bigAppend = await starttlsClient.append('INBOX', bigRaw, ['\\Seen'], new Date());
    check(
      'APPEND larger than the 8 KiB pre-auth literal cap succeeds after auth (20 KB literal)',
      Boolean(bigAppend?.uid),
      jsonSafe(bigAppend),
    );
    await starttlsClient.logout();

    const implicitClient = new ImapFlow({
      host: '127.0.0.1',
      port: ports.imapTls,
      secure: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
      logger: false,
    });
    implicitClient.on('error', error => console.log(`  [imapflow implicit error] ${error.message}`));
    await implicitClient.connect();
    const implicitList = await implicitClient.list();
    check('imapflow implicit TLS (993-style): connect + LIST works', implicitList.some(mailbox => mailbox.path === 'INBOX'));
    await implicitClient.logout();

    // ---- raw IMAP limit probes on the implicit TLS listener -----------------
    console.log('\n[IMAP literal limits]');
    const preAuthLiteral = await openImap(ports.imapTls, {secure: true});
    const preAuthCaps = mailFlagsLine(preAuthLiteral.greeting);
    check(
      'implicit TLS greeting advertises AUTH=PLAIN/SASL-IR (no LOGINDISABLED/STARTTLS)',
      /AUTH=PLAIN/.test(preAuthCaps) && /SASL-IR/.test(preAuthCaps) && !/LOGINDISABLED/.test(preAuthCaps) && !/STARTTLS/.test(preAuthCaps),
      preAuthCaps,
    );
    preAuthLiteral.lines.send('l1 LOGIN {9000+}\r\n');
    const preAuthLiteralReply = await preAuthLiteral.lines.waitFor(line => /BAD/i.test(line), {
      label: 'pre-auth oversized literal BAD',
      timeout: 6000,
    });
    check('pre-auth literal above 8 KiB is refused with BAD', /Literal too large/i.test(preAuthLiteralReply), preAuthLiteralReply);
    await preAuthLiteral.lines.waitForClose();
    preAuthLiteral.destroy();

    const rawAuthed = await openImap(ports.imapTls, {secure: true});
    const authPlainReply = await imapAuthenticatePlain(rawAuthed, 'l2', OWNER_EMAIL, OWNER_PASSWORD);
    check('AUTHENTICATE PLAIN with SASL-IR works on implicit TLS', /^l2 OK/i.test(authPlainReply), authPlainReply);
    rawAuthed.lines.send('l3 APPEND INBOX (\\Seen) {34603008+}\r\n');
    const overAppend = await rawAuthed.lines.waitFor(line => line.startsWith('l3 ') || /BAD/i.test(line), {
      label: 'post-auth oversized APPEND BAD',
      timeout: 6000,
    });
    check(
      'post-auth literal above 32 MiB is refused with BAD (never retained)',
      /^l3 BAD Literal too large/i.test(overAppend),
      overAppend,
    );
    await rawAuthed.lines.waitForClose();
    rawAuthed.destroy();

    // ---- submission TLS: plaintext AUTH refused, implicit + STARTTLS work ---
    console.log('\n[SMTP submission TLS]');
    const plainSmtp = await openSmtp(ports.submission);
    await smtpEhlo(plainSmtp, 'plain-auth-check');
    plainSmtp.lines.send(`AUTH PLAIN ${plainToken(OWNER_EMAIL, OWNER_PASSWORD)}\r\n`);
    const plainAuthReply = await plainSmtp.lines.waitFor(line => /^\d{3} /.test(line), {
      label: 'plaintext AUTH reply',
      timeout: 8000,
    });
    check('submission refuses clear-text AUTH before STARTTLS (538)', /^538 /.test(plainAuthReply), plainAuthReply);
    plainSmtp.destroy();
    await sleep(100);

    const implicitTransport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.submissionTls,
      secure: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    let implicitSend = {ok: false};
    try {
      implicitSend = {
        ok: true,
        info: await implicitTransport.sendMail({
          from: OWNER_EMAIL,
          to: 'ana@example.com',
          subject: `sec implicit ${RUN}`,
          text: 'via implicit TLS',
        }),
      };
    } catch (error) {
      implicitSend = {ok: false, error: error.message};
    }
    check('submission implicit TLS accepts authenticated mail', implicitSend.ok && /Message accepted as/.test(implicitSend.info.response), implicitSend.error ?? implicitSend.info?.response ?? '');

    const starttlsTransport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.submission,
      secure: false,
      requireTLS: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    let starttlsSend = {ok: false};
    try {
      starttlsSend = {
        ok: true,
        info: await starttlsTransport.sendMail({
          from: OWNER_EMAIL,
          to: 'ana@example.com',
          subject: `sec starttls ${RUN}`,
          text: 'via STARTTLS',
        }),
      };
    } catch (error) {
      starttlsSend = {ok: false, error: error.message};
    }
    check('submission STARTTLS accepts authenticated mail', starttlsSend.ok && /Message accepted as/.test(starttlsSend.info.response), starttlsSend.error ?? starttlsSend.info?.response ?? '');

    // ---- reserved form categories in plus addressing (via inbound SMTP) -----
    console.log('\n[Reserved form categories in plus addressing]');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.smtp,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
    });
    const tagCases = [
      {to: `you+forms@localhost`, subject: `sec-reserved-forms-${RUN}`, expect: []},
      {to: `you+form-contact@localhost`, subject: `sec-reserved-contact-${RUN}`, expect: []},
      {to: `you+Forms@localhost`, subject: `sec-reserved-forms-upper-${RUN}`, expect: []},
      {to: `you+form@localhost`, subject: `sec-form-allowed-${RUN}`, expect: ['form']},
      {to: `you+news@localhost`, subject: `sec-news-${RUN}`, expect: ['news']},
    ];
    for (const entry of tagCases) {
      await inbound.sendMail({
        from: 'sender@example.org',
        to: entry.to,
        subject: entry.subject,
        text: `body of ${entry.subject}`,
        envelope: {from: 'sender@example.org', to: entry.to},
      });
    }
    const waitForMessageRow = async (subject, label) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const row = db.prepare('SELECT id FROM messages WHERE subject = ?').get(subject);
        if (row) return row;
        await sleep(100);
      }
      throw new Error(`message not stored: ${label} (${subject})`);
    };
    const tagsOf = id =>
      db
        .prepare('SELECT tag FROM message_tags WHERE message_id = ? ORDER BY tag')
        .all(id)
        .map(row => row.tag);
    for (const entry of tagCases) {
      const row = await waitForMessageRow(entry.subject, entry.to);
      const actual = tagsOf(row.id);
      check(
        `${entry.to} -> tags ${JSON.stringify(entry.expect)}`,
        JSON.stringify(actual) === JSON.stringify(entry.expect),
        JSON.stringify(actual),
      );
    }

    // ---- auth throttle: IMAP reset-on-success + per-user lockout ------------
    console.log('\n[Auth brute-force throttle]');
    const resetConn = await openImap(ports.imapTls, {secure: true});
    const firstBatch = [];
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      firstBatch.push(await imapLogin(resetConn, `r${attempt}`, OWNER_EMAIL, 'wrong-password'));
    }
    check(
      '5 failed IMAP LOGINs are reported as NO [AUTHENTICATIONFAILED]',
      firstBatch.every(reply => /^r\d+ NO \[AUTHENTICATIONFAILED\]/i.test(reply)),
      firstBatch.join(' | '),
    );
    const resetOk = await imapAuthenticatePlain(resetConn, 'r6', OWNER_EMAIL, OWNER_PASSWORD);
    check('valid AUTHENTICATE PLAIN succeeds after 5 failures (resets counters)', /^r6 OK/i.test(resetOk), resetOk);
    resetConn.lines.send('r7 LOGOUT\r\n');
    await resetConn.lines.waitFor(line => line.startsWith('r7 '), {label: 'reset logout'});
    resetConn.destroy();
    await sleep(100);

    const lockConn = await openImap(ports.imapTls, {secure: true});
    const failedReplies = [];
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      failedReplies.push(await imapLogin(lockConn, `b${attempt}`, OWNER_EMAIL, 'wrong-password'));
    }
    check(
      'all 10 LOGIN failures stay AUTHENTICATIONFAILED (success above reset the counter, so #6 is not throttled)',
      failedReplies.every(reply => /^b\d+ NO \[AUTHENTICATIONFAILED\]/i.test(reply)),
      failedReplies.join(' | '),
    );
    const lockedReply = await imapAuthenticatePlain(lockConn, 'b11', OWNER_EMAIL, OWNER_PASSWORD);
    check(
      '11th attempt (even with the correct password) returns NO [UNAVAILABLE] Too many failed attempts',
      /^b11 NO \[UNAVAILABLE\] Too many failed attempts/i.test(lockedReply),
      lockedReply,
    );
    lockConn.lines.send('b12 LOGOUT\r\n');
    await lockConn.lines.waitFor(line => line.startsWith('b12 '), {label: 'lock logout'}).catch(() => {});
    lockConn.destroy();

    // Shared limiter: the IMAP lockout also blocks submission for the same
    // IP+username, even with the correct password.
    const throttleSmtp = await openSmtp(ports.submissionTls, {secure: true});
    await smtpEhlo(throttleSmtp, 'throttle.example');
    throttleSmtp.lines.send(`AUTH PLAIN ${plainToken(OWNER_EMAIL, OWNER_PASSWORD)}\r\n`);
    const sharedReply = await throttleSmtp.lines.waitFor(line => /^\d{3} /.test(line), {label: 'shared throttle AUTH reply', timeout: 8000});
    check(
      'submission shares the limiter: correct password is refused with 454 while IMAP-locked',
      /^454 /.test(sharedReply) && /Too many failed authentication attempts/i.test(sharedReply),
      sharedReply,
    );

    // Per-username submission throttle for a fresh username.
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      throttleSmtp.lines.send(`AUTH PLAIN ${plainToken('smtp-victim@localhost', 'wrong-password')}\r\n`);
      await throttleSmtp.lines.waitFor(line => /^\d{3} /.test(line), {label: `smtp failure ${attempt}`, timeout: 8000});
    }
    throttleSmtp.lines.send(`AUTH PLAIN ${plainToken('smtp-victim@localhost', 'wrong-password')}\r\n`);
    const smtpLocked = await throttleSmtp.lines.waitFor(line => /^\d{3} /.test(line), {label: 'smtp locked AUTH reply', timeout: 8000});
    check(
      'submission 11th failed AUTH for one username returns 454 Too many failed authentication attempts',
      /^454 /.test(smtpLocked) && /Too many failed authentication attempts/i.test(smtpLocked),
      smtpLocked,
    );
    throttleSmtp.lines.send('QUIT\r\n');
    await throttleSmtp.lines.waitFor(line => /^221 /.test(line), {label: 'QUIT reply'}).catch(() => {});
    throttleSmtp.destroy();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // best effort
      }
    }
    await stopServer(server);
  }
}

// ---------------------------------------------------------------------------
// B: submission TLS mode matrix (`starttls`, `implicit`)
// ---------------------------------------------------------------------------

async function runSubmissionModePhase(mode) {
  console.log(`\n== B. Submission TLS mode: ${mode} ==`);
  const dir = path.join(DATA_DIR, `submission-${mode}`);
  mkdirSync(dir, {recursive: true});
  const {key, cert} = makeCert(dir);
  const dbPath = path.join(dir, 'mail.db');
  const ports = {
    http: await freePort(),
    smtp: await freePort(),
    imap: await freePort(),
    submission: await freePort(),
    submissionTls: await freePort(),
  };
  const env = baseEnv(ports, dbPath);
  Object.assign(env, {
    SUBMISSION_TLS_MODE: mode,
    SUBMISSION_TLS_KEY: key,
    SUBMISSION_TLS_CERT: cert,
    SUBMISSION_TLS_PORT: String(ports.submissionTls),
  });
  const log = {text: ''};
  const server = startServer({env, appDir: APP_DIR, logRef: log});
  const base = `http://127.0.0.1:${ports.http}`;
  try {
    await waitForHttp(`${base}/api/health`);
    await setupOwner(base);

    if (mode === 'starttls') {
      await waitForTcp(ports.submission);
      check('starttls mode: STARTTLS listener is up', /listening on .*\(STARTTLS available/.test(log.text), log.text.slice(-600));
      check('starttls mode: implicit TLS listener is NOT started', (await canConnect(ports.submissionTls)) === false);
      const transport = nodemailer.createTransport({
        host: '127.0.0.1',
        port: ports.submission,
        secure: false,
        requireTLS: true,
        tls: {rejectUnauthorized: false},
        auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
      });
      let ok = false;
      let detail = '';
      try {
        const info = await transport.sendMail({
          from: OWNER_EMAIL,
          to: 'ana@example.com',
          subject: `mode starttls ${RUN}`,
          text: 'mode starttls',
        });
        ok = /Message accepted as/.test(info.response);
        detail = info.response;
      } catch (error) {
        detail = error.message;
      }
      check('starttls mode: authenticated submission over STARTTLS works', ok, detail);

      const plain = await openSmtp(ports.submission);
      await smtpEhlo(plain, 'mode-starttls-check');
      plain.lines.send(`AUTH PLAIN ${plainToken(OWNER_EMAIL, OWNER_PASSWORD)}\r\n`);
      const reply = await plain.lines.waitFor(line => /^\d{3} /.test(line), {label: 'mode starttls clear AUTH reply'});
      check('starttls mode: clear-text AUTH refused with 538', /^538 /.test(reply), reply);
      plain.destroy();
    } else {
      // implicit-only: the plaintext port must not exist; only the implicit port listens.
      await waitForTcp(ports.submissionTls);
      check('implicit mode: logs that the plaintext listener is disabled', /no plaintext listener on/.test(log.text), log.text.slice(-600));
      check('implicit mode: plaintext submission port is NOT listening', (await canConnect(ports.submission)) === false);
      check('implicit mode: implicit TLS listener is up', /listening on .*\(implicit TLS;/.test(log.text), log.text.slice(-600));
      const transport = nodemailer.createTransport({
        host: '127.0.0.1',
        port: ports.submissionTls,
        secure: true,
        tls: {rejectUnauthorized: false},
        auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
      });
      let ok = false;
      let detail = '';
      try {
        const info = await transport.sendMail({
          from: OWNER_EMAIL,
          to: 'ana@example.com',
          subject: `mode implicit ${RUN}`,
          text: 'mode implicit',
        });
        ok = /Message accepted as/.test(info.response);
        detail = info.response;
      } catch (error) {
        detail = error.message;
      }
      check('implicit mode: authenticated submission over implicit TLS works', ok, detail);
    }
  } finally {
    await stopServer(server);
  }
}

// ---------------------------------------------------------------------------
// D: plain no-cert limits server (small env overrides so every limit is testable)
// ---------------------------------------------------------------------------

async function runLimitsPhase() {
  console.log('\n== D. IMAP / inbound SMTP limits (no cert, small env overrides) ==');
  const dir = path.join(DATA_DIR, 'limits');
  mkdirSync(dir, {recursive: true});
  const dbPath = path.join(dir, 'mail.db');
  const ports = {
    http: await freePort(),
    smtp: await freePort(),
    imap: await freePort(),
    submission: await freePort(),
  };
  const env = baseEnv(ports, dbPath);
  Object.assign(env, {
    AUTH_DISABLED: '1',
    IMAP_MAX_CONNECTIONS_PER_IP: '3',
    IMAP_PREAUTH_TIMEOUT_MS: '1500',
    IMAP_MAX_LITERAL_BYTES: '16384',
    SMTP_IN_MAX_CONNECTIONS_PER_IP: '3',
    SMTP_IN_RATE_LIMIT_MAX: '5',
    SMTP_IN_RATE_LIMIT_WINDOW_MS: '60000',
    SUBMISSION_MAX_CONNECTIONS_PER_IP: '2',
  });
  const log = {text: ''};
  const server = startServer({env, appDir: APP_DIR, logRef: log});
  const base = `http://127.0.0.1:${ports.http}`;
  const sockets = [];
  try {
    await waitForHttp(`${base}/api/health`);
    await waitForTcp(ports.imap);
    await waitForTcp(ports.smtp);
    await waitForTcp(ports.submission);
    check(
      'limits server logs effective IMAP limits',
      /\[imap\] limits: .*3 per IP, 1500ms pre-auth timeout, .*literal 8192B pre-auth \/ 16384B authenticated/.test(log.text),
      log.text.slice(-800),
    );

    // ---- pre-auth timeout ---------------------------------------------------
    console.log('\n[IMAP pre-auth timeout]');
    const idle = await openImap(ports.imap);
    const timeoutLine = await idle.lines.waitFor(line => /BYE/i.test(line), {label: 'pre-auth timeout BYE', timeout: 6000});
    check(
      'idle unauthenticated IMAP socket gets BYE [UNAVAILABLE] Pre-authentication timeout',
      /BYE \[UNAVAILABLE\] Pre-authentication timeout/i.test(timeoutLine),
      timeoutLine,
    );
    await idle.lines.waitForClose();
    idle.destroy();

    // ---- framing caps -------------------------------------------------------
    console.log('\n[IMAP framing caps]');
    const preLiteral = await openImap(ports.imap);
    preLiteral.lines.send('p1 LOGIN {9000+}\r\n');
    const preLiteralReply = await preLiteral.lines.waitFor(line => /BAD/i.test(line), {label: 'pre-auth literal BAD'});
    check('pre-auth literal above 8 KiB is refused with BAD + close', /^p1 BAD Literal too large/i.test(preLiteralReply), preLiteralReply);
    await preLiteral.lines.waitForClose();
    preLiteral.destroy();

    const longLine = await openImap(ports.imap);
    longLine.lines.send(`${'x'.repeat(130 * 1024)}\r\n`);
    const longLineReply = await longLine.lines.waitFor(line => /BAD/i.test(line), {label: 'long line BAD', timeout: 8000});
    check(
      'command line above 128 KiB is refused with * BAD Command line too long + close',
      /^\* BAD Command line too long/i.test(longLineReply),
      longLineReply,
    );
    await longLine.lines.waitForClose();
    longLine.destroy();
    await sleep(150);

    // ---- per-IP connection cap ---------------------------------------------
    console.log('\n[IMAP per-IP connection cap]');
    const held = [];
    for (let n = 1; n <= 3; n += 1) {
      const conn = await openImap(ports.imap);
      const login = await imapLogin(conn, `c${n}`, OWNER_EMAIL, 'dev');
      if (!/^c\d+ OK/i.test(login)) throw new Error(`dev login ${n} failed: ${login}`);
      held.push(conn);
      sockets.push(conn.socket);
    }
    const excessSocket = await connectPlain(ports.imap);
    sockets.push(excessSocket);
    const excessLines = new LineSocket(excessSocket);
    const excessLine = await excessLines
      .waitFor(line => /BYE/i.test(line), {label: 'connection-limit BYE'})
      .catch(error => error.message);
    check(
      '4th concurrent IMAP connection from one IP is rejected with * BYE [UNAVAILABLE] Too many connections',
      /BYE \[UNAVAILABLE\] Too many connections/i.test(excessLine),
      excessLine,
    );
    await excessLines.waitForClose().catch(() => {});
    excessLines.destroy();
    // Releasing one slot lets a new connection in.
    held[0].lines.send('c9 LOGOUT\r\n');
    await held[0].lines.waitFor(line => line.startsWith('c9 '), {label: 'held logout'});
    held[0].destroy();
    await sleep(250);
    const afterRelease = await openImap(ports.imap);
    check('releasing an IMAP connection frees the per-IP slot', afterRelease.greeting.startsWith('* OK '), afterRelease.greeting);
    sockets.push(afterRelease.socket);
    afterRelease.destroy();
    held[1].destroy();
    held[2].destroy();
    await sleep(250);

    // ---- configurable post-auth literal cap --------------------------------
    console.log('\n[IMAP configurable post-auth literal cap]');
    const appendConn = await openImap(ports.imap);
    const devLogin = await imapLogin(appendConn, 'ap', OWNER_EMAIL, 'dev');
    check('dev LOGIN works with AUTH_DISABLED=1 on a no-TLS server', /^ap OK/i.test(devLogin), devLogin);
    // The 1.5 s pre-auth deadline must be cleared on successful auth: an
    // authenticated connection (e.g. Apple Mail sitting in IDLE) stays open.
    await sleep(1800);
    appendConn.lines.send('ap0 NOOP\r\n');
    const noopReply = await appendConn.lines.waitFor(line => line.startsWith('ap0 '), {
      label: 'NOOP after the pre-auth deadline',
    });
    check('authenticated IMAP connection outlives the pre-auth timeout', /^ap0 OK/i.test(noopReply), noopReply);
    const okBody = `From: ${OWNER_EMAIL}\r\nTo: friend@example.com\r\nSubject: sec-app-cap\r\n\r\n${'y'.repeat(11_500)}\r\n`;
    const okLiteralLength = Buffer.byteLength(okBody);
    appendConn.lines.send(`ap1 APPEND INBOX (\\Seen) {${okLiteralLength}+}\r\n`);
    appendConn.lines.send(okBody);
    appendConn.lines.send('\r\n');
    const appendReply = await appendConn.lines.waitFor(line => line.startsWith('ap1 '), {label: 'APPEND reply', timeout: 8000});
    check(
      'APPEND literal larger than the 8 KiB pre-auth cap but below the configured 16 KiB post-auth cap succeeds',
      /^ap1 OK/i.test(appendReply),
      appendReply,
    );
    appendConn.lines.send('ap2 APPEND INBOX {20000+}\r\n');
    const overCap = await appendConn.lines.waitFor(line => line.startsWith('ap2 ') || /BAD/i.test(line), {label: 'over-cap APPEND reply', timeout: 6000});
    check('APPEND above the configured 16 KiB post-auth cap is refused with BAD + close', /^ap2 BAD Literal too large/i.test(overCap), overCap);
    await appendConn.lines.waitForClose();
    appendConn.destroy();
    await sleep(150);

    // ---- inbound SMTP per-IP connection cap ---------------------------------
    console.log('\n[Inbound SMTP per-IP connection cap]');
    const smtpHeld = [];
    for (let n = 1; n <= 3; n += 1) {
      const conn = await openSmtp(ports.smtp);
      smtpHeld.push(conn);
      sockets.push(conn.socket);
    }
    const smtpExcessSocket = await connectPlain(ports.smtp);
    const smtpExcessLines = new LineSocket(smtpExcessSocket);
    sockets.push(smtpExcessSocket);
    const smtpExcessReply = await smtpExcessLines.waitFor(line => /^(220|421) /.test(line), {
      label: '4th SMTP connection reply',
      timeout: 10000,
    });
    check(
      '4th concurrent inbound SMTP connection from one IP is rejected with 421 Too many connections',
      /^421 /.test(smtpExcessReply) && /Too many connections/i.test(smtpExcessReply),
      smtpExcessReply,
    );
    await smtpExcessLines.waitForClose().catch(() => {});
    smtpExcessLines.destroy();
    // Release one held connection; a new one is accepted.
    smtpHeld[0].lines.send('QUIT\r\n');
    await smtpHeld[0].lines.waitFor(line => /^221 /.test(line), {label: 'held QUIT reply'}).catch(() => {});
    smtpHeld[0].destroy();
    await sleep(300);
    const smtpAfterRelease = await openSmtp(ports.smtp);
    check('releasing an inbound SMTP connection frees the per-IP slot', /^220 /.test(smtpAfterRelease.greeting), smtpAfterRelease.greeting);
    smtpAfterRelease.destroy();
    for (const conn of smtpHeld.slice(1)) conn.destroy();
    await sleep(200);

    // ---- submission per-IP connection cap (no-cert plain listener here) -----
    console.log('\n[Submission per-IP connection cap]');
    const subHeld = [];
    for (let n = 1; n <= 2; n += 1) {
      const conn = await openSmtp(ports.submission);
      subHeld.push(conn);
      sockets.push(conn.socket);
    }
    const subExcessSocket = await connectPlain(ports.submission);
    const subExcessLines = new LineSocket(subExcessSocket);
    sockets.push(subExcessSocket);
    const subExcessReply = await subExcessLines.waitFor(line => /^(220|421) /.test(line), {
      label: '3rd submission connection reply',
      timeout: 10000,
    });
    check(
      '3rd concurrent submission connection from one IP is rejected with 421 Too many connections',
      /^421 /.test(subExcessReply) && /Too many connections/i.test(subExcessReply),
      subExcessReply,
    );
    await subExcessLines.waitForClose().catch(() => {});
    subExcessLines.destroy();
    for (const conn of subHeld) conn.destroy();
    await sleep(200);

    // ---- inbound SMTP per-IP message rate limit -----------------------------
    console.log('\n[Inbound SMTP per-IP message rate limit]');
    const transport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: ports.smtp,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
    });
    let accepted = 0;
    for (let n = 1; n <= 5; n += 1) {
      try {
        const info = await transport.sendMail({
          from: 'sender@example.org',
          to: OWNER_EMAIL,
          subject: `sec-ratelimit-${n}-${RUN}`,
          text: `rate limited body ${n}`,
        });
        if (/Message stored/.test(info.response)) accepted += 1;
      } catch (error) {
        console.log(`  unexpected send failure #${n}: ${error.message}`);
      }
    }
    check('first 5 inbound messages from one IP are accepted (limit 5/60s)', accepted === 5, `accepted=${accepted}`);
    let sixth = {code: null, response: '', message: ''};
    try {
      await transport.sendMail({
        from: 'sender@example.org',
        to: OWNER_EMAIL,
        subject: `sec-ratelimit-6-${RUN}`,
        text: 'should be temp-failed',
      });
    } catch (error) {
      sixth = {code: error.responseCode ?? null, response: error.response ?? '', message: error.message};
    }
    check(
      '6th inbound message from the same IP gets a 451 temp-fail Too many messages',
      sixth.code === 451 && /Too many messages/i.test(sixth.response || sixth.message),
      JSON.stringify(sixth),
    );
  } finally {
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // best effort
      }
    }
    await stopServer(server);
  }
}

// ---------------------------------------------------------------------------
// F: unit checks with a synthetic clock (no waits)
// ---------------------------------------------------------------------------

async function runUnitChecks() {
  console.log('\n== F. Unit checks: auth limiter, connection limiter, parser, reserved tags ==');
  const unitDir = path.join(DATA_DIR, 'unit-child');
  mkdirSync(unitDir, {recursive: true});
  const unitScript = path.join(unitDir, 'run.mjs');
  writeFileSync(
    unitScript,
    `import path from 'node:path';\n` +
      `import {pathToFileURL} from 'node:url';\n` +
      `const load = rel => import(pathToFileURL(path.join(process.cwd(), rel)).href);\n` +
      `const auth = await load('src/server/mail/auth-rate-limit.ts');\n` +
      `const conn = await load('src/server/mail/connection-limit.ts');\n` +
      `const parser = await load('src/server/mail/imap/parser.ts');\n` +
      `const routing = await load('src/server/mail/routing.ts');\n` +
      `const t0 = 1_000_000_000_000;\n` +
      `// --- auth limiter: 10 failures per IP+username, case/spacing normalised ---\n` +
      `auth.resetAuthRateLimits();\n` +
      `const allowedBeforeLimit = [];\n` +
      `for (let i = 0; i < 9; i += 1) {\n` +
      `  allowedBeforeLimit.push(auth.checkAuthThrottle({ip: '10.0.0.1', username: i % 2 ? ' Alice@Example.com ' : 'alice@example.com'}, t0 + i).allowed);\n` +
      `  auth.recordAuthFailure({ip: '10.0.0.1', username: i % 2 ? ' Alice@Example.com ' : 'alice@example.com'}, t0 + i);\n` +
      `}\n` +
      `const stillAllowedAfter9 = auth.checkAuthThrottle({ip: '10.0.0.1', username: 'alice@example.com'}, t0 + 20).allowed;\n` +
      `auth.recordAuthFailure({ip: '10.0.0.1', username: 'alice@example.com'}, t0 + 20);\n` +
      `const userLock = auth.checkAuthThrottle({ip: '10.0.0.1', username: 'ALICE@example.com'}, t0 + 30);\n` +
      `const sameIpOtherUser = auth.checkAuthThrottle({ip: '10.0.0.1', username: 'bob@example.com'}, t0 + 30).allowed;\n` +
      `const otherIpSameUser = auth.checkAuthThrottle({ip: '10.0.0.2', username: 'alice@example.com'}, t0 + 30).allowed;\n` +
      `const afterFirstLockout = auth.checkAuthThrottle({ip: '10.0.0.1', username: 'alice@example.com'}, t0 + 20 + auth.AUTH_LOCKOUT_BASE_MS + 1).allowed;\n` +
      `for (let i = 0; i < 10; i += 1) {\n` +
      `  auth.recordAuthFailure({ip: '10.0.0.1', username: 'alice@example.com'}, t0 + 20 + auth.AUTH_LOCKOUT_BASE_MS + 1 + i);\n` +
      `}\n` +
      `const secondLock = auth.checkAuthThrottle({ip: '10.0.0.1', username: 'alice@example.com'}, t0 + 20 + auth.AUTH_LOCKOUT_BASE_MS + 20);\n` +
      `// --- reset on success ---\n` +
      `auth.resetAuthRateLimits();\n` +
      `for (let i = 0; i < 9; i += 1) auth.recordAuthFailure({ip: '10.0.0.3', username: 'carol@example.com'}, t0 + i);\n` +
      `auth.recordAuthSuccess({ip: '10.0.0.3', username: 'carol@example.com'});\n` +
      `for (let i = 0; i < 9; i += 1) auth.recordAuthFailure({ip: '10.0.0.3', username: 'carol@example.com'}, t0 + 100 + i);\n` +
      `const allowedAfterReset = auth.checkAuthThrottle({ip: '10.0.0.3', username: 'carol@example.com'}, t0 + 200).allowed;\n` +
      `auth.recordAuthFailure({ip: '10.0.0.3', username: 'carol@example.com'}, t0 + 201);\n` +
      `const lockedAt10AfterReset = auth.checkAuthThrottle({ip: '10.0.0.3', username: 'carol@example.com'}, t0 + 202);\n` +
      `// --- IP-only sprinkling lockout (50 failures across distinct usernames) ---\n` +
      `auth.resetAuthRateLimits();\n` +
      `for (let i = 0; i < auth.AUTH_MAX_FAILURES_PER_IP; i += 1) {\n` +
      `  auth.recordAuthFailure({ip: '10.0.0.4', username: 'user' + i + '@example.com'}, t0 + i);\n` +
      `}\n` +
      `const ipLock = auth.checkAuthThrottle({ip: '10.0.0.4', username: 'fresh@example.com'}, t0 + 100);\n` +
      `const otherIpFresh = auth.checkAuthThrottle({ip: '10.0.0.5', username: 'fresh@example.com'}, t0 + 100).allowed;\n` +
      `// --- connection limiter ---\n` +
      `const limiter = new conn.IpConnectionLimiter(2);\n` +
      `const connAcquire = [limiter.tryAcquire('::ffff:127.0.0.1'), limiter.tryAcquire('127.0.0.1'), limiter.tryAcquire('127.0.0.1'), limiter.tryAcquire('10.0.0.9')];\n` +
      `limiter.release('127.0.0.1');\n` +
      `const connAfterRelease = limiter.tryAcquire('127.0.0.1');\n` +
      `limiter.release('::ffff:127.0.0.1');\n` +
      `limiter.release('10.0.0.9');\n` +
      `limiter.release('9.9.9.9');\n` +
      `limiter.release('127.0.0.1');\n` +
      `const connActiveAfterAll = limiter.active;\n` +
      `// --- parser caps ---\n` +
      `const overCap = new parser.ImapCommandReader({maxLiteral: 4});\n` +
      `const overCapOut = overCap.feed(Buffer.from('a1 APPEND INBOX {5}\\r\\n'));\n` +
      `const longLine = new parser.ImapCommandReader({maxLineLength: 8});\n` +
      `const longLineOut = longLine.feed(Buffer.from('123456789\\r\\n'));\n` +
      `const splitLine = new parser.ImapCommandReader({maxLineLength: 5});\n` +
      `const splitFirst = splitLine.feed(Buffer.from('12345\\r'));\n` +
      `const splitSecond = splitLine.feed(Buffer.from('\\n'));\n` +
      `const splitCrlfAccepted = splitFirst.commands.length === 0 && splitSecond.commands.length === 1 && splitSecond.commands[0].tokens[0] && splitSecond.commands[0].tokens[0].text === '12345';\n` +
      `const deepList = new parser.ImapCommandReader({});\n` +
      `const deepOut = deepList.feed(Buffer.from('a1 LOGIN ' + '('.repeat(200) + ')'.repeat(200) + '\\r\\n'));\n` +
      `const shallowList = new parser.ImapCommandReader({});\n` +
      `const shallowOut = shallowList.feed(Buffer.from('a1 LOGIN (one two)\\r\\n'));\n` +
      `const shallowListOk = shallowOut.commands.length === 1 && shallowOut.commands[0].tokens[2] && shallowOut.commands[0].tokens[2].list && shallowOut.commands[0].tokens[2].list.length === 2;\n` +
      `const configurable = new parser.ImapCommandReader({maxLiteral: 4});\n` +
      `configurable.setMaxLiteral(8);\n` +
      `const literalOut = configurable.feed(Buffer.from('a2 LOGIN {5+}\\r\\nHELLO\\r\\n'));\n` +
      `const acceptedLiteral = literalOut.commands.length === 1 && literalOut.commands[0].tokens[2] && literalOut.commands[0].tokens[2].literal && literalOut.commands[0].tokens[2].literal.toString('utf8') === 'HELLO';\n` +
      `// --- reserved form tags in plus addressing ---\n` +
      `const reserved = {\n` +
      `  forms: routing.parsePlusAddress('you+forms@localhost'),\n` +
      `  contact: routing.parsePlusAddress('you+form-contact@localhost'),\n` +
      `  upper: routing.parsePlusAddress('you+FORM-Contact@localhost'),\n` +
      `  plainForm: routing.parsePlusAddress('you+form@localhost'),\n` +
      `  news: routing.parsePlusAddress('you+news@localhost'),\n` +
      `  isReservedForms: routing.isReservedFormTag('forms'),\n` +
      `  isReservedPrefix: routing.isReservedFormTag('form-contact'),\n` +
      `  normalizeForms: routing.normalizeTag('forms'),\n` +
      `  normalizeForm: routing.normalizeTag('form-contact'),\n` +
      `};\n` +
      `console.log('RESULT:' + JSON.stringify({allowedBeforeLimit, stillAllowedAfter9, userLock, sameIpOtherUser, otherIpSameUser, afterFirstLockout, secondLock, allowedAfterReset, lockedAt10AfterReset, ipLock, otherIpFresh, connAcquire, connAfterRelease, connActiveAfterAll, overCap: overCapOut.commands.map(c => c.tokens.map(t => t.text)), longLine: longLineOut.commands.map(c => c.tokens.map(t => t.text)), splitCrlfAccepted, deepList: deepOut.commands.map(c => c.tokens.map(t => t.text)), shallowListOk, acceptedLiteral, reserved}));\n`,
  );
  const unitChild = spawn(process.execPath, ['--import', 'tsx', unitScript], {
    cwd: APP_DIR,
    env: {...process.env, MAIL_DB_PATH: path.join(unitDir, 'unit.db'), SESSION_SECRET: randomBytes(16).toString('hex')},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let unitOut = '';
  let unitErr = '';
  unitChild.stdout.on('data', chunk => {
    unitOut += chunk.toString();
  });
  unitChild.stderr.on('data', chunk => {
    unitErr += chunk.toString();
  });
  const unitExit = await new Promise(resolve => unitChild.once('exit', code => resolve(code)));
  const unitLine = unitOut
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('RESULT:'))
    .pop();
  if (unitExit !== 0 || !unitLine) {
    check('unit child runs', false, `exit=${unitExit} stderr=${unitErr.slice(-1200)}`);
    return;
  }
  const unit = JSON.parse(unitLine.slice('RESULT:'.length));

  check('auth limiter: first 9 failures stay allowed', unit.allowedBeforeLimit.every(Boolean) && unit.stillAllowedAfter9 === true);
  check(
    'auth limiter: 10th failure locks IP+username (case/spacing normalised) with a positive retry-after',
    unit.userLock.allowed === false &&
      unit.userLock.kind === 'user' &&
      unit.userLock.retryAfterMs > 0 &&
      unit.userLock.retryAfterMs <= 5 * 60_000,
    JSON.stringify(unit.userLock),
  );
  check('auth limiter: other usernames on the same IP and the same user on another IP stay allowed', unit.sameIpOtherUser === true && unit.otherIpSameUser === true);
  check('auth limiter: lockout expires after the base window', unit.afterFirstLockout === true);
  check(
    'auth limiter: subsequent lockout doubles (exponential, > base window)',
    unit.secondLock.allowed === false && unit.secondLock.retryAfterMs > 5 * 60_000,
    JSON.stringify(unit.secondLock),
  );
  check('auth limiter: successful auth resets the user and IP counters', unit.allowedAfterReset === true);
  check(
    'auth limiter: counters build up again from zero after reset (10th failure locks)',
    unit.lockedAt10AfterReset.allowed === false && unit.lockedAt10AfterReset.kind === 'user',
    JSON.stringify(unit.lockedAt10AfterReset),
  );
  check(
    'auth limiter: 50 failures across usernames lock the IP-only key',
    unit.ipLock.allowed === false && unit.ipLock.kind === 'ip' && unit.otherIpFresh === true,
    JSON.stringify({ipLock: unit.ipLock, otherIpFresh: unit.otherIpFresh}),
  );
  check(
    'connection limiter: per-IP cap, IPv4-mapped IPv6 collapse, release semantics',
    JSON.stringify(unit.connAcquire) === JSON.stringify([true, true, false, true]) &&
      unit.connAfterRelease === true &&
      unit.connActiveAfterAll === 0,
    JSON.stringify({acquire: unit.connAcquire, afterRelease: unit.connAfterRelease, active: unit.connActiveAfterAll}),
  );
  check(
    'parser: literal cap and line cap produce BAD_LITERAL (tag kept) / BAD_LINE',
    JSON.stringify(unit.overCap) === JSON.stringify([['BAD_LITERAL', 'a1']]) &&
      JSON.stringify(unit.longLine) === JSON.stringify([['BAD_LINE']]),
    JSON.stringify({overCap: unit.overCap, longLine: unit.longLine}),
  );
  check('parser: a line exactly at the limit split before LF is accepted (no false BAD_LINE)', unit.splitCrlfAccepted === true);
  check(
    'parser: deeply nested lists become BAD_PARSE instead of overflowing the stack (normal lists still parse)',
    JSON.stringify(unit.deepList) === JSON.stringify([['BAD_PARSE']]) && unit.shallowListOk === true,
    JSON.stringify({deepList: unit.deepList, shallowListOk: unit.shallowListOk}),
  );
  check('parser: setMaxLiteral raises the cap for later commands', unit.acceptedLiteral === true);
  check(
    'routing: forms and form-* are ignored as plus tags; y+form@ keeps tag "form"; normal tags unaffected',
    unit.reserved.forms?.tag === null &&
      unit.reserved.forms?.base === 'you@localhost' &&
      unit.reserved.contact?.tag === null &&
      unit.reserved.contact?.base === 'you@localhost' &&
      unit.reserved.upper?.tag === null &&
      unit.reserved.plainForm?.tag === 'form' &&
      unit.reserved.news?.tag === 'news',
    JSON.stringify(unit.reserved),
  );
  check(
    'routing: normalizeTag still allows reserved form categories for trusted header/IMAP use',
    unit.reserved.isReservedForms === true &&
      unit.reserved.isReservedPrefix === true &&
      unit.reserved.normalizeForms === 'forms' &&
      unit.reserved.normalizeForm === 'form-contact',
    JSON.stringify(unit.reserved),
  );
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  console.log(`DinoMail mail security smoke (run ${RUN})`);
  try {
    await runMainTlsPhase();
    await runSubmissionModePhase('starttls');
    await runSubmissionModePhase('implicit');
    await runLimitsPhase();
    await runUnitChecks();
  } finally {
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }
  console.log('');
  if (failures.length === 0) {
    console.log(`PASS: all mail security checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`FAILED ${failures.length}:`);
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
