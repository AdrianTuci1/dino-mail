#!/usr/bin/env node
/**
 * End-to-end smoke test for MANUAL categories (the reader's Add category / ×).
 *
 * It starts a DISPOSABLE server (own ports + own SQLite file; never the dev
 * stack on 3000/2525/1143), creates real sessions directly in that file, seeds
 * real messages over SMTP, then exercises the manual-tag endpoints the reader
 * calls:
 *
 *   POST   /api/mail/messages/:id/tags            {tag}
 *   DELETE /api/mail/messages/:id/tags/:tag
 *   POST   /api/mail/message/:id/tags             (singular alias)
 *   DELETE /api/mail/message/:id/tags/:tag        (singular alias)
 *
 * and the payloads the sidebar/palette re-read afterwards (GET /api/mail/tags,
 * GET /api/mail/list?tag=, GET /api/mail/message/:id). Guards covered:
 * normalisation (`Projects` -> `projects`, `News!` -> `news`), idempotency,
 * 404 for unknown/foreign messages, 400 for invalid tags/bodies, 403 read_only
 * for a `read` grant, folder-scoped grants (a folder `read_write` grant can tag
 * that folder only), and the CONDSTORE modseq bump that makes a manual category
 * an IMAP FLAGS change.
 *
 * Run from the app directory (the server entry needs tsx):
 *
 *   node scripts/tags-manual-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {rmSync, mkdirSync, existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `tags-manual-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const ACCOUNT_COOKIE = 'morrow_account';
const OWNER_EMAIL = 'you@localhost';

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

/** sha256 token hash + `token.signature` seal, matching auth/session.ts. */
function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sealCookie(token) {
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  return `${token}.${signature}`;
}

/** Inserts a session row and returns the Cookie header pair the server accepts. */
function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'tags-manual-smoke');
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

function cookieFrom(headers, name) {
  const all = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const entry of all) {
    const pair = entry.split(';')[0].trim();
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});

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
    await waitForHttp(`http://127.0.0.1:${httpPort}/api/health`);
    await waitForTcp(smtpPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const owner = db.prepare('SELECT id, email, role FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, `seeded account ${OWNER_EMAIL} missing`);
    const ownerCookie = issueSession(db, owner.id);

    const base = `http://127.0.0.1:${httpPort}`;
    async function api(pathname, {method = 'GET', body, cookie} = {}) {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(`${base}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, headers: response.headers};
    }

    // ---- fixtures ----------------------------------------------------------
    const otherAccount = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'other', name: 'Other mailbox'},
    });
    requireCondition(otherAccount.status === 201, `other account: ${JSON.stringify(otherAccount.body)}`);
    const otherId = otherAccount.body.item.id;

    const memberAccount = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'member', name: 'Member'},
    });
    requireCondition(memberAccount.status === 201, `member account: ${JSON.stringify(memberAccount.body)}`);
    const memberId = memberAccount.body.item.id;
    const memberSession = issueSession(db, memberId);

    // Account-wide read grant: cannot write categories.
    const readGrant = await api(`/api/admin/accounts/${owner.id}/access`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {userId: memberId, permission: 'read'},
    });
    requireCondition(readGrant.status === 201, `read grant: ${JSON.stringify(readGrant.body)}`);

    // Real SMTP delivery into the owner's Inbox.
    const transport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    const from = 'sender@example.org';
    async function send(to, subject) {
      await transport.sendMail({
        from,
        to,
        subject,
        text: `body of ${subject}`,
        envelope: {from, to},
      });
    }
    await send('you@localhost', 'manual-tag-one');
    await send('you@localhost', 'manual-tag-two');
    await send('you+news@localhost', 'manual-tag-plus');
    await send('other@localhost', 'manual-tag-other-account');

    const inbox = await api('/api/mail/list?folder=inbox', {cookie: ownerCookie});
    requireCondition(inbox.status === 200, `inbox list: ${JSON.stringify(inbox.body)}`);
    const bySubject = subject => inbox.body.items.find(item => item.subject === subject);
    const first = bySubject('manual-tag-one');
    const second = bySubject('manual-tag-two');
    const plus = bySubject('manual-tag-plus');
    requireCondition(first && second && plus, 'seeded messages missing from inbox');

    // ---- POST add ----------------------------------------------------------
    const added = await api(`/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: 'Projects'},
    });
    check(
      'POST add {tag:"Projects"} -> 200 {ok, tag:"projects", created:true}',
      added.status === 200 && added.body.ok === true && added.body.tag === 'projects' && added.body.created === true,
      JSON.stringify(added.body),
    );
    check(
      'add response carries the fresh message with tags ["projects"]',
      JSON.stringify(added.body?.item?.tags) === '["projects"]',
      JSON.stringify(added.body?.item?.tags),
    );
    const addedAgain = await api(`/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: 'projects'},
    });
    check(
      'adding the same tag twice is idempotent (created:false, still one row)',
      addedAgain.status === 200 && addedAgain.body.created === false && JSON.stringify(addedAgain.body.item.tags) === '["projects"]',
      JSON.stringify(addedAgain.body),
    );
    const rowCount = db
      .prepare('SELECT COUNT(*) AS count FROM message_tags WHERE message_id = ? AND tag = ?')
      .get(first.id, 'projects');
    check('exactly one message_tags row for (message, projects)', Number(rowCount.count) === 1, `rows=${rowCount.count}`);

    // ---- CONDSTORE side effect (a category is an IMAP FLAGS keyword) -------
    const modseqRow = () =>
      Number(
        db.prepare('SELECT modseq FROM imap_message_modseq WHERE message_id = ?').get(first.id)?.modseq ?? 0,
      );
    const modseqAfterAdd = modseqRow();
    check('manual add assigns/bumps a CONDSTORE mod-sequence', modseqAfterAdd >= 1, `modseq=${modseqAfterAdd}`);
    await api(`/api/mail/messages/${first.id}/tags`, {method: 'POST', cookie: ownerCookie, body: {tag: 'projects'}});
    check(
      'idempotent add does not bump CONDSTORE (unchanged FLAGS)',
      modseqRow() === modseqAfterAdd,
      `after=${modseqRow()} expected=${modseqAfterAdd}`,
    );

    const punctuated = await api(`/api/mail/messages/${second.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: '  Release.2026_Q1-x!! '},
    });
    check(
      'tag normalisation: "  Release.2026_Q1-x!! " -> "release.2026_q1-x"',
      punctuated.status === 200 && punctuated.body.tag === 'release.2026_q1-x',
      JSON.stringify(punctuated.body),
    );

    // ---- read side ---------------------------------------------------------
    const detail = await api(`/api/mail/message/${first.id}`, {cookie: ownerCookie});
    check(
      'GET message carries the manual tag',
      detail.status === 200 && JSON.stringify(detail.body.tags) === '["projects"]',
      JSON.stringify(detail.body?.tags),
    );

    const tagList = await api('/api/mail/tags', {cookie: ownerCookie});
    const projects = tagList.body.items.find(item => item.tag === 'projects');
    check(
      'GET /api/mail/tags lists the manual category (projects count 1)',
      tagList.status === 200 && projects?.count === 1,
      JSON.stringify(tagList.body),
    );
    const plusTag = tagList.body.items.find(item => item.tag === 'news');
    check('plus-addressing tag still listed next to manual ones (news)', plusTag?.count === 1, JSON.stringify(plusTag));
    check(
      'manual category counts toward total distinct tagged messages',
      tagList.body.total >= 3,
      `total=${tagList.body.total}`,
    );

    const filtered = await api('/api/mail/list?folder=inbox&tag=projects', {cookie: ownerCookie});
    check(
      'GET /api/mail/list?tag=projects returns the tagged message',
      filtered.status === 200 && filtered.body.items.length === 1 && filtered.body.items[0].id === first.id,
      `len=${filtered.body?.items?.length}`,
    );

    // ---- DELETE remove -----------------------------------------------------
    const removed = await api(`/api/mail/messages/${first.id}/tags/projects`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check(
      'DELETE tag -> 200 {ok, removed:true, item.tags []}',
      removed.status === 200 && removed.body.removed === true && JSON.stringify(removed.body.item.tags) === '[]',
      JSON.stringify(removed.body),
    );
    const removedAgain = await api(`/api/mail/messages/${first.id}/tags/projects`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check(
      'removing an absent tag is idempotent (removed:false)',
      removedAgain.status === 200 && removedAgain.body.removed === false,
      JSON.stringify(removedAgain.body),
    );
    check(
      'manual remove bumps the IMAP mod-sequence again (FLAGS changed)',
      modseqRow() > modseqAfterAdd,
      `afterAdd=${modseqAfterAdd} afterRemove=${modseqRow()}`,
    );
    const afterRemove = await api('/api/mail/tags', {cookie: ownerCookie});
    check(
      'removed category disappears from GET /api/mail/tags',
      !afterRemove.body.items.some(item => item.tag === 'projects'),
      JSON.stringify(afterRemove.body.items),
    );
    const keptMessage = await api(`/api/mail/message/${first.id}`, {cookie: ownerCookie});
    check('the message itself still exists after its category is removed', keptMessage.status === 200);
    const emptyList = await api('/api/mail/list?folder=inbox&tag=projects', {cookie: ownerCookie});
    check('tag=projects list is empty after removal', emptyList.status === 200 && emptyList.body.items.length === 0);

    // ---- singular alias + plural DELETE + normalised path ------------------
    const singularAdd = await api(`/api/mail/message/${second.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: 'alias'},
    });
    check('singular POST /api/mail/message/:id/tags works', singularAdd.status === 200 && singularAdd.body.created === true);
    const pluralDelete = await api(`/api/mail/messages/${second.id}/tags/alias`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check('plural DELETE /api/mail/messages/:id/tags/:tag works', pluralDelete.status === 200 && pluralDelete.body.removed === true);
    const upperNormalised = await api(`/api/mail/messages/${second.id}/tags/RELEASE.2026_Q1-X`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check(
      'DELETE path tag is normalised (uppercase form removes the stored tag)',
      upperNormalised.status === 200 && upperNormalised.body.removed === true,
      JSON.stringify(upperNormalised.body),
    );

    // ---- validation / not found -------------------------------------------
    const invalidTag = await api(`/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: '!!!'},
    });
    check(
      'POST invalid tag -> 400 invalid_tag',
      invalidTag.status === 400 && invalidTag.body.error === 'invalid_tag',
      JSON.stringify(invalidTag.body),
    );
    const missingTag = await api(`/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {},
    });
    check('POST without tag -> 400 invalid_tag', missingTag.status === 400 && missingTag.body.error === 'invalid_tag');
    const badJson = await fetch(`${base}/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      headers: {cookie: ownerCookie, 'content-type': 'application/json'},
      body: 'not json',
    });
    const badJsonBody = await badJson.json().catch(() => null);
    check('POST malformed JSON -> 400 invalid_json', badJson.status === 400 && badJsonBody?.error === 'invalid_json');
    const unknownMessage = await api('/api/mail/messages/00000000-0000-0000-0000-000000000000/tags', {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: 'x'},
    });
    check('POST unknown message -> 404 not_found', unknownMessage.status === 404 && unknownMessage.body.error === 'not_found');
    const emptyDelete = await api(`/api/mail/messages/${first.id}/tags/!!!`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check('DELETE invalid tag -> 400 invalid_tag', emptyDelete.status === 400 && emptyDelete.body.error === 'invalid_tag');

    // Foreign (other account) message id: never taggable from this account.
    const otherSwitchForSeed = await api('/api/mail/account', {
      method: 'POST',
      cookie: ownerCookie,
      body: {id: otherId},
    });
    const otherCookie = cookieFrom(otherSwitchForSeed.headers, ACCOUNT_COOKIE);
    requireCondition(otherCookie, 'switch to other account failed');
    const otherList = await api('/api/mail/list?folder=inbox', {cookie: `${ownerCookie}; ${otherCookie}`});
    const otherMessage = otherList.body.items.find(item => item.subject === 'manual-tag-other-account');
    requireCondition(otherMessage, 'other account message missing');
    await api('/api/mail/account', {method: 'POST', cookie: ownerCookie, body: {id: null}});
    const foreign = await api(`/api/mail/messages/${otherMessage.id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: 'x'},
    });
    check('POST foreign account message -> 404', foreign.status === 404, JSON.stringify(foreign.body));

    // ---- permission guards -------------------------------------------------
    const memberSwitch = await api('/api/mail/account', {
      method: 'POST',
      cookie: memberSession,
      body: {id: owner.id},
    });
    const memberCookie = cookieFrom(memberSwitch.headers, ACCOUNT_COOKIE);
    requireCondition(memberCookie, `member switch: ${JSON.stringify(memberSwitch.body)}`);
    const memberAdd = await api(`/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      cookie: `${memberSession}; ${memberCookie}`,
      body: {tag: 'nope'},
    });
    check(
      'read grantee POST tag -> 403 (needs read_write)',
      memberAdd.status === 403,
      JSON.stringify(memberAdd.body),
    );
    const memberRemove = await api(`/api/mail/messages/${first.id}/tags/news`, {
      method: 'DELETE',
      cookie: `${memberSession}; ${memberCookie}`,
    });
    check('read grantee DELETE tag -> 403', memberRemove.status === 403, JSON.stringify(memberRemove.body));

    // ---- folder-scoped grants ---------------------------------------------
    // Drop the account-wide read grant, then give the member read_write on the
    // owner's Inbox only: the folder grant must be enough to tag inside it.
    const revokeRead = await api(`/api/admin/accounts/${owner.id}/access/${memberId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check('revoked the earlier account-wide read grant', revokeRead.status === 200, JSON.stringify(revokeRead.body));
    const grant = await api(`/api/admin/accounts/${owner.id}/access`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {userId: memberId, permission: 'read_write', folder: 'inbox'},
    });
    requireCondition(grant.status === 201, `folder grant: ${JSON.stringify(grant.body)}`);
    // The switch cookie is re-validated on every request: re-issue it for the
    // folder-only grant.
    const memberSwitchAgain = await api('/api/mail/account', {
      method: 'POST',
      cookie: memberSession,
      body: {id: owner.id},
    });
    const scopedMemberCookie = cookieFrom(memberSwitchAgain.headers, ACCOUNT_COOKIE);
    requireCondition(scopedMemberCookie, `member re-switch: ${JSON.stringify(memberSwitchAgain.body)}`);
    const scopedAdd = await api(`/api/mail/messages/${first.id}/tags`, {
      method: 'POST',
      cookie: `${memberSession}; ${scopedMemberCookie}`,
      body: {tag: 'shared'},
    });
    check(
      'folder-scoped read_write grantee can tag a message in the granted folder',
      scopedAdd.status === 200 && scopedAdd.body.created === true,
      JSON.stringify(scopedAdd.body),
    );
    const scopedList = await api('/api/mail/tags', {cookie: `${memberSession}; ${scopedMemberCookie}`});
    check(
      'folder-scoped grantee sees the new category in the scoped list',
      scopedList.status === 200 && scopedList.body.items.some(item => item.tag === 'shared'),
      JSON.stringify(scopedList.body),
    );
    // Move a message out of the granted folder: the same grantee must not tag it.
    const moved = await api(`/api/mail/message/${second.id}/move`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {folder: 'archive'},
    });
    requireCondition(moved.status === 200, `move to archive: ${JSON.stringify(moved.body)}`);
    const scopedDenied = await api(`/api/mail/messages/${second.id}/tags`, {
      method: 'POST',
      cookie: `${memberSession}; ${scopedMemberCookie}`,
      body: {tag: 'outside'},
    });
    check(
      'folder-scoped grantee cannot tag a message outside the granted folder (404)',
      scopedDenied.status === 404,
      JSON.stringify(scopedDenied.body),
    );

    // ---- category delete route touches manual tags too ---------------------
    const bulk = await api('/api/mail/tags/shared', {method: 'DELETE', cookie: ownerCookie});
    check(
      'DELETE /api/mail/tags/shared removes the manual category everywhere',
      bulk.status === 200 && bulk.body.removed === 1,
      JSON.stringify(bulk.body),
    );
    const afterBulk = await api(`/api/mail/message/${first.id}`, {cookie: ownerCookie});
    check('message lost the bulk-deleted category', JSON.stringify(afterBulk.body.tags) === '[]', JSON.stringify(afterBulk.body?.tags));

    // ---- observed payloads for the report ----------------------------------
    console.log('\nobserved payloads:');
    console.log(`  POST add -> ${JSON.stringify({status: added.status, tag: added.body.tag, created: added.body.created, tags: added.body.item.tags})}`);
    console.log(`  POST add again -> ${JSON.stringify({tag: addedAgain.body.tag, created: addedAgain.body.created})}`);
    console.log(`  DELETE -> ${JSON.stringify({status: removed.status, tag: removed.body.tag, removed: removed.body.removed, tags: removed.body.item.tags})}`);
    console.log(`  GET /api/mail/tags -> ${JSON.stringify({items: tagList.body.items, total: tagList.body.total})}`);
    console.log(`  folder-scoped grantee tags -> ${JSON.stringify(scopedList.body.items.map(item => item.tag))}`);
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
      console.error(serverLog.split('\n').slice(-60).join('\n'));
    }
    console.log(`\ncleanup: removing ${DATA_DIR}`);
    rmSync(DATA_DIR, {recursive: true, force: true});
    console.log(`server alive before cleanup: ${existsSync(DB_PATH) ? 'yes (removed)' : 'no'}`);
    check('server process stopped', child.exitCode !== null || child.signalCode !== null, `exitCode=${child.exitCode} signal=${child.signalCode}`);
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all manual category checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
