#!/usr/bin/env node
/**
 * End-to-end security smoke test for the API hardening wave.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real setup/login,
 * APP_URL=https://mail.example.test like production behind Caddy, SEND_PROVIDER
 * = local) and checks the HTTP surface a browser, the CLI and an attacker see:
 *
 *   headers        CSP + XFO/nosniff/Referrer/Permissions + HSTS (HTTPS only) on
 *                  `/api/health`, `/`, SPA deep links, 404s; CSP keeps the email
 *                  iframe usable (remote http/https images, inline styles,
 *                  frame-ancestors none, no unsafe-inline script)
 *   content-type   text/plain / urlencoded / missing Content-Type on
 *                  /api/setup, /api/auth/login, accept-invite, reset-password
 *                  -> 415 (login CSRF); JSON login still works
 *   CSRF           cookie-authenticated mutations: bad/`null` Origin or
 *                  Sec-Fetch-Site: cross-site -> 403 cross_origin_request;
 *                  APP_URL / request-Host / X-Forwarded-* origin -> allowed;
 *                  missing Origin (curl/CLI) -> allowed; text/plain body -> 415;
 *                  no-body mutations (POST verify, DELETE) still work;
 *                  /api/forms/* and /api/book/* keep their own rules;
 *                  /api/admin/restore keeps NDJSON content type but still
 *                  rejects a cross-origin cookie request
 *   body limits    64 KB on auth/booking (+ boundary and chunked oversize) ->
 *                  413 payload_too_large; 1.5 MB legit send passes; 17 MB on the
 *                  default API -> 413; agent 8 MB route cap still applies to a
 *                  chunked body (rebuilt content-length)
 *   booking        horizon (GET + POST +200d -> 400 beyond_horizon), 5/10min
 *                  rate limit per IP+slug (6th -> 429 + Retry-After, other IP
 *                  unaffected), normal booking + 409 re-book (transaction)
 *   guards         GET /api/admin/mailboxes: owner 200, member/viewer 403;
 *                  POST /api/send/test: owner 200, member/viewer 403;
 *                  viewer cannot create app passwords or agent tokens with
 *                  send/calendar.write/delete (403), may mint read-only tokens;
 *                  member/owner keep working
 *   errors         500/502 bodies never echo provider/SQL internals: mail send
 *                  with an unconfigured Resend provider and an agent store
 *                  failure both answer a generic message + stable error code
 *                  (full error is logged server-side)
 *
 * Run from the app directory after `pnpm build` (the server serves dist/client):
 *
 *   node scripts/security-api-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `security-api-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'owner@example.test';
const OWNER_PASSWORD = 'owner-pass-1234';
const APP_ORIGIN = 'https://mail.example.test';

/** Keep in sync with server/security-middleware.ts. */
const EXPECTED_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');
const EXPECTED_HSTS = 'max-age=31536000; includeSubDomains';
const EXPECTED_PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';
const GENERIC_SEND_FAILURE =
  'The message could not be sent. Check the sending configuration and try again.';
const GENERIC_AGENT_500 = 'An internal error occurred while handling the request.';

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${String(detail).slice(0, 500)}`;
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

function sessionCookieFrom(response) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = /morrow_session=([^;]+)/.exec(value);
    if (match) return `${SESSION_COOKIE}=${match[1]}`;
  }
  return null;
}

/** sha256 token hash + `token.signature` seal, matching auth/session.ts. */
function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sealCookie(token) {
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  return `${token}.${signature}`;
}

/** Inserts a session row and returns the Cookie header pair the server accepts. */
function issueSession(db, accountId, label = 'security-smoke') {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', label);
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

function insertAccount(db, email, role) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO accounts (id, email, name, created_at, role, disabled, first_login)
     VALUES (?, ?, ?, ?, ?, 0, 0)`,
  ).run(id, email, role[0].toUpperCase() + role.slice(1), Date.now(), role);
  return {id, cookie: issueSession(db, id, `security-smoke-${role}`)};
}

function streamedBody(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** Local date key (UTC) for "today + n days"; mirrors the smoke's day iteration. */
function dayKey(offsetDays) {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(
    `disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`,
  );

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
    // Production-like public origin: HSTS is on and APP_URL is an allowed Origin
    // even though the disposable server itself listens on plain HTTP.
    APP_URL: APP_ORIGIN,
    SEND_PROVIDER: 'local',
    MAIL_FROM: OWNER_EMAIL,
    RESEND_API_KEY: '',
    SMTP_URL: '',
  });

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/node.ts'], {
    cwd: APP_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  const collect = chunk => {
    serverLog += chunk.toString();
    if (serverLog.length > 200000) serverLog = serverLog.slice(-100000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));

  let db = null;
  try {
    await waitForHttp(`${appUrl}/api/health`);

    /**
     * One HTTP request with full control over headers/body:
     *   body     -> JSON-encoded (content-type: application/json unless given)
     *   rawBody  -> sent verbatim
     *   stream   -> chunked streamed rawBody (no Content-Length)
     */
    async function api(pathname, options = {}) {
      const {
        method = 'GET',
        body,
        rawBody,
        stream = false,
        cookie,
        headers = {},
      } = options;
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      let payload;
      if (stream) {
        payload = streamedBody(rawBody ?? '');
      } else if (rawBody !== undefined) {
        payload = rawBody;
      } else if (body !== undefined) {
        payload = JSON.stringify(body);
        if (!Object.keys(requestHeaders).some(key => key.toLowerCase() === 'content-type')) {
          requestHeaders['content-type'] = 'application/json';
        }
      }
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: payload,
        ...(stream ? {duplex: 'half'} : {}),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, headers: response.headers, body: parsed, text};
    }

    const headersOf = response => ({
      csp: response.headers.get('content-security-policy'),
      hsts: response.headers.get('strict-transport-security'),
      xfo: response.headers.get('x-frame-options'),
      xcto: response.headers.get('x-content-type-options'),
      referrer: response.headers.get('referrer-policy'),
      permissions: response.headers.get('permissions-policy'),
      poweredBy: response.headers.get('x-powered-by'),
      acao: response.headers.get('access-control-allow-origin'),
    });

    function checkHeaders(label, response, {hsts = true} = {}) {
      const h = headersOf(response);
      check(
        `${label}: CSP is the expected policy`,
        h.csp === EXPECTED_CSP,
        h.csp,
      );
      check(
        `${label}: X-Frame-Options DENY, nosniff, Referrer-Policy, Permissions-Policy`,
        h.xfo === 'DENY' &&
          h.xcto === 'nosniff' &&
          h.referrer === 'strict-origin-when-cross-origin' &&
          h.permissions === EXPECTED_PERMISSIONS_POLICY,
        JSON.stringify(h),
      );
      if (hsts) {
        check(`${label}: HSTS emitted over HTTPS`, h.hsts === EXPECTED_HSTS, h.hsts);
      } else {
        check(`${label}: no HSTS on plain HTTP`, h.hsts === null, h.hsts);
      }
      check(
        `${label}: no X-Powered-By and no global CORS header`,
        h.poweredBy === null && h.acao === null,
        JSON.stringify({poweredBy: h.poweredBy, acao: h.acao}),
      );
    }

    // =========================================================================
    console.log('\n[1] Security headers (API, SPA, deep links, 404)');
    // =========================================================================
    const health = await api('/api/health');
    check('GET /api/health -> 200 ok', health.status === 200 && health.body?.ok === true, health.text);
    checkHeaders('/api/health', health);
    const csp = headersOf(health).csp ?? '';
    check(
      'CSP: no unsafe-inline/unsafe-eval scripts, no remote scripts, email images + inline CSS allowed',
      /script-src 'self'(;|$)/.test(csp) &&
        !/script-src[^;]*unsafe/.test(csp) &&
        /style-src 'self' 'unsafe-inline'/.test(csp) &&
        /img-src 'self' data: blob: https: http:/.test(csp) &&
        /frame-ancestors 'none'/.test(csp) &&
        /object-src 'none'/.test(csp),
      csp,
    );

    const root = await api('/');
    check('GET / -> 200 built SPA HTML', root.status === 200 && root.text.includes('<div id="root">'), root.status);
    checkHeaders('GET /', root);

    const deepLink = await api('/mail');
    check('GET /mail (SPA fallback) -> 200 HTML with CSP', deepLink.status === 200 && deepLink.text.includes('<div id="root">'), deepLink.status);
    checkHeaders('GET /mail', deepLink);

    const notFound = await api('/api/definitely-not-a-route');
    check('unknown /api route -> 404 JSON', notFound.status === 404 && notFound.body?.error === 'not_found', notFound.text);
    checkHeaders('404', notFound);

    const plainHealth = await api('/api/health', {headers: {'x-forwarded-proto': 'http'}});
    check(
      'X-Forwarded-Proto: http -> no HSTS (local/direct HTTP is not pinned)',
      headersOf(plainHealth).hsts === null,
      headersOf(plainHealth).hsts,
    );
    const proxiedHealth = await api('/api/health', {headers: {'x-forwarded-proto': 'https'}});
    check(
      'X-Forwarded-Proto: https -> HSTS present (Caddy path)',
      headersOf(proxiedHealth).hsts === EXPECTED_HSTS,
      headersOf(proxiedHealth).hsts,
    );

    // =========================================================================
    console.log('\n[2] Setup/login: Content-Type enforcement (login CSRF)');
    // =========================================================================
    const loginJson = JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD});

    const setupTextPlain = await api('/api/setup', {
      method: 'POST',
      headers: {'content-type': 'text/plain'},
      rawBody: loginJson,
    });
    check(
      'POST /api/setup text/plain -> 415 unsupported_media_type (no session)',
      setupTextPlain.status === 415 &&
        setupTextPlain.body?.error === 'unsupported_media_type' &&
        setupTextPlain.headers.get('set-cookie') === null,
      JSON.stringify({status: setupTextPlain.status, body: setupTextPlain.body}),
    );

    const setupOversize = await api('/api/setup', {
      method: 'POST',
      rawBody: JSON.stringify({email: OWNER_EMAIL, password: 'x'.repeat(70 * 1024)}),
      headers: {'content-type': 'application/json'},
    });
    check(
      'POST /api/setup > 64 KB Content-Length -> 413 payload_too_large',
      setupOversize.status === 413 &&
        setupOversize.body?.error === 'payload_too_large' &&
        setupOversize.body?.limit === 64 * 1024,
      JSON.stringify({status: setupOversize.status, body: setupOversize.body}),
    );

    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Owner'},
    });
    check(
      'POST /api/setup JSON -> 200 + session cookie',
      setup.status === 200 && setup.body?.role === 'owner' && sessionCookieFrom(setup) !== null,
      JSON.stringify({status: setup.status, body: setup.body}),
    );

    const loginForm = await api('/api/auth/login', {
      method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      rawBody: `email=${encodeURIComponent(OWNER_EMAIL)}&password=${encodeURIComponent(OWNER_PASSWORD)}`,
    });
    check(
      'POST /api/auth/login urlencoded form -> 415 (no cookie)',
      loginForm.status === 415 &&
        loginForm.body?.error === 'unsupported_media_type' &&
        loginForm.headers.get('set-cookie') === null,
      JSON.stringify({status: loginForm.status, body: loginForm.body}),
    );

    const loginTextPlain = await api('/api/auth/login', {
      method: 'POST',
      headers: {'content-type': 'text/plain'},
      rawBody: loginJson,
    });
    check(
      'POST /api/auth/login text/plain -> 415 (no cookie)',
      loginTextPlain.status === 415 &&
        loginTextPlain.body?.error === 'unsupported_media_type' &&
        loginTextPlain.headers.get('set-cookie') === null,
      JSON.stringify({status: loginTextPlain.status, body: loginTextPlain.body}),
    );

    const loginNoContentType = await api('/api/auth/login', {
      method: 'POST',
      rawBody: loginJson,
    });
    check(
      'POST /api/auth/login without Content-Type -> 415',
      loginNoContentType.status === 415,
      JSON.stringify({status: loginNoContentType.status, body: loginNoContentType.body}),
    );

    const loginWrong = await api('/api/auth/login', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-forwarded-for': '198.51.100.10'},
      rawBody: JSON.stringify({email: OWNER_EMAIL, password: 'wrong-password'}),
    });
    check(
      'JSON login with a wrong password -> 401 invalid_credentials (not blocked)',
      loginWrong.status === 401 && loginWrong.body?.error === 'invalid_credentials',
      JSON.stringify({status: loginWrong.status, body: loginWrong.body}),
    );

    const login = await api('/api/auth/login', {
      method: 'POST',
      headers: {'content-type': 'application/json; charset=utf-8'},
      rawBody: JSON.stringify({email: OWNER_EMAIL, password: OWNER_PASSWORD}),
    });
    const ownerCookie = sessionCookieFrom(login);
    check(
      'JSON login (application/json; charset=utf-8) -> 200 + owner cookie',
      login.status === 200 && login.body?.role === 'owner' && ownerCookie !== null,
      JSON.stringify({status: login.status, body: login.body}),
    );

    // 64 KB boundary: a 60 KB JSON login reaches the route (401 wrong password).
    const boundaryBody = JSON.stringify({email: OWNER_EMAIL, password: 'x'.repeat(60_000)});
    requireCondition(Buffer.byteLength(boundaryBody) < 64 * 1024, 'boundary body must be under 64 KB');
    const loginBoundary = await api('/api/auth/login', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-forwarded-for': '198.51.100.11'},
      rawBody: boundaryBody,
    });
    check(
      '60 KB JSON login is under the limit and reaches the route -> 401',
      loginBoundary.status === 401 && loginBoundary.body?.error === 'invalid_credentials',
      JSON.stringify({status: loginBoundary.status, body: loginBoundary.body}),
    );

    const loginOversize = await api('/api/auth/login', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-forwarded-for': '198.51.100.12'},
      rawBody: JSON.stringify({email: OWNER_EMAIL, password: 'x'.repeat(70 * 1024)}),
    });
    check(
      '70 KB login Content-Length -> 413 payload_too_large',
      loginOversize.status === 413 && loginOversize.body?.error === 'payload_too_large',
      JSON.stringify({status: loginOversize.status, body: loginOversize.body}),
    );

    const loginChunkedOversize = await api('/api/auth/login', {
      method: 'POST',
      stream: true,
      headers: {'content-type': 'application/json', 'x-forwarded-for': '198.51.100.13'},
      rawBody: JSON.stringify({email: OWNER_EMAIL, password: 'x'.repeat(70 * 1024)}),
    });
    check(
      '70 KB chunked login (no Content-Length) -> 413 payload_too_large',
      loginChunkedOversize.status === 413 && loginChunkedOversize.body?.error === 'payload_too_large',
      JSON.stringify({status: loginChunkedOversize.status, body: loginChunkedOversize.body}),
    );

    // =========================================================================
    console.log('\n[3] CSRF: Origin / Sec-Fetch-Site / Content-Type on cookie mutations');
    // =========================================================================
    const putPrefs = (headers = {}) =>
      api('/api/settings/mail', {
        method: 'PUT',
        cookie: ownerCookie,
        headers,
        body: {layout: 'split'},
      });

    const noOrigin = await putPrefs();
    check('cookie mutation with no Origin (curl/CLI) -> 200', noOrigin.status === 200, JSON.stringify(noOrigin.body));

    const appOrigin = await putPrefs({origin: APP_ORIGIN});
    check('cookie mutation with Origin = APP_URL -> 200', appOrigin.status === 200, JSON.stringify(appOrigin.body));

    const hostOrigin = await putPrefs({origin: appUrl});
    check('cookie mutation with Origin = request Host origin -> 200', hostOrigin.status === 200, JSON.stringify(hostOrigin.body));

    const forwardedOrigin = await putPrefs({
      origin: APP_ORIGIN,
      'x-forwarded-host': 'mail.example.test',
      'x-forwarded-proto': 'https',
    });
    check(
      'cookie mutation behind Caddy (X-Forwarded-Host/Proto) -> 200',
      forwardedOrigin.status === 200,
      JSON.stringify(forwardedOrigin.body),
    );

    const badOrigin = await putPrefs({origin: 'https://evil.example'});
    check(
      'cookie mutation with cross-origin Origin -> 403 cross_origin_request',
      badOrigin.status === 403 && badOrigin.body?.error === 'cross_origin_request',
      JSON.stringify({status: badOrigin.status, body: badOrigin.body}),
    );

    const nullOrigin = await putPrefs({origin: 'null'});
    check(
      'cookie mutation with Origin: null -> 403 cross_origin_request',
      nullOrigin.status === 403 && nullOrigin.body?.error === 'cross_origin_request',
      JSON.stringify({status: nullOrigin.status, body: nullOrigin.body}),
    );

    const crossSite = await putPrefs({origin: APP_ORIGIN, 'sec-fetch-site': 'cross-site'});
    check(
      'cookie mutation with Sec-Fetch-Site: cross-site -> 403 cross_origin_request',
      crossSite.status === 403 && crossSite.body?.error === 'cross_origin_request',
      JSON.stringify({status: crossSite.status, body: crossSite.body}),
    );

    const sameSite = await putPrefs({origin: APP_ORIGIN, 'sec-fetch-site': 'same-origin'});
    check('cookie mutation with Sec-Fetch-Site: same-origin -> 200', sameSite.status === 200, JSON.stringify(sameSite.body));

    const textPlainMutation = await api('/api/settings/mail', {
      method: 'PUT',
      cookie: ownerCookie,
      headers: {'content-type': 'text/plain'},
      rawBody: '{"layout":"split"}',
    });
    check(
      'cookie mutation with text/plain body -> 415 unsupported_media_type',
      textPlainMutation.status === 415 && textPlainMutation.body?.error === 'unsupported_media_type',
      JSON.stringify({status: textPlainMutation.status, body: textPlainMutation.body}),
    );

    const noTypeMutation = await api('/api/settings/mail', {
      method: 'PUT',
      cookie: ownerCookie,
      rawBody: '{"layout":"split"}',
    });
    check(
      'cookie mutation with a body but no Content-Type -> 415',
      noTypeMutation.status === 415 && noTypeMutation.body?.error === 'unsupported_media_type',
      JSON.stringify({status: noTypeMutation.status, body: noTypeMutation.body}),
    );

    const textPlainAdmin = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      headers: {'content-type': 'text/plain'},
      rawBody: '{"localPart":"x"}',
    });
    check(
      'cookie admin mutation with text/plain -> 415',
      textPlainAdmin.status === 415 && textPlainAdmin.body?.error === 'unsupported_media_type',
      JSON.stringify({status: textPlainAdmin.status, body: textPlainAdmin.body}),
    );

    const noBodyVerify = await api('/api/send/verify', {method: 'POST', cookie: ownerCookie});
    check(
      'cookie POST with no body and no Content-Type is not rejected by CSRF (send/verify)',
      noBodyVerify.status !== 415 && noBodyVerify.status !== 403,
      JSON.stringify({status: noBodyVerify.status, body: noBodyVerify.body}),
    );

    const noBodyDelete = await api('/api/app-passwords', {method: 'DELETE', cookie: ownerCookie});
    check(
      'cookie DELETE with no body -> 200 (not 415)',
      noBodyDelete.status === 200 && noBodyDelete.body?.ok === true,
      JSON.stringify({status: noBodyDelete.status, body: noBodyDelete.body}),
    );

    const formsExempt = await api('/api/forms/not-a-real-token', {
      method: 'POST',
      cookie: ownerCookie,
      headers: {origin: 'https://evil.example', 'content-type': 'text/plain'},
      rawBody: 'x=1',
    });
    check(
      '/api/forms/* keeps its own Origin/Content-Type rules (exempt from API CSRF): unknown token -> 404, not 403/415',
      formsExempt.status === 404 && formsExempt.body?.error === 'not_found',
      JSON.stringify({status: formsExempt.status, body: formsExempt.body}),
    );

    const bookExempt = await api('/api/book/adrian', {
      method: 'POST',
      cookie: ownerCookie,
      headers: {origin: 'https://evil.example', 'x-forwarded-for': '203.0.113.50'},
      body: {name: '', email: 'bad'},
    });
    check(
      '/api/book/* is exempt from API CSRF (own rate limit/horizon): invalid body -> 400, not 403/415',
      bookExempt.status === 400 && bookExempt.body?.error === 'invalid_name',
      JSON.stringify({status: bookExempt.status, body: bookExempt.body}),
    );

    const restoreNdjson = await api('/api/admin/restore?dryRun=1', {
      method: 'POST',
      cookie: ownerCookie,
      headers: {'content-type': 'application/x-ndjson'},
      rawBody: '',
    });
    check(
      'POST /api/admin/restore keeps NDJSON content type (not 415) and reaches the route',
      restoreNdjson.status !== 415 && restoreNdjson.body?.error !== 'unsupported_media_type',
      JSON.stringify({status: restoreNdjson.status, body: restoreNdjson.body}),
    );

    const restoreBadOrigin = await api('/api/admin/restore?dryRun=1', {
      method: 'POST',
      cookie: ownerCookie,
      headers: {'content-type': 'application/x-ndjson', origin: 'https://evil.example'},
      rawBody: '',
    });
    check(
      'POST /api/admin/restore is still Origin-checked for cookie requests -> 403',
      restoreBadOrigin.status === 403 && restoreBadOrigin.body?.error === 'cross_origin_request',
      JSON.stringify({status: restoreBadOrigin.status, body: restoreBadOrigin.body}),
    );

    // =========================================================================
    console.log('\n[4] Request body limits');
    // =========================================================================
    const bigLegit = await api('/api/mail/send', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'friend@example.com', subject: 'Big but legit', text: 'x'.repeat(1_500_000)},
    });
    check(
      '1.5 MB legitimate send (default API limit 16 MB) -> 200 local',
      bigLegit.status === 200 && bigLegit.body?.provider === 'local' && typeof bigLegit.body?.id === 'string',
      JSON.stringify({status: bigLegit.status, body: bigLegit.body}),
    );

    // The largest legitimate composer payload: 4.5 MB decoded in one attachment
    // -> ~6 MB of base64 inside JSON, well under the 16 MB default ceiling.
    const composeBody = JSON.stringify({
      to: 'friend@example.com',
      subject: 'Big attachment under the limit',
      text: 'see attached',
      attachments: [
        {
          filename: 'almost-5mb.bin',
          mimeType: 'application/octet-stream',
          contentBase64: Buffer.alloc(Math.floor(4.5 * 1024 * 1024)).toString('base64'),
        },
      ],
    });
    const bigAttachment = await api('/api/mail/send-with-attachments', {
      method: 'POST',
      cookie: ownerCookie,
      headers: {'content-type': 'application/json'},
      rawBody: composeBody,
    });
    check(
      '~4.5 MB attachment (~6 MB base64 JSON, composer maximum) passes the body limit -> 200 local',
      bigAttachment.status === 200 &&
        bigAttachment.body?.provider === 'local' &&
        typeof bigAttachment.body?.id === 'string',
      JSON.stringify({status: bigAttachment.status, body: bigAttachment.body}).slice(0, 300),
    );

    const tooBigDefault = await api('/api/mail/send', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'friend@example.com', subject: 'Too big', text: 'x'.repeat(17 * 1024 * 1024)},
    });
    check(
      '17 MB body on the default API -> 413 payload_too_large (limit 16 MB)',
      tooBigDefault.status === 413 &&
        tooBigDefault.body?.error === 'payload_too_large' &&
        tooBigDefault.body?.limit === 16 * 1024 * 1024,
      JSON.stringify({status: tooBigDefault.status, body: tooBigDefault.body}),
    );

    const bookOversize = await api('/api/book/adrian', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-forwarded-for': '203.0.113.51'},
      rawBody: JSON.stringify({name: 'x'.repeat(70 * 1024), email: 'a@b.co'}),
    });
    check(
      '70 KB booking body -> 413 (64 KB small limit on /api/book/*)',
      bookOversize.status === 413 && bookOversize.body?.error === 'payload_too_large',
      JSON.stringify({status: bookOversize.status, body: bookOversize.body}),
    );

    const bookChunkedOversize = await api('/api/book/adrian', {
      method: 'POST',
      stream: true,
      headers: {'content-type': 'application/json', 'x-forwarded-for': '203.0.113.52'},
      rawBody: JSON.stringify({name: 'x'.repeat(70 * 1024), email: 'a@b.co'}),
    });
    check(
      '70 KB chunked booking body (no Content-Length) -> 413',
      bookChunkedOversize.status === 413 && bookChunkedOversize.body?.error === 'payload_too_large',
      JSON.stringify({status: bookChunkedOversize.status, body: bookChunkedOversize.body}),
    );

    // =========================================================================
    console.log('\n[5] Booking: horizon, rate limit, transaction');
    // =========================================================================
    const bookMeta = await api('/api/book');
    check(
      'GET /api/book -> 200 with slug/timezone/availability',
      bookMeta.status === 200 && typeof bookMeta.body?.slug === 'string' && Array.isArray(bookMeta.body?.availability?.weekdays),
      JSON.stringify(bookMeta.body).slice(0, 300),
    );

    // Find a free slot on an open day in the next 10 days.
    let slotDay = null;
    for (let offset = 1; offset <= 10 && slotDay === null; offset += 1) {
      const key = dayKey(offset);
      const day = await api(`/api/book/adrian?date=${key}`);
      if (day.status !== 200 || !Array.isArray(day.body?.slots)) continue;
      const free = day.body.slots.find(slot => slot.available);
      if (free) slotDay = {date: key, timezone: day.body.timezone, slot: free.startsAt};
    }
    requireCondition(slotDay !== null, 'no free booking slot found in the next 10 days');

    const farDate = dayKey(200);
    const farGet = await api(`/api/book/adrian?date=${farDate}`);
    check(
      'GET /api/book far future (+200 days) -> 400 beyond_horizon',
      farGet.status === 400 && farGet.body?.error === 'beyond_horizon',
      JSON.stringify({status: farGet.status, body: farGet.body}),
    );

    const farPost = await api('/api/book/adrian', {
      method: 'POST',
      headers: {origin: APP_ORIGIN, 'x-forwarded-for': '203.0.113.60'},
      body: {
        name: 'Far Away',
        email: 'far@example.com',
        startsAt: new Date(Date.now() + 200 * 86_400_000).toISOString(),
      },
    });
    check(
      'POST /api/book far future (+200 days) -> 400 beyond_horizon',
      farPost.status === 400 && farPost.body?.error === 'beyond_horizon',
      JSON.stringify({status: farPost.status, body: farPost.body}),
    );

    // Rate limit: 5 attempts per IP+slug in 10 minutes; the 6th is 429.
    const rlIp = '203.0.113.70';
    let allowedAttempts = 0;
    let sixth = null;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await api('/api/book/adrian', {
        method: 'POST',
        headers: {'x-forwarded-for': rlIp},
        body: {name: '', email: 'bad'},
      });
      if (attempt <= 5) {
        if (response.status === 400 && response.body?.error === 'invalid_name') allowedAttempts += 1;
      } else {
        sixth = response;
      }
    }
    check(
      'booking rate limit: first 5 attempts from one IP+slug reach validation (400)',
      allowedAttempts === 5,
      `allowed=${allowedAttempts}`,
    );
    const retryAfter = Number(sixth?.headers.get('retry-after'));
    check(
      'booking rate limit: 6th attempt -> 429 rate_limited + Retry-After',
      sixth?.status === 429 &&
        sixth.body?.error === 'rate_limited' &&
        Number.isFinite(retryAfter) &&
        retryAfter >= 1 &&
        retryAfter <= 600 &&
        sixth.body?.retryAfterSeconds === retryAfter,
      JSON.stringify({status: sixth?.status, body: sixth?.body, retryAfter: sixth?.headers.get('retry-after')}),
    );

    const otherIp = await api('/api/book/adrian', {
      method: 'POST',
      headers: {'x-forwarded-for': '203.0.113.71'},
      body: {name: '', email: 'bad'},
    });
    check(
      'booking rate limit is per IP+slug: another IP is not limited',
      otherIp.status === 400 && otherIp.body?.error === 'invalid_name',
      JSON.stringify({status: otherIp.status, body: otherIp.body}),
    );

    const booking = await api('/api/book/adrian', {
      method: 'POST',
      headers: {origin: APP_ORIGIN, 'x-forwarded-for': '203.0.113.72'},
      body: {
        name: 'Ana Pop',
        email: 'ana@example.com',
        startsAt: slotDay.slot,
        timezone: slotDay.timezone,
      },
    });
    check(
      'normal booking -> 201 ok + event/confirmation/ics',
      booking.status === 201 &&
        booking.body?.ok === true &&
        typeof booking.body?.event?.id === 'string' &&
        typeof booking.body?.ics === 'string',
      JSON.stringify({status: booking.status, body: booking.body}).slice(0, 400),
    );

    const rebook = await api('/api/book/adrian', {
      method: 'POST',
      headers: {'x-forwarded-for': '203.0.113.73'},
      body: {
        name: 'Ana Pop',
        email: 'ana@example.com',
        startsAt: slotDay.slot,
        timezone: slotDay.timezone,
      },
    });
    check(
      're-booking the same slot -> 409 slot_taken (conflict check + insert)',
      rebook.status === 409 && rebook.body?.error === 'slot_taken',
      JSON.stringify({status: rebook.status, body: rebook.body}),
    );

    const afterBooking = await api(`/api/book/adrian?date=${slotDay.date}`);
    const bookedSlot = afterBooking.body?.slots?.find(slot => slot.startsAt === slotDay.slot);
    check(
      'booked slot is now unavailable in the day listing',
      afterBooking.status === 200 && bookedSlot?.available === false,
      JSON.stringify(bookedSlot),
    );

    // =========================================================================
    console.log('\n[6] Role guards and viewer restrictions');
    // =========================================================================
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');
    const member = insertAccount(db, 'member@example.test', 'member');
    const viewer = insertAccount(db, 'viewer@example.test', 'viewer');

    const ownerMailboxes = await api('/api/admin/mailboxes', {cookie: ownerCookie});
    check(
      'GET /api/admin/mailboxes: owner -> 200 with items',
      ownerMailboxes.status === 200 && Array.isArray(ownerMailboxes.body?.items) && ownerMailboxes.body.items.length >= 1,
      JSON.stringify({status: ownerMailboxes.status, body: ownerMailboxes.body}).slice(0, 300),
    );
    const memberMailboxes = await api('/api/admin/mailboxes', {cookie: member.cookie});
    check(
      'GET /api/admin/mailboxes: member -> 403 (no full mailbox leak)',
      memberMailboxes.status === 403 && memberMailboxes.body?.error === 'forbidden',
      JSON.stringify({status: memberMailboxes.status, body: memberMailboxes.body}),
    );
    const viewerMailboxes = await api('/api/admin/mailboxes', {cookie: viewer.cookie});
    check(
      'GET /api/admin/mailboxes: viewer -> 403',
      viewerMailboxes.status === 403 && viewerMailboxes.body?.error === 'forbidden',
      JSON.stringify({status: viewerMailboxes.status, body: viewerMailboxes.body}),
    );
    const memberAccounts = await api('/api/accounts', {cookie: member.cookie});
    check(
      'member still sees own/shared accounts via GET /api/accounts -> 200',
      memberAccounts.status === 200 && Array.isArray(memberAccounts.body?.items),
      JSON.stringify({status: memberAccounts.status, body: memberAccounts.body}).slice(0, 200),
    );

    const ownerTestSend = await api('/api/send/test', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'ana@example.com'},
    });
    check(
      'POST /api/send/test: owner -> 200 ok',
      ownerTestSend.status === 200 && ownerTestSend.body?.ok === true,
      JSON.stringify({status: ownerTestSend.status, body: ownerTestSend.body}),
    );
    const memberTestSend = await api('/api/send/test', {
      method: 'POST',
      cookie: member.cookie,
      body: {to: 'ana@example.com'},
    });
    check(
      'POST /api/send/test: member -> 403 (admin.access required)',
      memberTestSend.status === 403 && memberTestSend.body?.error === 'forbidden',
      JSON.stringify({status: memberTestSend.status, body: memberTestSend.body}),
    );
    const viewerTestSend = await api('/api/send/test', {
      method: 'POST',
      cookie: viewer.cookie,
      body: {to: 'ana@example.com'},
    });
    check(
      'POST /api/send/test: viewer -> 403',
      viewerTestSend.status === 403 && viewerTestSend.body?.error === 'forbidden',
      JSON.stringify({status: viewerTestSend.status, body: viewerTestSend.body}),
    );

    // Viewer: no app passwords, no write-scope agent tokens; read-only token works.
    const viewerAppPassword = await api('/api/app-passwords', {
      method: 'POST',
      cookie: viewer.cookie,
      body: {label: 'Viewer client'},
    });
    check(
      'viewer POST /api/app-passwords -> 403 viewer_read_only',
      viewerAppPassword.status === 403 && viewerAppPassword.body?.reason === 'viewer_read_only',
      JSON.stringify({status: viewerAppPassword.status, body: viewerAppPassword.body}),
    );
    const memberAppPassword = await api('/api/app-passwords', {
      method: 'POST',
      cookie: member.cookie,
      body: {label: 'Member client'},
    });
    check(
      'member POST /api/app-passwords still works -> 201',
      memberAppPassword.status === 201 && typeof memberAppPassword.body?.password === 'string',
      JSON.stringify({status: memberAppPassword.status, body: memberAppPassword.body}).slice(0, 250),
    );

    const viewerTokenSend = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: viewer.cookie,
      body: {label: 'Viewer write', scopes: ['read', 'send']},
    });
    check(
      'viewer POST /api/agent-tokens with send scope -> 403 viewer_read_only',
      viewerTokenSend.status === 403 && viewerTokenSend.body?.reason === 'viewer_read_only',
      JSON.stringify({status: viewerTokenSend.status, body: viewerTokenSend.body}),
    );
    const viewerTokenDelete = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: viewer.cookie,
      body: {label: 'Viewer delete', scopes: ['read', 'delete']},
    });
    check(
      'viewer POST /api/agent-tokens with delete scope -> 403',
      viewerTokenDelete.status === 403 && viewerTokenDelete.body?.reason === 'viewer_read_only',
      JSON.stringify({status: viewerTokenDelete.status, body: viewerTokenDelete.body}),
    );
    const viewerTokenDefault = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: viewer.cookie,
      body: {label: 'Viewer default'},
    });
    check(
      'viewer POST /api/agent-tokens with omitted scopes (default includes send) -> 403',
      viewerTokenDefault.status === 403 && viewerTokenDefault.body?.reason === 'viewer_read_only',
      JSON.stringify({status: viewerTokenDefault.status, body: viewerTokenDefault.body}),
    );
    const viewerTokenRead = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: viewer.cookie,
      body: {label: 'Viewer read', scopes: ['read', 'calendar']},
    });
    const viewerToken = viewerTokenRead.body?.token;
    check(
      'viewer may mint a read-only agent token (read, calendar) -> 201',
      viewerTokenRead.status === 201 &&
        Array.isArray(viewerTokenRead.body?.scopes) &&
        viewerTokenRead.body.scopes.join(',') === 'read,calendar' &&
        typeof viewerToken === 'string',
      JSON.stringify({status: viewerTokenRead.status, body: viewerTokenRead.body}).slice(0, 250),
    );

    const agentBearer = token => ({authorization: `Bearer ${token}`});
    if (typeof viewerToken === 'string') {
      const viewerAgentMe = await api('/api/agent/me', {headers: agentBearer(viewerToken)});
      check(
        'viewer read-only token authenticates: GET /api/agent/me -> 200 read,calendar',
        viewerAgentMe.status === 200 && viewerAgentMe.body?.scopes?.join(',') === 'read,calendar',
        JSON.stringify({status: viewerAgentMe.status, body: viewerAgentMe.body}),
      );
      const viewerAgentSend = await api('/api/agent/send', {
        method: 'POST',
        headers: agentBearer(viewerToken),
        body: {to: 'x@example.com', subject: 'x', text: 'x'},
      });
      check(
        'viewer read-only token cannot send: POST /api/agent/send -> 403 insufficient_scope',
        viewerAgentSend.status === 403 && viewerAgentSend.body?.error === 'insufficient_scope',
        JSON.stringify({status: viewerAgentSend.status, body: viewerAgentSend.body}),
      );
      // Bearer requests are not cookie-authenticated -> not subject to CSRF
      // Origin checks. A mutation with a cross-origin Origin still reaches the
      // agent scope/route checks (401/404/403 scope, never cross_origin_request).
      const bearerNoCsrf = await api('/api/agent/messages/missing/move', {
        method: 'POST',
        headers: {...agentBearer(viewerToken), origin: 'https://evil.example'},
        body: {folder: 'archive'},
      });
      check(
        'bearer agent requests are not CSRF-Origin-blocked (read-only token -> 403 insufficient_scope)',
        bearerNoCsrf.status === 403 &&
          bearerNoCsrf.body?.error === 'insufficient_scope' &&
          bearerNoCsrf.body?.error !== 'cross_origin_request',
        JSON.stringify({status: bearerNoCsrf.status, body: bearerNoCsrf.body}),
      );
    }

    const memberToken = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: member.cookie,
      body: {label: 'Member agent'},
    });
    check(
      'member POST /api/agent-tokens (default scopes) still works -> 201 read,send,calendar',
      memberToken.status === 201 &&
        memberToken.body?.scopes?.join(',') === 'read,send,calendar' &&
        typeof memberToken.body?.token === 'string',
      JSON.stringify({status: memberToken.status, body: memberToken.body}).slice(0, 250),
    );
    const memberTokenValue = memberToken.body?.token;
    if (typeof memberTokenValue === 'string') {
      const memberBearerMove = await api('/api/agent/messages/missing/move', {
        method: 'POST',
        headers: {...agentBearer(memberTokenValue), origin: 'https://evil.example'},
        body: {folder: 'archive'},
      });
      check(
        'bearer agent mutation with cross-origin Origin is not CSRF-blocked -> route 404 not_found',
        memberBearerMove.status === 404 && memberBearerMove.body?.error === 'not_found',
        JSON.stringify({status: memberBearerMove.status, body: memberBearerMove.body}),
      );

      // The agent API keeps its tighter per-route cap (8 MB for send/reply) on
      // a chunked body too: the body-limit middleware buffers the stream and
      // rebuilds Content-Length from the actual bytes, so the route's own
      // pre-check sees the real size instead of a missing header.
      const agentOversize = await api('/api/agent/send', {
        method: 'POST',
        stream: true,
        headers: {...agentBearer(memberTokenValue), 'content-type': 'application/json'},
        rawBody: JSON.stringify({to: 'x@example.com', subject: 'x', text: 'x'.repeat(8.5 * 1024 * 1024)}),
      });
      check(
        'agent 8 MB route cap is enforced on a chunked 8.5 MB body -> 413 (not parsed as a send)',
        agentOversize.status === 413 &&
          agentOversize.body?.error === 'payload_too_large' &&
          /8 MB/.test(String(agentOversize.body?.message ?? '')),
        JSON.stringify({status: agentOversize.status, body: agentOversize.body}),
      );
    }

    // =========================================================================
    console.log('\n[7] Error-message sanitization');
    // =========================================================================
    const resendConfig = await api('/api/send/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {provider: 'resend'},
    });
    check('switch provider to resend (no key) for the failure path -> 200', resendConfig.status === 200, JSON.stringify(resendConfig.body).slice(0, 200));
    const failedSend = await api('/api/mail/send', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'friend@example.com', subject: 'No provider key', text: 'hello'},
    });
    check(
      'POST /api/mail/send provider failure -> 502 send_failed with a generic detail (no raw provider error)',
      failedSend.status === 502 &&
        failedSend.body?.error === 'send_failed' &&
        failedSend.body?.detail === GENERIC_SEND_FAILURE &&
        !/resend|api.?key|ECONN|stack|at\s+\w+/i.test(JSON.stringify(failedSend.body)),
      JSON.stringify({status: failedSend.status, body: failedSend.body}),
    );
    const backToLocal = await api('/api/send/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {provider: 'local'},
    });
    check('reset provider to local after the failure test -> 200', backToLocal.status === 200, JSON.stringify(backToLocal.body).slice(0, 200));
    const sendAfterReset = await api('/api/mail/send', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'friend@example.com', subject: 'Back to local', text: 'hello again'},
    });
    check('local send works again after the failure test -> 200', sendAfterReset.status === 200, JSON.stringify(sendAfterReset.body).slice(0, 200));

    // Agent 500: make the store throw for one request (rename the messages table
    // in the disposable DB), then restore it immediately. The client must see a
    // generic internal_error, never the SQLite message.
    const ownerReadToken = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: ownerCookie,
      body: {label: 'Owner read', scopes: ['read']},
    });
    const ownerReadBearer = ownerReadToken.body?.token;
    requireCondition(typeof ownerReadBearer === 'string', 'owner read token missing');
    let agentFailure = null;
    db.exec('ALTER TABLE messages RENAME TO messages_security_smoke');
    try {
      agentFailure = await api('/api/agent/messages', {headers: agentBearer(ownerReadBearer)});
    } finally {
      db.exec('ALTER TABLE messages_security_smoke RENAME TO messages');
    }
    check(
      'agent unhandled store error -> 500 internal_error with a generic message (no SQLite/table details)',
      agentFailure?.status === 500 &&
        agentFailure.body?.error === 'internal_error' &&
        agentFailure.body?.message === GENERIC_AGENT_500 &&
        !/sqlite|no such table|messages_security_smoke|select\s/i.test(JSON.stringify(agentFailure.body)),
      JSON.stringify({status: agentFailure?.status, body: agentFailure?.body}),
    );
    const agentRecovered = await api('/api/agent/messages', {headers: agentBearer(ownerReadBearer)});
    check(
      'agent store works again after the injected failure -> 200 with items',
      agentRecovered.status === 200 && Array.isArray(agentRecovered.body?.items),
      JSON.stringify({status: agentRecovered.status, body: agentRecovered.body}).slice(0, 200),
    );

    // =========================================================================
    console.log('\n[8] Sanity: attachment/session headers survive the middleware');
    // =========================================================================
    const healthAfter = await api('/api/health');
    check('server still healthy after all tests', healthAfter.status === 200 && healthAfter.body?.ok === true, healthAfter.text);
    checkHeaders('/api/health (after)', healthAfter);
    const me = await api('/api/me', {cookie: ownerCookie});
    check('/api/me with owner cookie still works -> 200 owner', me.status === 200 && me.body?.role === 'owner', JSON.stringify(me.body));

    console.log('\nSummary of observed responses:');
    console.log(`  headers on /api/health : ${JSON.stringify(headersOf(health))}`);
    console.log(`  cross-origin mutation  : ${badOrigin.status} ${JSON.stringify(badOrigin.body)}`);
    console.log(`  text/plain login       : ${loginTextPlain.status} ${JSON.stringify(loginTextPlain.body)}`);
    console.log(`  oversized login        : ${loginOversize.status} ${JSON.stringify(loginOversize.body)}`);
    console.log(`  booking 6th attempt    : ${sixth?.status} retry-after=${sixth?.headers.get('retry-after')}`);
    console.log(`  member admin/mailboxes : ${memberMailboxes.status}`);
    console.log(`  viewer token/app-pw    : ${viewerTokenRead.status}/${viewerAppPassword.status}`);
  } catch (error) {
    failures.push(`aborted: ${error?.stack ?? error}`);
    console.error(error);
  } finally {
    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(5000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.race([exited, sleep(2000)]);

    if (failures.length > 0 && serverLog.length > 0) {
      console.error('\n--- server log (tail) ---');
      console.error(serverLog.split('\n').slice(-80).join('\n'));
    }
    console.log(`\ncleanup: removing ${DATA_DIR}`);
    rmSync(DATA_DIR, {recursive: true, force: true});
    check(
      'server process stopped',
      child.exitCode !== null || child.signalCode !== null,
      `exitCode=${child.exitCode} signal=${child.signalCode}`,
    );
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all security API checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
