#!/usr/bin/env node
/**
 * Server smoke for POST /api/mail/batch — the multi-select batch endpoint.
 *
 * Starts a disposable server (real auth, real SMTP inbound, SQLite) and drives
 * the endpoint over HTTP, asserting both responses and store state:
 *
 *   validation   invalid JSON/body/action/ids/folder, the 200-id cap, duplicate
 *                ids collapsing, unauthenticated 401.
 *   flags        read/unread + star/unstar: affected/changed counts, persisted
 *                flags, folder/unread/starred counts, CONDSTORE mod-seq bumps
 *                only when a flag actually changed (idempotent repeats do not
 *                bump).
 *   moves        move to folder, archive/spam/trash/delete shorthand, delete =
 *                move to Trash (never a hard delete), UID refresh, idempotent
 *                repeat (changed 0), mixed source folders, delete from Trash is
 *                a no-op.
 *   permissions  read-only account-wide grant -> 403 read_only, no partial
 *                write; folder-scoped read_write grant -> allowed in its
 *                folder, 403 folder_read_only for a read-only folder (whole
 *                batch rejected, nothing written), 403 folder_not_granted for
 *                an ungranted destination, messages in invisible folders are
 *                ignored (not revealed), delete from the granted folder works
 *                without Trash being granted.
 *   isolation    cross-account ids are ignored (affected 0, row untouched);
 *                mixed owner + foreign ids only touch the acting account's
 *                messages; the signed `morrow_account` switch cookie makes the
 *                batch act on the switched account.
 *
 * Run from the app directory:
 *
 *   node scripts/mail-batch-smoke.mjs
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
const DATA_DIR = path.join(APP_DIR, 'data', `mail-batch-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const ACCOUNT_COOKIE = 'morrow_account';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';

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
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'mail-batch-smoke');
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

/** `morrow_account=…` pair set by POST /api/mail/account, ready to send back. */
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
    check('owner setup succeeds', setup.status === 200, JSON.stringify(setup.body));
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(login.status === 200, `login failed: ${JSON.stringify(login.body)}`);
    const sessionToken = sessionTokenFromResponse(login.response);
    requireCondition(sessionToken.length > 0, 'login did not return a session cookie');
    const ownerCookie = `${SESSION_COOKIE}=${sessionToken}`;
    const owner = db.prepare('SELECT id, email, role FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing after setup');
    const ownerId = owner.id;

    // ---- extra accounts: read-only member, folder-scoped writer, solo ---------
    async function createMailbox(localPart, name) {
      const created = await api('/api/admin/mailboxes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {localPart, name},
      });
      requireCondition(created.status === 201, `mailbox ${localPart}: ${JSON.stringify(created.body)}`);
      return {id: created.body.item.id, email: created.body.item.address};
    }
    const reader = await createMailbox('reader', 'Read-only reader');
    const writer = await createMailbox('writer', 'Folder writer');
    const solo = await createMailbox('solo', 'Solo mailbox');
    const readerCookie = issueSession(db, reader.id);
    const writerCookie = issueSession(db, writer.id);

    // ---- inbound fixtures over real SMTP -------------------------------------
    inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    async function sendInbound({to, fromName = 'Batch Sender', fromEmail = 'batch@example.org', subject, text}) {
      await inbound.sendMail({
        from: `${fromName} <${fromEmail}>`,
        to,
        subject,
        text: text ?? `Body of ${subject}.`,
        envelope: {from: fromEmail, to},
      });
    }

    const ownerSubjects = [
      'Batch one',
      'Batch two',
      'Batch three',
      'Batch four',
      'Batch five',
      'Batch six',
      'Batch seven',
      'Batch eight',
    ];
    for (const subject of ownerSubjects) await sendInbound({to: OWNER_EMAIL, subject});
    await sendInbound({to: solo.email, subject: 'Solo only'});

    const rowOf = id =>
      db
        .prepare(
          `SELECT m.id AS id, m.seen AS seen, m.flagged AS flagged, m.mailbox_id AS mailbox_id,
                  m.uid AS uid, m.account_id AS account_id, mb.role AS role
             FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
            WHERE m.id = ?`,
        )
        .get(id);
    const idOf = subject => db.prepare('SELECT id FROM messages WHERE subject = ?').get(subject)?.id ?? null;
    const modseqOf = id =>
      Number(db.prepare('SELECT modseq FROM imap_message_modseq WHERE message_id = ?').get(id)?.modseq ?? 0);
    const modseqRowOf = id =>
      db.prepare('SELECT mailbox_id, modseq FROM imap_message_modseq WHERE message_id = ?').get(id) ?? null;
    const highestModseqOf = mailboxId =>
      Number(
        db.prepare('SELECT highest_modseq FROM imap_mailbox_modseq WHERE mailbox_id = ?').get(mailboxId)
          ?.highest_modseq ?? 0,
      );
    const expungeOf = (mailboxId, uid) =>
      db.prepare('SELECT modseq FROM imap_expunge_history WHERE mailbox_id = ? AND uid = ?').get(mailboxId, uid) ??
      null;

    let ids = {};
    for (let attempt = 0; attempt < 100; attempt += 1) {
      ids = Object.fromEntries(ownerSubjects.map(subject => [subject, idOf(subject)]));
      if (ownerSubjects.every(subject => ids[subject]) && idOf('Solo only')) break;
      await sleep(100);
    }
    requireCondition(
      ownerSubjects.every(subject => ids[subject]) && idOf('Solo only'),
      `inbound fixtures missing: ${JSON.stringify(ids)}`,
    );
    const M = n => ids[`Batch ${['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][n - 1]}`];
    const soloId = idOf('Solo only');
    check('all 8 owner fixtures + 1 solo fixture reached the store', true);

    // Move three fixtures out of the Inbox through the single-message routes so
    // the batch tests see mixed source folders.
    async function singleMove(id, folder) {
      const moved = await api(`/api/mail/message/${id}/move`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {folder},
      });
      requireCondition(moved.status === 200, `single move to ${folder}: ${JSON.stringify(moved.body)}`);
    }
    await singleMove(M(3), 'archive');
    await singleMove(M(4), 'spam');
    await singleMove(M(5), 'trash');

    const listOf = async (cookie, folder) => {
      const result = await api(`/api/mail/list?folder=${folder}`, {cookie});
      return result.body?.items ?? [];
    };
    const foldersOf = async cookie => (await api('/api/mail/folders', {cookie})).body;
    const batch = (body, cookie = ownerCookie) =>
      api('/api/mail/batch', {method: 'POST', cookie, body});

    const ownerInbox = await listOf(ownerCookie, 'inbox');
    check(
      'fixture layout: 5 in Inbox, 1 Archive, 1 Spam, 1 Trash',
      ownerInbox.length === 5 &&
        (await listOf(ownerCookie, 'archive')).length === 1 &&
        (await listOf(ownerCookie, 'spam')).length === 1 &&
        (await listOf(ownerCookie, 'trash')).length === 1,
      JSON.stringify({
        inbox: ownerInbox.length,
        archive: (await listOf(ownerCookie, 'archive')).length,
        spam: (await listOf(ownerCookie, 'spam')).length,
        trash: (await listOf(ownerCookie, 'trash')).length,
      }),
    );

    // ---- validation + auth ---------------------------------------------------
    const unauth = await api('/api/mail/batch', {method: 'POST', body: {action: 'read', ids: [M(1)]}});
    check('unauthenticated batch -> 401', unauth.status === 401 && unauth.body?.error === 'unauthenticated', JSON.stringify(unauth.body));

    const badJson = await batch(undefined, ownerCookie);
    check('missing body -> 400 invalid_json', badJson.status === 400 && badJson.body?.error === 'invalid_json', JSON.stringify(badJson.body));
    const rawBadJson = await api('/api/mail/batch', {method: 'POST', cookie: ownerCookie, rawBody: '{nope'});
    check('malformed JSON -> 400 invalid_json', rawBadJson.status === 400 && rawBadJson.body?.error === 'invalid_json', JSON.stringify(rawBadJson.body));
    const arrayBody = await batch([M(1)], ownerCookie);
    check('array body -> 400 invalid_body', arrayBody.status === 400 && arrayBody.body?.error === 'invalid_body', JSON.stringify(arrayBody.body));
    const badAction = await batch({action: 'explode', ids: [M(1)]}, ownerCookie);
    check(
      'unknown action -> 400 invalid_action (lists valid actions)',
      badAction.status === 400 && badAction.body?.error === 'invalid_action' && String(badAction.body?.message).includes('unread'),
      JSON.stringify(badAction.body),
    );
    const emptyIds = await batch({action: 'read', ids: []}, ownerCookie);
    check('empty ids -> 400 invalid_ids', emptyIds.status === 400 && emptyIds.body?.error === 'invalid_ids', JSON.stringify(emptyIds.body));
    const nonArrayIds = await batch({action: 'read', ids: 'nope'}, ownerCookie);
    check('non-array ids -> 400 invalid_ids', nonArrayIds.status === 400 && nonArrayIds.body?.error === 'invalid_ids', JSON.stringify(nonArrayIds.body));
    const nonStringId = await batch({action: 'read', ids: [M(1), 42]}, ownerCookie);
    check('non-string id -> 400 invalid_ids', nonStringId.status === 400 && nonStringId.body?.error === 'invalid_ids', JSON.stringify(nonStringId.body));
    const blankId = await batch({action: 'read', ids: ['   ']}, ownerCookie);
    check('blank id -> 400 invalid_ids', blankId.status === 400 && blankId.body?.error === 'invalid_ids', JSON.stringify(blankId.body));
    const tooMany = await batch(
      {action: 'read', ids: Array.from({length: 201}, (_, index) => `missing-${index}`)},
      ownerCookie,
    );
    check('201 ids -> 400 invalid_ids (cap 200)', tooMany.status === 400 && tooMany.body?.error === 'invalid_ids', JSON.stringify(tooMany.body));
    const missingFolder = await batch({action: 'move', ids: [M(1)]}, ownerCookie);
    check('move without folder -> 400 invalid_folder', missingFolder.status === 400 && missingFolder.body?.error === 'invalid_folder', JSON.stringify(missingFolder.body));
    const starredFolder = await batch({action: 'move', ids: [M(1)], folder: 'starred'}, ownerCookie);
    check('move to starred -> 400 invalid_folder', starredFolder.status === 400 && starredFolder.body?.error === 'invalid_folder', JSON.stringify(starredFolder.body));
    const bogusFolder = await batch({action: 'move', ids: [M(1)], folder: 'nope'}, ownerCookie);
    check('move to unknown folder -> 400 invalid_folder', bogusFolder.status === 400 && bogusFolder.body?.error === 'invalid_folder', JSON.stringify(bogusFolder.body));
    check(
      'validation failures changed nothing (Batch one still unread + Inbox)',
      rowOf(M(1))?.seen === 0 && rowOf(M(1))?.role === 'inbox',
      JSON.stringify(rowOf(M(1))),
    );

    // ---- read / unread (+ duplicate ids, modseq, idempotency) ----------------
    const modseqBefore1 = modseqOf(M(1));
    const modseqBefore2 = modseqOf(M(2));
    const readBatch = await batch({action: 'read', ids: [M(1), M(2), M(1)]});
    check(
      'read: duplicate ids collapse; affected 2, changed 2, ignored 0',
      readBatch.status === 200 &&
        readBatch.body?.ok === true &&
        readBatch.body?.action === 'read' &&
        readBatch.body?.affected === 2 &&
        readBatch.body?.changed === 2 &&
        readBatch.body?.ignored === 0 &&
        Array.isArray(readBatch.body?.ignoredIds) &&
        readBatch.body?.ignoredIds.length === 0,
      JSON.stringify(readBatch.body),
    );
    check(
      'read: both messages persisted as seen, Batch six still unread',
      rowOf(M(1))?.seen === 1 && rowOf(M(2))?.seen === 1 && rowOf(M(6))?.seen === 0,
      JSON.stringify({one: rowOf(M(1)), two: rowOf(M(2)), six: rowOf(M(6))}),
    );
    const modseqAfterRead1 = modseqOf(M(1));
    const modseqAfterRead2 = modseqOf(M(2));
    check(
      'read: a flag change bumps CONDSTORE mod-seq for each changed message',
      modseqAfterRead1 > modseqBefore1 && modseqAfterRead2 > modseqBefore2,
      JSON.stringify({before: [modseqBefore1, modseqBefore2], after: [modseqAfterRead1, modseqAfterRead2]}),
    );
    const readAgain = await batch({action: 'read', ids: [M(1), M(2)]});
    check(
      'read idempotent: affected 2, changed 0, no mod-seq bump',
      readAgain.status === 200 &&
        readAgain.body?.affected === 2 &&
        readAgain.body?.changed === 0 &&
        modseqOf(M(1)) === modseqAfterRead1 &&
        modseqOf(M(2)) === modseqAfterRead2,
      JSON.stringify({body: readAgain.body, modseq: [modseqOf(M(1)), modseqOf(M(2))]}),
    );
    const inboxAfterRead = await listOf(ownerCookie, 'inbox');
    check(
      'read: list reflects unread=false for both messages',
      inboxAfterRead.filter(item => [M(1), M(2)].includes(item.id)).every(item => item.unread === false),
      JSON.stringify(inboxAfterRead.filter(item => [M(1), M(2)].includes(item.id)).map(item => [item.id, item.unread])),
    );

    const unreadBatch = await batch({action: 'unread', ids: [M(1)]});
    check(
      'unread: affected 1, changed 1, flag + mod-seq updated',
      unreadBatch.status === 200 &&
        unreadBatch.body?.affected === 1 &&
        unreadBatch.body?.changed === 1 &&
        rowOf(M(1))?.seen === 0 &&
        modseqOf(M(1)) > modseqAfterRead1,
      JSON.stringify({body: unreadBatch.body, row: rowOf(M(1)), modseq: modseqOf(M(1))}),
    );
    const modseqAfterUnread = modseqOf(M(1));
    const unreadAgain = await batch({action: 'unread', ids: [M(1)]});
    check(
      'unread idempotent: changed 0, no mod-seq bump',
      unreadAgain.body?.affected === 1 &&
        unreadAgain.body?.changed === 0 &&
        modseqOf(M(1)) === modseqAfterUnread,
      JSON.stringify({body: unreadAgain.body, modseq: modseqOf(M(1))}),
    );

    // ---- star / unstar --------------------------------------------------------
    const foldersBeforeStar = await foldersOf(ownerCookie);
    const starBatch = await batch({action: 'star', ids: [M(1), M(2)]});
    const foldersAfterStar = await foldersOf(ownerCookie);
    check(
      'star: affected 2, changed 2, flags set, starred count +2',
      starBatch.status === 200 &&
        starBatch.body?.affected === 2 &&
        starBatch.body?.changed === 2 &&
        rowOf(M(1))?.flagged === 1 &&
        rowOf(M(2))?.flagged === 1 &&
        foldersAfterStar.starred === foldersBeforeStar.starred + 2,
      JSON.stringify({
        body: starBatch.body,
        starred: [foldersBeforeStar.starred, foldersAfterStar.starred],
        flags: [rowOf(M(1))?.flagged, rowOf(M(2))?.flagged],
      }),
    );
    const starAgain = await batch({action: 'star', ids: [M(1), M(2)]});
    check(
      'star idempotent: affected 2, changed 0',
      starAgain.status === 200 && starAgain.body?.affected === 2 && starAgain.body?.changed === 0,
      JSON.stringify(starAgain.body),
    );
    const unstarBatch = await batch({action: 'unstar', ids: [M(1)]});
    const foldersAfterUnstar = await foldersOf(ownerCookie);
    check(
      'unstar: affected 1, changed 1, flag cleared, starred count -1',
      unstarBatch.status === 200 &&
        unstarBatch.body?.affected === 1 &&
        unstarBatch.body?.changed === 1 &&
        rowOf(M(1))?.flagged === 0 &&
        rowOf(M(2))?.flagged === 1 &&
        foldersAfterUnstar.starred === foldersAfterStar.starred - 1,
      JSON.stringify({body: unstarBatch.body, flags: [rowOf(M(1))?.flagged, rowOf(M(2))?.flagged]}),
    );
    const unstarRest = await batch({action: 'unstar', ids: [M(2)]});
    check(
      'unstar: second message clears its star too (starred count returns to the start)',
      unstarRest.status === 200 &&
        unstarRest.body?.changed === 1 &&
        rowOf(M(2))?.flagged === 0 &&
        (await foldersOf(ownerCookie)).starred === foldersBeforeStar.starred,
      JSON.stringify({body: unstarRest.body, starred: (await foldersOf(ownerCookie)).starred}),
    );

    // ---- move / archive / spam / trash / delete ------------------------------
    const uidBeforeMove = rowOf(M(1))?.uid;
    const inboxMailboxId = rowOf(M(1))?.mailbox_id;
    const inboxHighestBeforeMove = highestModseqOf(inboxMailboxId);
    const oneModseqRowBeforeMove = modseqRowOf(M(1));
    const moveBatch = await batch({action: 'move', ids: [M(1), M(2)], folder: 'archive'});
    check(
      'move: affected 2, changed 2, folder=archive; fresh UID in the target folder',
      moveBatch.status === 200 &&
        moveBatch.body?.affected === 2 &&
        moveBatch.body?.changed === 2 &&
        moveBatch.body?.folder === 'archive' &&
        rowOf(M(1))?.role === 'archive' &&
        rowOf(M(2))?.role === 'archive' &&
        rowOf(M(1))?.uid !== uidBeforeMove,
      JSON.stringify({body: moveBatch.body, one: rowOf(M(1)), two: rowOf(M(2)), uidBeforeMove}),
    );
    const archiveMailboxId = rowOf(M(1))?.mailbox_id;
    const oneModseqRowAfterMove = modseqRowOf(M(1));
    const twoModseqRowAfterMove = modseqRowOf(M(2));
    const expungeRow = expungeOf(inboxMailboxId, uidBeforeMove);
    check(
      'move: CONDSTORE/QRESYNC synced — source expunge recorded, HIGHESTMODSEQ advanced, fresh mod-seq in target',
      archiveMailboxId !== inboxMailboxId &&
        expungeRow !== null &&
        Number(expungeRow.modseq) > inboxHighestBeforeMove &&
        highestModseqOf(inboxMailboxId) >= Number(expungeRow.modseq) &&
        oneModseqRowAfterMove?.mailbox_id === archiveMailboxId &&
        twoModseqRowAfterMove?.mailbox_id === archiveMailboxId &&
        Number(oneModseqRowAfterMove?.modseq) >= 1 &&
        highestModseqOf(archiveMailboxId) >= Number(oneModseqRowAfterMove?.modseq) &&
        Number(oneModseqRowBeforeMove?.modseq ?? 0) !== Number(oneModseqRowAfterMove?.modseq ?? 0),
      JSON.stringify({
        inboxMailboxId,
        archiveMailboxId,
        inboxHighestBeforeMove,
        inboxHighestAfterMove: highestModseqOf(inboxMailboxId),
        expungeRow,
        oneBefore: oneModseqRowBeforeMove,
        oneAfter: oneModseqRowAfterMove,
        twoAfter: twoModseqRowAfterMove,
        archiveHighest: highestModseqOf(archiveMailboxId),
      }),
    );
    check(
      'move: archive list has both, Inbox no longer does',
      (await listOf(ownerCookie, 'archive')).filter(item => [M(1), M(2)].includes(item.id)).length === 2 &&
        (await listOf(ownerCookie, 'inbox')).every(item => ![M(1), M(2)].includes(item.id)),
    );
    const moveAgain = await batch({action: 'move', ids: [M(1), M(2)], folder: 'archive'});
    check(
      'move idempotent: already in target -> affected 2, changed 0',
      moveAgain.status === 200 && moveAgain.body?.affected === 2 && moveAgain.body?.changed === 0,
      JSON.stringify(moveAgain.body),
    );
    const moveBack = await batch({action: 'move', ids: [M(1)], folder: 'inbox'});
    check(
      'move back to inbox works (changed 1)',
      moveBack.status === 200 && moveBack.body?.changed === 1 && rowOf(M(1))?.role === 'inbox',
      JSON.stringify({body: moveBack.body, role: rowOf(M(1))?.role}),
    );
    const archiveBatch = await batch({action: 'archive', ids: [M(1)]});
    check(
      'archive shorthand: affected 1, changed 1, folder=archive',
      archiveBatch.status === 200 &&
        archiveBatch.body?.changed === 1 &&
        archiveBatch.body?.folder === 'archive' &&
        rowOf(M(1))?.role === 'archive',
      JSON.stringify({body: archiveBatch.body, role: rowOf(M(1))?.role}),
    );
    const spamBatch = await batch({action: 'spam', ids: [M(2)]});
    check(
      'spam shorthand: affected 1, changed 1, folder=spam',
      spamBatch.status === 200 &&
        spamBatch.body?.changed === 1 &&
        spamBatch.body?.folder === 'spam' &&
        rowOf(M(2))?.role === 'spam',
      JSON.stringify({body: spamBatch.body, role: rowOf(M(2))?.role}),
    );
    const trashBatch = await batch({action: 'trash', ids: [M(2)]});
    check(
      'trash shorthand: affected 1, changed 1, folder=trash',
      trashBatch.status === 200 &&
        trashBatch.body?.changed === 1 &&
        trashBatch.body?.folder === 'trash' &&
        rowOf(M(2))?.role === 'trash',
      JSON.stringify({body: trashBatch.body, role: rowOf(M(2))?.role}),
    );
    const deleteAgain = await batch({action: 'delete', ids: [M(2)]});
    check(
      'delete of a message already in Trash: affected 1, changed 0 (idempotent)',
      deleteAgain.status === 200 &&
        deleteAgain.body?.affected === 1 &&
        deleteAgain.body?.changed === 0 &&
        rowOf(M(2))?.role === 'trash',
      JSON.stringify(deleteAgain.body),
    );
    const deleteInbox = await batch({action: 'delete', ids: [M(6)]});
    check(
      'delete = move to Trash (never a hard delete): Batch six now in Trash',
      deleteInbox.status === 200 &&
        deleteInbox.body?.changed === 1 &&
        deleteInbox.body?.folder === 'trash' &&
        rowOf(M(6))?.role === 'trash' &&
        rowOf(M(6)) !== undefined,
      JSON.stringify({body: deleteInbox.body, row: rowOf(M(6))}),
    );

    // ---- mixed folders in one batch ------------------------------------------
    // Batch one (archive, unread), Batch three (archive, unread), Batch four
    // (spam, unread), Batch two (trash, already read): one batch spans three
    // folders and includes an already-read message that must not be re-bumped.
    const modseqBeforeMixed1 = modseqOf(M(1));
    const modseqBeforeMixed3 = modseqOf(M(3));
    const modseqBeforeMixed2 = modseqOf(M(2));
    const mixedRead = await batch({action: 'read', ids: [M(1), M(3), M(4), M(2)]});
    check(
      'mixed folders: affected 4, changed 3 (Batch two already read), all now seen',
      mixedRead.status === 200 &&
        mixedRead.body?.affected === 4 &&
        mixedRead.body?.changed === 3 &&
        [M(1), M(3), M(4), M(2)].every(id => rowOf(id)?.seen === 1),
      JSON.stringify({body: mixedRead.body, seen: [M(1), M(3), M(4), M(2)].map(id => rowOf(id)?.seen)}),
    );
    check(
      'mixed folders: mod-seq bumped only for the messages whose flag changed',
      modseqOf(M(1)) > modseqBeforeMixed1 &&
        modseqOf(M(3)) > modseqBeforeMixed3 &&
        modseqOf(M(2)) === modseqBeforeMixed2,
      JSON.stringify({
        one: [modseqBeforeMixed1, modseqOf(M(1))],
        three: [modseqBeforeMixed3, modseqOf(M(3))],
        two: [modseqBeforeMixed2, modseqOf(M(2))],
      }),
    );
    const mixedAgain = await batch({action: 'read', ids: [M(1), M(3), M(4), M(2)]});
    check(
      'mixed folders idempotent: changed 0',
      mixedAgain.status === 200 && mixedAgain.body?.affected === 4 && mixedAgain.body?.changed === 0,
      JSON.stringify(mixedAgain.body),
    );

    // ---- cross-account isolation + acting-account switch ---------------------
    const soloBefore = rowOf(soloId);
    const foreignOnly = await batch({action: 'read', ids: [soloId]});
    check(
      'cross-account id is ignored: affected 0, ignored 1, foreign row untouched',
      foreignOnly.status === 200 &&
        foreignOnly.body?.affected === 0 &&
        foreignOnly.body?.changed === 0 &&
        foreignOnly.body?.ignored === 1 &&
        JSON.stringify(foreignOnly.body?.ignoredIds) === JSON.stringify([soloId]) &&
        rowOf(soloId)?.seen === soloBefore?.seen &&
        rowOf(soloId)?.flagged === soloBefore?.flagged,
      JSON.stringify({body: foreignOnly.body, before: soloBefore, after: rowOf(soloId)}),
    );
    const foreignMixed = await batch({action: 'read', ids: [M(8), soloId]});
    check(
      'mixed own + foreign ids: only the acting account message changes (affected 1, ignored 1)',
      foreignMixed.status === 200 &&
        foreignMixed.body?.affected === 1 &&
        foreignMixed.body?.changed === 1 &&
        foreignMixed.body?.ignored === 1 &&
        rowOf(M(8))?.seen === 1 &&
        rowOf(soloId)?.seen === soloBefore?.seen,
      JSON.stringify({body: foreignMixed.body, own: rowOf(M(8))?.seen, foreign: rowOf(soloId)?.seen}),
    );
    const ghost = await batch({action: 'read', ids: ['00000000-0000-4000-8000-000000000000']});
    check(
      'unknown id is ignored: affected 0, changed 0, ignored 1',
      ghost.status === 200 && ghost.body?.affected === 0 && ghost.body?.changed === 0 && ghost.body?.ignored === 1,
      JSON.stringify(ghost.body),
    );

    // Owner switches the acting account to Solo: the batch now acts on Solo's mail.
    const switchToSolo = await api('/api/mail/account', {
      method: 'POST',
      cookie: ownerCookie,
      body: {id: solo.id},
    });
    const soloAccountCookie = accountCookiePair(switchToSolo.response);
    requireCondition(switchToSolo.status === 200 && soloAccountCookie.length > 0, `switch to solo failed: ${JSON.stringify(switchToSolo.body)}`);
    const ownerAsSolo = combineCookies(ownerCookie, soloAccountCookie);
    const wrongAccount = await batch({action: 'read', ids: [M(7)]}, ownerAsSolo);
    check(
      'acting account switch: owner message id is ignored while acting as Solo',
      wrongAccount.status === 200 &&
        wrongAccount.body?.affected === 0 &&
        wrongAccount.body?.ignored === 1 &&
        wrongAccount.body?.account === solo.email,
      JSON.stringify(wrongAccount.body),
    );
    const soloRead = await batch({action: 'read', ids: [soloId]}, ownerAsSolo);
    check(
      'acting account switch: Solo message is updated while acting as Solo',
      soloRead.status === 200 &&
        soloRead.body?.affected === 1 &&
        soloRead.body?.changed === 1 &&
        soloRead.body?.account === solo.email &&
        rowOf(soloId)?.seen === 1,
      JSON.stringify({body: soloRead.body, row: rowOf(soloId)}),
    );
    await api('/api/mail/account', {method: 'POST', cookie: ownerCookie, body: {id: null}});

    // ---- permissions: read-only account-wide grant -> 403 --------------------
    const roGrant = await api(`/api/admin/accounts/${ownerId}/access`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {userId: reader.id, permission: 'read'},
    });
    requireCondition(roGrant.status === 201, `read-only grant: ${JSON.stringify(roGrant.body)}`);
    const switchReader = await api('/api/mail/account', {
      method: 'POST',
      cookie: readerCookie,
      body: {id: ownerId},
    });
    requireCondition(switchReader.status === 200, `reader switch failed: ${JSON.stringify(switchReader.body)}`);
    const readerAsOwner = combineCookies(readerCookie, accountCookiePair(switchReader.response));

    // Batch seven is still unread: a read-only grantee must not even flip a flag.
    const roRead = await batch({action: 'read', ids: [M(7)]}, readerAsOwner);
    check(
      'read-only account-wide grant: batch read -> 403 read_only, nothing changed',
      roRead.status === 403 &&
        roRead.body?.error === 'forbidden' &&
        roRead.body?.reason === 'read_only' &&
        roRead.body?.required === 'read_write' &&
        rowOf(M(7))?.seen === 0,
      JSON.stringify({body: roRead.body, seen: rowOf(M(7))?.seen}),
    );
    const roMove = await batch({action: 'move', ids: [M(7)], folder: 'archive'}, readerAsOwner);
    check(
      'read-only grant: batch move -> 403 read_only, message stays in Inbox',
      roMove.status === 403 && roMove.body?.reason === 'read_only' && rowOf(M(7))?.role === 'inbox',
      JSON.stringify({body: roMove.body, role: rowOf(M(7))?.role}),
    );
    const roUnknown = await batch({action: 'read', ids: ['no-such-id']}, readerAsOwner);
    check(
      'read-only grant: 403 even before id resolution (ignored ids are not reported)',
      roUnknown.status === 403 && roUnknown.body?.reason === 'read_only',
      JSON.stringify(roUnknown.body),
    );

    // ---- permissions: folder-scoped writer (Inbox read_write, Archive read) ---
    const writerInboxGrant = await api(`/api/admin/accounts/${ownerId}/access`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {userId: writer.id, permission: 'read_write', folder: 'inbox'},
    });
    requireCondition(writerInboxGrant.status === 201, `writer inbox grant: ${JSON.stringify(writerInboxGrant.body)}`);
    const writerArchiveGrant = await api(`/api/admin/accounts/${ownerId}/access`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {userId: writer.id, permission: 'read', folder: 'archive'},
    });
    requireCondition(writerArchiveGrant.status === 201, `writer archive grant: ${JSON.stringify(writerArchiveGrant.body)}`);
    const switchWriter = await api('/api/mail/account', {
      method: 'POST',
      cookie: writerCookie,
      body: {id: ownerId},
    });
    requireCondition(switchWriter.status === 200, `writer switch failed: ${JSON.stringify(switchWriter.body)}`);
    const writerAsOwner = combineCookies(writerCookie, accountCookiePair(switchWriter.response));

    // Make sure the archive message is unread and the inbox message is unread.
    await batch({action: 'unread', ids: [M(3)]});
    await batch({action: 'unread', ids: [M(8)]});
    check(
      'writer fixture: Batch three (archive) and Batch eight (inbox) are unread',
      rowOf(M(3))?.seen === 0 && rowOf(M(8))?.seen === 0 && rowOf(M(3))?.role === 'archive' && rowOf(M(8))?.role === 'inbox',
      JSON.stringify([rowOf(M(3)), rowOf(M(8))]),
    );

    const writerMixed = await batch({action: 'read', ids: [M(8), M(3)]}, writerAsOwner);
    check(
      'folder-scoped writer: mixed writable + read-only archive -> 403 folder_read_only, no partial write',
      writerMixed.status === 403 &&
        writerMixed.body?.error === 'forbidden' &&
        writerMixed.body?.reason === 'folder_read_only' &&
        writerMixed.body?.messageId === M(3) &&
        rowOf(M(8))?.seen === 0 &&
        rowOf(M(3))?.seen === 0,
      JSON.stringify({body: writerMixed.body, seen: [rowOf(M(8))?.seen, rowOf(M(3))?.seen]}),
    );
    const writerArchiveOnly = await batch({action: 'read', ids: [M(3)]}, writerAsOwner);
    check(
      'folder-scoped writer: archive message (read grant) -> 403 folder_read_only',
      writerArchiveOnly.status === 403 && writerArchiveOnly.body?.reason === 'folder_read_only',
      JSON.stringify(writerArchiveOnly.body),
    );
    const writerInboxRead = await batch({action: 'read', ids: [M(8)]}, writerAsOwner);
    check(
      'folder-scoped writer: read in granted Inbox succeeds (affected 1, changed 1)',
      writerInboxRead.status === 200 &&
        writerInboxRead.body?.affected === 1 &&
        writerInboxRead.body?.changed === 1 &&
        rowOf(M(8))?.seen === 1 &&
        writerInboxRead.body?.account === OWNER_EMAIL,
      JSON.stringify({body: writerInboxRead.body, seen: rowOf(M(8))?.seen}),
    );
    const writerMoveArchive = await batch({action: 'move', ids: [M(8)], folder: 'archive'}, writerAsOwner);
    check(
      'folder-scoped writer: move to read-only Archive -> 403 folder_read_only, stays in Inbox',
      writerMoveArchive.status === 403 &&
        writerMoveArchive.body?.reason === 'folder_read_only' &&
        writerMoveArchive.body?.folder === 'archive' &&
        rowOf(M(8))?.role === 'inbox',
      JSON.stringify({body: writerMoveArchive.body, role: rowOf(M(8))?.role}),
    );
    const writerMoveSpam = await batch({action: 'move', ids: [M(8)], folder: 'spam'}, writerAsOwner);
    check(
      'folder-scoped writer: move to ungranted Spam -> 403 folder_not_granted, stays in Inbox',
      writerMoveSpam.status === 403 &&
        writerMoveSpam.body?.reason === 'folder_not_granted' &&
        rowOf(M(8))?.role === 'inbox',
      JSON.stringify({body: writerMoveSpam.body, role: rowOf(M(8))?.role}),
    );
    const writerHiddenSpam = await batch({action: 'read', ids: [M(4)]}, writerAsOwner);
    check(
      'folder-scoped writer: message in ungranted Spam is treated as not found (affected 0, ignored 1)',
      writerHiddenSpam.status === 200 &&
        writerHiddenSpam.body?.affected === 0 &&
        writerHiddenSpam.body?.changed === 0 &&
        writerHiddenSpam.body?.ignored === 1 &&
        rowOf(M(4))?.seen === 1,
      JSON.stringify({body: writerHiddenSpam.body, seen: rowOf(M(4))?.seen}),
    );
    const writerMixedIntoInbox = await batch({action: 'read', ids: [M(7), M(3)]}, writerAsOwner);
    check(
      'folder-scoped writer: visible inbox + read-only archive -> 403, inbox message untouched',
      writerMixedIntoInbox.status === 403 &&
        writerMixedIntoInbox.body?.reason === 'folder_read_only' &&
        rowOf(M(7))?.seen === 0,
      JSON.stringify({body: writerMixedIntoInbox.body, seen: rowOf(M(7))?.seen}),
    );
    // Delete only needs the source folder: Trash is not granted to the writer.
    const writerDelete = await batch({action: 'delete', ids: [M(8)]}, writerAsOwner);
    check(
      'folder-scoped writer: delete from granted Inbox works without Trash being granted',
      writerDelete.status === 200 &&
        writerDelete.body?.affected === 1 &&
        writerDelete.body?.changed === 1 &&
        writerDelete.body?.folder === 'trash' &&
        rowOf(M(8))?.role === 'trash',
      JSON.stringify({body: writerDelete.body, role: rowOf(M(8))?.role}),
    );
    const writerAfterDelete = await batch({action: 'move', ids: [M(8)], folder: 'inbox'}, writerAsOwner);
    check(
      'folder-scoped writer: their own deleted message now lives in ungranted Trash -> ignored',
      writerAfterDelete.status === 200 &&
        writerAfterDelete.body?.affected === 0 &&
        writerAfterDelete.body?.ignored === 1 &&
        rowOf(M(8))?.role === 'trash',
      JSON.stringify({body: writerAfterDelete.body, role: rowOf(M(8))?.role}),
    );

    // ---- final state sanity ---------------------------------------------------
    const ownerTrash = await listOf(ownerCookie, 'trash');
    const ownerSpam = await listOf(ownerCookie, 'spam');
    check(
      'final Trash/Spam lists contain the moved fixtures (nothing hard-deleted)',
      [M(2), M(5), M(6), M(8)].every(id => ownerTrash.some(item => item.id === id)) &&
        ownerSpam.some(item => item.id === M(4)) &&
        ownerTrash.length === 4 &&
        ownerSpam.length === 1,
      JSON.stringify({
        trash: ownerTrash.map(item => item.id),
        spam: ownerSpam.map(item => item.id),
        expected: [M(2), M(5), M(6), M(8), M(4)],
      }),
    );
    const finalFolders = await foldersOf(ownerCookie);
    const starredFinal = finalFolders.starred;
    check(
      'folder counts reflect the batch history (starred 0, counts consistent)',
      starredFinal === 0 && Array.isArray(finalFolders.items),
      JSON.stringify({starred: starredFinal, items: finalFolders.items.map(item => [item.key, item.count, item.unread])}),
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
    console.log(`\nPASS: all mail batch checks succeeded (${RUN})`);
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
