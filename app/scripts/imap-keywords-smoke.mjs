#!/usr/bin/env node
/**
 * End-to-end smoke test for IMAP keywords = Dino-Mail categories.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file), creates a session and
 * an app password directly in that file, seeds real messages over SMTP, then
 * talks to the IMAP server with imapflow exactly like a mail client would:
 *
 *   SELECT FLAGS      `* FLAGS (...)` lists the keywords in use (categories)
 *   FETCH FLAGS       message categories surface as IMAP keywords
 *   SEARCH KEYWORD    and UNKEYWORD (plus UID SEARCH) find by keyword
 *   STORE +FLAGS      a keyword atom creates the message_tags row
 *   STORE -FLAGS      a keyword atom removes it
 *   STORE FLAGS       replaces keywords (and leaves system flags alone when only
 *                     the keyword half is requested)
 *   APPEND / MOVE     keywords travel with the copy; EXPUNGE drops the tag rows
 *   web API -> IMAP   a category added in the reader is visible to IMAP clients
 *                     (FETCH FLAGS and CONDSTORE CHANGEDSINCE)
 *
 * Run from the app directory (the server entry needs tsx):
 *
 *   node scripts/imap-keywords-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {rmSync, mkdirSync, existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import nodemailer from 'nodemailer';
import {ImapFlow} from 'imapflow';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `imap-keywords-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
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

async function waitFor(fn, {timeout = 20000, interval = 200, label = 'condition'} = {}) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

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

function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'imap-keywords-smoke');
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

function flagSet(value) {
  return [...(value ?? [])].sort();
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
  let client = null;
  try {
    await waitForHttp(`http://127.0.0.1:${httpPort}/api/health`);
    await waitForTcp(smtpPort);
    await waitForTcp(imapPort);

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

    // A real mail client logs in with an app password (IMAP LOGIN).
    const appPassword = await api('/api/app-passwords', {
      method: 'POST',
      cookie: ownerCookie,
      body: {label: 'imap-keywords-smoke'},
    });
    requireCondition(appPassword.status === 201, `app password: ${JSON.stringify(appPassword.body)}`);
    const password = appPassword.body.password;

    // ---- seed real SMTP mail ----------------------------------------------
    const transport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    const sentUidsBySubject = new Map();
    async function send(to, subject) {
      await transport.sendMail({from: 'sender@example.org', to, subject, text: `body of ${subject}`, envelope: {from: 'sender@example.org', to}});
      sentUidsBySubject.set(subject, null);
    }
    const plusSubject = `kw-plus ${RUN}`;
    const plainSubject = `kw-plain ${RUN}`;
    await send('you+news@localhost', plusSubject);
    await send('you@localhost', plainSubject);

    // ---- IMAP session -----------------------------------------------------
    client = new ImapFlow({
      host: '127.0.0.1',
      port: imapPort,
      secure: false,
      auth: {user: OWNER_EMAIL, pass: password},
      logger: false,
    });
    client.on('error', error => console.log(`[imap client error] ${error.message}`));
    await client.connect();
    const inbox = await client.mailboxOpen('INBOX');
    check('IMAP LOGIN + SELECT INBOX works', inbox?.exists >= 2, `exists=${inbox?.exists}`);

    const findUid = async subject => {
      const matches = await client.search({subject}, {uid: true});
      return Array.isArray(matches) && matches.length > 0 ? matches[0] : null;
    };
    const plusUid = await waitFor(() => findUid(plusSubject), {label: 'plus-addressed message'});
    const plainUid = await waitFor(() => findUid(plainSubject), {label: 'plain message'});
    console.log(`uids: plus=${plusUid} plain=${plainUid}`);

    const fetchFlags = async uid => {
      const fetched = await client.fetchOne(uid, {uid: true, flags: true}, {uid: true});
      return fetched ? flagSet(fetched.flags) : [];
    };

    // ---- 1. FETCH FLAGS: categories are keywords --------------------------
    const plusFlags = await fetchFlags(plusUid);
    check(
      'FETCH FLAGS of you+news@ message contains the keyword "news"',
      plusFlags.includes('news'),
      JSON.stringify(plusFlags),
    );
    const plainFlags = await fetchFlags(plainUid);
    check('FETCH FLAGS of an untagged message has no keywords', !plainFlags.some(flag => flag === 'news'), JSON.stringify(plainFlags));

    // ---- 2. SELECT FLAGS lists the keywords in use ------------------------
    const selectFlags = flagSet(client.mailbox.flags);
    check('SELECT `* FLAGS` lists the category keyword in use ("news")', selectFlags.includes('news'), JSON.stringify(selectFlags));
    const permanentFlags = flagSet(client.mailbox.permanentFlags);
    check('PERMANENTFLAGS allows keywords (\\*)', permanentFlags.includes('\\*'), JSON.stringify(permanentFlags));

    // ---- 3. SEARCH KEYWORD / UNKEYWORD (and UID SEARCH) -------------------
    const keywordSearch = await client.search({keyword: 'news'}, {uid: true});
    check(
      'SEARCH KEYWORD news finds only the tagged message',
      JSON.stringify(keywordSearch) === JSON.stringify([plusUid]),
      JSON.stringify(keywordSearch),
    );
    const unkeywordSearch = await client.search({unkeyword: 'news'}, {uid: true});
    check(
      'SEARCH UNKEYWORD news excludes the tagged message',
      !unkeywordSearch.includes(plusUid) && unkeywordSearch.includes(plainUid),
      JSON.stringify(unkeywordSearch),
    );
    const uppercaseKeyword = await client.search({keyword: 'NEWS'}, {uid: true});
    check(
      'SEARCH KEYWORD is case-insensitive (NEWS == news)',
      JSON.stringify(uppercaseKeyword) === JSON.stringify([plusUid]),
      JSON.stringify(uppercaseKeyword),
    );

    // ---- 4. web API tag -> IMAP FLAGS (and CHANGEDSINCE) -----------------
    const highestBefore = client.mailbox.highestModseq;
    const apiAdd = await api(`/api/mail/messages/${await db
      .prepare('SELECT id FROM messages WHERE subject = ?')
      .get(plainSubject).id}/tags`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {tag: 'fromapi'},
    });
    check('web API adds a category to the plain message', apiAdd.status === 200 && apiAdd.body.created === true, JSON.stringify(apiAdd.body));
    const flagsAfterApi = await fetchFlags(plainUid);
    check(
      'IMAP FETCH FLAGS sees the category the web API/reader added',
      flagsAfterApi.includes('fromapi'),
      JSON.stringify(flagsAfterApi),
    );
    const changedSince = await client.fetchOne(
      plainUid,
      {uid: true, flags: true},
      {uid: true, changedSince: Number(highestBefore)},
    );
    check(
      'CONDSTORE FETCH FLAGS (CHANGEDSINCE highest) reports the tag change',
      changedSince !== false && changedSince !== undefined && flagSet(changedSince.flags).includes('fromapi'),
      JSON.stringify(changedSince === false || changedSince === undefined ? changedSince : flagSet(changedSince.flags)),
    );
    const apiSearch = await client.search({keyword: 'fromapi'}, {uid: true});
    check('SEARCH KEYWORD finds an API-added category', JSON.stringify(apiSearch) === JSON.stringify([plainUid]), JSON.stringify(apiSearch));

    // ---- 5. STORE +FLAGS keyword -> message_tags row ---------------------
    const stored = await client.messageFlagsAdd({uid: plainUid}, ['manual'], {uid: true});
    check('STORE +FLAGS manual succeeds', stored !== false);
    const afterStore = await fetchFlags(plainUid);
    check('STORE +FLAGS manual shows the keyword on FETCH', afterStore.includes('manual'), JSON.stringify(afterStore));
    const tagRow = db
      .prepare(
        `SELECT mt.tag AS tag FROM message_tags mt JOIN messages m ON m.id = mt.message_id
          WHERE m.subject = ? ORDER BY mt.tag`,
      )
      .all(plainSubject)
      .map(row => row.tag);
    check('STORE +FLAGS wrote message_tags rows (fromapi, manual)', JSON.stringify(tagRow) === JSON.stringify(['fromapi', 'manual']), JSON.stringify(tagRow));
    const storeSearch = await client.search({keyword: 'manual'}, {uid: true});
    check('SEARCH KEYWORD finds the STORE +FLAGS keyword', JSON.stringify(storeSearch) === JSON.stringify([plainUid]), JSON.stringify(storeSearch));

    // ---- 6. STORE +FLAGS (system flag) keeps the keywords ----------------
    await client.messageFlagsAdd({uid: plainUid}, ['\\Seen'], {uid: true});
    const seenWithKeywords = await fetchFlags(plainUid);
    check(
      'STORE +FLAGS \\Seen keeps the keywords (system flags untouched)',
      seenWithKeywords.includes('\\Seen') && seenWithKeywords.includes('manual') && seenWithKeywords.includes('fromapi'),
      JSON.stringify(seenWithKeywords),
    );

    // ---- 7. STORE -FLAGS keyword removes the tag row ---------------------
    await client.messageFlagsRemove({uid: plainUid}, ['manual'], {uid: true});
    const afterRemoveFlag = await fetchFlags(plainUid);
    check(
      'STORE -FLAGS manual removes the keyword but keeps \\Seen',
      !afterRemoveFlag.includes('manual') && afterRemoveFlag.includes('\\Seen'),
      JSON.stringify(afterRemoveFlag),
    );
    const tagsAfterRemove = db
      .prepare(
        `SELECT mt.tag AS tag FROM message_tags mt JOIN messages m ON m.id = mt.message_id
          WHERE m.subject = ? ORDER BY mt.tag`,
      )
      .all(plainSubject)
      .map(row => row.tag);
    check('STORE -FLAGS deleted the manual tag row', JSON.stringify(tagsAfterRemove) === JSON.stringify(['fromapi']), JSON.stringify(tagsAfterRemove));

    // ---- 8. STORE FLAGS replaces keywords (and only the requested system
    //         flags), which is the RFC 3501 replace semantics --------------
    await client.messageFlagsSet({uid: plainUid}, ['\\Flagged', 'kept'], {uid: true});
    const afterSet = await fetchFlags(plainUid);
    check(
      'STORE FLAGS replaces keywords and system flags (kept + \\Flagged, no fromapi/\\Seen)',
      afterSet.includes('kept') && afterSet.includes('\\Flagged') && !afterSet.includes('fromapi') && !afterSet.includes('\\Seen'),
      JSON.stringify(afterSet),
    );

    // ---- 9. APPEND with a keyword -----------------------------------------
    const appendSubject = `kw-append ${RUN}`;
    const appendRaw = Buffer.from(
      [
        'From: sender@example.org',
        `To: ${OWNER_EMAIL}`,
        `Subject: ${appendSubject}`,
        `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'appended over IMAP',
        '',
      ].join('\r\n'),
    );
    const appended = await client.append('INBOX', appendRaw, ['\\Seen', 'appendtag'], new Date());
    check(
      'APPEND with a keyword returns an APPENDUID',
      Boolean(appended?.uid),
      JSON.stringify({uid: Number(appended?.uid ?? 0), destination: appended?.destination}),
    );
    const appendUid = await waitFor(() => findUid(appendSubject), {label: 'appended message'});
    const appendFlags = await fetchFlags(appendUid);
    check(
      'APPEND stored the keyword and the system flag',
      appendFlags.includes('appendtag') && appendFlags.includes('\\Seen'),
      JSON.stringify(appendFlags),
    );

    // ---- 10. MOVE carries keywords; the source rows are gone --------------
    // Re-tag the plain message over IMAP and move it to Archive.
    await client.messageFlagsAdd({uid: plainUid}, ['nomove'], {uid: true});
    const moved = await client.messageMove({uid: plainUid}, 'Archive', {uid: true});
    check(
      'UID MOVE to Archive returns a COPYUID map',
      Boolean(moved?.uidMap?.size),
      JSON.stringify({uidMap: [...(moved?.uidMap ?? [])].map(([from, to]) => [Number(from), Number(to)])}),
    );
    const archiveUid = moved.uidMap.get(plainUid);
    await client.mailboxOpen('Archive');
    const archiveFlags = await fetchFlags(archiveUid);
    check(
      'the moved copy keeps its keywords (kept/nomove from STORE FLAGS)',
      archiveFlags.includes('kept') && archiveFlags.includes('nomove') && !archiveFlags.includes('fromapi'),
      JSON.stringify(archiveFlags),
    );
    const archiveRow = db
      .prepare(
        `SELECT m.id AS id, m.mailbox_id AS mailbox FROM messages m WHERE m.subject = ? AND m.mailbox_id = ?
         LIMIT 1`,
      )
      .get(plainSubject, db.prepare('SELECT id FROM mailboxes WHERE account_id = ? AND role = ?').get(owner.id, 'archive').id);
    const archivedTags = db
      .prepare('SELECT tag FROM message_tags WHERE message_id = ? ORDER BY tag')
      .all(archiveRow.id)
      .map(row => row.tag);
    check(
      'MOVE copied the message_tags rows to the destination copy',
      JSON.stringify(archivedTags) === JSON.stringify(['kept', 'nomove']),
      JSON.stringify(archivedTags),
    );
    const strayTags = db
      .prepare('SELECT COUNT(*) AS count FROM message_tags mt JOIN messages m ON m.id = mt.message_id WHERE m.subject = ?')
      .get(plainSubject);
    check('no duplicate tag rows remain for the moved message', Number(strayTags.count) === 2, `rows=${strayTags.count}`);

    // ---- 11. EXPUNGE drops the tag rows -----------------------------------
    await client.mailboxOpen('INBOX');
    const appendTagsBefore = db
      .prepare('SELECT COUNT(*) AS count FROM message_tags mt JOIN messages m ON m.id = mt.message_id WHERE m.subject = ?')
      .get(appendSubject);
    check('appended message has tag rows before expunge', Number(appendTagsBefore.count) === 1, `rows=${appendTagsBefore.count}`);
    await client.messageDelete({uid: appendUid}, {uid: true});
    await waitFor(() => client.mailbox.exists === inbox.exists - 1, {label: 'EXPUNGE to shrink INBOX'});
    const appendRowsAfter = db
      .prepare('SELECT COUNT(*) AS count FROM message_tags WHERE tag = ?')
      .get('appendtag');
    check('EXPUNGE removed the tag rows of the destroyed message', Number(appendRowsAfter.count) === 0, `rows=${appendRowsAfter.count}`);

    // ---- 12. the reader's category list sees the IMAP keywords -----------
    const tagsApi = await api('/api/mail/tags', {cookie: ownerCookie});
    const apiTags = tagList => tagList.body.items.map(item => item.tag);
    check(
      'GET /api/mail/tags lists the IMAP keyword categories (archive copy)',
      apiTags(tagsApi).includes('kept') && apiTags(tagsApi).includes('nomove') && !apiTags(tagsApi).includes('fromapi'),
      JSON.stringify(tagsApi.body.items),
    );
    const archivedDetail = await api(`/api/mail/message/${archiveRow.id}`, {cookie: ownerCookie});
    check(
      'GET /api/mail/message/:id shows the STORE-written categories',
      JSON.stringify(archivedDetail.body?.tags) === JSON.stringify(['kept', 'nomove']),
      JSON.stringify(archivedDetail.body?.tags),
    );

    // ---- observed values for the report -----------------------------------
    console.log('\nobserved values:');
    console.log(`  FETCH FLAGS (you+news@) -> ${JSON.stringify(plusFlags)}`);
    console.log(`  SELECT * FLAGS -> ${JSON.stringify(selectFlags)}`);
    console.log(`  PERMANENTFLAGS -> ${JSON.stringify(permanentFlags)}`);
    console.log(`  FETCH FLAGS after STORE +FLAGS manual -> ${JSON.stringify(afterStore)}`);
    console.log(`  GET /api/mail/tags -> ${JSON.stringify(tagsApi.body.items.map(({tag, count}) => ({tag, count})))}`);
    console.log(`  tags after STORE FLAGS replace -> ${JSON.stringify(archivedTags)}`);
    void selectFlags;
  } catch (error) {
    failures.push(`aborted: ${error?.stack ?? error}`);
    console.error(error);
  } finally {
    try {
      await client?.logout();
    } catch {
      // already disconnected
    }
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
    console.log(`\nPASS: all IMAP keyword checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
