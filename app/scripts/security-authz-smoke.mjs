#!/usr/bin/env node
/**
 * Server smoke for the security authorization fixes.
 *
 * Starts a disposable server (real auth, real SMTP inbound, SQLite) and drives
 * the HTTP API, asserting both responses and store state:
 *
 *   folder IDOR     a folder-only grantee (Inbox read) sees only the readable
 *                   copies of a mixed-folder thread; a thread that lives only in
 *                   an ungranted folder is 404; attachment list, JSON, raw,
 *                   streamed and inline reads of an ungranted message are 404
 *                   while the same reads inside the grant work; drafts outside
 *                   the Drafts grant are 404 for GET/PUT/DELETE, POST is 403
 *                   folder_not_granted, and the draft is untouched; a Drafts
 *                   read grant allows GET but not PUT/DELETE (403
 *                   folder_read_only); a Drafts read_write grant can create,
 *                   edit and delete drafts; account-wide read and owner/admin
 *                   keep full thread/attachment/draft access.
 *   owner guard     a non-owner admin cannot set the owner's password, invite
 *                   or reset the owner, or disable/delete the owner account
 *                   (403 owner_protected); the last enabled owner cannot be
 *                   disabled or deleted even by the owner (409 last_owner);
 *                   the owner can still manage self; the admin still manages
 *                   non-owner accounts.
 *   backup/restore  GET /api/admin/backup and POST /api/admin/restore are
 *                   owner-only (admin 403); the owner export streams NDJSON and
 *                   a dry-run restore of that export reports ok.
 *   password policy self-service password change requires the current password
 *                   for owner and admin too (400 old_password_required, 401
 *                   invalid_credentials); every password set (admin), reset-link
 *                   redemption and invite-link redemption revokes all app
 *                   passwords and all agent tokens for the account and ends
 *                   other sessions.
 *
 * Run from the app directory:
 *
 *   node scripts/security-authz-smoke.mjs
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
const DATA_DIR = path.join(APP_DIR, 'data', `security-authz-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';

const OWNER_EMAIL = 'owner@security.test';
const OWNER_NAME = 'Security Owner';
const OWNER_PASSWORD = 'owner-pass-1234';
const OWNER_NEW_PASSWORD = 'owner-new-pass-5678';

const ADMIN_PASSWORD = 'admin-pass-1234';
const ADMIN_NEW_PASSWORD = 'admin-new-pass-5678';

const VICTIM_TEMP_PASSWORD = 'victim-temp-pass-123';
const VICTIM_ADMIN_PASSWORD = 'victim-admin-pass-456';
const VICTIM_RESET_PASSWORD = 'victim-reset-pass-789';
const VICTIM_INVITE_PASSWORD = 'victim-invite-pass-012';

// Minimal 1x1 PNG: enough for the inline-image path (raster MIME only).
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nZ8AAAAASUVORK5CYII=',
  'base64',
);
// A second distinct PNG: the attachment store is content-addressed and keeps the
// first writer's filename for identical bytes, so the two fixtures must differ.
const PNG_BYTES_ALT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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
  ).run(
    randomUUID(),
    accountId,
    hashToken(token),
    now,
    now + 24 * 60 * 60 * 1000,
    '127.0.0.1',
    'security-authz-smoke',
  );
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

function sessionCookieFromResponse(response) {
  const token = sessionTokenFromResponse(response);
  return token ? `${SESSION_COOKIE}=${token}` : '';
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
  console.log(
    `disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`,
  );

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
  const serverExited = new Promise(resolve =>
    server.once('exit', (code, signal) => resolve({code, signal})),
  );

  let db = null;
  let inbound = null;
  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const api = async (
      pathname,
      {method = 'GET', body, cookie, headers = {}, rawBody} = {},
    ) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if ((body !== undefined || rawBody !== undefined) && !requestHeaders['content-type']) {
        requestHeaders['content-type'] = 'application/json';
      }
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

    const fetchBinary = async (pathname, {cookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      const response = await fetch(`${appUrl}${pathname}`, {headers: requestHeaders});
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {status: response.status, headers: response.headers, bytes};
    };

    // ---- owner setup + login -------------------------------------------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD, name: OWNER_NAME},
    });
    check('owner setup succeeds', setup.status === 200, JSON.stringify(setup.body));

    const ownerLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(ownerLogin.status === 200, `owner login failed: ${JSON.stringify(ownerLogin.body)}`);
    let ownerCookie = sessionCookieFromResponse(ownerLogin.response);
    requireCondition(ownerCookie.length > 0, 'owner login returned no session cookie');

    const ownerRow = db
      .prepare('SELECT id, email, role, disabled FROM accounts WHERE email = ?')
      .get(OWNER_EMAIL);
    requireCondition(ownerRow, 'owner row missing after setup');
    const ownerId = ownerRow.id;

    // ---- extra accounts: admin, folder grantees, victim ----------------------
    async function createMailbox(localPart, name) {
      const created = await api('/api/admin/mailboxes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {localPart, name},
      });
      requireCondition(
        created.status === 201,
        `mailbox ${localPart}: HTTP ${created.status} ${JSON.stringify(created.body)}`,
      );
      return {id: created.body.item.id, email: created.body.item.address};
    }

    const adminTarget = await createMailbox('admin-target', 'Admin target');
    const adminAccount = await createMailbox('admin', 'Security admin');
    const inboxReader = await createMailbox('inbox-reader', 'Inbox reader');
    const draftsReader = await createMailbox('drafts-reader', 'Drafts reader');
    const draftsWriter = await createMailbox('drafts-writer', 'Drafts writer');
    const accountReader = await createMailbox('account-reader', 'Account reader');
    const victim = await createMailbox('victim', 'Victim');

    // No role-assignment API exists; promote the test admin directly, as an
    // operator would do for an existing installation.
    db.prepare("UPDATE accounts SET role = 'admin' WHERE id = ?").run(adminAccount.id);

    // Owner sets the admin's password, then the admin signs in.
    const adminSetOwnerPass = await api(`/api/admin/accounts/${adminAccount.id}/password`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: ADMIN_PASSWORD},
    });
    check(
      'owner can set a non-owner admin password',
      adminSetOwnerPass.status === 200 && adminSetOwnerPass.body?.role === 'admin',
      JSON.stringify(adminSetOwnerPass.body),
    );
    const adminLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: adminAccount.email, password: ADMIN_PASSWORD},
    });
    requireCondition(adminLogin.status === 200, `admin login failed: ${JSON.stringify(adminLogin.body)}`);
    let adminCookie = sessionCookieFromResponse(adminLogin.response);
    requireCondition(adminCookie.length > 0, 'admin login returned no session cookie');

    // ---- inbound fixtures ----------------------------------------------------
    inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });

    async function sendInbound({
      to = OWNER_EMAIL,
      subject,
      text,
      inReplyTo,
      references,
      attachments,
    }) {
      const message = {
        from: 'Security Sender <sender@example.org>',
        to,
        subject,
        text: text ?? `Body of ${subject}.`,
        envelope: {from: 'sender@example.org', to},
      };
      if (inReplyTo) message.inReplyTo = inReplyTo;
      if (references) message.references = references;
      if (attachments) message.attachments = attachments;
      await inbound.sendMail(message);
    }

    async function waitForMessage(where, ...params) {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const row = db
          .prepare(
            `SELECT m.id, m.message_id, m.thread_id, m.account_id, mb.role AS mailbox_role
               FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
              WHERE ${where}`,
          )
          .get(...params);
        if (row) return row;
        await sleep(100);
      }
      throw new Error(`message not found: ${where} ${JSON.stringify(params)}`);
    }

    async function moveToArchive(messageId) {
      const moved = await api(`/api/mail/message/${messageId}/move`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {folder: 'archive'},
      });
      requireCondition(moved.status === 200, `move ${messageId} to archive: ${JSON.stringify(moved.body)}`);
    }

    // Thread spanning Archive (root) and Inbox (reply): a folder-only Inbox
    // grantee must only get the reply.
    await sendInbound({to: OWNER_EMAIL, subject: 'Thread root', text: 'Root body.'});
    const rootRow = await waitForMessage('m.subject = ?', 'Thread root');
    await moveToArchive(rootRow.id);
    await sendInbound({
      to: OWNER_EMAIL,
      subject: 'Re: Thread root',
      text: 'Reply body.',
      inReplyTo: rootRow.message_id,
      references: rootRow.message_id,
    });
    const replyRow = await waitForMessage('m.subject = ?', 'Re: Thread root');
    const threadId = replyRow.thread_id ?? rootRow.message_id;
    const rootAfterMove = db
      .prepare(
        `SELECT m.id, m.mailbox_id, mb.role AS mailbox_role
           FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE m.id = ?`,
      )
      .get(rootRow.id);
    check(
      'reply threads under the root Message-ID (mixed-folder thread fixture)',
      threadId === rootRow.message_id &&
        replyRow.mailbox_role === 'inbox' &&
        rootAfterMove?.mailbox_role === 'archive',
      JSON.stringify({
        threadId,
        rootMessageId: rootRow.message_id,
        rootMailbox: rootAfterMove?.mailbox_role,
        replyMailbox: replyRow.mailbox_role,
      }),
    );
    requireCondition(
      threadId === rootRow.message_id &&
        replyRow.mailbox_role === 'inbox' &&
        rootAfterMove?.mailbox_role === 'archive',
      'mixed-folder thread fixture was not built as expected',
    );

    // A thread that lives only in Archive (for the ungranted-thread 404).
    await sendInbound({to: OWNER_EMAIL, subject: 'Archive only', text: 'Only in archive.'});
    const archiveOnlyRow = await waitForMessage('m.subject = ?', 'Archive only');
    await moveToArchive(archiveOnlyRow.id);

    // Attachments: one message in Inbox (readable) and one in Archive (hidden).
    await sendInbound({
      to: OWNER_EMAIL,
      subject: 'Inbox attachment',
      text: 'Inbox files.',
      attachments: [
        {filename: 'notes.txt', content: 'hello notes', contentType: 'text/plain'},
        {filename: 'pixel.png', content: PNG_BYTES, contentType: 'image/png'},
      ],
    });
    const inboxAttachmentRow = await waitForMessage('m.subject = ?', 'Inbox attachment');

    await sendInbound({
      to: OWNER_EMAIL,
      subject: 'Archive attachment',
      text: 'Archive files.',
      attachments: [
        {filename: 'secret.txt', content: 'top secret attachment', contentType: 'text/plain'},
        {filename: 'chart.png', content: PNG_BYTES_ALT, contentType: 'image/png'},
      ],
    });
    const archiveAttachmentRow = await waitForMessage('m.subject = ?', 'Archive attachment');
    await moveToArchive(archiveAttachmentRow.id);

    // Draft in the owner's Drafts mailbox (created through the real API).
    const draftCreate = await api('/api/mail/drafts', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        to: 'friend@example.org',
        cc: 'copy@example.org',
        bcc: 'hidden@example.org',
        subject: 'Security draft',
        text: 'Draft body',
        html: '<p>Draft body</p>',
      },
    });
    check('owner can create a draft', draftCreate.status === 201 && draftCreate.body?.ok === true, JSON.stringify(draftCreate.body));
    const draftId = draftCreate.body?.id;
    requireCondition(typeof draftId === 'string' && draftId.length > 0, 'draft id missing');

    // ---- folder grants (all on the owner's mailbox) --------------------------
    async function grant(userId, permission, folder) {
      const body = folder === undefined ? {userId, permission} : {userId, permission, folder};
      const result = await api(`/api/admin/accounts/${ownerId}/access`, {
        method: 'POST',
        cookie: ownerCookie,
        body,
      });
      requireCondition(
        result.status === 201,
        `grant ${folder ?? 'account-wide'} ${permission}: HTTP ${result.status} ${JSON.stringify(result.body)}`,
      );
      return result;
    }

    await grant(inboxReader.id, 'read', 'inbox');
    await grant(draftsReader.id, 'read', 'drafts');
    await grant(draftsWriter.id, 'read_write', 'drafts');
    await grant(accountReader.id, 'read');

    async function switchToOwner(sessionCookie, label) {
      const switched = await api('/api/mail/account', {
        method: 'POST',
        cookie: sessionCookie,
        body: {id: ownerId},
      });
      requireCondition(
        switched.status === 200,
        `${label} switch to owner failed: HTTP ${switched.status} ${JSON.stringify(switched.body)}`,
      );
      const pair = accountCookiePair(switched.response);
      requireCondition(pair.length > 0, `${label} switch returned no account cookie`);
      return combineCookies(sessionCookie, pair);
    }

    const inboxReaderAsOwner = await switchToOwner(issueSession(db, inboxReader.id), 'inboxReader');
    const draftsReaderAsOwner = await switchToOwner(issueSession(db, draftsReader.id), 'draftsReader');
    const draftsWriterAsOwner = await switchToOwner(issueSession(db, draftsWriter.id), 'draftsWriter');
    const accountReaderAsOwner = await switchToOwner(issueSession(db, accountReader.id), 'accountReader');
    const adminAsOwner = await switchToOwner(adminCookie, 'admin');

    // Attachment indexes are looked up as the owner, not assumed.
    const ownerInboxAttList = await api(`/api/mail/message/${inboxAttachmentRow.id}/attachments`, {
      cookie: ownerCookie,
    });
    const ownerArchiveAttList = await api(`/api/mail/message/${archiveAttachmentRow.id}/attachments`, {
      cookie: ownerCookie,
    });
    const attachmentByName = (listBody, filename) =>
      (listBody?.attachments ?? []).find(item => item.filename === filename) ?? null;
    const inboxTxt = attachmentByName(ownerInboxAttList.body, 'notes.txt');
    const inboxPng = attachmentByName(ownerInboxAttList.body, 'pixel.png');
    const archiveTxt = attachmentByName(ownerArchiveAttList.body, 'secret.txt');
    const archivePng = attachmentByName(ownerArchiveAttList.body, 'chart.png');
    check(
      'owner attachment lists expose both parts of each fixture message',
      ownerInboxAttList.status === 200 &&
        ownerInboxAttList.body?.count === 2 &&
        inboxTxt !== null &&
        inboxPng !== null &&
        ownerArchiveAttList.status === 200 &&
        ownerArchiveAttList.body?.count === 2 &&
        archiveTxt !== null &&
        archivePng !== null,
      JSON.stringify({
        inbox: ownerInboxAttList.body?.attachments?.map(a => a.filename),
        archive: ownerArchiveAttList.body?.attachments?.map(a => a.filename),
      }),
    );
    requireCondition(
      inboxTxt !== null && inboxPng !== null && archiveTxt !== null && archivePng !== null,
      'attachment fixtures missing from the owner attachment lists',
    );

    // =========================================================================
    // 1. Folder-scoped IDOR: owner/account-wide/admin keep full access first,
    //    then the folder-only grantees are checked inside and outside the grant.
    // =========================================================================
    console.log('\n[1] Folder-scoped thread, attachment and draft access');

    const ownerThread = await api(`/api/mail/thread/${encodeURIComponent(threadId)}`, {
      cookie: ownerCookie,
    });
    const ownerThreadIds = (ownerThread.body?.messages ?? []).map(item => item.id);
    check(
      'owner still gets the whole mixed-folder thread',
      ownerThread.status === 200 &&
        ownerThread.body?.count === 2 &&
        ownerThreadIds.includes(rootRow.id) &&
        ownerThreadIds.includes(replyRow.id),
      JSON.stringify({status: ownerThread.status, ids: ownerThreadIds}),
    );

    const ownerArchiveOnlyThread = await api(
      `/api/mail/thread/${encodeURIComponent(archiveOnlyRow.message_id)}`,
      {cookie: ownerCookie},
    );
    check(
      'owner still reads an Archive-only thread',
      ownerArchiveOnlyThread.status === 200 && ownerArchiveOnlyThread.body?.count === 1,
      JSON.stringify(ownerArchiveOnlyThread.body),
    );

    const ownerArchiveRaw = await fetchBinary(
      `/api/mail/message/${archiveAttachmentRow.id}/attachments/${archiveTxt.index}?download=1`,
      {cookie: ownerCookie},
    );
    check(
      'owner still downloads an Archive attachment',
      ownerArchiveRaw.status === 200 &&
        Buffer.from(ownerArchiveRaw.bytes).toString('utf8') === 'top secret attachment',
      `status=${ownerArchiveRaw.status}`,
    );

    const ownerDraft = await api(`/api/mail/drafts/${draftId}`, {cookie: ownerCookie});
    check(
      'owner still reopens the draft',
      ownerDraft.status === 200 && ownerDraft.body?.subject === 'Security draft',
      JSON.stringify(ownerDraft.body),
    );

    // ---- Inbox-only grantee ---------------------------------------------------
    const irThread = await api(`/api/mail/thread/${encodeURIComponent(threadId)}`, {
      cookie: inboxReaderAsOwner,
    });
    const irThreadIds = (irThread.body?.messages ?? []).map(item => item.id);
    const irThreadFolders = (irThread.body?.messages ?? []).map(item => item.folder);
    check(
      'folder-only grantee: mixed-folder thread returns only the readable Inbox copy',
      irThread.status === 200 &&
        irThread.body?.count === 1 &&
        irThreadIds.length === 1 &&
        irThreadIds[0] === replyRow.id &&
        irThreadFolders[0] === 'inbox' &&
        !irThreadIds.includes(rootRow.id),
      JSON.stringify({status: irThread.status, count: irThread.body?.count, ids: irThreadIds, folders: irThreadFolders}),
    );

    const irRootIdThread = await api(`/api/mail/thread/${encodeURIComponent(rootRow.id)}`, {
      cookie: inboxReaderAsOwner,
    });
    check(
      'folder-only grantee: thread requested via the hidden root id still returns only readable copies',
      irRootIdThread.status === 200 &&
        irRootIdThread.body?.count === 1 &&
        irRootIdThread.body?.messages?.[0]?.id === replyRow.id,
      JSON.stringify(irRootIdThread.body),
    );

    const irArchiveOnlyThread = await api(
      `/api/mail/thread/${encodeURIComponent(archiveOnlyRow.message_id)}`,
      {cookie: inboxReaderAsOwner},
    );
    check(
      'folder-only grantee: thread living only in an ungranted folder -> 404 not_found',
      irArchiveOnlyThread.status === 404 && irArchiveOnlyThread.body?.error === 'not_found',
      JSON.stringify(irArchiveOnlyThread.body),
    );

    const irHiddenList = await api(`/api/mail/message/${archiveAttachmentRow.id}/attachments`, {
      cookie: inboxReaderAsOwner,
    });
    check(
      'folder-only grantee: attachment metadata list of an ungranted message -> 404 not_found',
      irHiddenList.status === 404 && irHiddenList.body?.error === 'not_found',
      JSON.stringify(irHiddenList.body),
    );

    const irHiddenJson = await api(
      `/api/mail/message/${archiveAttachmentRow.id}/attachments/${archiveTxt.index}`,
      {cookie: inboxReaderAsOwner},
    );
    check(
      'folder-only grantee: base64 attachment read of an ungranted message -> 404 not_found',
      irHiddenJson.status === 404 && irHiddenJson.body?.error === 'not_found',
      JSON.stringify(irHiddenJson.body),
    );

    const hiddenVariants = [
      ['raw attachment download', `?download=1`],
      ['streamed attachment download', `?download=1&stream=1`],
      ['inline image attachment', `?inline=1`],
    ];
    for (const [label, query] of hiddenVariants) {
      const index = label === 'inline image attachment' ? archivePng.index : archiveTxt.index;
      const result = await fetchBinary(
        `/api/mail/message/${archiveAttachmentRow.id}/attachments/${index}${query}`,
        {cookie: inboxReaderAsOwner},
      );
      check(
        `folder-only grantee: ${label} of an ungranted message -> 404`,
        result.status === 404,
        `status=${result.status}`,
      );
    }

    const irInboxList = await api(`/api/mail/message/${inboxAttachmentRow.id}/attachments`, {
      cookie: inboxReaderAsOwner,
    });
    check(
      'folder-only grantee: attachment metadata list inside the granted folder -> 200',
      irInboxList.status === 200 && irInboxList.body?.count === 2,
      JSON.stringify(irInboxList.body),
    );

    const irInboxJson = await api(
      `/api/mail/message/${inboxAttachmentRow.id}/attachments/${inboxTxt.index}`,
      {cookie: inboxReaderAsOwner},
    );
    check(
      'folder-only grantee: base64 attachment inside the granted folder -> 200 with the bytes',
      irInboxJson.status === 200 &&
        Buffer.from(irInboxJson.body?.contentBase64 ?? '', 'base64').toString('utf8') === 'hello notes',
      JSON.stringify({status: irInboxJson.status, body: irInboxJson.status === 200 ? undefined : irInboxJson.body}),
    );

    const irInboxRaw = await fetchBinary(
      `/api/mail/message/${inboxAttachmentRow.id}/attachments/${inboxTxt.index}?download=1`,
      {cookie: inboxReaderAsOwner},
    );
    check(
      'folder-only grantee: raw download inside the granted folder -> 200',
      irInboxRaw.status === 200 &&
        Buffer.from(irInboxRaw.bytes).toString('utf8') === 'hello notes',
      `status=${irInboxRaw.status}`,
    );

    const irInboxStream = await fetchBinary(
      `/api/mail/message/${inboxAttachmentRow.id}/attachments/${inboxPng.index}?download=1&stream=1`,
      {cookie: inboxReaderAsOwner},
    );
    check(
      'folder-only grantee: streamed download inside the granted folder -> 200 image/png',
      irInboxStream.status === 200 &&
        (irInboxStream.headers.get('content-type') ?? '').startsWith('image/png') &&
        irInboxStream.bytes.length === PNG_BYTES.length,
      `status=${irInboxStream.status} type=${irInboxStream.headers.get('content-type')}`,
    );

    const irInboxInline = await fetchBinary(
      `/api/mail/message/${inboxAttachmentRow.id}/attachments/${inboxPng.index}?inline=1`,
      {cookie: inboxReaderAsOwner},
    );
    check(
      'folder-only grantee: inline image inside the granted folder -> 200 inline',
      irInboxInline.status === 200 &&
        (irInboxInline.headers.get('content-disposition') ?? '').toLowerCase().startsWith('inline'),
      `status=${irInboxInline.status} disposition=${irInboxInline.headers.get('content-disposition')}`,
    );

    // Drafts outside the Inbox grant.
    const irDraftGet = await api(`/api/mail/drafts/${draftId}`, {cookie: inboxReaderAsOwner});
    check(
      'folder-only grantee: draft GET outside the grant -> 404 not_found',
      irDraftGet.status === 404 && irDraftGet.body?.error === 'not_found',
      JSON.stringify(irDraftGet.body),
    );
    const irDraftPut = await api(`/api/mail/drafts/${draftId}`, {
      method: 'PUT',
      cookie: inboxReaderAsOwner,
      body: {subject: 'hijacked', text: 'hijacked'},
    });
    check(
      'folder-only grantee: draft PUT outside the grant -> 404 not_found',
      irDraftPut.status === 404 && irDraftPut.body?.error === 'not_found',
      JSON.stringify(irDraftPut.body),
    );
    const irDraftDelete = await api(`/api/mail/drafts/${draftId}`, {
      method: 'DELETE',
      cookie: inboxReaderAsOwner,
    });
    check(
      'folder-only grantee: draft DELETE outside the grant -> 404 not_found',
      irDraftDelete.status === 404 && irDraftDelete.body?.error === 'not_found',
      JSON.stringify(irDraftDelete.body),
    );
    const irDraftCreate = await api('/api/mail/drafts', {
      method: 'POST',
      cookie: inboxReaderAsOwner,
      body: {subject: 'Sneaky draft', text: 'should not be saved'},
    });
    check(
      'folder-only grantee: draft POST without a Drafts grant -> 403 folder_not_granted',
      irDraftCreate.status === 403 && irDraftCreate.body?.reason === 'folder_not_granted',
      JSON.stringify(irDraftCreate.body),
    );
    const ownerDraftAfterInboxReader = await api(`/api/mail/drafts/${draftId}`, {cookie: ownerCookie});
    check(
      'draft survived the ungranted GET/PUT/DELETE/POST attempts unchanged',
      ownerDraftAfterInboxReader.status === 200 &&
        ownerDraftAfterInboxReader.body?.subject === 'Security draft' &&
        ownerDraftAfterInboxReader.body?.text === 'Draft body',
      JSON.stringify(ownerDraftAfterInboxReader.body),
    );

    // ---- Drafts-only read grantee --------------------------------------------
    const drDraftGet = await api(`/api/mail/drafts/${draftId}`, {cookie: draftsReaderAsOwner});
    check(
      'Drafts-read grantee: draft GET inside the Drafts grant -> 200',
      drDraftGet.status === 200 && drDraftGet.body?.subject === 'Security draft',
      JSON.stringify(drDraftGet.body),
    );
    const drThread = await api(`/api/mail/thread/${encodeURIComponent(threadId)}`, {
      cookie: draftsReaderAsOwner,
    });
    check(
      'Drafts-read grantee: thread in Inbox/Archive (outside the grant) -> 404',
      drThread.status === 404 && drThread.body?.error === 'not_found',
      JSON.stringify(drThread.body),
    );
    const drDraftPut = await api(`/api/mail/drafts/${draftId}`, {
      method: 'PUT',
      cookie: draftsReaderAsOwner,
      body: {subject: 'read-only edit', text: 'nope'},
    });
    check(
      'Drafts-read grantee: draft PUT -> 403 folder_read_only',
      drDraftPut.status === 403 && drDraftPut.body?.reason === 'folder_read_only',
      JSON.stringify(drDraftPut.body),
    );
    const drDraftDelete = await api(`/api/mail/drafts/${draftId}`, {
      method: 'DELETE',
      cookie: draftsReaderAsOwner,
    });
    check(
      'Drafts-read grantee: draft DELETE -> 403 folder_read_only',
      drDraftDelete.status === 403 && drDraftDelete.body?.reason === 'folder_read_only',
      JSON.stringify(drDraftDelete.body),
    );

    // ---- Drafts read_write grantee --------------------------------------------
    const dwDraftGet = await api(`/api/mail/drafts/${draftId}`, {cookie: draftsWriterAsOwner});
    check(
      'Drafts-write grantee: draft GET inside the Drafts grant -> 200',
      dwDraftGet.status === 200 && dwDraftGet.body?.subject === 'Security draft',
      JSON.stringify(dwDraftGet.body),
    );
    const dwCreate = await api('/api/mail/drafts', {
      method: 'POST',
      cookie: draftsWriterAsOwner,
      body: {to: 'writer@example.org', subject: 'Writer draft', text: 'writer body'},
    });
    check(
      'Drafts-write grantee: draft POST inside the Drafts grant -> 201',
      dwCreate.status === 201 && dwCreate.body?.ok === true,
      JSON.stringify(dwCreate.body),
    );
    const writerDraftId = dwCreate.body?.id;
    requireCondition(typeof writerDraftId === 'string', 'writer draft id missing');
    const ownerWriterDraft = await api(`/api/mail/drafts/${writerDraftId}`, {cookie: ownerCookie});
    check(
      'draft created by a folder-scoped writer is stored in the acting account',
      ownerWriterDraft.status === 200 && ownerWriterDraft.body?.subject === 'Writer draft',
      JSON.stringify(ownerWriterDraft.body),
    );
    const dwUpdate = await api(`/api/mail/drafts/${writerDraftId}`, {
      method: 'PUT',
      cookie: draftsWriterAsOwner,
      body: {to: 'writer@example.org', subject: 'Writer draft edited', text: 'edited body'},
    });
    check(
      'Drafts-write grantee: draft PUT -> 200 and content updated',
      dwUpdate.status === 200 &&
        dwUpdate.body?.draft?.subject === 'Writer draft edited' &&
        dwUpdate.body?.draft?.text === 'edited body',
      JSON.stringify(dwUpdate.body),
    );
    const dwDelete = await api(`/api/mail/drafts/${writerDraftId}`, {
      method: 'DELETE',
      cookie: draftsWriterAsOwner,
    });
    check(
      'Drafts-write grantee: draft DELETE -> 200',
      dwDelete.status === 200 && dwDelete.body?.deleted === writerDraftId,
      JSON.stringify(dwDelete.body),
    );
    const ownerWriterDraftGone = await api(`/api/mail/drafts/${writerDraftId}`, {cookie: ownerCookie});
    check(
      'draft deleted by the folder-scoped writer is gone for the owner too',
      ownerWriterDraftGone.status === 404,
      JSON.stringify(ownerWriterDraftGone.body),
    );

    // ---- account-wide read grantee keeps full read access ---------------------
    const arThread = await api(`/api/mail/thread/${encodeURIComponent(threadId)}`, {
      cookie: accountReaderAsOwner,
    });
    const arThreadIds = (arThread.body?.messages ?? []).map(item => item.id);
    check(
      'account-wide read grantee: thread still contains every message across folders',
      arThread.status === 200 &&
        arThread.body?.count === 2 &&
        arThreadIds.includes(rootRow.id) &&
        arThreadIds.includes(replyRow.id),
      JSON.stringify({status: arThread.status, ids: arThreadIds}),
    );
    const arArchiveList = await api(`/api/mail/message/${archiveAttachmentRow.id}/attachments`, {
      cookie: accountReaderAsOwner,
    });
    check(
      'account-wide read grantee: Archive attachment metadata list -> 200',
      arArchiveList.status === 200 && arArchiveList.body?.count === 2,
      JSON.stringify(arArchiveList.body),
    );
    const arArchiveRaw = await fetchBinary(
      `/api/mail/message/${archiveAttachmentRow.id}/attachments/${archiveTxt.index}?download=1`,
      {cookie: accountReaderAsOwner},
    );
    check(
      'account-wide read grantee: Archive attachment download -> 200',
      arArchiveRaw.status === 200 &&
        Buffer.from(arArchiveRaw.bytes).toString('utf8') === 'top secret attachment',
      `status=${arArchiveRaw.status}`,
    );
    const arDraftGet = await api(`/api/mail/drafts/${draftId}`, {cookie: accountReaderAsOwner});
    check(
      'account-wide read grantee: draft GET -> 200',
      arDraftGet.status === 200 && arDraftGet.body?.subject === 'Security draft',
      JSON.stringify(arDraftGet.body),
    );

    // ---- admin keeps full mail access (owner/admin switch) --------------------
    const adminThread = await api(`/api/mail/thread/${encodeURIComponent(threadId)}`, {
      cookie: adminAsOwner,
    });
    check(
      'admin switched to the owner mailbox: full thread -> 200',
      adminThread.status === 200 && adminThread.body?.count === 2,
      JSON.stringify({status: adminThread.status, count: adminThread.body?.count}),
    );
    const adminArchiveList = await api(`/api/mail/message/${archiveAttachmentRow.id}/attachments`, {
      cookie: adminAsOwner,
    });
    check(
      'admin switched to the owner mailbox: Archive attachment list -> 200',
      adminArchiveList.status === 200 && adminArchiveList.body?.count === 2,
      JSON.stringify(adminArchiveList.body),
    );
    const adminDraftGet = await api(`/api/mail/drafts/${draftId}`, {cookie: adminAsOwner});
    check(
      'admin switched to the owner mailbox: draft GET -> 200',
      adminDraftGet.status === 200 && adminDraftGet.body?.subject === 'Security draft',
      JSON.stringify(adminDraftGet.body),
    );

    // =========================================================================
    // 2. Owner protection and the role boundary.
    // =========================================================================
    console.log('\n[2] Owner protection and role boundary');

    const adminOwnerPassword = await api(`/api/admin/accounts/${ownerId}/password`, {
      method: 'POST',
      cookie: adminCookie,
      body: {newPassword: 'owner-hacked-123'},
    });
    check(
      'non-owner admin cannot set the owner password -> 403 owner_protected',
      adminOwnerPassword.status === 403 && adminOwnerPassword.body?.error === 'owner_protected',
      JSON.stringify(adminOwnerPassword.body),
    );

    const adminOwnerInvite = await api(`/api/admin/accounts/${ownerId}/invite`, {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    check(
      'non-owner admin cannot invite the owner -> 403 owner_protected',
      adminOwnerInvite.status === 403 && adminOwnerInvite.body?.error === 'owner_protected',
      JSON.stringify(adminOwnerInvite.body),
    );

    const adminOwnerReset = await api(`/api/admin/accounts/${ownerId}/password-reset`, {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    check(
      'non-owner admin cannot reset the owner password -> 403 owner_protected',
      adminOwnerReset.status === 403 && adminOwnerReset.body?.error === 'owner_protected',
      JSON.stringify(adminOwnerReset.body),
    );

    const adminOwnerDisable = await api(`/api/admin/mailboxes/${ownerId}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: {disabled: true},
    });
    check(
      'non-owner admin cannot disable the owner account -> 403 owner_protected',
      adminOwnerDisable.status === 403 && adminOwnerDisable.body?.error === 'owner_protected',
      JSON.stringify(adminOwnerDisable.body),
    );

    const adminOwnerDelete = await api(`/api/admin/mailboxes/${ownerId}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    check(
      'non-owner admin cannot delete the owner account -> 403 owner_protected',
      adminOwnerDelete.status === 403 && adminOwnerDelete.body?.error === 'owner_protected',
      JSON.stringify(adminOwnerDelete.body),
    );

    const ownerAfterAdminAttempts = db
      .prepare('SELECT id, disabled FROM accounts WHERE id = ?')
      .get(ownerId);
    check(
      'owner account is still present and enabled after the admin attempts',
      ownerAfterAdminAttempts?.id === ownerId && Number(ownerAfterAdminAttempts?.disabled ?? 0) === 0,
      JSON.stringify(ownerAfterAdminAttempts),
    );

    const ownerDisableSelf = await api(`/api/admin/mailboxes/${ownerId}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {disabled: true},
    });
    check(
      'last enabled owner cannot be disabled, even by the owner -> 409 last_owner',
      ownerDisableSelf.status === 409 && ownerDisableSelf.body?.error === 'last_owner',
      JSON.stringify(ownerDisableSelf.body),
    );

    const ownerDeleteSelf = await api(`/api/admin/mailboxes/${ownerId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check(
      'last enabled owner cannot be deleted, even by the owner -> 409 last_owner',
      ownerDeleteSelf.status === 409 && ownerDeleteSelf.body?.error === 'last_owner',
      JSON.stringify(ownerDeleteSelf.body),
    );

    const ownerAfterSelfAttempts = db
      .prepare('SELECT id, disabled FROM accounts WHERE id = ?')
      .get(ownerId);
    const ownerMeAfterAttempts = await api('/api/me', {cookie: ownerCookie});
    check(
      'owner stays enabled and signed in after the refused disable/delete',
      ownerAfterSelfAttempts?.id === ownerId &&
        Number(ownerAfterSelfAttempts?.disabled ?? 0) === 0 &&
        ownerMeAfterAttempts.status === 200 &&
        ownerMeAfterAttempts.body?.role === 'owner',
      JSON.stringify({row: ownerAfterSelfAttempts, me: ownerMeAfterAttempts.body}),
    );

    const ownerResetSelf = await api(`/api/admin/accounts/${ownerId}/password-reset`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {},
    });
    check(
      'owner may manage self (issue own reset link) -> 201',
      ownerResetSelf.status === 201 && typeof ownerResetSelf.body?.token === 'string',
      JSON.stringify(ownerResetSelf.body),
    );

    // Admin still has the ordinary account-management powers on non-owners.
    const adminDisableTarget = await api(`/api/admin/mailboxes/${adminTarget.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: {disabled: true},
    });
    const targetDisabledRow = db
      .prepare('SELECT disabled FROM accounts WHERE id = ?')
      .get(adminTarget.id);
    const adminEnableTarget = await api(`/api/admin/mailboxes/${adminTarget.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: {disabled: false},
    });
    const targetEnabledRow = db
      .prepare('SELECT disabled FROM accounts WHERE id = ?')
      .get(adminTarget.id);
    check(
      'admin can still disable/enable a non-owner account',
      adminDisableTarget.status === 200 &&
        Number(targetDisabledRow?.disabled ?? 0) === 1 &&
        adminEnableTarget.status === 200 &&
        Number(targetEnabledRow?.disabled ?? 0) === 0,
      JSON.stringify({disable: adminDisableTarget.body, enable: adminEnableTarget.body}),
    );
    const adminInviteTarget = await api(`/api/admin/accounts/${adminTarget.id}/invite`, {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    const adminResetTarget = await api(`/api/admin/accounts/${adminTarget.id}/password-reset`, {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    const adminSetTargetPassword = await api(`/api/admin/accounts/${adminTarget.id}/password`, {
      method: 'POST',
      cookie: adminCookie,
      body: {newPassword: 'target-pass-123'},
    });
    check(
      'admin can still invite, reset and set the password of a non-owner account',
      adminInviteTarget.status === 201 &&
        adminResetTarget.status === 201 &&
        adminSetTargetPassword.status === 200,
      JSON.stringify({
        invite: adminInviteTarget.status,
        reset: adminResetTarget.status,
        setPassword: adminSetTargetPassword.status,
      }),
    );

    // =========================================================================
    // 3. Backup export / restore are owner-only.
    // =========================================================================
    console.log('\n[3] Owner-only backup export and restore');

    const adminBackup = await api('/api/admin/backup', {
      cookie: adminCookie,
      headers: {'accept-encoding': 'identity'},
    });
    check(
      'non-owner admin cannot export a backup -> 403 forbidden (backup.manage)',
      adminBackup.status === 403 &&
        adminBackup.body?.error === 'forbidden' &&
        adminBackup.body?.action === 'backup.manage',
      JSON.stringify(adminBackup.body),
    );

    const adminRestore = await api('/api/admin/restore?dryRun=1', {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    check(
      'non-owner admin cannot restore a backup -> 403 forbidden (backup.manage)',
      adminRestore.status === 403 &&
        adminRestore.body?.error === 'forbidden' &&
        adminRestore.body?.action === 'backup.manage',
      JSON.stringify(adminRestore.body),
    );

    const ownerBackup = await api('/api/admin/backup', {
      cookie: ownerCookie,
      headers: {'accept-encoding': 'identity'},
    });
    const backupText = typeof ownerBackup.body === 'string' ? ownerBackup.body : '';
    check(
      'owner export streams NDJSON with a manifest line',
      ownerBackup.status === 200 &&
        (ownerBackup.headers.get('content-type') ?? '').includes('application/x-ndjson') &&
        backupText.startsWith('{"type":"manifest"') &&
        backupText.includes('"format":"morrow-backup"'),
      JSON.stringify({
        status: ownerBackup.status,
        type: ownerBackup.headers.get('content-type'),
        head: backupText.slice(0, 160),
      }),
    );

    const ownerRestoreDry = await api('/api/admin/restore?dryRun=1', {
      method: 'POST',
      cookie: ownerCookie,
      rawBody: backupText,
      headers: {'content-type': 'application/x-ndjson', 'accept-encoding': 'identity'},
    });
    check(
      'owner can dry-run restore the exported backup -> 200 ok',
      ownerRestoreDry.status === 200 &&
        ownerRestoreDry.body?.ok === true &&
        ownerRestoreDry.body?.dryRun === true &&
        ownerRestoreDry.body?.mode === 'merge',
      JSON.stringify({
        status: ownerRestoreDry.status,
        ok: ownerRestoreDry.body?.ok,
        dryRun: ownerRestoreDry.body?.dryRun,
        error: ownerRestoreDry.body?.error,
        errors: ownerRestoreDry.body?.errors?.slice?.(0, 2),
      }),
    );

    // =========================================================================
    // 4. Password hardening: current password for every self change, and
    //    app passwords / agent tokens revoked on every password set or redeem.
    // =========================================================================
    console.log('\n[4] Password hardening and derived-credential revocation');

    // ---- 4a. owner self change: old password required + revocation ------------
    const ownerAppPassword = await api('/api/app-passwords', {
      method: 'POST',
      cookie: ownerCookie,
      body: {label: 'owner-imap'},
    });
    requireCondition(
      ownerAppPassword.status === 201 && typeof ownerAppPassword.body?.password === 'string',
      `owner app password create failed: ${JSON.stringify(ownerAppPassword.body)}`,
    );
    const ownerAgentToken = await api('/api/agent-tokens', {
      method: 'POST',
      cookie: ownerCookie,
      body: {label: 'owner-agent', scopes: ['read']},
    });
    requireCondition(
      ownerAgentToken.status === 201 && typeof ownerAgentToken.body?.token === 'string',
      `owner agent token create failed: ${JSON.stringify(ownerAgentToken.body)}`,
    );
    const ownerAgentTokenValue = ownerAgentToken.body.token;
    const ownerTokenBefore = await api('/api/agent/me', {
      headers: {authorization: `Bearer ${ownerAgentTokenValue}`},
    });
    check(
      'owner agent token authenticates before the password change',
      ownerTokenBefore.status === 200,
      JSON.stringify(ownerTokenBefore.body),
    );

    const ownerSelfNoOld = await api('/api/admin/accounts/me/password', {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: OWNER_NEW_PASSWORD},
    });
    check(
      'owner self password change without oldPassword -> 400 old_password_required',
      ownerSelfNoOld.status === 400 && ownerSelfNoOld.body?.error === 'old_password_required',
      JSON.stringify(ownerSelfNoOld.body),
    );
    const ownerSelfWrongOld = await api('/api/admin/accounts/me/password', {
      method: 'POST',
      cookie: ownerCookie,
      body: {oldPassword: 'definitely-wrong-owner', newPassword: OWNER_NEW_PASSWORD},
    });
    check(
      'owner self password change with wrong oldPassword -> 401 invalid_credentials',
      ownerSelfWrongOld.status === 401 && ownerSelfWrongOld.body?.error === 'invalid_credentials',
      JSON.stringify(ownerSelfWrongOld.body),
    );

    const oldOwnerCookie = ownerCookie;
    const ownerSelfChange = await api('/api/admin/accounts/me/password', {
      method: 'POST',
      cookie: ownerCookie,
      body: {oldPassword: OWNER_PASSWORD, newPassword: OWNER_NEW_PASSWORD},
    });
    const newOwnerCookie = sessionCookieFromResponse(ownerSelfChange.response);
    check(
      'owner self password change with the correct oldPassword -> 200 and a fresh session',
      ownerSelfChange.status === 200 &&
        ownerSelfChange.body?.ok === true &&
        ownerSelfChange.body?.mustChangePassword === false &&
        newOwnerCookie.length > 0,
      JSON.stringify(ownerSelfChange.body),
    );
    if (newOwnerCookie.length > 0) ownerCookie = newOwnerCookie;

    const oldOwnerSession = await api('/api/me', {cookie: oldOwnerCookie});
    const newOwnerSession = await api('/api/me', {cookie: ownerCookie});
    check(
      'self password change ends the old owner session and keeps the new one',
      oldOwnerSession.status === 401 &&
        newOwnerSession.status === 200 &&
        newOwnerSession.body?.role === 'owner',
      JSON.stringify({old: oldOwnerSession.status, fresh: newOwnerSession.status}),
    );

    const ownerAppPwAfter = await api('/api/app-passwords', {cookie: ownerCookie});
    const ownerTokenAfter = await api('/api/agent/me', {
      headers: {authorization: `Bearer ${ownerAgentTokenValue}`},
    });
    check(
      'owner self password change revokes all app passwords and agent tokens',
      ownerAppPwAfter.status === 200 &&
        ownerAppPwAfter.body?.items?.length === 0 &&
        ownerTokenAfter.status === 401 &&
        ownerTokenAfter.body?.error === 'revoked_token',
      JSON.stringify({
        appPasswords: ownerAppPwAfter.body,
        token: {status: ownerTokenAfter.status, body: ownerTokenAfter.body},
      }),
    );

    const ownerLoginOld = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    check(
      'old owner password no longer logs in -> 401',
      ownerLoginOld.status === 401 && ownerLoginOld.body?.error === 'invalid_credentials',
      JSON.stringify(ownerLoginOld.body),
    );

    // ---- 4b. admin self change: old password required -------------------------
    const adminSelfNoOld = await api('/api/admin/accounts/me/password', {
      method: 'POST',
      cookie: adminCookie,
      body: {newPassword: ADMIN_NEW_PASSWORD},
    });
    check(
      'admin self password change without oldPassword -> 400 old_password_required',
      adminSelfNoOld.status === 400 && adminSelfNoOld.body?.error === 'old_password_required',
      JSON.stringify(adminSelfNoOld.body),
    );
    const adminSelfWrongOld = await api('/api/admin/accounts/me/password', {
      method: 'POST',
      cookie: adminCookie,
      body: {oldPassword: 'definitely-wrong-admin', newPassword: ADMIN_NEW_PASSWORD},
    });
    check(
      'admin self password change with wrong oldPassword -> 401 invalid_credentials',
      adminSelfWrongOld.status === 401 && adminSelfWrongOld.body?.error === 'invalid_credentials',
      JSON.stringify(adminSelfWrongOld.body),
    );
    const oldAdminCookie = adminCookie;
    const adminSelfChange = await api('/api/admin/accounts/me/password', {
      method: 'POST',
      cookie: adminCookie,
      body: {oldPassword: ADMIN_PASSWORD, newPassword: ADMIN_NEW_PASSWORD},
    });
    const newAdminCookie = sessionCookieFromResponse(adminSelfChange.response);
    check(
      'admin self password change with the correct oldPassword -> 200 and a fresh session',
      adminSelfChange.status === 200 &&
        adminSelfChange.body?.ok === true &&
        newAdminCookie.length > 0,
      JSON.stringify(adminSelfChange.body),
    );
    if (newAdminCookie.length > 0) adminCookie = newAdminCookie;
    const oldAdminSession = await api('/api/me', {cookie: oldAdminCookie});
    const newAdminSession = await api('/api/me', {cookie: adminCookie});
    check(
      'admin self password change ends the old session and keeps the new one',
      oldAdminSession.status === 401 &&
        newAdminSession.status === 200 &&
        newAdminSession.body?.role === 'admin',
      JSON.stringify({old: oldAdminSession.status, fresh: newAdminSession.status}),
    );

    // ---- 4c. admin password set revokes app passwords and agent tokens --------
    const ownerSetVictimTemp = await api(`/api/admin/accounts/${victim.id}/password`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {newPassword: VICTIM_TEMP_PASSWORD},
    });
    requireCondition(
      ownerSetVictimTemp.status === 200,
      `setting victim temp password failed: ${JSON.stringify(ownerSetVictimTemp.body)}`,
    );
    const victimTempLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: victim.email, password: VICTIM_TEMP_PASSWORD},
    });
    requireCondition(
      victimTempLogin.status === 200,
      `victim temp login failed: ${JSON.stringify(victimTempLogin.body)}`,
    );
    const victimTempCookie = sessionCookieFromResponse(victimTempLogin.response);
    requireCondition(victimTempCookie.length > 0, 'victim temp login returned no session cookie');

    async function createDetachedCredentials(cookie, label) {
      const app = await api('/api/app-passwords', {
        method: 'POST',
        cookie,
        body: {label: `${label}-imap`},
      });
      requireCondition(
        app.status === 201 && typeof app.body?.password === 'string',
        `${label} app password create failed: ${JSON.stringify(app.body)}`,
      );
      const token = await api('/api/agent-tokens', {
        method: 'POST',
        cookie,
        body: {label: `${label}-agent`, scopes: ['read']},
      });
      requireCondition(
        token.status === 201 && typeof token.body?.token === 'string',
        `${label} agent token create failed: ${JSON.stringify(token.body)}`,
      );
      const probe = await api('/api/agent/me', {
        headers: {authorization: `Bearer ${token.body.token}`},
      });
      requireCondition(probe.status === 200, `${label} agent token did not authenticate`);
      return {appPasswordId: app.body.id, token: token.body.token};
    }

    /** True when the account behind `cookie` has no app passwords left. */
    async function appPasswordsEmpty(cookie) {
      const appList = await api('/api/app-passwords', {cookie});
      return appList.status === 200 && appList.body?.items?.length === 0;
    }

    const victimAdminSetCreds = await createDetachedCredentials(victimTempCookie, 'victim-admin-set');
    const adminSetVictimPassword = await api(`/api/admin/accounts/${victim.id}/password`, {
      method: 'POST',
      cookie: adminCookie,
      body: {newPassword: VICTIM_ADMIN_PASSWORD},
    });
    check(
      'admin can set a non-owner victim password -> 200',
      adminSetVictimPassword.status === 200 && adminSetVictimPassword.body?.ok === true,
      JSON.stringify(adminSetVictimPassword.body),
    );
    const victimTokenAfterAdminSet = await api('/api/agent/me', {
      headers: {authorization: `Bearer ${victimAdminSetCreds.token}`},
    });
    const victimOldSessionAfterAdminSet = await api('/api/app-passwords', {cookie: victimTempCookie});
    check(
      'admin password set revokes the victim agent token and ends old sessions',
      victimTokenAfterAdminSet.status === 401 &&
        victimTokenAfterAdminSet.body?.error === 'revoked_token' &&
        victimOldSessionAfterAdminSet.status === 401,
      JSON.stringify({
        token: {status: victimTokenAfterAdminSet.status, body: victimTokenAfterAdminSet.body},
        oldSession: victimOldSessionAfterAdminSet.status,
      }),
    );
    const victimAfterAdminLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: victim.email, password: VICTIM_ADMIN_PASSWORD},
    });
    requireCondition(
      victimAfterAdminLogin.status === 200,
      `victim login after admin-set password failed: ${JSON.stringify(victimAfterAdminLogin.body)}`,
    );
    const victimAfterAdminCookie = sessionCookieFromResponse(victimAfterAdminLogin.response);
    const victimAppPwAfterAdminSet = await appPasswordsEmpty(victimAfterAdminCookie);
    check(
      'admin password set revokes the victim app passwords too',
      victimAppPwAfterAdminSet,
      'app passwords list not empty after admin password set',
    );

    // ---- 4d. reset-link redemption revokes app passwords and agent tokens -----
    const victimResetCreds = await createDetachedCredentials(victimAfterAdminCookie, 'victim-reset');
    const victimResetLink = await api(`/api/admin/accounts/${victim.id}/password-reset`, {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    requireCondition(
      victimResetLink.status === 201 && typeof victimResetLink.body?.token === 'string',
      `victim reset link failed: ${JSON.stringify(victimResetLink.body)}`,
    );
    const victimRedeemReset = await api('/api/auth/reset-password', {
      method: 'POST',
      body: {token: victimResetLink.body.token, password: VICTIM_RESET_PASSWORD},
    });
    const victimResetCookie = sessionCookieFromResponse(victimRedeemReset.response);
    check(
      'victim reset link redeems and signs the account in',
      victimRedeemReset.status === 200 &&
        victimRedeemReset.body?.ok === true &&
        victimResetCookie.length > 0,
      JSON.stringify(victimRedeemReset.body),
    );
    const victimTokenAfterReset = await api('/api/agent/me', {
      headers: {authorization: `Bearer ${victimResetCreds.token}`},
    });
    const victimOldSessionAfterReset = await api('/api/app-passwords', {
      cookie: victimAfterAdminCookie,
    });
    const victimAppPwAfterReset = await appPasswordsEmpty(victimResetCookie);
    check(
      'reset-link redemption revokes the victim app passwords and agent tokens (and old sessions)',
      victimTokenAfterReset.status === 401 &&
        victimTokenAfterReset.body?.error === 'revoked_token' &&
        victimOldSessionAfterReset.status === 401 &&
        victimAppPwAfterReset,
      JSON.stringify({
        token: {status: victimTokenAfterReset.status, body: victimTokenAfterReset.body},
        oldSession: victimOldSessionAfterReset.status,
        appPasswordsEmpty: victimAppPwAfterReset,
      }),
    );

    // ---- 4e. invite-link redemption revokes app passwords and agent tokens ----
    const victimInviteCreds = await createDetachedCredentials(victimResetCookie, 'victim-invite');
    const victimInviteLink = await api(`/api/admin/accounts/${victim.id}/invite`, {
      method: 'POST',
      cookie: adminCookie,
      body: {},
    });
    requireCondition(
      victimInviteLink.status === 201 && typeof victimInviteLink.body?.token === 'string',
      `victim invite link failed: ${JSON.stringify(victimInviteLink.body)}`,
    );
    const victimRedeemInvite = await api('/api/auth/accept-invite', {
      method: 'POST',
      body: {token: victimInviteLink.body.token, password: VICTIM_INVITE_PASSWORD},
    });
    const victimInviteCookie = sessionCookieFromResponse(victimRedeemInvite.response);
    check(
      'victim invite link redeems and signs the account in',
      victimRedeemInvite.status === 200 &&
        victimRedeemInvite.body?.ok === true &&
        victimInviteCookie.length > 0,
      JSON.stringify(victimRedeemInvite.body),
    );
    const victimTokenAfterInvite = await api('/api/agent/me', {
      headers: {authorization: `Bearer ${victimInviteCreds.token}`},
    });
    const victimOldSessionAfterInvite = await api('/api/app-passwords', {
      cookie: victimResetCookie,
    });
    const victimAppPwAfterInvite = await appPasswordsEmpty(victimInviteCookie);
    check(
      'invite-link redemption revokes the victim app passwords and agent tokens (and old sessions)',
      victimTokenAfterInvite.status === 401 &&
        victimTokenAfterInvite.body?.error === 'revoked_token' &&
        victimOldSessionAfterInvite.status === 401 &&
        victimAppPwAfterInvite,
      JSON.stringify({
        token: {status: victimTokenAfterInvite.status, body: victimTokenAfterInvite.body},
        oldSession: victimOldSessionAfterInvite.status,
        appPasswordsEmpty: victimAppPwAfterInvite,
      }),
    );

    const victimInviteLogin = await api('/api/auth/login', {
      method: 'POST',
      body: {email: victim.email, password: VICTIM_INVITE_PASSWORD},
    });
    check(
      'the invite-redeemed password signs the victim in -> 200',
      victimInviteLogin.status === 200,
      JSON.stringify(victimInviteLogin.body),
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
    console.log(`\nPASS: all security authorization checks succeeded (${RUN})`);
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
