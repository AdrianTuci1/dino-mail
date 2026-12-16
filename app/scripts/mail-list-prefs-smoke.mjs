#!/usr/bin/env node
/**
 * Server smoke for Mail list pagination + the Settings → Mail layout preference.
 *
 * Covers the two list-level additions of task-57 that are independent of the UI:
 *
 *   pagination  GET /api/mail/list?folder=&tag=&limit=&offset=
 *               - default limit stays 100 (back-compat); limit 1..200; offset >= 0
 *               - `{total, limit, offset, hasMore}` match the folder/tag scope
 *               - pages never duplicate or skip a row (stable received_at DESC,
 *                 id DESC ordering even when received_at ties)
 *               - total/hasMore for tag filters, Starred, other folders and
 *                 folder-scoped grants (total counts only visible folders)
 *               - invalid limit/offset -> 400
 *   list flags  rows carry `hasAttachments` / `hasCalendar` derived from the MIME
 *               (paperclip + calendar icons in the Gmail-like list)
 *   prefs       GET/PUT /api/settings/mail
 *               - default `{layout:'gmail', defaults:{layout:'gmail'}, updatedAt:null}`
 *               - PUT validation (layout / body / JSON), persistence, updatedAt
 *               - per-account independence + the signed acting-account cookie
 *               - read-only grant -> 403 read_only; folder-scoped read_write may
 *                 save; unauthenticated -> 401
 *
 * Run from the app directory:
 *
 *   node scripts/mail-list-prefs-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `mail-list-prefs-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const ACCOUNT_COOKIE = 'morrow_account';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const PLAIN_COUNT = 105;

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

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sealCookie(token) {
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  return `${token}.${signature}`;
}

function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'mail-list-prefs-smoke');
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

function responseSetCookies(response) {
  return typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
}

function sessionTokenFromResponse(response) {
  for (const value of responseSetCookies(response)) {
    const match = /morrow_session=([^;]+)/.exec(value);
    if (match) return match[1];
  }
  return '';
}

function accountCookiePair(response) {
  for (const value of responseSetCookies(response)) {
    const match = /(?:^|\s)(morrow_account=[^;]+)/.exec(value);
    if (match) return match[1];
  }
  return '';
}

function combineCookies(...pairs) {
  return pairs.filter(Boolean).join('; ');
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);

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
    'SENDER_AVATAR_GRAVATAR_BASE',
    'SENDER_AVATAR_FAVICON_BASE',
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
    // The smoke seeds 55-100+ inbound messages from 127.0.0.1 in seconds; the
    // production default SMTP budget (60/10 min per IP) is covered separately
    // in mail-security-smoke.mjs.
    SMTP_IN_RATE_LIMIT_MAX: '100000',
    SENDER_AVATAR_GRAVATAR_BASE: 'http://127.0.0.1:9/gravatar',
    SENDER_AVATAR_FAVICON_BASE: 'http://127.0.0.1:9/ip3',
    SENDER_AVATAR_TIMEOUT_MS: '300',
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
  let inbound = null;
  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const api = async (pathname, {method = 'GET', body, cookie, headers = {}, rawBody} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (body !== undefined || rawBody !== undefined) requestHeaders['content-type'] = 'application/json';
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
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

    // ---- owner setup + login -------------------------------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(setup.status === 200, `setup failed: ${JSON.stringify(setup.body)}`);
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(login.status === 200, `login failed: ${JSON.stringify(login.body)}`);
    const ownerCookie = `${SESSION_COOKIE}=${sessionTokenFromResponse(login.response)}`;
    const owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing');
    const ownerId = owner.id;

    // ---- extra accounts ------------------------------------------------------
    async function createMailbox(localPart, name) {
      const created = await api('/api/admin/mailboxes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {localPart, name},
      });
      requireCondition(created.status === 201, `mailbox ${localPart}: ${JSON.stringify(created.body)}`);
      return {id: created.body.item.id, email: created.body.item.address};
    }
    const reader = await createMailbox('reader', 'Read-only member');
    const archivist = await createMailbox('archivist', 'Folder-scoped member');
    const own = await createMailbox('own', 'Own-mailbox member');
    const readerCookie = issueSession(db, reader.id);
    const archivistCookie = issueSession(db, archivist.id);
    const ownCookie = issueSession(db, own.id);

    // Grants on the owner account:
    //   reader     account-wide read only
    //   archivist  Inbox read_write + Archive read (folder-scoped)
    const grant = async (userId, permission, folder) => {
      const result = await api(`/api/admin/accounts/${ownerId}/access`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {userId, permission, ...(folder ? {folder} : {})},
      });
      requireCondition(result.status === 201, `grant ${permission} ${folder ?? 'account'}: ${JSON.stringify(result.body)}`);
    };
    await grant(reader.id, 'read');
    await grant(archivist.id, 'read_write', 'inbox');
    await grant(archivist.id, 'read', 'archive');

    // ---- seed 107 inbox messages over real SMTP ------------------------------
    inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    const send = async options => {
      await inbound.sendMail({
        from: options.fromName ? `${options.fromName} <${options.fromEmail}>` : options.fromEmail,
        to: OWNER_EMAIL,
        subject: options.subject,
        text: options.text ?? `Body of ${options.subject}.`,
        ...(options.attachments ? {attachments: options.attachments} : {}),
        envelope: {from: options.fromEmail ?? 'sender@example.org', to: OWNER_EMAIL},
      });
    };
    for (let index = 1; index <= PLAIN_COUNT; index += 1) {
      await send({
        fromName: 'Pagination Sender',
        fromEmail: 'pages@example.org',
        subject: `Page ${String(index).padStart(3, '0')}`,
        text: `Plain pagination fixture ${index}.`,
      });
    }
    // Two special MIME fixtures for the Gmail row flags.
    await send({
      fromName: 'Attachment Sender',
      fromEmail: 'files@example.org',
      subject: 'Attachment fixture',
      text: 'See the attached file.',
      attachments: [
        {
          filename: 'fixture-notes.txt',
          content: 'Attached fixture notes.\n',
          contentType: 'text/plain',
          contentDisposition: 'attachment',
        },
      ],
    });
    await send({
      fromName: 'Invite Sender',
      fromEmail: 'invite@example.org',
      subject: 'Invite fixture',
      text: 'You are invited.',
      attachments: [
        {
          filename: 'invite.ics',
          content:
            'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//DinoMail//Test//EN\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:fixture@dino.test\r\nDTSTART:20261220T100000Z\r\nDTEND:20261220T103000Z\r\nSUMMARY:Fixture call\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
          contentType: 'text/calendar',
          contentDisposition: 'attachment',
        },
      ],
    });

    const total = PLAIN_COUNT + 2;
    let inboxCount = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      inboxCount = Number(
        db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND subject LIKE 'Page %'").get(ownerId)
          ?.count ?? 0,
      );
      const specialCount = Number(
        db
          .prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND subject IN ('Attachment fixture','Invite fixture')")
          .get(ownerId)?.count ?? 0,
      );
      if (inboxCount === PLAIN_COUNT && specialCount === 2) break;
      await sleep(100);
    }
    requireCondition(
      inboxCount === PLAIN_COUNT &&
        Number(
          db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND subject IN ('Attachment fixture','Invite fixture')").get(ownerId)
            ?.count ?? 0,
        ) === 2,
      `fixtures missing: plain=${inboxCount} special=incomplete`,
    );
    check(`seeded ${total} inbox messages over SMTP (105 plain + attachment + invite)`, true);

    const idOf = subject => db.prepare('SELECT id FROM messages WHERE subject = ? AND account_id = ?').get(subject, ownerId)?.id ?? null;
    const listPath = (query = '') => `/api/mail/list?${query}`;
    const list = async (query = '', cookie = ownerCookie) => api(listPath(query), {cookie});
    const pageIds = body => (body?.items ?? []).map(item => item.id);

    // ---- list flags (Gmail paperclip + calendar icons) ------------------------
    const firstPage = await list('limit=200');
    requireCondition(firstPage.status === 200, `list failed: ${JSON.stringify(firstPage.body)}`);
    const allItems = firstPage.body.items;
    const attachmentItem = allItems.find(item => item.subject === 'Attachment fixture');
    const inviteItem = allItems.find(item => item.subject === 'Invite fixture');
    const plainItem = allItems.find(item => item.subject === 'Page 050');
    check(
      'list rows carry hasAttachments/hasCalendar MIME flags (plain=false, attachment=true, invite calendar=true)',
      plainItem?.hasAttachments === false &&
        plainItem?.hasCalendar === false &&
        attachmentItem?.hasAttachments === true &&
        attachmentItem?.hasCalendar === false &&
        inviteItem?.hasAttachments === true &&
        inviteItem?.hasCalendar === true,
      JSON.stringify({
        plain: plainItem && {a: plainItem.hasAttachments, c: plainItem.hasCalendar},
        attachment: attachmentItem && {a: attachmentItem.hasAttachments, c: attachmentItem.hasCalendar},
        invite: inviteItem && {a: inviteItem.hasAttachments, c: inviteItem.hasCalendar},
      }),
    );

    // ---- default limit stays 100 (back-compat) --------------------------------
    const defaultPage = await list();
    check(
      'GET /api/mail/list without limit keeps the 100 cap and adds total/limit/offset/hasMore',
      defaultPage.status === 200 &&
        defaultPage.body?.folder === 'inbox' &&
        defaultPage.body?.items?.length === 100 &&
        defaultPage.body?.total === total &&
        defaultPage.body?.limit === 100 &&
        defaultPage.body?.offset === 0 &&
        defaultPage.body?.hasMore === true,
      JSON.stringify({
        count: defaultPage.body?.items?.length,
        total: defaultPage.body?.total,
        limit: defaultPage.body?.limit,
        offset: defaultPage.body?.offset,
        hasMore: defaultPage.body?.hasMore,
      }),
    );

    // ---- explicit pages: total/hasMore + no dup/skip --------------------------
    const pageA = await list('limit=40&offset=0');
    const pageB = await list('limit=40&offset=40');
    const pageC = await list('limit=40&offset=80');
    check(
      'limit/offset pages report the same total and correct hasMore (40 + 40 + 27 of 107)',
      pageA.body?.items?.length === 40 &&
        pageB.body?.items?.length === 40 &&
        pageC.body?.items?.length === 27 &&
        [pageA, pageB, pageC].every(page => page.body?.total === total) &&
        pageA.body?.hasMore === true &&
        pageB.body?.hasMore === true &&
        pageC.body?.hasMore === false,
      JSON.stringify({
        counts: [pageA.body?.items?.length, pageB.body?.items?.length, pageC.body?.items?.length],
        hasMore: [pageA.body?.hasMore, pageB.body?.hasMore, pageC.body?.hasMore],
        totals: [pageA.body?.total, pageB.body?.total, pageC.body?.total],
      }),
    );
    const concatenated = [...pageIds(pageA.body), ...pageIds(pageB.body), ...pageIds(pageC.body)];
    const fullOrder = pageIds(firstPage.body);
    check(
      'pages concatenate to the full newest-first order with no duplicate or skipped message',
      concatenated.length === total &&
        new Set(concatenated).size === total &&
        JSON.stringify(concatenated) === JSON.stringify(fullOrder),
      JSON.stringify({concat: concatenated.length, unique: new Set(concatenated).size, full: fullOrder.length}),
    );
    const beyond = await list('limit=50&offset=200');
    check(
      'offset past the end returns an empty page with hasMore=false and the real total',
      beyond.status === 200 && beyond.body?.items?.length === 0 && beyond.body?.hasMore === false && beyond.body?.total === total,
      JSON.stringify({count: beyond.body?.items?.length, hasMore: beyond.body?.hasMore, total: beyond.body?.total}),
    );

    // ---- limit/offset validation ---------------------------------------------
    const invalidCases = [
      ['limit=0', 'invalid_limit'],
      ['limit=201', 'invalid_limit'],
      ['limit=abc', 'invalid_limit'],
      ['limit=1.5', 'invalid_limit'],
      ['offset=-1', 'invalid_offset'],
      ['offset=abc', 'invalid_offset'],
      ['offset=2.5', 'invalid_offset'],
      ['limit=0&offset=1', 'invalid_limit'],
    ];
    let invalidOk = true;
    const invalidDetail = [];
    for (const [query, expected] of invalidCases) {
      const result = await list(query);
      const ok = result.status === 400 && result.body?.error === expected;
      if (!ok) invalidOk = false;
      invalidDetail.push({query, status: result.status, error: result.body?.error});
    }
    check('invalid limit/offset values -> 400 invalid_limit / invalid_offset', invalidOk, JSON.stringify(invalidDetail));
    const maxPage = await list('limit=200');
    check(
      'limit=200 is accepted (largest page)',
      maxPage.status === 200 && maxPage.body?.limit === 200 && maxPage.body?.items?.length === total && maxPage.body?.hasMore === false,
      JSON.stringify({status: maxPage.status, count: maxPage.body?.items?.length, limit: maxPage.body?.limit}),
    );

    // ---- stable tiebreaker when received_at ties -----------------------------
    const tiedSubjects = ['Page 050', 'Page 051', 'Page 052', 'Page 053', 'Page 054'];
    const tiedIds = tiedSubjects.map(idOf);
    const tieStamp = Date.now() - 1_000_000;
    for (const id of tiedIds) db.prepare('UPDATE messages SET received_at = ? WHERE id = ?').run(tieStamp, id);
    const tiedFull = await list('limit=200');
    const tiedOrder = tiedFull.body.items.filter(item => tiedSubjects.includes(item.subject)).map(item => item.id);
    const expectedTieOrder = [...tiedIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const tiePages = [];
    for (let offset = 0; offset < total; offset += 7) {
      tiePages.push(...pageIds((await list(`limit=7&offset=${offset}`)).body));
    }
    check(
      'received_at ties are ordered by id DESC and paged without dup/skip',
      JSON.stringify(tiedOrder) === JSON.stringify(expectedTieOrder) &&
        tiePages.length === total &&
        new Set(tiePages).size === total &&
        JSON.stringify(tiePages) === JSON.stringify(pageIds(tiedFull.body)),
      JSON.stringify({tiedOrder, expectedTieOrder, paged: tiePages.length, unique: new Set(tiePages).size}),
    );

    // ---- tag filter pagination ------------------------------------------------
    for (const subject of ['Page 010', 'Page 020', 'Page 030']) {
      const tagged = await api(`/api/mail/messages/${idOf(subject)}/tags`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {tag: 'paged'},
      });
      requireCondition(tagged.status === 200, `tag ${subject}: ${JSON.stringify(tagged.body)}`);
    }
    const tagPage1 = await list('tag=paged&limit=2&offset=0');
    const tagPage2 = await list('tag=paged&limit=2&offset=2');
    const tagAll = await list('tag=paged&limit=100&offset=0');
    check(
      'tag filter pagination: total=3, 2 + 1 items, hasMore flips, tag=News-style normalisation still applies',
      tagPage1.body?.total === 3 &&
        tagPage1.body?.items?.length === 2 &&
        tagPage1.body?.hasMore === true &&
        tagPage2.body?.items?.length === 1 &&
        tagPage2.body?.hasMore === false &&
        tagAll.body?.items?.length === 3 &&
        [...pageIds(tagPage1.body), ...pageIds(tagPage2.body)].every(id => tagAll.body.items.some(item => item.id === id)) &&
        new Set([...pageIds(tagPage1.body), ...pageIds(tagPage2.body)]).size === 3,
      JSON.stringify({
        p1: {count: tagPage1.body?.items?.length, total: tagPage1.body?.total, more: tagPage1.body?.hasMore},
        p2: {count: tagPage2.body?.items?.length, more: tagPage2.body?.hasMore},
        all: tagAll.body?.items?.length,
      }),
    );
    const tagUpper = await list('tag=Paged&limit=1&offset=0');
    check('tag pagination normalises the filter (tag=Paged == tag=paged)', tagUpper.status === 200 && tagUpper.body?.total === 3 && tagUpper.body?.items?.length === 1);

    // ---- Starred pagination ---------------------------------------------------
    const starredIds = ['Page 040', 'Page 041', 'Page 042', 'Page 043'].map(idOf);
    const starResult = await api('/api/mail/batch', {method: 'POST', cookie: ownerCookie, body: {action: 'star', ids: starredIds}});
    requireCondition(starResult.status === 200 && starResult.body?.changed === 4, `star fixture: ${JSON.stringify(starResult.body)}`);
    const starPage1 = await list('folder=starred&limit=2&offset=0');
    const starPage2 = await list('folder=starred&limit=2&offset=2');
    const starConcatenated = [...pageIds(starPage1.body), ...pageIds(starPage2.body)];
    check(
      'Starred pagination: total=4, 2 + 2 items, hasMore true then false, no dup/skip',
      starPage1.body?.folder === 'starred' &&
        starPage1.body?.total === 4 &&
        starPage1.body?.items?.length === 2 &&
        starPage1.body?.hasMore === true &&
        starPage2.body?.items?.length === 2 &&
        starPage2.body?.hasMore === false &&
        starConcatenated.length === 4 &&
        new Set(starConcatenated).size === 4 &&
        starConcatenated.every(id => starredIds.includes(id)),
      JSON.stringify({p1: starPage1.body?.items?.length, p2: starPage2.body?.items?.length, total: starPage1.body?.total, ids: starConcatenated}),
    );

    // ---- other folders + folder-scoped totals ---------------------------------
    // Move three messages to Archive; flag one of them and move one flagged
    // message to Spam so the Starred total can prove folder scoping below.
    const archiveMoves = ['Page 001', 'Page 002', 'Page 003'].map(idOf);
    const moveResult = await api('/api/mail/batch', {
      method: 'POST',
      cookie: ownerCookie,
      body: {action: 'move', ids: archiveMoves, folder: 'archive'},
    });
    requireCondition(moveResult.status === 200 && moveResult.body?.changed === 3, `archive move: ${JSON.stringify(moveResult.body)}`);
    const archiveFlag = await api('/api/mail/batch', {
      method: 'POST',
      cookie: ownerCookie,
      body: {action: 'star', ids: [idOf('Page 002')]},
    });
    requireCondition(archiveFlag.status === 200, `archive star: ${JSON.stringify(archiveFlag.body)}`);
    const spamFlag = await api('/api/mail/batch', {
      method: 'POST',
      cookie: ownerCookie,
      body: {action: 'move', ids: [idOf('Page 043')], folder: 'spam'},
    });
    requireCondition(spamFlag.status === 200, `spam move: ${JSON.stringify(spamFlag.body)}`);

    const archivePage1 = await list('folder=archive&limit=2&offset=0');
    const archivePage2 = await list('folder=archive&limit=2&offset=2');
    const inboxAfterMoves = await list('folder=inbox&limit=1&offset=0');
    check(
      'Archive pagination + Inbox total after moves (3 archive: 2 + 1; Inbox total 103 = 107 - 3 archive - 1 spam)',
      archivePage1.body?.total === 3 &&
        archivePage1.body?.items?.length === 2 &&
        archivePage1.body?.hasMore === true &&
        archivePage2.body?.items?.length === 1 &&
        archivePage2.body?.hasMore === false &&
        inboxAfterMoves.body?.total === total - 4 &&
        inboxAfterMoves.body?.hasMore === true,
      JSON.stringify({
        archive: {p1: archivePage1.body?.items?.length, p2: archivePage2.body?.items?.length, total: archivePage1.body?.total},
        inboxTotal: inboxAfterMoves.body?.total,
      }),
    );
    const ownerStarred = await list('folder=starred&limit=100&offset=0');
    check(
      'owner Starred total counts flagged mail in every folder (5 = 3 inbox + 1 archive + 1 spam)',
      ownerStarred.body?.total === 5 && ownerStarred.body?.items?.length === 5 && ownerStarred.body?.hasMore === false,
      JSON.stringify({total: ownerStarred.body?.total, subjects: ownerStarred.body?.items?.map(item => item.subject)}),
    );

    // ---- folder-scoped grantee: totals/counts only cover visible folders ------
    const switchArchivist = await api('/api/mail/account', {
      method: 'POST',
      cookie: archivistCookie,
      body: {id: ownerId},
    });
    requireCondition(switchArchivist.status === 200, `archivist switch: ${JSON.stringify(switchArchivist.body)}`);
    const archivistAsOwner = combineCookies(archivistCookie, accountCookiePair(switchArchivist.response));
    const scopedArchive = await list('folder=archive&limit=1&offset=0', archivistAsOwner);
    const scopedInbox = await list('folder=inbox&limit=2&offset=0', archivistAsOwner);
    const scopedSpam = await list('folder=spam&limit=10&offset=0', archivistAsOwner);
    check(
      'folder-scoped grantee: granted folders paginate; ungranted Spam -> 403 folder_not_granted',
      scopedArchive.status === 200 &&
        scopedArchive.body?.total === 3 &&
        scopedArchive.body?.items?.length === 1 &&
        scopedArchive.body?.hasMore === true &&
        scopedInbox.status === 200 &&
        scopedInbox.body?.total === total - 4 &&
        scopedInbox.body?.items?.length === 2 &&
        scopedSpam.status === 403 &&
        scopedSpam.body?.reason === 'folder_not_granted',
      JSON.stringify({
        archive: {status: scopedArchive.status, total: scopedArchive.body?.total, count: scopedArchive.body?.items?.length},
        inbox: {status: scopedInbox.status, total: scopedInbox.body?.total},
        spam: {status: scopedSpam.status, reason: scopedSpam.body?.reason},
      }),
    );
    const scopedStarred1 = await list('folder=starred&limit=2&offset=0', archivistAsOwner);
    const scopedStarred2 = await list('folder=starred&limit=2&offset=2', archivistAsOwner);
    const scopedStarredIds = [...pageIds(scopedStarred1.body), ...pageIds(scopedStarred2.body)];
    check(
      'folder-scoped Starred total excludes flagged mail in ungranted folders (4 = 3 inbox + 1 archive; Spam hidden)',
      scopedStarred1.body?.total === 4 &&
        scopedStarred1.body?.items?.length === 2 &&
        scopedStarred1.body?.hasMore === true &&
        scopedStarred2.body?.items?.length === 2 &&
        scopedStarred2.body?.hasMore === false &&
        scopedStarredIds.length === 4 &&
        new Set(scopedStarredIds).size === 4 &&
        !scopedStarredIds.includes(idOf('Page 043')),
      JSON.stringify({
        p1: {total: scopedStarred1.body?.total, count: scopedStarred1.body?.items?.length, more: scopedStarred1.body?.hasMore},
        p2: {count: scopedStarred2.body?.items?.length, more: scopedStarred2.body?.hasMore},
        ids: scopedStarredIds,
      }),
    );

    // =========================================================================
    // Settings → Mail layout preference: GET/PUT /api/settings/mail
    // =========================================================================
    console.log('\n[settings/mail]');
    const mailPrefs = (cookie, body) =>
      body === undefined
        ? api('/api/settings/mail', {cookie})
        : api('/api/settings/mail', {method: 'PUT', cookie, body});

    // Unauthenticated.
    const unauthGet = await api('/api/settings/mail');
    const unauthPut = await api('/api/settings/mail', {method: 'PUT', body: {layout: 'split'}});
    check(
      'settings/mail: unauthenticated GET and PUT -> 401',
      unauthGet.status === 401 && unauthPut.status === 401,
      JSON.stringify({get: unauthGet.status, put: unauthPut.status}),
    );

    // Defaults.
    const defaultPrefs = await mailPrefs(ownerCookie);
    check(
      'settings/mail: default is gmail with defaults {layout:"gmail"} and updatedAt null',
      defaultPrefs.status === 200 &&
        defaultPrefs.body?.layout === 'gmail' &&
        defaultPrefs.body?.defaults?.layout === 'gmail' &&
        defaultPrefs.body?.updatedAt === null,
      JSON.stringify(defaultPrefs.body),
    );

    // Validation.
    const badJson = await api('/api/settings/mail', {method: 'PUT', cookie: ownerCookie, rawBody: '{nope'});
    const badBody = await mailPrefs(ownerCookie, ['split']);
    const badLayout = await mailPrefs(ownerCookie, {layout: 'grid'});
    const missingLayout = await mailPrefs(ownerCookie, {});
    const badTypes = await mailPrefs(ownerCookie, {layout: 2});
    check(
      'settings/mail: invalid JSON/body/layout -> 400 (invalid_json / invalid_body / invalid_layout)',
      badJson.status === 400 &&
        badJson.body?.error === 'invalid_json' &&
        badBody.status === 400 &&
        badBody.body?.error === 'invalid_body' &&
        badLayout.status === 400 &&
        badLayout.body?.error === 'invalid_layout' &&
        String(badLayout.body?.message).includes('gmail') &&
        String(badLayout.body?.message).includes('split') &&
        missingLayout.status === 400 &&
        missingLayout.body?.error === 'invalid_layout' &&
        badTypes.status === 400 &&
        badTypes.body?.error === 'invalid_layout',
      JSON.stringify([badJson, badBody, badLayout, missingLayout, badTypes].map(r => ({status: r.status, error: r.body?.error}))),
    );
    const stillDefault = await mailPrefs(ownerCookie);
    check('settings/mail: validation failures change nothing', stillDefault.body?.layout === 'gmail' && stillDefault.body?.updatedAt === null);

    // Save + persistence.
    const savedSplit = await mailPrefs(ownerCookie, {layout: 'split'});
    const reread = await mailPrefs(ownerCookie);
    check(
      'settings/mail: PUT split persists (same shape, updatedAt is a positive number)',
      savedSplit.status === 200 &&
        savedSplit.body?.layout === 'split' &&
        savedSplit.body?.defaults?.layout === 'gmail' &&
        typeof savedSplit.body?.updatedAt === 'number' &&
        savedSplit.body.updatedAt > 0 &&
        reread.body?.layout === 'split' &&
        reread.body?.updatedAt === savedSplit.body.updatedAt,
      JSON.stringify({saved: savedSplit.body, reread: reread.body}),
    );
    const savedGmail = await mailPrefs(ownerCookie, {layout: 'gmail'});
    check(
      'settings/mail: PUT gmail switches back and updates updatedAt',
      savedGmail.status === 200 &&
        savedGmail.body?.layout === 'gmail' &&
        savedGmail.body?.updatedAt >= savedSplit.body.updatedAt,
      JSON.stringify(savedGmail.body),
    );

    // Per-account independence via the signed acting-account cookie.
    const ownDefault = await mailPrefs(ownCookie);
    check(
      'settings/mail: another account (own session) starts from the gmail default',
      ownDefault.status === 200 && ownDefault.body?.layout === 'gmail' && ownDefault.body?.updatedAt === null,
      JSON.stringify(ownDefault.body),
    );
    const ownSplit = await mailPrefs(ownCookie, {layout: 'split'});
    const ownerStillGmail = await mailPrefs(ownerCookie);
    check(
      'settings/mail: saving split for account B leaves account A on gmail',
      ownSplit.status === 200 && ownSplit.body?.layout === 'split' && ownerStillGmail.body?.layout === 'gmail',
      JSON.stringify({own: ownSplit.body, owner: ownerStillGmail.body}),
    );

    const switchOwnerToOwn = await api('/api/mail/account', {
      method: 'POST',
      cookie: ownerCookie,
      body: {id: own.id},
    });
    requireCondition(switchOwnerToOwn.status === 200, `switch owner->own: ${JSON.stringify(switchOwnerToOwn.body)}`);
    const ownerAsOwn = combineCookies(ownerCookie, accountCookiePair(switchOwnerToOwn.response));
    const asOwn = await mailPrefs(ownerAsOwn);
    const ownBackToGmail = await mailPrefs(ownerAsOwn, {layout: 'gmail'});
    const ownerOriginal = await mailPrefs(ownerCookie);
    check(
      'settings/mail: acting-account switch reads/writes the switched mailbox layout only',
      asOwn.body?.layout === 'split' &&
        ownBackToGmail.body?.layout === 'gmail' &&
        ownerOriginal.body?.layout === 'gmail',
      JSON.stringify({asOwn: asOwn.body?.layout, ownAfter: ownBackToGmail.body?.layout, ownerOriginal: ownerOriginal.body?.layout}),
    );
    await api('/api/mail/account', {method: 'POST', cookie: ownerCookie, body: {id: null}});

    // Read-only grantee: GET works, PUT -> 403 read_only.
    const switchReader = await api('/api/mail/account', {
      method: 'POST',
      cookie: readerCookie,
      body: {id: ownerId},
    });
    requireCondition(switchReader.status === 200, `reader switch: ${JSON.stringify(switchReader.body)}`);
    const readerAsOwner = combineCookies(readerCookie, accountCookiePair(switchReader.response));
    const readerGet = await mailPrefs(readerAsOwner);
    const readerPut = await mailPrefs(readerAsOwner, {layout: 'split'});
    const ownerAfterReader = await mailPrefs(ownerCookie);
    check(
      'settings/mail: read-only grantee can read the layout but PUT -> 403 read_only (nothing saved)',
      readerGet.status === 200 &&
        readerGet.body?.layout === 'gmail' &&
        readerPut.status === 403 &&
        readerPut.body?.error === 'forbidden' &&
        readerPut.body?.reason === 'read_only' &&
        readerPut.body?.required === 'read_write' &&
        ownerAfterReader.body?.layout === 'gmail' &&
        ownerAfterReader.body?.updatedAt === ownerOriginal.body?.updatedAt,
      JSON.stringify({get: readerGet.body, put: readerPut.body, ownerAfter: ownerAfterReader.body?.layout}),
    );

    // Folder-scoped read_write grantee: may save the acting account's layout.
    const switchArchivist2 = await api('/api/mail/account', {
      method: 'POST',
      cookie: archivistCookie,
      body: {id: ownerId},
    });
    requireCondition(switchArchivist2.status === 200, `archivist switch 2: ${JSON.stringify(switchArchivist2.body)}`);
    const archivistAsOwner2 = combineCookies(archivistCookie, accountCookiePair(switchArchivist2.response));
    const archivistGet = await mailPrefs(archivistAsOwner2);
    const archivistPut = await mailPrefs(archivistAsOwner2, {layout: 'split'});
    const ownerAfterArchivist = await mailPrefs(ownerCookie);
    check(
      'settings/mail: folder-scoped read_write grantee may save; the acting account pref changes',
      archivistGet.status === 200 &&
        archivistPut.status === 200 &&
        archivistPut.body?.layout === 'split' &&
        ownerAfterArchivist.body?.layout === 'split',
      JSON.stringify({get: archivistGet.body?.layout, put: archivistPut.body?.layout, owner: ownerAfterArchivist.body?.layout}),
    );
    const restore = await mailPrefs(ownerCookie, {layout: 'gmail'});
    check('settings/mail: owner can restore the default gmail layout', restore.status === 200 && restore.body?.layout === 'gmail');

    // Final sanity: pagination still works after all the pref writes.
    const finalInbox = await list('folder=inbox&limit=50&offset=0');
    check(
      'final sanity: Inbox pagination still reports the shifted total (103) with hasMore',
      finalInbox.status === 200 &&
        finalInbox.body?.items?.length === 50 &&
        finalInbox.body?.total === total - 4 &&
        finalInbox.body?.hasMore === true,
      JSON.stringify({count: finalInbox.body?.items?.length, total: finalInbox.body?.total, hasMore: finalInbox.body?.hasMore}),
    );
  } finally {
    try {
      inbound?.close();
    } catch {
      // best effort
    }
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
    console.log(`\nPASS: all mail list pagination + settings checks succeeded (${RUN})`);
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
