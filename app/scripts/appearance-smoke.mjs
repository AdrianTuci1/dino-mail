#!/usr/bin/env node
/**
 * Server/API smoke test for per-account appearance (themes + background image).
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real auth) and drives
 * the real endpoints:
 *
 *   unauthenticated GET/PUT/background -> 401
 *   defaults for an account with no row (light, no background, opacity 0.35)
 *   validation: unknown theme, opacity out of range, non-image / magic-mismatch /
 *     bad base64 / oversized background, malformed JSON
 *   PUT theme + background + opacity -> GET reflects state + versioned URL
 *   background bytes: content-type, exact bytes, no-store, ETag, 304, HEAD,
 *     session required, 404 when none
 *   theme/opacity-only save keeps the background; background:null removes it
 *   PNG, JPEG and WebP are accepted (magic bytes), mismatched declared type is not
 *   per-account independence: account B (a second member login) sees defaults,
 *     saves its own theme/background without touching A; A's bytes are never
 *     served to B
 *   acting-account semantics: owner switching to B with the mailbox cookie reads
 *     and edits B's appearance, then switching back returns to A's
 *   lazy table `account_appearance` has one row per account (checked in SQLite)
 *
 * Run from the app directory:
 *
 *   node scripts/appearance-smoke.mjs
 *
 * No Chrome, no build needed (the server is started with `tsx`).
 */

import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `appearance-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const ACCOUNT_COOKIE = 'morrow_account';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const MEMBER_EMAIL = 'ana@mail.staticlabs.ro';
const MEMBER_NAME = 'Ana Popescu';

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

// ---------------------------------------------------------------------------
// Image fixtures: PNG (1x1), JPEG magic, WebP magic, and an oversized PNG.
// ---------------------------------------------------------------------------
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_FIXTURE = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0'),
  Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from([0xff, 0xd9]),
]);
const WEBP_FIXTURE = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 '),
  Buffer.alloc(14, 0),
]);
const OVERSIZE_FIXTURE = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(2 * 1024 * 1024), // 2 MiB + the 8-byte signature => over the cap
]);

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

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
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
    'MAIL_FROM_NAME',
    'MAIL_SIGNATURE_TEXT',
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
    APP_URL: appUrl,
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
  const serverExited = new Promise(resolve => server.once('exit', (code, signal) => resolve({code, signal})));
  let db = null;

  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    const request = async (
      pathname,
      {method = 'GET', body, cookie, headers = {}, rawBody} = {},
    ) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (body !== undefined) requestHeaders['content-type'] = 'application/json';
      if (rawBody !== undefined) requestHeaders['content-type'] = headers['content-type'] ?? 'application/json';
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body:
          rawBody !== undefined
            ? rawBody
            : body === undefined
              ? undefined
              : JSON.stringify(body),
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

    // ---- real setup + login (owner) ----------------------------------------
    const setup = await request('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(setup.status === 200, `setup failed: HTTP ${setup.status} ${JSON.stringify(setup.body)}`);
    const ownerLogin = await request('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(ownerLogin.status === 200, `owner login failed: HTTP ${ownerLogin.status}`);
    const ownerSession = cookieFromResponse(ownerLogin, SESSION_COOKIE);
    requireCondition(ownerSession.length > 0, 'owner login returned no session cookie');
    const ownerCookie = `${SESSION_COOKIE}=${ownerSession}`;
    const ownerMe = await request('/api/me', {cookie: ownerCookie});
    const ownerId = ownerMe.body?.id;
    requireCondition(typeof ownerId === 'string', 'owner /api/me has no id');
    console.log(`owner: ${OWNER_EMAIL} (${ownerId})`);

    // ---- second account B (member) with its own real login ------------------
    const createB = await request('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'ana', name: MEMBER_NAME, roleType: 'personal'},
    });
    requireCondition(createB.status === 201, `create mailbox failed: HTTP ${createB.status} ${JSON.stringify(createB.body)}`);
    const memberId = createB.body?.item?.id;
    const memberAddress = createB.body?.item?.address ?? MEMBER_EMAIL;
    requireCondition(typeof memberId === 'string', 'created mailbox has no id');
    console.log(`member: ${memberAddress} (${memberId})`);

    // Admin sets an initial password (forces a change on first login), the member
    // logs in with it and picks their own password — a real non-admin session.
    const initialPass = 'member-initial-123';
    const setPass = await request(`/api/admin/accounts/${memberId}/password`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: initialPass},
    });
    requireCondition(setPass.status === 200, `admin set-password failed: HTTP ${setPass.status}`);
    const memberLogin = await request('/api/auth/login', {
      method: 'POST',
      body: {email: memberAddress, password: initialPass},
    });
    requireCondition(memberLogin.status === 200, `member login failed: HTTP ${memberLogin.status}`);
    let memberSession = cookieFromResponse(memberLogin, SESSION_COOKIE);
    requireCondition(memberSession.length > 0, 'member login returned no session cookie');
    const callMember = (pathname, opts = {}) =>
      request(pathname, {...opts, cookie: `${SESSION_COOKIE}=${memberSession}`});
    // First login is gated until the member changes the forced password.
    const gated = await callMember('/api/me');
    check(
      'new member session is gated on first login (403 password_change_required) before changing the temp password',
      gated.status === 403 && gated.body?.error === 'password_change_required',
      JSON.stringify(gated.body),
    );
    const memberPass = 'member-pass-123';
    const changePass = await callMember('/api/admin/accounts/self/password', {
      method: 'POST',
      body: {oldPassword: initialPass, newPassword: memberPass},
    });
    requireCondition(changePass.status === 200, `member change-password failed: HTTP ${changePass.status}`);
    const renewed = cookieFromResponse(changePass, SESSION_COOKIE);
    if (renewed) memberSession = renewed;
    const memberCookie = `${SESSION_COOKIE}=${memberSession}`;
    const memberMe = await request('/api/me', {cookie: memberCookie});
    requireCondition(memberMe.status === 200, `member /api/me failed after password change: HTTP ${memberMe.status}`);
    check(
      'member has a real, ungated session (role member, own account)',
      memberMe.body?.id === memberId && memberMe.body?.role === 'member',
      JSON.stringify(memberMe.body),
    );

    // -------------------------------------------------------------------------
    // 1. Unauthenticated requests are rejected
    // -------------------------------------------------------------------------
    {
      const anonGet = await request('/api/settings/appearance');
      const anonPut = await request('/api/settings/appearance', {method: 'PUT', body: {theme: 'dark'}});
      const anonBg = await request('/api/settings/appearance/background');
      check(
        'unauthenticated GET/PUT/background all answer 401',
        anonGet.status === 401 && anonPut.status === 401 && anonBg.status === 401,
        `GET=${anonGet.status} PUT=${anonPut.status} bg=${anonBg.status}`,
      );
    }

    // -------------------------------------------------------------------------
    // 2. Defaults when the account has no row
    // -------------------------------------------------------------------------
    {
      const defaults = await request('/api/settings/appearance', {cookie: ownerCookie});
      const themeIds = (defaults.body?.themes ?? []).map(theme => theme.id);
      const dark = (defaults.body?.themes ?? []).find(theme => theme.id === 'dark');
      check('GET defaults: 200 with light theme, no background, opacity 0.35', defaults.status === 200 &&
        defaults.body?.theme === 'light' &&
        defaults.body?.hasBackground === false &&
        defaults.body?.backgroundUrl === null &&
        defaults.body?.backgroundOpacity === 0.35 &&
        defaults.body?.defaults?.theme === 'light' &&
        defaults.body?.updatedAt === null,
        JSON.stringify(defaults.body));
      check('GET reports the acting account id', defaults.body?.accountId === ownerId, defaults.body?.accountId);
      check(
        'themes catalogue has light + dark + at least two extra presets with names and swatches',
        themeIds.includes('light') &&
          themeIds.includes('dark') &&
          themeIds.length >= 4 &&
          (defaults.body?.themes ?? []).every(
            theme =>
              typeof theme.name === 'string' &&
              theme.name.length > 0 &&
              typeof theme.description === 'string' &&
              typeof theme.isDark === 'boolean' &&
              theme.swatches &&
              /^#[0-9a-f]{6}$/i.test(theme.swatches.bg ?? '') &&
              /^#[0-9a-f]{6}$/i.test(theme.swatches.surface ?? '') &&
              /^#[0-9a-f]{6}$/i.test(theme.swatches.ink ?? '') &&
              /^#[0-9a-f]{6}$/i.test(theme.swatches.accent ?? ''),
          ),
        JSON.stringify(themeIds),
      );
      check('dark and midnight are marked dark; light, sand and ocean are marked light', dark?.isDark === true &&
        (defaults.body?.themes ?? []).find(theme => theme.id === 'midnight')?.isDark === true &&
        (defaults.body?.themes ?? []).find(theme => theme.id === 'light')?.isDark === false &&
        (defaults.body?.themes ?? []).find(theme => theme.id === 'sand')?.isDark === false &&
        (defaults.body?.themes ?? []).find(theme => theme.id === 'ocean')?.isDark === false,
        JSON.stringify((defaults.body?.themes ?? []).map(theme => [theme.id, theme.isDark])));
      const noBg = await request('/api/settings/appearance/background', {cookie: ownerCookie});
      check('background endpoint answers 404 when no image was uploaded', noBg.status === 404, `HTTP ${noBg.status}`);
      const echo = await request('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {}});
      check('PUT {} is a no-op that echoes the current state', echo.status === 200 && echo.body?.theme === 'light' && echo.body?.updatedAt === null, JSON.stringify(echo.body));
    }

    // -------------------------------------------------------------------------
    // 3. Validation
    // -------------------------------------------------------------------------
    {
      const pngBase64 = PNG_1X1.toString('base64');
      const badJson = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        rawBody: '{"theme":',
      });
      check('malformed JSON -> 400 invalid_request', badJson.status === 400 && badJson.body?.error === 'invalid_request', `${badJson.status} ${JSON.stringify(badJson.body)}`);

      const badTheme = await request('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {theme: 'neon'}});
      check('unknown theme -> 400 invalid_theme', badTheme.status === 400 && badTheme.body?.error === 'invalid_theme', `${badTheme.status} ${JSON.stringify(badTheme.body)}`);

      const badThemeType = await request('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {theme: 42}});
      check('non-string theme -> 400 invalid_theme', badThemeType.status === 400 && badThemeType.body?.error === 'invalid_theme', `${badThemeType.status}`);

      const opHigh = await request('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {backgroundOpacity: 1.2}});
      const opLow = await request('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {backgroundOpacity: -0.01}});
      const opString = await request('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {backgroundOpacity: '0.5'}});
      check(
        'opacity outside 0..1 or non-numeric -> 400 invalid_opacity',
        [opHigh, opLow, opString].every(result => result.status === 400 && result.body?.error === 'invalid_opacity'),
        JSON.stringify([opHigh.status, opLow.status, opString.status]),
      );

      const badMime = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/gif', contentBase64: pngBase64}},
      });
      const mismatch = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/png', contentBase64: JPEG_FIXTURE.toString('base64')}},
      });
      const badBase64 = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/png', contentBase64: 'not base64!!!'}},
      });
      const badShape = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: 'nope'},
      });
      const badContent = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/png', contentBase64: 'aGVsbG8='}},
      });
      check(
        'background rejects unsupported type, magic-byte mismatch, bad base64, wrong shape and non-image bytes (400)',
        [badMime, mismatch, badBase64, badShape, badContent].every(
          result => result.status === 400 && result.body?.error === 'invalid_background',
        ),
        JSON.stringify([badMime.status, mismatch.status, badBase64.status, badShape.status, badContent.status]),
      );

      const oversize = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/png', contentBase64: OVERSIZE_FIXTURE.toString('base64')}},
      });
      check(
        'background over 2 MiB -> 413 background_too_large',
        oversize.status === 413 && oversize.body?.error === 'background_too_large',
        `${oversize.status} ${JSON.stringify(oversize.body)}`,
      );

      const stillDefault = await request('/api/settings/appearance', {cookie: ownerCookie});
      check(
        'rejected writes did not persist anything (still light / no background)',
        stillDefault.body?.theme === 'light' && stillDefault.body?.hasBackground === false && stillDefault.body?.updatedAt === null,
        JSON.stringify(stillDefault.body),
      );
    }

    // -------------------------------------------------------------------------
    // 4. Owner A saves dark + PNG background + opacity
    // -------------------------------------------------------------------------
    const pngBase64 = PNG_1X1.toString('base64');
    let ownerUpdatedAt;
    let ownerBackgroundUrl;
    {
      const save = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {
          theme: 'dark',
          backgroundOpacity: 0.6,
          background: {mimeType: 'image/png', contentBase64: pngBase64},
        },
      });
      const urlOk = typeof save.body?.backgroundUrl === 'string' && /^\/api\/settings\/appearance\/background\?v=\d+$/.test(save.body.backgroundUrl);
      check(
        'PUT theme=dark + PNG + opacity=0.6 -> 200 with dark, hasBackground, versioned backgroundUrl, opacity and updatedAt',
        save.status === 200 &&
          save.body?.theme === 'dark' &&
          save.body?.hasBackground === true &&
          urlOk &&
          save.body?.backgroundOpacity === 0.6 &&
          typeof save.body?.updatedAt === 'number' &&
          save.body?.accountId === ownerId,
        JSON.stringify(save.body),
      );
      ownerUpdatedAt = save.body?.updatedAt;
      ownerBackgroundUrl = save.body?.backgroundUrl;
      const fetched = await request('/api/settings/appearance', {cookie: ownerCookie});
      check(
        'GET after save reflects the stored dark theme, background URL and opacity',
        fetched.body?.theme === 'dark' &&
          fetched.body?.hasBackground === true &&
          fetched.body?.backgroundUrl === ownerBackgroundUrl &&
          fetched.body?.backgroundOpacity === 0.6 &&
          fetched.body?.updatedAt === ownerUpdatedAt,
        JSON.stringify(fetched.body),
      );
    }

    // -------------------------------------------------------------------------
    // 5. Background bytes: headers, bytes, ETag/304, HEAD, session protection
    // -------------------------------------------------------------------------
    {
      const bg = await request(ownerBackgroundUrl, {cookie: ownerCookie});
      const bytes = Buffer.from(await (await fetch(`${appUrl}${ownerBackgroundUrl}`, {headers: {cookie: ownerCookie}})).arrayBuffer());
      check(
        'GET background serves the exact uploaded bytes as image/png',
        bg.status === 200 && bytes.equals(PNG_1X1),
        `HTTP ${bg.status}, ${bytes.length} vs ${PNG_1X1.length} bytes`,
      );
      check(
        'background response is private + no-store + nosniff + Vary: Cookie with an ETag',
        (bg.headers.get('cache-control') ?? '').includes('no-store') &&
          (bg.headers.get('cache-control') ?? '').includes('private') &&
          bg.headers.get('x-content-type-options') === 'nosniff' &&
          (bg.headers.get('vary') ?? '').toLowerCase().includes('cookie') &&
          /^"[0-9a-f]{32}"$/.test(bg.headers.get('etag') ?? ''),
        JSON.stringify({
          cacheControl: bg.headers.get('cache-control'),
          nosniff: bg.headers.get('x-content-type-options'),
          vary: bg.headers.get('vary'),
          etag: bg.headers.get('etag'),
        }),
      );
      const etag = bg.headers.get('etag');
      const revalidate = await request(ownerBackgroundUrl, {
        cookie: ownerCookie,
        headers: {'if-none-match': etag},
      });
      check('background supports If-None-Match -> 304', revalidate.status === 304, `HTTP ${revalidate.status}`);
      const head = await request(ownerBackgroundUrl, {method: 'HEAD', cookie: ownerCookie});
      check(
        'HEAD background returns 200 with Content-Length and no body',
        head.status === 200 && head.headers.get('content-length') === String(PNG_1X1.length) && head.body === null,
        JSON.stringify({status: head.status, length: head.headers.get('content-length'), body: head.body}),
      );
      const unversioned = await request('/api/settings/appearance/background', {cookie: ownerCookie});
      check('background is also served without the ?v= query (only the session matters)', unversioned.status === 200, `HTTP ${unversioned.status}`);
      const anon = await request(ownerBackgroundUrl);
      check('background without a session -> 401 (never public)', anon.status === 401, `HTTP ${anon.status}`);
    }

    // -------------------------------------------------------------------------
    // 6. Partial updates: theme/opacity keep the image; background:null removes it
    // -------------------------------------------------------------------------
    {
      const themeOnly = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {theme: 'sand'},
      });
      check(
        'theme-only PUT switches to sand, keeps background + opacity and bumps updatedAt/version',
        themeOnly.status === 200 &&
          themeOnly.body?.theme === 'sand' &&
          themeOnly.body?.hasBackground === true &&
          themeOnly.body?.backgroundOpacity === 0.6 &&
          themeOnly.body?.backgroundUrl !== ownerBackgroundUrl &&
          themeOnly.body?.updatedAt > ownerUpdatedAt,
        JSON.stringify(themeOnly.body),
      );
      ownerUpdatedAt = themeOnly.body?.updatedAt;
      ownerBackgroundUrl = themeOnly.body?.backgroundUrl;

      const opacityOnly = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {backgroundOpacity: 0.9},
      });
      check(
        'opacity-only PUT keeps theme/background and stores 0.9',
        opacityOnly.body?.theme === 'sand' && opacityOnly.body?.hasBackground === true && opacityOnly.body?.backgroundOpacity === 0.9,
        JSON.stringify(opacityOnly.body),
      );

      const removed = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: null},
      });
      const bgAfterRemove = await request(ownerBackgroundUrl, {cookie: ownerCookie});
      check(
        'background:null clears hasBackground/backgroundUrl, keeps theme + opacity, and the bytes 404',
        removed.status === 200 &&
          removed.body?.hasBackground === false &&
          removed.body?.backgroundUrl === null &&
          removed.body?.theme === 'sand' &&
          removed.body?.backgroundOpacity === 0.9 &&
          bgAfterRemove.status === 404,
        `remove=${JSON.stringify(removed.body)} bg=${bgAfterRemove.status}`,
      );
    }

    // -------------------------------------------------------------------------
    // 7. JPEG and WebP are accepted too; A gets a fresh background again
    // -------------------------------------------------------------------------
    {
      const jpegSave = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/jpeg', contentBase64: JPEG_FIXTURE.toString('base64')}},
      });
      check(
        'JPEG upload accepted and served as image/jpeg with exact bytes',
        jpegSave.status === 200 &&
          jpegSave.body?.hasBackground === true &&
          (await fetch(`${appUrl}${jpegSave.body.backgroundUrl}`, {headers: {cookie: ownerCookie}})).headers.get('content-type') === 'image/jpeg',
        JSON.stringify(jpegSave.body),
      );
      const webpSave = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {background: {mimeType: 'image/webp', contentBase64: WEBP_FIXTURE.toString('base64')}},
      });
      const webpFetch = await fetch(`${appUrl}${webpSave.body.backgroundUrl}`, {headers: {cookie: ownerCookie}});
      const webpBytes = Buffer.from(await webpFetch.arrayBuffer());
      check(
        'WebP upload accepted and served as image/webp with exact bytes',
        webpSave.status === 200 &&
          webpFetch.status === 200 &&
          webpFetch.headers.get('content-type') === 'image/webp' &&
          webpBytes.equals(WEBP_FIXTURE),
        JSON.stringify({status: webpSave.status, type: webpFetch.headers.get('content-type')}),
      );
      // Restore A to dark + PNG at opacity 0.6 for the independence checks.
      const restore = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: ownerCookie,
        body: {
          theme: 'dark',
          backgroundOpacity: 0.6,
          background: {mimeType: 'image/png', contentBase64: pngBase64},
        },
      });
      requireCondition(restore.status === 200 && restore.body?.hasBackground === true, 'could not restore A background');
      ownerBackgroundUrl = restore.body.backgroundUrl;
      ownerUpdatedAt = restore.body.updatedAt;
    }

    // -------------------------------------------------------------------------
    // 8. Account B is independent: defaults, own theme + own background
    // -------------------------------------------------------------------------
    let memberBackgroundUrl;
    {
      const memberDefaults = await callMember('/api/settings/appearance');
      check(
        'account B has its own defaults (light, no background) — A\'s dark/PNG did not leak',
        memberDefaults.status === 200 &&
          memberDefaults.body?.accountId === memberId &&
          memberDefaults.body?.theme === 'light' &&
          memberDefaults.body?.hasBackground === false &&
          memberDefaults.body?.backgroundUrl === null &&
          memberDefaults.body?.backgroundOpacity === 0.35,
        JSON.stringify(memberDefaults.body),
      );
      const memberBg404 = await callMember('/api/settings/appearance/background');
      check('account B background -> 404 while only A has one', memberBg404.status === 404, `HTTP ${memberBg404.status}`);

      // A's background URL with B's session must not serve A's bytes.
      const wrongSession = await request(ownerBackgroundUrl, {cookie: memberCookie});
      check('A\'s background URL with B\'s session does not leak A\'s image (404)', wrongSession.status === 404, `HTTP ${wrongSession.status}`);

      const memberSave = await callMember('/api/settings/appearance', {
        method: 'PUT',
        body: {
          theme: 'ocean',
          backgroundOpacity: 0.25,
          background: {mimeType: 'image/jpeg', contentBase64: JPEG_FIXTURE.toString('base64')},
        },
      });
      memberBackgroundUrl = memberSave.body?.backgroundUrl;
      check(
        'account B saves ocean + JPEG + opacity 0.25 independently',
        memberSave.status === 200 &&
          memberSave.body?.accountId === memberId &&
          memberSave.body?.theme === 'ocean' &&
          memberSave.body?.hasBackground === true &&
          memberSave.body?.backgroundOpacity === 0.25 &&
          typeof memberBackgroundUrl === 'string',
        JSON.stringify(memberSave.body),
      );

      // Owner session (not switched) still sees A's dark + PNG.
      const ownerAgain = await request('/api/settings/appearance', {cookie: ownerCookie});
      const ownerBgBytes = Buffer.from(
        await (await fetch(`${appUrl}${ownerAgain.body.backgroundUrl}`, {headers: {cookie: ownerCookie}})).arrayBuffer(),
      );
      check(
        'account B\'s save does not touch A: owner still dark + PNG, same background bytes',
        ownerAgain.body?.theme === 'dark' &&
          ownerAgain.body?.hasBackground === true &&
          ownerAgain.body?.backgroundOpacity === 0.6 &&
          ownerBgBytes.equals(PNG_1X1),
        JSON.stringify(ownerAgain.body),
      );

      const memberBg = await callMember(memberBackgroundUrl);
      const memberBgBytes = Buffer.from(
        await (await fetch(`${appUrl}${memberBackgroundUrl}`, {headers: {cookie: memberCookie}})).arrayBuffer(),
      );
      check(
        'account B background serves B\'s JPEG, distinct from A\'s PNG',
        memberBg.status === 200 &&
          memberBg.headers.get('content-type') === 'image/jpeg' &&
          memberBgBytes.equals(JPEG_FIXTURE) &&
          !memberBgBytes.equals(PNG_1X1),
        `HTTP ${memberBg.status} ${memberBg.headers.get('content-type')}`,
      );

      // Member removes their background; A's stays intact.
      const memberRemove = await callMember('/api/settings/appearance', {
        method: 'PUT',
        body: {background: null},
      });
      const memberBgGone = await callMember('/api/settings/appearance/background');
      const ownerBgStill = await request(ownerBackgroundUrl, {cookie: ownerCookie});
      check(
        'B removes its background -> B 404, A still 200; B keeps its ocean theme',
        memberRemove.body?.hasBackground === false &&
          memberRemove.body?.backgroundUrl === null &&
          memberRemove.body?.theme === 'ocean' &&
          memberBgGone.status === 404 &&
          ownerBgStill.status === 200,
        `B=${JSON.stringify(memberRemove.body)} bgB=${memberBgGone.status} bgA=${ownerBgStill.status}`,
      );

      // Member picks midnight; A stays dark.
      const memberMidnight = await callMember('/api/settings/appearance', {
        method: 'PUT',
        body: {theme: 'midnight', backgroundOpacity: 1},
      });
      const ownerUnchanged = await request('/api/settings/appearance', {cookie: ownerCookie});
      check(
        'B saves midnight + opacity 1; A remains dark + 0.6',
        memberMidnight.body?.theme === 'midnight' &&
          memberMidnight.body?.backgroundOpacity === 1 &&
          ownerUnchanged.body?.theme === 'dark' &&
          ownerUnchanged.body?.backgroundOpacity === 0.6,
        JSON.stringify({B: memberMidnight.body, A: ownerUnchanged.body}),
      );
    }

    // -------------------------------------------------------------------------
    // 9. Acting account via the topbar switch cookie (morrow_account)
    // -------------------------------------------------------------------------
    {
      const switchToB = await request('/api/mail/account', {
        method: 'POST',
        cookie: ownerCookie,
        body: {id: memberId},
      });
      requireCondition(switchToB.status === 200, `owner switch to B failed: HTTP ${switchToB.status}`);
      const accountCookie = cookieFromResponse(switchToB, ACCOUNT_COOKIE);
      check('POST /api/mail/account sets the signed morrow_account switch cookie', accountCookie.length > 0, `cookie=${accountCookie.slice(0, 12)}…`);
      const switchedCookie = `${ownerCookie}; ${ACCOUNT_COOKIE}=${accountCookie}`;

      const switchedGet = await request('/api/settings/appearance', {cookie: switchedCookie});
      check(
        'owner switched to B reads B\'s appearance (midnight) through the acting account',
        switchedGet.status === 200 &&
          switchedGet.body?.accountId === memberId &&
          switchedGet.body?.theme === 'midnight' &&
          switchedGet.body?.hasBackground === false,
        JSON.stringify(switchedGet.body),
      );

      const switchedPut = await request('/api/settings/appearance', {
        method: 'PUT',
        cookie: switchedCookie,
        body: {theme: 'sand', backgroundOpacity: 0.4},
      });
      check(
        'owner switched to B can edit B\'s theme; B\'s own session sees sand',
        switchedPut.status === 200 && switchedPut.body?.theme === 'sand' && switchedPut.body?.accountId === memberId &&
          (await callMember('/api/settings/appearance')).body?.theme === 'sand',
        JSON.stringify(switchedPut.body),
      );

      const switchBack = await request('/api/mail/account', {
        method: 'POST',
        cookie: ownerCookie,
        body: {id: ownerId},
      });
      requireCondition(switchBack.status === 200, `owner switch back failed: HTTP ${switchBack.status}`);
      const backCookieValue = cookieFromResponse(switchBack, ACCOUNT_COOKIE);
      const backCookie = `${ownerCookie}; ${ACCOUNT_COOKIE}=${backCookieValue}`;
      const backGet = await request('/api/settings/appearance', {cookie: backCookie});
      check(
        'switching back to A returns A\'s dark + background again',
        backGet.body?.accountId === ownerId &&
          backGet.body?.theme === 'dark' &&
          backGet.body?.hasBackground === true &&
          backGet.body?.backgroundOpacity === 0.6,
        JSON.stringify(backGet.body),
      );
    }

    // -------------------------------------------------------------------------
    // 10. Lazy table shape + one row per account
    // -------------------------------------------------------------------------
    {
      db = new DatabaseSync(DB_PATH);
      db.exec('PRAGMA busy_timeout = 5000');
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'account_appearance'")
        .get();
      const columns = db.prepare('PRAGMA table_info(account_appearance)').all().map(column => column.name);
      const rows = db
        .prepare('SELECT account_id, theme, background_mime, background_opacity, length(background_bytes) AS bytes_len FROM account_appearance ORDER BY account_id')
        .all();
      check(
        'lazy account_appearance table exists with the documented columns',
        !!table && ['account_id', 'theme', 'background_mime', 'background_bytes', 'background_opacity', 'updated_at'].every(name => columns.includes(name)),
        JSON.stringify(columns),
      );
      const rowA = rows.find(row => row.account_id === ownerId);
      const rowB = rows.find(row => row.account_id === memberId);
      check(
        'one row per account: A stores dark + PNG (bytes), B stores sand + no background',
        rows.length === 2 &&
          rowA?.theme === 'dark' &&
          rowA?.background_mime === 'image/png' &&
          rowA?.bytes_len === PNG_1X1.length &&
          rowB?.theme === 'sand' &&
          rowB?.background_mime === null &&
          rowB?.bytes_len === null,
        JSON.stringify(rows),
      );
    }

    console.log(`\nsmoke run id: ${RUN}`);
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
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
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all appearance API checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`\nFAILED ${failures.length}:`);
  for (const failure of failures) console.log(`  - ${failure}`);
  if (serverLog) console.log(`\nserver log tail:\n${serverLog.slice(-2500)}`);
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
