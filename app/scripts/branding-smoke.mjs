#!/usr/bin/env node
/**
 * End-to-end smoke test for sender identity, signature/footer and profile image.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real sessions, no
 * AUTH_DISABLED) with SEND_PROVIDER=local so every outbound message is
 * observable as a real Sent copy. MAIL_FROM_NAME / MAIL_SIGNATURE_TEXT are set
 * on the process to exercise the env fallbacks before a DB row overrides them.
 *
 * Covered:
 *   auth        401 without a session for GET/PUT /api/settings/identity
 *   env fallback GET shows env defaults; avatar upload only; agent send gets
 *               From: Staticlabs <owner>, text footer from MAIL_SIGNATURE_TEXT,
 *               HTML brand block with the avatar image URL
 *   avatar      public GET /api/branding/avatar: 404 before upload, bytes
 *               byte-equal, Content-Type, long Cache-Control, ETag,
 *               Last-Modified, If-None-Match/If-Modified-Since -> 304, HEAD
 *   DB override PUT displayName/signature/avatar -> GET reflects them, updatedAt
 *               bumps, avatarUrl ?v= changes; agent send carries DB signature
 *   smtp relay  nodemailer path captured by a throwaway SMTP sink: From display
 *               name (quoted/encoded by nodemailer), text footer and HTML block
 *               with the avatar URL are on the wire; Sent copy matches
 *   composer    POST /api/mail/send-with-attachments (web composer, text-only):
 *               From display name + text footer, no HTML part / no avatar <img>
 *   send test   POST /api/send/test resolves the default account identity
 *   agent reply inbound SMTP message -> POST /api/agent/reply -> Sent copy has
 *               From display name, text + HTML footer (with avatar URL), the
 *               threading headers, and messages.from_name
 *   submission  Apple Mail SMTP submission -> Sent copy re-headered to the
 *               identity From, footer appended; a body that already ends with
 *               the signature block is not signed twice
 *   calendar    invite still sends: invite.ics attached (METHOD:REQUEST), text
 *               footer present, no HTML part, raw From has the display name
 *   escaping    `<`, `&`, quotes in the signature are HTML-escaped, never markup
 *   remove      PUT avatar:null -> hasAvatar false, avatarUrl null, public 404,
 *               next send has the text name/signature but no <img>
 *   clear       displayName/signatureText '' -> plain From: address, body
 *               byte-for-byte unchanged (no footer); displayName-only adds the
 *               From name but still no footer
 *   RFC 2047    non-ASCII display name is encoded in raw MIME and decodes back
 *   acting      member edits own identity; member cannot edit a shared account's
 *               identity; owner can edit the account it switched to
 *   validation  display name length/newlines, signature length, avatar type /
 *               mismatch / base64 / >512 KiB (400 / 413)
 *
 * Run from the app directory:
 *
 *   node scripts/branding-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {deflateSync} from 'node:zlib';
import path from 'node:path';
import nodemailer from 'nodemailer';
import PostalMime from 'postal-mime';
import {SMTPServer} from 'smtp-server';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `branding-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const MEMBER_EMAIL = 'member@mail.staticlabs.ro';
const ENV_FROM_NAME = 'Staticlabs';
const ENV_SIGNATURE = 'Staticlabs — software that ships.\nhttps://staticlabs.ro';
const DB_SIGNATURE = 'Staticlabs\nhttps://staticlabs.ro\nhello@staticlabs.ro';
const AVATAR_MAX_BYTES = 512 * 1024;

const failures = [];
const samples = {};

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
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
// Avatar fixture: a small PNG generated in-process (no binary asset / no logo
// hardcoded in this repo). Dark rounded-square look with ascending white bars.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** 96×96 RGBA PNG: #141414 background, three white ascending bars + amber dot. */
function makeAvatarPng(size = 96) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const offset = y * stride + 1 + x * 4;
    raw[offset] = r;
    raw[offset + 1] = g;
    raw[offset + 2] = b;
    raw[offset + 3] = 255;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) set(x, y, 20, 20, 20);
  }
  for (const [x0, y0, y1] of [[24, 56, 78], [43, 40, 78], [62, 26, 78]]) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x0 + 11; x += 1) set(x, y, 255, 255, 255);
    }
  }
  for (let y = 14; y < 22; y += 1) {
    for (let x = 74; x < 82; x += 1) set(x, y, 255, 206, 47);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Decodes quoted-printable over the whole raw MIME (only used for attachment-free mail). */
function decodeQuotedPrintable(raw) {
  const text = raw.replace(/=\r\n/g, '');
  const bytes = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const hex = text.slice(i + 1, i + 3);
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(char.charCodeAt(0));
    }
  }
  // Normalise the CRLF line endings the MIME builder emits to LF for the
  // assertions below (the decoded text content is what matters).
  return Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n');
}

function attachmentBytes(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (content instanceof ArrayBuffer) return Buffer.from(new Uint8Array(content));
  return Buffer.from(content ?? '');
}

function countOccurrences(haystack, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) return count;
    count += 1;
    index = found + needle.length;
  }
}

/** True when a decoded body ends with the signature block (trailing newline tolerated). */
function endsWithSignatureBlock(text, signatureText) {
  return (text ?? '').replace(/\n+$/, '').endsWith(`\n\n-- \n${signatureText}`);
}

function rawHeader(raw, name) {
  const headerBlock = raw.split(/\r?\n\r?\n/)[0] ?? '';
  const line = headerBlock
    .split(/\r?\n/)
    .find(candidate => candidate.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line ? line.slice(line.indexOf(':') + 1).trim() : null;
}

/** sha256 token hash + `token.signature` seal, matching auth/session.ts. */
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
    'branding-smoke',
  );
  return `${SESSION_COOKIE}=${token}.${signature}`;
}

/** Signed `morrow_account` switch cookie (see mail/routes.ts). */
function switchCookie(accountId) {
  const signature = createHmac('sha256', SESSION_SECRET)
    .update(`account:${accountId}`)
    .digest('base64url');
  return `morrow_account=${accountId}.${signature}`;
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
    // Env fallbacks the DB row can override (or clear with an empty string).
    MAIL_FROM_NAME: ENV_FROM_NAME,
    MAIL_SIGNATURE_TEXT: ENV_SIGNATURE,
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
  let smtpSink = null;
  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    let owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, `seeded account ${OWNER_EMAIL} missing`);

    const api = async (pathname, {method = 'GET', body, rawBody, cookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      let payload;
      if (rawBody !== undefined) {
        requestHeaders['content-type'] = 'application/json';
        payload = rawBody;
      } else if (body !== undefined) {
        requestHeaders['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: payload,
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, headers: response.headers, text, response};
    };

    // ---- auth: everything identity-related needs a session ------------------
    const anonGet = await api('/api/settings/identity');
    check(
      'unauthenticated GET /api/settings/identity -> 401',
      anonGet.status === 401 && anonGet.body?.error === 'unauthenticated',
      JSON.stringify(anonGet.body),
    );
    const anonPut = await api('/api/settings/identity', {
      method: 'PUT',
      body: {displayName: 'Anon'},
    });
    check(
      'unauthenticated PUT /api/settings/identity -> 401',
      anonPut.status === 401 && anonPut.body?.error === 'unauthenticated',
      JSON.stringify(anonPut.body),
    );
    const avatarBefore = await fetch(`${appUrl}/api/branding/avatar`);
    check(
      'public GET /api/branding/avatar before any upload -> 404',
      avatarBefore.status === 404,
      `HTTP ${avatarBefore.status}`,
    );

    // ---- owner setup + agent token ------------------------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    check('owner setup succeeds', setup.status === 200, JSON.stringify(setup.body));
    const ownerCookie = cookieFromResponse(setup.response);
    check('setup returned a session cookie', /^morrow_session=/.test(ownerCookie));
    owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing after setup');

    const tokenResponse = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: ownerCookie,
      body: {label: 'branding-smoke', scopes: ['read', 'send']},
    });
    const token = tokenResponse.body?.token;
    requireCondition(typeof token === 'string' && token.startsWith('mm_'), 'agent token creation failed');
    const agent = (pathname, options = {}) =>
      api(pathname, {...options, headers: {...(options.headers ?? {}), authorization: `Bearer ${token}`}});

    // ---- Sent helpers -------------------------------------------------------
    const sentRows = () => {
      const mailbox = db
        .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'sent'")
        .get(owner.id);
      if (!mailbox) return [];
      return db
        .prepare(
          `SELECT id, uid, raw, subject, from_name, from_email, body_text, message_id, in_reply_to
             FROM messages WHERE mailbox_id = ? ORDER BY uid`,
        )
        .all(mailbox.id);
    };
    const seenSent = new Set();
    async function nextSentCopy(label) {
      const rows = sentRows();
      const fresh = rows.filter(row => !seenSent.has(row.id));
      for (const row of rows) seenSent.add(row.id);
      requireCondition(fresh.length > 0, `no new Sent copy for ${label} (have ${rows.length})`);
      const row = fresh[fresh.length - 1];
      const parsed = await PostalMime.parse(row.raw, {attachmentEncoding: 'arraybuffer'});
      return {row, parsed};
    }
    async function freshSentCopies(label) {
      const rows = sentRows();
      const fresh = rows.filter(row => !seenSent.has(row.id));
      for (const row of rows) seenSent.add(row.id);
      requireCondition(fresh.length > 0, `no new Sent copy for ${label} (have ${rows.length})`);
      const parsed = [];
      for (const row of fresh) {
        parsed.push({row, parsed: await PostalMime.parse(row.raw, {attachmentEncoding: 'arraybuffer'})});
      }
      return parsed;
    }

    // ---- 1. env fallbacks + avatar only (DB row has no name/signature) ------
    const initial = await api('/api/settings/identity', {cookie: ownerCookie});
    check(
      'GET identity starts with env fallbacks (no DB row)',
      initial.status === 200 &&
        initial.body?.displayName === ENV_FROM_NAME &&
        initial.body?.signatureText === ENV_SIGNATURE &&
        initial.body?.hasAvatar === false &&
        initial.body?.avatarUrl === null &&
        initial.body?.updatedAt === null &&
        initial.body?.defaults?.displayName === ENV_FROM_NAME &&
        initial.body?.defaults?.signatureText === ENV_SIGNATURE,
      JSON.stringify(initial.body),
    );

    const avatarPng = makeAvatarPng();
    const avatarBase64 = avatarPng.toString('base64');
    const putAvatarOnly = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {avatar: {mimeType: 'image/png', contentBase64: avatarBase64}},
    });
    check(
      'PUT avatar-only stores the image and keeps env name/signature in effect',
      putAvatarOnly.status === 200 &&
        putAvatarOnly.body?.hasAvatar === true &&
        putAvatarOnly.body?.displayName === ENV_FROM_NAME &&
        putAvatarOnly.body?.signatureText === ENV_SIGNATURE &&
        typeof putAvatarOnly.body?.updatedAt === 'number' &&
        putAvatarOnly.body?.avatarUrl === `${appUrl}/api/branding/avatar?v=${putAvatarOnly.body.updatedAt}`,
      JSON.stringify(putAvatarOnly.body),
    );
    const avatarVersion1 = putAvatarOnly.body?.updatedAt;
    const avatarUrl1 = putAvatarOnly.body?.avatarUrl;

    // ---- 2. public avatar endpoint: bytes, headers, ETag/Last-Modified ------
    const avatarResponse = await fetch(`${appUrl}/api/branding/avatar`);
    const avatarBytes = Buffer.from(await avatarResponse.arrayBuffer());
    const avatarEtag = avatarResponse.headers.get('etag');
    const avatarCache = avatarResponse.headers.get('cache-control');
    const avatarLastModified = avatarResponse.headers.get('last-modified');
    check(
      'public avatar returns the uploaded bytes with Content-Type image/png',
      avatarResponse.status === 200 &&
        avatarResponse.headers.get('content-type') === 'image/png' &&
        avatarBytes.length === avatarPng.length &&
        avatarBytes.equals(avatarPng),
      `HTTP ${avatarResponse.status}, ${avatarBytes.length} bytes vs ${avatarPng.length}`,
    );
    check(
      'avatar response has long cache, strong ETag and Last-Modified',
      typeof avatarEtag === 'string' &&
        /^"[0-9a-f]+"$/.test(avatarEtag) &&
        typeof avatarCache === 'string' &&
        /public/.test(avatarCache) &&
        /max-age=31536000/.test(avatarCache) &&
        typeof avatarLastModified === 'string' &&
        !Number.isNaN(Date.parse(avatarLastModified)),
      JSON.stringify({avatarEtag, avatarCache, avatarLastModified}),
    );
    const avatarVersioned = await fetch(avatarUrl1);
    check(
      'the ?v=<updatedAt> avatar URL from the identity response resolves to the image',
      avatarVersioned.status === 200 && (await avatarVersioned.arrayBuffer()).byteLength === avatarPng.length,
      `HTTP ${avatarVersioned.status}`,
    );
    const notModifiedEtag = await fetch(`${appUrl}/api/branding/avatar`, {
      headers: {'if-none-match': avatarEtag},
    });
    check('If-None-Match with the current ETag -> 304', notModifiedEtag.status === 304, `HTTP ${notModifiedEtag.status}`);
    const notModifiedDate = await fetch(`${appUrl}/api/branding/avatar`, {
      headers: {'if-modified-since': avatarLastModified},
    });
    check(
      'If-Modified-Since with Last-Modified -> 304',
      notModifiedDate.status === 304,
      `HTTP ${notModifiedDate.status}`,
    );
    const staleEtag = await fetch(`${appUrl}/api/branding/avatar`, {
      headers: {'if-none-match': '"stale-tag"'},
    });
    check('If-None-Match with a stale ETag -> 200', staleEtag.status === 200, `HTTP ${staleEtag.status}`);
    const headAvatar = await fetch(`${appUrl}/api/branding/avatar`, {method: 'HEAD'});
    check(
      'HEAD /api/branding/avatar -> 200 with Content-Length and no body',
      headAvatar.status === 200 &&
        headAvatar.headers.get('content-length') === String(avatarPng.length) &&
        (await headAvatar.arrayBuffer()).byteLength === 0,
      `HTTP ${headAvatar.status}, len=${headAvatar.headers.get('content-length')}`,
    );

    // Agent send while only the env fallbacks + avatar are in effect.
    const sendEnv = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'Env fallback identity',
        text: 'Hello from the env defaults.',
        html: '<p>Hello from the <b>env defaults</b>.</p>',
      },
    });
    check('agent send (env fallback) -> 200', sendEnv.status === 200, JSON.stringify(sendEnv.body));
    const envCopy = await nextSentCopy('env fallback send');
    const envRawDecoded = decodeQuotedPrintable(envCopy.row.raw);
    samples.envFrom = rawHeader(envCopy.row.raw, 'from');
    samples.envText = envCopy.parsed.text;
    check(
      'env fallback: raw From uses the MAIL_FROM_NAME display name',
      rawHeader(envCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>`,
      rawHeader(envCopy.row.raw, 'from'),
    );
    check(
      'env fallback: Sent copy stores from_name = display name, from_email = address',
      envCopy.row.from_name === 'Staticlabs' && envCopy.row.from_email === OWNER_EMAIL,
      `${envCopy.row.from_name} / ${envCopy.row.from_email}`,
    );
    check(
      'env fallback: parsed From name is Staticlabs',
      envCopy.parsed.from?.name === 'Staticlabs' && envCopy.parsed.from?.address === OWNER_EMAIL,
      JSON.stringify(envCopy.parsed.from),
    );
    check(
      'env fallback: text footer is `\\n\\n-- \\n<MAIL_SIGNATURE_TEXT>`',
      envCopy.parsed.text === `Hello from the env defaults.\n\n-- \n${ENV_SIGNATURE}\n` ||
        envCopy.parsed.text === `Hello from the env defaults.\n\n-- \n${ENV_SIGNATURE}`,
      JSON.stringify(envCopy.parsed.text),
    );
    check(
      'env fallback: raw text body carries the `-- ` separator',
      envRawDecoded.includes(`Hello from the env defaults.\n\n-- \n${ENV_SIGNATURE}`),
    );
    check(
      'env fallback: HTML footer is the branded block with bold display name, <br> lines and the avatar <img>',
      envCopy.parsed.html.includes('<div data-morrow-signature') &&
        envCopy.parsed.html.includes('>Staticlabs</div>') &&
        envCopy.parsed.html.includes(`Staticlabs — software that ships.<br>https://staticlabs.ro`) &&
        envCopy.parsed.html.includes(
          `<img src="${appUrl}/api/branding/avatar?v=${avatarVersion1}" width="44" height="44"`,
        ),
      envCopy.parsed.html.slice(-600),
    );
    check(
      'env fallback: decoded raw MIME carries the HTML brand block + avatar URL',
      envRawDecoded.includes('<div data-morrow-signature') &&
        envRawDecoded.includes(`src="${appUrl}/api/branding/avatar?v=${avatarVersion1}"`),
    );
    check(
      'body_text stored on the Sent copy equals the branded text',
      envCopy.row.body_text === envCopy.parsed.text.replace(/\n$/, ''),
      JSON.stringify(envCopy.row.body_text),
    );

    // ---- 3. DB row overrides env defaults -----------------------------------
    const putOverride = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 'Staticlabs', signatureText: DB_SIGNATURE},
    });
    check(
      'PUT displayName + signatureText stores overrides and bumps updatedAt',
      putOverride.status === 200 &&
        putOverride.body?.displayName === 'Staticlabs' &&
        putOverride.body?.signatureText === DB_SIGNATURE &&
        putOverride.body?.hasAvatar === true &&
        putOverride.body?.updatedAt > avatarVersion1 &&
        putOverride.body?.avatarUrl === `${appUrl}/api/branding/avatar?v=${putOverride.body.updatedAt}` &&
        putOverride.body?.defaults?.displayName === ENV_FROM_NAME &&
        putOverride.body?.defaults?.signatureText === ENV_SIGNATURE,
      JSON.stringify(putOverride.body),
    );
    const avatarVersion2 = putOverride.body?.updatedAt;
    const getOverride = await api('/api/settings/identity', {cookie: ownerCookie});
    check(
      'GET identity reflects the DB overrides (and still reports env defaults)',
      getOverride.status === 200 &&
        getOverride.body?.displayName === 'Staticlabs' &&
        getOverride.body?.signatureText === DB_SIGNATURE &&
        getOverride.body?.defaults?.signatureText === ENV_SIGNATURE &&
        getOverride.body?.updatedAt === avatarVersion2,
      JSON.stringify(getOverride.body),
    );

    const sendDb = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'DB identity',
        text: 'Hi Ana,\n\nQuick update.',
        html: '<p>Hi Ana,</p><p>Quick update.</p>',
      },
    });
    check('agent send (DB identity) -> 200', sendDb.status === 200, JSON.stringify(sendDb.body));
    const dbCopy = await nextSentCopy('DB identity send');
    const dbRawDecoded = decodeQuotedPrintable(dbCopy.row.raw);
    samples.dbFrom = rawHeader(dbCopy.row.raw, 'from');
    samples.dbText = dbCopy.parsed.text;
    samples.dbHtmlSignature = dbCopy.parsed.html.slice(dbCopy.parsed.html.indexOf('<div data-morrow-signature'));
    check(
      'DB identity: raw From is `From: Staticlabs <address>` (literal header)',
      dbCopy.row.raw.includes(`From: Staticlabs <${OWNER_EMAIL}>\r\n`),
      rawHeader(dbCopy.row.raw, 'from'),
    );
    check(
      'DB identity: text footer has the DB signature block',
      dbCopy.parsed.text === `Hi Ana,\n\nQuick update.\n\n-- \n${DB_SIGNATURE}\n` ||
        dbCopy.parsed.text === `Hi Ana,\n\nQuick update.\n\n-- \n${DB_SIGNATURE}`,
      JSON.stringify(dbCopy.parsed.text),
    );
    check(
      'DB identity: raw text body has `-- ` separator + DB signature lines',
      dbRawDecoded.includes(`\n\n-- \nStaticlabs\nhttps://staticlabs.ro\nhello@staticlabs.ro`),
    );
    check(
      'DB identity: HTML footer has the avatar URL with the new ?v=, bold name and <br> lines',
      dbCopy.parsed.html.includes(
        `<img src="${appUrl}/api/branding/avatar?v=${avatarVersion2}" width="44" height="44"`,
      ) &&
        dbCopy.parsed.html.includes('>Staticlabs</div>') &&
        dbCopy.parsed.html.includes('Staticlabs<br>https://staticlabs.ro<br>hello@staticlabs.ro') &&
        !dbCopy.parsed.html.includes(`?v=${avatarVersion1}`),
      dbCopy.parsed.html.slice(-700),
    );
    check(
      'DB identity: messages.from_name = Staticlabs, body_text = branded text',
      dbCopy.row.from_name === 'Staticlabs' &&
        dbCopy.row.body_text === dbCopy.parsed.text.replace(/\n$/, ''),
      `${dbCopy.row.from_name} / ${JSON.stringify(dbCopy.row.body_text)}`,
    );

    // ---- 3b. SMTP relay path (nodemailer) against a local capture sink ------
    // Points the stored send config at a throwaway SMTP server so the From
    // display name + footer can be checked on the wire nodemailer builds, not
    // only in the Sent copy. Restored to `local` immediately afterwards.
    const sinkPort = await freePort();
    const sinkMessages = [];
    smtpSink = new SMTPServer({
      authOptional: true,
      disabledCommands: ['STARTTLS'],
      hideSTARTTLS: true,
      onData(stream, session, callback) {
        const chunks = [];
        stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
        stream.on('end', () => {
          sinkMessages.push({
            raw: Buffer.concat(chunks).toString('utf8'),
            rcpt: session.envelope.rcptTo.map(recipient => recipient.address),
          });
          callback(null, '250 Captured');
        });
      },
    });
    await new Promise((resolve, reject) => {
      smtpSink.once('error', reject);
      smtpSink.listen(sinkPort, '127.0.0.1', resolve);
    });
    const setSmtp = await api('/api/send/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {provider: 'smtp', smtp_url: `smtp://127.0.0.1:${sinkPort}`},
    });
    check('send config switches to the local SMTP relay', setSmtp.status === 200 && setSmtp.body?.provider === 'smtp');
    const sendSmtp = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'Via SMTP relay',
        text: 'Relay body.',
        html: '<p>Relay body.</p>',
      },
    });
    check(
      'agent send through the SMTP provider -> 200 provider=smtp',
      sendSmtp.status === 200 && sendSmtp.body?.provider === 'smtp',
      JSON.stringify(sendSmtp.body),
    );
    for (let attempt = 0; attempt < 30 && sinkMessages.length === 0; attempt += 1) await sleep(100);
    requireCondition(sinkMessages.length === 1, `SMTP sink captured ${sinkMessages.length} message(s)`);
    const wire = sinkMessages[0];
    const wireParsed = await PostalMime.parse(wire.raw);
    const wireFrom = rawHeader(wire.raw, 'from');
    samples.smtpWireFrom = wireFrom;
    samples.smtpWireText = wireParsed.text;
    check(
      'SMTP relay wire: nodemailer receives the display-name From (Staticlabs <address>)',
      wireFrom === `Staticlabs <${OWNER_EMAIL}>` &&
        wireParsed.from?.name === 'Staticlabs' &&
        wireParsed.from?.address === OWNER_EMAIL,
      JSON.stringify({wireFrom, parsed: wireParsed.from}),
    );
    check(
      'SMTP relay wire: text footer + HTML brand block with avatar URL are on the wire',
      wireParsed.text === `Relay body.\n\n-- \n${DB_SIGNATURE}\n` ||
        wireParsed.text === `Relay body.\n\n-- \n${DB_SIGNATURE}`,
      JSON.stringify(wireParsed.text),
    );
    check(
      'SMTP relay wire: HTML signature has the avatar <img> and bold display name',
      wireParsed.html.includes('<div data-morrow-signature') &&
        wireParsed.html.includes(
          `<img src="${appUrl}/api/branding/avatar?v=${avatarVersion2}" width="44" height="44"`,
        ) &&
        wireParsed.html.includes('>Staticlabs</div>'),
      wireParsed.html.slice(-500),
    );
    check(
      'SMTP relay: envelope recipient is the requested To and a Sent copy is still stored',
      wire.rcpt.length === 1 && wire.rcpt[0] === 'ana@example.com',
      JSON.stringify(wire.rcpt),
    );
    const smtpCopy = await nextSentCopy('SMTP relay send');
    check(
      'SMTP relay: Sent copy matches the wire (From name + footer)',
      rawHeader(smtpCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>` &&
        smtpCopy.row.from_name === 'Staticlabs' &&
        endsWithSignatureBlock(smtpCopy.parsed.text, DB_SIGNATURE),
      JSON.stringify({from: rawHeader(smtpCopy.row.raw, 'from'), name: smtpCopy.row.from_name}),
    );
    const restoreLocal = await api('/api/send/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {provider: 'local'},
    });
    check('send config restored to the local provider', restoreLocal.status === 200 && restoreLocal.body?.provider === 'local');
    await new Promise(resolve => smtpSink.close(resolve));
    smtpSink = null;

    // ---- 3c. Web composer + admin test send ---------------------------------
    // The web composer posts text only: From changes, the text footer is added,
    // and there is no HTML part (so no logo <img> in this path).
    const composerSend = await api('/api/mail/send-with-attachments', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'ana@example.com', subject: 'Composer text-only', text: 'Composed in the web app.'},
    });
    check(
      'web composer text-only send -> 200 local',
      composerSend.status === 200 && composerSend.body?.provider === 'local',
      JSON.stringify(composerSend.body),
    );
    const composerCopy = await nextSentCopy('web composer send');
    samples.composerFrom = rawHeader(composerCopy.row.raw, 'from');
    const composerFrom = rawHeader(composerCopy.row.raw, 'from');
    const composerText = composerCopy.parsed.text;
    const composerTextOk =
      composerText === `Composed in the web app.\n\n-- \n${DB_SIGNATURE}\n` ||
      composerText === `Composed in the web app.\n\n-- \n${DB_SIGNATURE}`;
    check(
      'web composer: From display name + text footer, no HTML brand block',
      composerFrom === `Staticlabs <${OWNER_EMAIL}>` && composerTextOk,
      JSON.stringify({
        from: composerFrom,
        text: composerText,
        html: composerCopy.parsed.html,
      }),
    );
    check(
      'web composer: text-only message has no HTML signature and no avatar URL',
      !composerCopy.parsed.html &&
        !composerCopy.row.raw.includes('data-morrow-signature') &&
        !composerCopy.row.raw.includes('/api/branding/avatar'),
    );

    // Admin "Send test" (no acting-account identity passed): resolves the
    // default/seeded account identity, which is the owner here.
    const testSend = await api('/api/send/test', {
      method: 'POST',
      cookie: ownerCookie,
      body: {to: 'ana@example.com'},
    });
    check('admin send test -> 200 local and reports the address', testSend.status === 200 && testSend.body?.ok === true, JSON.stringify(testSend.body));
    const testCopy = await nextSentCopy('admin test send');
    samples.testFrom = rawHeader(testCopy.row.raw, 'from');
    check(
      'admin send test: default-account identity applies (From display name + text footer)',
      rawHeader(testCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>` &&
        testCopy.row.from_name === 'Staticlabs' &&
        endsWithSignatureBlock(testCopy.parsed.text, DB_SIGNATURE),
      JSON.stringify({from: rawHeader(testCopy.row.raw, 'from'), tail: testCopy.parsed.text.slice(-120)}),
    );

    // ---- 4. Agent reply (path that builds its own provider call) -----------
    const inboundTransport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    await inboundTransport.sendMail({
      from: 'Ana <ana@example.com>',
      to: OWNER_EMAIL,
      subject: 'Question about launch',
      text: 'Hi Adrian, when is the launch?',
      messageId: '<orig-branding@example.com>',
    });
    let inboxItem = null;
    for (let attempt = 0; attempt < 40 && inboxItem === null; attempt += 1) {
      await sleep(150);
      const inbox = await agent('/api/agent/messages?folder=inbox&limit=5');
      const item = (inbox.body?.items ?? []).find(entry => entry.subject === 'Question about launch');
      if (item) inboxItem = item;
    }
    requireCondition(inboxItem, 'inbound message did not appear in the agent inbox');
    const reply = await agent('/api/agent/reply', {
      method: 'POST',
      body: {
        messageId: inboxItem.id,
        text: 'Launch is Tuesday.\n\nAdrian',
        html: '<p>Launch is <b>Tuesday</b>.</p>',
      },
    });
    check(
      'agent reply -> 200 with the unchanged response shape {id, messageId, attachmentCount}',
      reply.status === 200 &&
        typeof reply.body?.id === 'string' &&
        typeof reply.body?.messageId === 'string' &&
        reply.body?.attachmentCount === 0,
      JSON.stringify(reply.body),
    );
    const replyCopy = await nextSentCopy('agent reply');
    const replyRawDecoded = decodeQuotedPrintable(replyCopy.row.raw);
    samples.replyFrom = rawHeader(replyCopy.row.raw, 'from');
    samples.replyText = replyCopy.parsed.text;
    check(
      'agent reply: threading headers preserved (In-Reply-To / References)',
      rawHeader(replyCopy.row.raw, 'in-reply-to') === '<orig-branding@example.com>' &&
        rawHeader(replyCopy.row.raw, 'references') === '<orig-branding@example.com>',
      `${rawHeader(replyCopy.row.raw, 'in-reply-to')} / ${rawHeader(replyCopy.row.raw, 'references')}`,
    );
    check(
      'agent reply: From is the identity display name, not the raw address',
      rawHeader(replyCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>` &&
        replyCopy.parsed.from?.name === 'Staticlabs',
      rawHeader(replyCopy.row.raw, 'from'),
    );
    check(
      'agent reply: text footer appended once (body preserved)',
      replyCopy.parsed.text === `Launch is Tuesday.\n\nAdrian\n\n-- \n${DB_SIGNATURE}\n` ||
        replyCopy.parsed.text === `Launch is Tuesday.\n\nAdrian\n\n-- \n${DB_SIGNATURE}`,
      JSON.stringify(replyCopy.parsed.text),
    );
    check(
      'agent reply: HTML footer with avatar <img> + bold name',
      replyCopy.parsed.html.includes('<div data-morrow-signature') &&
        replyCopy.parsed.html.includes(
          `<img src="${appUrl}/api/branding/avatar?v=${avatarVersion2}" width="44" height="44"`,
        ) &&
        replyCopy.parsed.html.includes('>Staticlabs</div>') &&
        replyRawDecoded.includes('<div data-morrow-signature'),
      replyCopy.parsed.html.slice(-600),
    );
    check(
      'agent reply: Sent copy from_name = Staticlabs, thread_in_reply_to set',
      replyCopy.row.from_name === 'Staticlabs' && replyCopy.row.in_reply_to === '<orig-branding@example.com>',
      `${replyCopy.row.from_name} / ${replyCopy.row.in_reply_to}`,
    );

    // ---- 5. SMTP submission (Apple Mail path) -------------------------------
    const submission = nodemailer.createTransport({
      host: '127.0.0.1',
      port: submissionPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      auth: {user: OWNER_EMAIL, pass: OWNER_PASSWORD},
    });
    await submission.sendMail({
      from: 'Apple Mail User <adrian@mail.staticlabs.ro>',
      to: 'ana@example.com',
      subject: 'Submitted from Apple Mail',
      text: 'Body from Apple Mail.',
      html: '<p>Body from <b>Apple Mail</b>.</p>',
    });
    const submissionCopy = await nextSentCopy('SMTP submission');
    samples.submissionFrom = rawHeader(submissionCopy.row.raw, 'from');
    samples.submissionText = submissionCopy.parsed.text;
    check(
      'submission: client From is replaced by the identity From (display name + account address)',
      rawHeader(submissionCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>` &&
        submissionCopy.parsed.from?.name === 'Staticlabs' &&
        !submissionCopy.parsed.html.includes('Apple Mail User'),
      rawHeader(submissionCopy.row.raw, 'from'),
    );
    check(
      'submission: text + HTML footers appended (avatar <img> in HTML)',
      submissionCopy.parsed.text === `Body from Apple Mail.\n\n-- \n${DB_SIGNATURE}\n` ||
        submissionCopy.parsed.text === `Body from Apple Mail.\n\n-- \n${DB_SIGNATURE}`,
      JSON.stringify(submissionCopy.parsed.text),
    );
    check(
      'submission: HTML carries the branded block + versioned avatar URL',
      submissionCopy.parsed.html.includes('<div data-morrow-signature') &&
        submissionCopy.parsed.html.includes(
          `<img src="${appUrl}/api/branding/avatar?v=${avatarVersion2}" width="44" height="44"`,
        ) &&
        submissionCopy.parsed.html.includes('<p>Body from <b>Apple Mail</b>.</p>'),
      submissionCopy.parsed.html.slice(-500),
    );

    // A submitted body that already ends with the exact signature block is not
    // signed a second time.
    await submission.sendMail({
      from: OWNER_EMAIL,
      to: 'ana@example.com',
      subject: 'Submitted already signed',
      text: `Already signed.\n\n-- \n${DB_SIGNATURE}`,
    });
    const signedCopy = await nextSentCopy('SMTP submission already signed');
    check(
      'submission: an existing signature block is not appended twice',
      countOccurrences(signedCopy.parsed.text, `-- \n${DB_SIGNATURE}`) === 1,
      JSON.stringify(signedCopy.parsed.text),
    );

    // ---- 6. Calendar invitation still sends with ICS + footer ---------------
    const startMs = Date.now() + 24 * 60 * 60 * 1000;
    const eventCreate = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Staticlabs kickoff',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(startMs + 30 * 60 * 1000).toISOString(),
        attendees: ['ana@example.com'],
      },
    });
    check(
      'calendar event with attendee -> 201 and invites.sent = 1',
      eventCreate.status === 201 && eventCreate.body?.invites?.sent === 1,
      JSON.stringify(eventCreate.body),
    );
    const [inviteCopy] = await freshSentCopies('calendar invite');
    const inviteAttachment = (inviteCopy.parsed.attachments ?? []).find(
      attachment => attachment.filename === 'invite.ics',
    );
    const inviteIcs = inviteAttachment ? attachmentBytes(inviteAttachment.content).toString('utf8') : '';
    samples.inviteFrom = rawHeader(inviteCopy.row.raw, 'from');
    samples.inviteText = inviteCopy.parsed.text;
    check(
      'calendar invite: invite.ics attached as text/calendar with METHOD:REQUEST',
      inviteCopy.parsed.attachments?.length === 1 &&
        inviteAttachment?.mimeType === 'text/calendar' &&
        inviteIcs.includes('BEGIN:VCALENDAR') &&
        inviteIcs.includes('METHOD:REQUEST') &&
        inviteIcs.includes('ATTENDEE') &&
        inviteIcs.includes('ORGANIZER'),
      JSON.stringify(inviteCopy.parsed.attachments?.map(a => `${a.filename}:${a.mimeType}`)),
    );
    check(
      'calendar invite: raw MIME still carries the ICS attachment part',
      inviteCopy.row.raw.includes('Content-Type: text/calendar') &&
        inviteCopy.row.raw.includes('name="invite.ics"') &&
        inviteCopy.row.raw.includes('Content-Transfer-Encoding: base64'),
    );
    check(
      'calendar invite: From is the identity display name and the text footer is appended',
      rawHeader(inviteCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>` &&
        inviteCopy.parsed.text.includes('You\'re invited: Staticlabs kickoff') &&
        inviteCopy.parsed.text.includes('— Morrow') &&
        endsWithSignatureBlock(inviteCopy.parsed.text, DB_SIGNATURE),
      JSON.stringify({from: rawHeader(inviteCopy.row.raw, 'from'), tail: inviteCopy.parsed.text.slice(-160)}),
    );
    check(
      'calendar invite: text-only message gets no HTML brand block',
      !inviteCopy.parsed.html && !inviteCopy.row.raw.includes('data-morrow-signature'),
    );

    // ---- 7. Escaping: signature / display name are never HTML markup --------
    const putEscape = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        displayName: 'Staticlabs & Co',
        signatureText: 'A & B <script>alert("x")</script>',
      },
    });
    check('PUT escaping fixture -> 200', putEscape.status === 200, JSON.stringify(putEscape.body));
    const sendEscape = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'Escaping check',
        text: 'Plain body with markup chars in signature.',
        html: '<p>Plain body with markup chars in signature.</p>',
      },
    });
    check('agent send (escaping) -> 200', sendEscape.status === 200, JSON.stringify(sendEscape.body));
    const escapeCopy = await nextSentCopy('escaping send');
    samples.escapeHtml = escapeCopy.parsed.html.slice(escapeCopy.parsed.html.indexOf('<div data-morrow-signature'));
    check(
      'HTML footer escapes &, <, > and quotes from the signature and display name',
      escapeCopy.parsed.html.includes('>Staticlabs &amp; Co</div>') &&
        escapeCopy.parsed.html.includes('A &amp; B &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;') &&
        !escapeCopy.parsed.html.includes('<script>') &&
        !escapeCopy.parsed.html.includes('alert("x")'),
      escapeCopy.parsed.html.slice(-500),
    );
    check(
      'text footer keeps the raw characters (it is plain text)',
      escapeCopy.parsed.text.includes('-- \nA & B <script>alert("x")</script>') ||
        escapeCopy.parsed.text.includes('-- \nA & B <script>alert(\\"x\\")</script>'),
      JSON.stringify(escapeCopy.parsed.text),
    );
    check(
      'From display name with `&` parses back from the raw MIME',
      escapeCopy.parsed.from?.name === 'Staticlabs & Co' && escapeCopy.parsed.from?.address === OWNER_EMAIL,
      JSON.stringify(escapeCopy.parsed.from),
    );

    // ---- 8. Remove the avatar ------------------------------------------------
    const putRemoveAvatar = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 'Staticlabs', signatureText: DB_SIGNATURE, avatar: null},
    });
    check(
      'PUT avatar:null removes the image and bumps updatedAt',
      putRemoveAvatar.status === 200 &&
        putRemoveAvatar.body?.hasAvatar === false &&
        putRemoveAvatar.body?.avatarUrl === null &&
        putRemoveAvatar.body?.displayName === 'Staticlabs' &&
        putRemoveAvatar.body?.signatureText === DB_SIGNATURE &&
        putRemoveAvatar.body?.updatedAt > avatarVersion2,
      JSON.stringify(putRemoveAvatar.body),
    );
    const avatarAfterRemove = await fetch(`${appUrl}/api/branding/avatar`);
    check(
      'public avatar -> 404 after removal',
      avatarAfterRemove.status === 404,
      `HTTP ${avatarAfterRemove.status}`,
    );
    const sendNoAvatar = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'No avatar identity',
        text: 'Text with signature, no image.',
        html: '<p>Text with signature, no image.</p>',
      },
    });
    const noAvatarCopy = await nextSentCopy('no-avatar send');
    check('agent send after avatar removal -> 200', sendNoAvatar.status === 200);
    check(
      'no avatar: HTML block is rendered without <img> or /api/branding/avatar',
      noAvatarCopy.parsed.html.includes('<div data-morrow-signature') &&
        noAvatarCopy.parsed.html.includes('>Staticlabs</div>') &&
        noAvatarCopy.parsed.html.includes('Staticlabs<br>https://staticlabs.ro<br>hello@staticlabs.ro') &&
        !noAvatarCopy.parsed.html.includes('<img') &&
        !noAvatarCopy.parsed.html.includes('/api/branding/avatar'),
      noAvatarCopy.parsed.html.slice(-500),
    );
    check(
      'no avatar: text footer is still appended',
      endsWithSignatureBlock(noAvatarCopy.parsed.text, DB_SIGNATURE),
      JSON.stringify(noAvatarCopy.parsed.text),
    );

    // ---- 9. Clear identity: plain From, body byte-for-byte unchanged ---------
    const putClear = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: '', signatureText: '', avatar: null},
    });
    check(
      'PUT empty displayName/signatureText clears the override (env defaults no longer applied)',
      putClear.status === 200 &&
        putClear.body?.displayName === '' &&
        putClear.body?.signatureText === '' &&
        putClear.body?.hasAvatar === false &&
        putClear.body?.avatarUrl === null &&
        putClear.body?.defaults?.displayName === ENV_FROM_NAME,
      JSON.stringify(putClear.body),
    );
    const clearBody = 'Plain body.\nSecond line.';
    const clearHtml = '<p>Plain body.</p>';
    const sendClear = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'Cleared identity',
        text: clearBody,
        html: clearHtml,
      },
    });
    check('agent send (cleared identity) -> 200', sendClear.status === 200);
    const clearCopy = await nextSentCopy('cleared identity send');
    samples.clearFrom = rawHeader(clearCopy.row.raw, 'from');
    samples.clearText = clearCopy.parsed.text;
    check(
      'cleared identity: raw From is the plain address (no display name)',
      rawHeader(clearCopy.row.raw, 'from') === OWNER_EMAIL &&
        clearCopy.parsed.from?.address === OWNER_EMAIL &&
        !clearCopy.parsed.from?.name,
      JSON.stringify({header: rawHeader(clearCopy.row.raw, 'from'), parsed: clearCopy.parsed.from}),
    );
    check(
      'cleared identity: text body is unchanged byte-for-byte (no footer)',
      clearCopy.parsed.text === clearBody || clearCopy.parsed.text === `${clearBody}\n`,
      JSON.stringify(clearCopy.parsed.text),
    );
    check(
      'cleared identity: HTML body is unchanged byte-for-byte (no signature block)',
      clearCopy.parsed.html.replace(/\n$/, '') === clearHtml &&
        !clearCopy.parsed.html.includes('data-morrow-signature'),
      JSON.stringify(clearCopy.parsed.html),
    );
    check(
      'cleared identity: Sent copy from_name falls back to "Me"',
      clearCopy.row.from_name === 'Me' &&
        clearCopy.row.body_text === clearBody &&
        !clearCopy.row.raw.includes('--=20') &&
        !clearCopy.row.raw.includes('data-morrow-signature'),
      `${clearCopy.row.from_name} / ${JSON.stringify(clearCopy.row.body_text)}`,
    );

    // displayName only (no signature, no avatar): From name changes, body stays plain.
    await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 'Staticlabs', signatureText: ''},
    });
    const sendNameOnly = await agent('/api/agent/send', {
      method: 'POST',
      body: {
        to: 'ana@example.com',
        subject: 'Display name only',
        text: 'Body with no footer.',
      },
    });
    check('agent send (display name only) -> 200', sendNameOnly.status === 200);
    const nameOnlyCopy = await nextSentCopy('display-name-only send');
    check(
      'display name without signature/avatar: From has the name, body has no footer',
      rawHeader(nameOnlyCopy.row.raw, 'from') === `Staticlabs <${OWNER_EMAIL}>` &&
        rawHeader(nameOnlyCopy.row.raw, 'from') !== OWNER_EMAIL &&
        nameOnlyCopy.parsed.text.replace(/\n$/, '') === 'Body with no footer.' &&
        !nameOnlyCopy.parsed.text.includes('-- \n') &&
        nameOnlyCopy.row.from_name === 'Staticlabs',
      JSON.stringify({from: rawHeader(nameOnlyCopy.row.raw, 'from'), text: nameOnlyCopy.parsed.text}),
    );

    // ---- 10. RFC 2047-safe non-ASCII display name ----------------------------
    await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 'Staticlabs Équipe', signatureText: ''},
    });
    const sendUnicode = await agent('/api/agent/send', {
      method: 'POST',
      body: {to: 'ana@example.com', subject: 'Unicode From', text: 'Unicode name check.'},
    });
    check('agent send (unicode display name) -> 200', sendUnicode.status === 200);
    const unicodeCopy = await nextSentCopy('unicode display name send');
    samples.unicodeFrom = rawHeader(unicodeCopy.row.raw, 'from');
    samples.unicodeFromParsed = unicodeCopy.parsed.from;
    const unicodeFromRaw = rawHeader(unicodeCopy.row.raw, 'from') ?? '';
    check(
      'non-ASCII display name: raw From is RFC 2047 encoded with a literal <address>',
      /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <[^>]+>$/.test(unicodeFromRaw) &&
        unicodeFromRaw.endsWith(`<${OWNER_EMAIL}>`),
      unicodeFromRaw,
    );
    check(
      'non-ASCII display name: decoded From name is the exact Unicode name',
      unicodeCopy.parsed.from?.name === 'Staticlabs Équipe' &&
        unicodeCopy.parsed.from?.address === OWNER_EMAIL,
      JSON.stringify(unicodeCopy.parsed.from),
    );

    // ---- 11. Acting-account semantics (member vs owner/admin) ---------------
    const memberId = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO accounts (id, email, name, created_at, password_hash, role, disabled, first_login)
       VALUES (?, ?, ?, ?, NULL, 'member', 0, 0)`,
    ).run(memberId, MEMBER_EMAIL, 'Member User', now);
    // The sharing table is created lazily on first mail access; make sure it
    // exists before inserting an account-wide read_write grant for the member.
    db.exec(`
      CREATE TABLE IF NOT EXISTS mailbox_access (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        mailbox_id TEXT,
        permission TEXT NOT NULL DEFAULT 'read',
        created_at INTEGER NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO mailbox_access (id, account_id, user_id, mailbox_id, permission, created_at)
       VALUES (?, ?, ?, NULL, 'read_write', ?)`,
    ).run(randomUUID(), owner.id, memberId, now);
    const memberCookie = issueSession(db, memberId);

    const memberOwnGet = await api('/api/settings/identity', {cookie: memberCookie});
    check(
      'member: GET identity on their own account -> env defaults, no DB override',
      memberOwnGet.status === 200 &&
        memberOwnGet.body?.displayName === ENV_FROM_NAME &&
        memberOwnGet.body?.signatureText === ENV_SIGNATURE &&
        memberOwnGet.body?.hasAvatar === false,
      JSON.stringify(memberOwnGet.body),
    );
    const memberOwnPut = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: memberCookie,
      body: {displayName: 'Member Brand', signatureText: 'Member signature'},
    });
    check(
      'member: can edit their own identity',
      memberOwnPut.status === 200 &&
        memberOwnPut.body?.displayName === 'Member Brand' &&
        memberOwnPut.body?.signatureText === 'Member signature',
      JSON.stringify(memberOwnPut.body),
    );
    const ownerStill = await api('/api/settings/identity', {cookie: ownerCookie});
    check(
      "member's own edit does not touch the owner's identity",
      ownerStill.body?.displayName === 'Staticlabs Équipe' && ownerStill.body?.signatureText === '',
      JSON.stringify(ownerStill.body),
    );
    // Member switched to the shared owner account (valid grant -> acting account
    // resolves to owner) must NOT be allowed to change its branding.
    const memberSharedPut = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: `${memberCookie}; ${switchCookie(owner.id)}`,
      body: {displayName: 'Member Hijack'},
    });
    check(
      'member: cannot edit a shared account identity even with a read_write grant -> 403',
      memberSharedPut.status === 403 && memberSharedPut.body?.error === 'forbidden',
      `HTTP ${memberSharedPut.status} ${JSON.stringify(memberSharedPut.body)}`,
    );
    const ownerAfterHijack = await api('/api/settings/identity', {cookie: ownerCookie});
    check(
      'shared account identity unchanged after the refused member PUT',
      ownerAfterHijack.body?.displayName === 'Staticlabs Équipe',
      JSON.stringify(ownerAfterHijack.body),
    );
    // Owner/admin switched to the member account can edit that acting account.
    const ownerActingMember = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: `${ownerCookie}; ${switchCookie(memberId)}`,
      body: {displayName: 'Shared Brand'},
    });
    check(
      'owner: can edit the identity of the account they switched to',
      ownerActingMember.status === 200 && ownerActingMember.body?.displayName === 'Shared Brand',
      JSON.stringify(ownerActingMember.body),
    );
    const memberSeesShared = await api('/api/settings/identity', {cookie: memberCookie});
    check(
      'the switched-account edit is the member account identity (seen by the member)',
      memberSeesShared.body?.displayName === 'Shared Brand',
      JSON.stringify(memberSeesShared.body),
    );
    const ownerIdentityAfterSwitch = await api('/api/settings/identity', {
      cookie: `${ownerCookie}; ${switchCookie(memberId)}`,
    });
    check(
      'GET identity with the switch cookie reads the switched account',
      ownerIdentityAfterSwitch.body?.displayName === 'Shared Brand',
      JSON.stringify(ownerIdentityAfterSwitch.body),
    );

    // ---- 12. Validation errors ----------------------------------------------
    const longName = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 'A'.repeat(121)},
    });
    check(
      'displayName > 120 chars -> 400 invalid_display_name',
      longName.status === 400 && longName.body?.error === 'invalid_display_name',
      `HTTP ${longName.status} ${JSON.stringify(longName.body)}`,
    );
    const newlineName = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 'Staticlabs\r\nBcc: evil@example.com'},
    });
    check(
      'displayName with a line break -> 400 invalid_display_name (header injection rejected)',
      newlineName.status === 400 && newlineName.body?.error === 'invalid_display_name',
      `HTTP ${newlineName.status} ${JSON.stringify(newlineName.body)}`,
    );
    const longSignature = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {signatureText: 'x'.repeat(4001)},
    });
    check(
      'signatureText > 4000 chars -> 400 invalid_signature',
      longSignature.status === 400 && longSignature.body?.error === 'invalid_signature',
      `HTTP ${longSignature.status} ${JSON.stringify(longSignature.body)}`,
    );
    const badType = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {displayName: 42},
    });
    check(
      'non-string displayName -> 400 invalid_display_name',
      badType.status === 400 && badType.body?.error === 'invalid_display_name',
      `HTTP ${badType.status}`,
    );
    const badJson = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      rawBody: '{not json',
    });
    check(
      'malformed JSON -> 400 invalid_request',
      badJson.status === 400 && badJson.body?.error === 'invalid_request',
      `HTTP ${badJson.status}`,
    );
    const noFields = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {},
    });
    check(
      'PUT {} is a no-op echoing the current identity',
      noFields.status === 200 && noFields.body?.displayName === 'Staticlabs Équipe',
      JSON.stringify(noFields.body),
    );
    const gifAvatar = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {avatar: {mimeType: 'image/gif', contentBase64: avatarBase64}},
    });
    check(
      'avatar with a disallowed MIME type -> 400 invalid_avatar',
      gifAvatar.status === 400 && gifAvatar.body?.error === 'invalid_avatar',
      `HTTP ${gifAvatar.status} ${JSON.stringify(gifAvatar.body)}`,
    );
    const mismatchAvatar = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {avatar: {mimeType: 'image/jpeg', contentBase64: avatarBase64}},
    });
    check(
      'avatar whose bytes do not match the declared type -> 400 invalid_avatar',
      mismatchAvatar.status === 400 && mismatchAvatar.body?.error === 'invalid_avatar',
      `HTTP ${mismatchAvatar.status} ${JSON.stringify(mismatchAvatar.body)}`,
    );
    const notImage = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        avatar: {
          mimeType: 'image/png',
          contentBase64: Buffer.from('this is not an image').toString('base64'),
        },
      },
    });
    check(
      'avatar that is not an image -> 400 invalid_avatar',
      notImage.status === 400 && notImage.body?.error === 'invalid_avatar',
      `HTTP ${notImage.status} ${JSON.stringify(notImage.body)}`,
    );
    const badBase64 = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {avatar: {mimeType: 'image/png', contentBase64: 'not base64 !!!'}},
    });
    check(
      'avatar with invalid base64 -> 400 invalid_avatar',
      badBase64.status === 400 && badBase64.body?.error === 'invalid_avatar',
      `HTTP ${badBase64.status} ${JSON.stringify(badBase64.body)}`,
    );
    const oversizePayload = Buffer.concat([avatarPng, Buffer.alloc(AVATAR_MAX_BYTES)]);
    const tooBigAvatar = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {avatar: {mimeType: 'image/png', contentBase64: oversizePayload.toString('base64')}},
    });
    check(
      'avatar larger than 512 KiB -> 413 avatar_too_large',
      tooBigAvatar.status === 413 && tooBigAvatar.body?.error === 'avatar_too_large',
      `HTTP ${tooBigAvatar.status} ${JSON.stringify(tooBigAvatar.body)}`,
    );
    const tooBigExact = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        avatar: {
          mimeType: 'image/png',
          contentBase64: Buffer.concat([avatarPng, Buffer.alloc(AVATAR_MAX_BYTES - avatarPng.length + 1)]).toString(
            'base64',
          ),
        },
      },
    });
    check(
      'avatar one byte over 512 KiB -> 413 avatar_too_large',
      tooBigExact.status === 413 && tooBigExact.body?.error === 'avatar_too_large',
      `HTTP ${tooBigExact.status} ${JSON.stringify(tooBigExact.body)}`,
    );
    const maxAllowed = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {avatar: {mimeType: 'image/png', contentBase64: avatarBase64}},
    });
    check(
      'valid avatar after rejected uploads still saves (and bumps updatedAt)',
      maxAllowed.status === 200 && maxAllowed.body?.hasAvatar === true && maxAllowed.body?.updatedAt > avatarVersion2,
      JSON.stringify(maxAllowed.body),
    );
    const rejectedDidNotChange = await api('/api/settings/identity', {cookie: ownerCookie});
    check(
      'rejected PUTs never changed the stored identity (display name intact)',
      rejectedDidNotChange.body?.displayName === 'Staticlabs Équipe' &&
        rejectedDidNotChange.body?.signatureText === '',
      JSON.stringify(rejectedDidNotChange.body),
    );
    check(
      'owner identity display name remained unchanged across validation errors',
      ownerStill.body?.displayName === 'Staticlabs Équipe',
    );

    // ---- summary ------------------------------------------------------------
    console.log('\n--- samples ---');
    console.log(`env From:        ${samples.envFrom}`);
    console.log(`DB From:         ${samples.dbFrom}`);
    console.log(`reply From:      ${samples.replyFrom}`);
    console.log(`submission From: ${samples.submissionFrom}`);
    console.log(`invite From:     ${samples.inviteFrom}`);
    console.log(`unicode From:    ${samples.unicodeFrom}  (parsed: ${JSON.stringify(samples.unicodeFromParsed)})`);
    console.log(`cleared From:    ${samples.clearFrom}`);
    console.log(`env text:        ${JSON.stringify(samples.envText)}`);
    console.log(`db text:         ${JSON.stringify(samples.dbText)}`);
    console.log(`invite text tail:${JSON.stringify((samples.inviteText ?? '').slice(-140))}`);
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
    }
    if (smtpSink) {
      try {
        await new Promise(resolve => smtpSink.close(resolve));
      } catch {
        // best effort
      }
      smtpSink = null;
    }
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all branding checks succeeded (${RUN})`);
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
