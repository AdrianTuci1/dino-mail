#!/usr/bin/env node
/**
 * End-to-end smoke test for plus-addressing categories (message tags).
 *
 * It starts a DISPOSABLE server (own ports + own SQLite file; never the dev
 * stack on 3000/2525/1143), creates real sessions directly in that file, sends
 * real SMTP messages with nodemailer, then checks the HTTP API the UI consumes:
 *
 *   routing      you+news@ -> tag news; alias+tag@; catch-all+tag@; you+@ (no tag);
 *                untagged you@; union of tags when two RCPTs share one copy;
 *                exact full address (alias) wins over the plus-stripped base;
 *                reserved form categories (forms, form-*) are ignored in plus
 *                addressing (base still resolves, no tag assigned)
 *   storage      message_tags rows, PRIMARY KEY (message_id, tag), index by
 *                (account_id, tag)
 *   API          GET /api/mail/tags, GET /api/mail/list?tag=, message tags,
 *                search tags, DELETE /api/mail/tags/:tag
 *   guards       401 without a session, 403 for a role without mailboxes.read,
 *                403 read_only when deleting a tag with a `read` grant
 *
 * Run from the app directory (the server entry needs tsx):
 *
 *   node scripts/tags-smoke.mjs
 *
 * AUTH_DISABLED is deliberately NOT set: an AUTH_DISABLED server accepts unknown
 * recipients into the default account, which would hide broken routing. The test
 * also asserts that an unroutable recipient still gets 550.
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
const DATA_DIR = path.join(APP_DIR, 'data', `tags-smoke-${RUN}`);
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
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'tags-smoke');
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

    // ---- sessions (inserted straight into the disposable store) -------------
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const owner = db
      .prepare('SELECT id, email, role FROM accounts WHERE email = ?')
      .get(OWNER_EMAIL);
    requireCondition(owner, `seeded account ${OWNER_EMAIL} missing`);
    const ownerSession = issueSession(db, owner.id);
    check('seeded owner account has role owner', owner.role === 'owner', `role=${owner.role}`);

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

    const ownerCookie = ownerSession;
    const adminHeaders = {cookie: ownerCookie};

    // ---- fixtures ----------------------------------------------------------
    const aliasAlerts = await api('/api/aliases', {
      ...adminHeaders,
      method: 'POST',
      body: {address: 'alerts@localhost', accountId: owner.id},
    });
    requireCondition(aliasAlerts.status === 201, `alias alerts: ${JSON.stringify(aliasAlerts.body)}`);

    const catchAll = await api('/api/aliases', {
      ...adminHeaders,
      method: 'POST',
      body: {address: '*@localhost', accountId: owner.id},
    });
    requireCondition(catchAll.status === 201, `catch-all: ${JSON.stringify(catchAll.body)}`);

    const otherAccount = await api('/api/admin/mailboxes', {
      ...adminHeaders,
      method: 'POST',
      body: {localPart: 'other', name: 'Other mailbox'},
    });
    requireCondition(otherAccount.status === 201, `other account: ${JSON.stringify(otherAccount.body)}`);
    const otherId = otherAccount.body.item.id;
    const otherSession = issueSession(db, otherId);

    const memberAccount = await api('/api/admin/mailboxes', {
      ...adminHeaders,
      method: 'POST',
      body: {localPart: 'member', name: 'Member'},
    });
    requireCondition(memberAccount.status === 201, `member account: ${JSON.stringify(memberAccount.body)}`);
    const memberId = memberAccount.body.item.id;
    const memberSession = issueSession(db, memberId);

    // Exact full address (an alias) must win over the plus-stripped base (an account).
    const plusAlias = await api('/api/aliases', {
      ...adminHeaders,
      method: 'POST',
      body: {address: 'you+special@localhost', accountId: otherId},
    });
    requireCondition(plusAlias.status === 201, `plus alias: ${JSON.stringify(plusAlias.body)}`);

    // Share the owner mailbox with the member, read only.
    const readGrant = await api(`/api/admin/accounts/${owner.id}/access`, {
      ...adminHeaders,
      method: 'POST',
      body: {userId: memberId, permission: 'read'},
    });
    requireCondition(readGrant.status === 201, `read grant: ${JSON.stringify(readGrant.body)}`);

    // A viewer role account (no mailboxes.read at all) for the role guard.
    const viewerId = randomUUID();
    db.prepare(
      `INSERT INTO accounts (id, email, name, created_at, role, disabled, first_login)
       VALUES (?, ?, ?, ?, 'viewer', 0, 0)`,
    ).run(viewerId, 'viewer@localhost', 'Viewer', Date.now());
    const viewerSession = issueSession(db, viewerId);

    // ---- baseline ----------------------------------------------------------
    const emptyTags = await api('/api/mail/tags', {cookie: ownerCookie});
    check(
      'GET /api/mail/tags empty account -> {items: [], total: 0}',
      emptyTags.status === 200 && Array.isArray(emptyTags.body.items) && emptyTags.body.items.length === 0 && emptyTags.body.total === 0,
      JSON.stringify(emptyTags.body),
    );

    // ---- real SMTP delivery ------------------------------------------------
    const transport = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    const from = 'sender@example.org';
    const sends = [];
    async function send(to, subject) {
      const response = await transport.sendMail({
        from,
        to,
        subject,
        text: `body of ${subject}`,
        envelope: {from, to},
      });
      sends.push({to, subject, response: response.response});
      return response.response;
    }

    check('SMTP you+news@ accepted', /^250/.test(await send('you+news@localhost', 's-news-1')));
    check('SMTP you+News@ accepted (uppercase tag)', /^250/.test(await send('you+News@localhost', 's-news-upper')));
    check('SMTP alerts+news@ accepted (alias + tag)', /^250/.test(await send('alerts+news@localhost', 's-alias-news')));
    check('SMTP unknown+promo@ accepted (catch-all + tag)', /^250/.test(await send('unknown+promo@localhost', 's-catchall')));
    check('SMTP you@ accepted (untagged)', /^250/.test(await send('you@localhost', 's-untagged')));
    check('SMTP you+@ accepted (bogus plus behaves as base)', /^250/.test(await send('you+@localhost', 's-bogus-plus')));
    check(
      'SMTP you+forms@ accepted (reserved form category ignored)',
      /^250/.test(await send('you+forms@localhost', 's-reserved-forms')),
    );
    check(
      'SMTP you+form-contact@ accepted (reserved form-* category ignored)',
      /^250/.test(await send('you+form-contact@localhost', 's-reserved-form-contact')),
    );
    check(
      'SMTP you+Form-HTML@ accepted (reserved form-* is case-insensitive)',
      /^250/.test(await send('you+Form-HTML@localhost', 's-reserved-form-html-upper')),
    );
    check(
      'SMTP you+alpha@ + you+beta@ accepted (shared copy)',
      /^250/.test(await send(['you+alpha@localhost', 'you+beta@localhost'], 's-union')),
    );
    check('SMTP you+special@ accepted (exact alias wins)', /^250/.test(await send('you+special@localhost', 's-exact-alias')));

    // An unroutable recipient must still be rejected: proves routing, not the
    // AUTH_DISABLED catch-all, accepted the plus addresses above.
    let rejectedCode = null;
    try {
      await transport.sendMail({
        from,
        to: 'nobody@example.invalid',
        subject: 's-rejected',
        text: 'should bounce',
        envelope: {from, to: 'nobody@example.invalid'},
      });
    } catch (error) {
      rejectedCode = error.responseCode ?? null;
    }
    check('SMTP rejects unroutable nobody@example.invalid with 550', rejectedCode === 550, `responseCode=${rejectedCode}`);

    // ---- tags endpoint -----------------------------------------------------
    const tags = await api('/api/mail/tags', {cookie: ownerCookie});
    const tagItems = tags.body?.items ?? [];
    const byTag = new Map(tagItems.map(item => [item.tag, item]));
    check('GET /api/mail/tags -> 200 {items, total}', tags.status === 200 && Array.isArray(tagItems) && typeof tags.body.total === 'number');
    check(
      'tags sorted by count desc (top: news)',
      tagItems[0]?.tag === 'news' && tagItems[0]?.count === 3 && tagItems[0]?.unread === 3,
      JSON.stringify(tagItems[0]),
    );
    check('news counts 3 messages / 3 unread', byTag.get('news')?.count === 3 && byTag.get('news')?.unread === 3, JSON.stringify(byTag.get('news')));
    check('alias tag news counted (alerts+news@)', byTag.get('news') !== undefined);
    check('catch-all tag promo counted', byTag.get('promo')?.count === 1, JSON.stringify(byTag.get('promo')));
    check('shared-copy tag alpha counted', byTag.get('alpha')?.count === 1);
    check('shared-copy tag beta counted', byTag.get('beta')?.count === 1);
    check('uppercase News == news (no separate "News" bucket)', byTag.has('News') === false);
    check(
      'reserved form categories cannot be created from plus addresses',
      !byTag.has('forms') && !byTag.has('form-contact') && !byTag.has('form-html'),
      JSON.stringify(tagItems.map(item => item.tag)),
    );
    check('total = distinct tagged messages (3 news + promo + union = 5)', tags.body.total === 5, `total=${tags.body.total}`);
    check(
      'tags sorted: equal counts by tag asc',
      tagItems.map(item => item.tag).join(',') === 'news,alpha,beta,promo',
      tagItems.map(item => item.tag).join(','),
    );

    // ---- list payloads + tag filter ---------------------------------------
    const inbox = await api('/api/mail/list?folder=inbox', {cookie: ownerCookie});
    requireCondition(inbox.status === 200, `inbox list: ${JSON.stringify(inbox.body)}`);
    const items = inbox.body.items;
    check(
      'inbox list has 10 delivered owner copies (7 plus-address cases + 3 reserved-tag cases)',
      items.length === 10,
      `length=${items.length}`,
    );
    check('every list item carries tags: string[]', items.every(item => Array.isArray(item.tags)));
    check('inbox list has no s-exact-alias (exact alias routed elsewhere)', !items.some(item => item.subject === 's-exact-alias'));

    const bySubject = subject => items.find(item => item.subject === subject);
    check('you+news@ item tags ["news"]', (bySubject('s-news-1')?.tags ?? []).join(',') === 'news', JSON.stringify(bySubject('s-news-1')?.tags));
    check('you+News@ item tags ["news"] (normalised)', (bySubject('s-news-upper')?.tags ?? []).join(',') === 'news', JSON.stringify(bySubject('s-news-upper')?.tags));
    check('alias+tag item tags ["news"]', (bySubject('s-alias-news')?.tags ?? []).join(',') === 'news', JSON.stringify(bySubject('s-alias-news')?.tags));
    check('catch-all+tag item tags ["promo"]', (bySubject('s-catchall')?.tags ?? []).join(',') === 'promo');
    check('untagged you@ item tags []', (bySubject('s-untagged')?.tags ?? []).length === 0, JSON.stringify(bySubject('s-untagged')?.tags));
    check('you+@ (bogus plus) item tags []', (bySubject('s-bogus-plus')?.tags ?? []).length === 0, JSON.stringify(bySubject('s-bogus-plus')?.tags));
    check(
      'you+forms@ item tags [] (forms reserved; delivered to base)',
      bySubject('s-reserved-forms') !== undefined && (bySubject('s-reserved-forms')?.tags ?? []).length === 0,
      JSON.stringify(bySubject('s-reserved-forms')),
    );
    check(
      'you+form-contact@ item tags [] (form-* reserved; delivered to base)',
      bySubject('s-reserved-form-contact') !== undefined &&
        (bySubject('s-reserved-form-contact')?.tags ?? []).length === 0,
      JSON.stringify(bySubject('s-reserved-form-contact')),
    );
    check(
      'you+Form-HTML@ item tags [] (reserved form-* ignored after normalisation)',
      bySubject('s-reserved-form-html-upper') !== undefined &&
        (bySubject('s-reserved-form-html-upper')?.tags ?? []).length === 0,
      JSON.stringify(bySubject('s-reserved-form-html-upper')),
    );
    const unionItem = bySubject('s-union');
    check('shared copy has union tags ["alpha","beta"]', (unionItem?.tags ?? []).join(',') === 'alpha,beta', JSON.stringify(unionItem?.tags));
    check('one message copy for the shared recipients', items.filter(item => item.subject === 's-union').length === 1);

    const newsList = await api('/api/mail/list?folder=inbox&tag=news', {cookie: ownerCookie});
    check('GET /api/mail/list?tag=news filters to 3', newsList.status === 200 && newsList.body.items.length === 3, `status=${newsList.status} len=${newsList.body?.items?.length}`);
    check('tag=news items all carry news', (newsList.body.items ?? []).every(item => item.tags.includes('news')));

    const upperFilter = await api('/api/mail/list?folder=inbox&tag=News', {cookie: ownerCookie});
    check('?tag=News normalises to news', upperFilter.status === 200 && upperFilter.body.items.length === 3, `len=${upperFilter.body?.items?.length}`);

    const promoList = await api('/api/mail/list?folder=inbox&tag=promo', {cookie: ownerCookie});
    check('?tag=promo filters to 1', promoList.status === 200 && promoList.body.items.length === 1);

    const alphaList = await api('/api/mail/list?folder=inbox&tag=alpha', {cookie: ownerCookie});
    check('?tag=alpha finds the shared copy', alphaList.status === 200 && alphaList.body.items.length === 1 && alphaList.body.items[0].id === unionItem?.id);

    const noneList = await api('/api/mail/list?folder=inbox&tag=nosuchtag', {cookie: ownerCookie});
    check('?tag=nosuchtag -> empty list', noneList.status === 200 && noneList.body.items.length === 0);

    const sentFilter = await api('/api/mail/list?folder=sent&tag=news', {cookie: ownerCookie});
    check('tag filter combined with folder (sent+news -> 0)', sentFilter.status === 200 && sentFilter.body.items.length === 0);

    const invalidFilter = await api('/api/mail/list?folder=inbox&tag=!!!', {cookie: ownerCookie});
    check('?tag=!!! -> 400 invalid_tag', invalidFilter.status === 400 && invalidFilter.body.error === 'invalid_tag', JSON.stringify(invalidFilter.body));

    // ---- message detail ----------------------------------------------------
    const unionDetail = await api(`/api/mail/message/${unionItem.id}`, {cookie: ownerCookie});
    check('GET /api/mail/message/:id carries tags ["alpha","beta"]', (unionDetail.body?.tags ?? []).join(',') === 'alpha,beta', JSON.stringify(unionDetail.body?.tags));
    const untaggedDetail = await api(`/api/mail/message/${bySubject('s-untagged').id}`, {cookie: ownerCookie});
    check('untagged message detail tags []', Array.isArray(untaggedDetail.body?.tags) && untaggedDetail.body.tags.length === 0);

    // ---- search payloads ---------------------------------------------------
    const search = await api('/api/mail/search?q=s-news', {cookie: ownerCookie});
    check('search items carry tags', search.status === 200 && search.body.items.length === 3 && search.body.items.every(item => item.tags.includes('news')), `len=${search.body?.items?.length}`);

    // ---- exact-match-first: the alias copy lives in the other account ------
    const otherSwitch = await api('/api/mail/account', {method: 'POST', cookie: ownerCookie, body: {id: otherId}});
    const otherCookieHeader = cookieFrom(otherSwitch.headers, ACCOUNT_COOKIE);
    requireCondition(otherSwitch.status === 200 && otherCookieHeader, `switch to other account: ${JSON.stringify(otherSwitch.body)}`);
    const otherTags = await api('/api/mail/tags', {cookie: `${ownerCookie}; ${otherCookieHeader}`});
    check(
      'other account tags [{tag: "special", count: 1, unread: 1}]',
      otherTags.status === 200 && JSON.stringify(otherTags.body) === JSON.stringify({items: [{tag: 'special', count: 1, unread: 1}], total: 1}),
      JSON.stringify(otherTags.body),
    );
    const otherList = await api('/api/mail/list?folder=inbox&tag=special', {cookie: `${ownerCookie}; ${otherCookieHeader}`});
    check('exact full alias routed you+special@ to other account', otherList.status === 200 && otherList.body.items.length === 1 && otherList.body.items[0].subject === 's-exact-alias');
    await api('/api/mail/account', {method: 'POST', cookie: ownerCookie, body: {id: null}});

    // ---- storage guarantees ------------------------------------------------
    const columns = db
      .prepare('PRAGMA table_info(message_tags)')
      .all()
      .map(row => `${row.name}:${row.type}:${row.notnull}:${row.pk}`);
    check(
      'message_tags schema (message_id/tag/account_id/created_at, PK message_id+tag)',
      columns.join('|') === 'message_id:TEXT:1:1|tag:TEXT:1:2|account_id:TEXT:1:0|created_at:INTEGER:0:0',
      columns.join('|'),
    );
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'message_tags' ORDER BY name")
      .all()
      .map(row => row.name);
    check('message_tags index by (account_id, tag)', indexes.includes('message_tags_account_tag'), indexes.join(','));
    const unionRows = db
      .prepare('SELECT tag, account_id FROM message_tags WHERE message_id = ? ORDER BY tag')
      .all(unionItem.id);
    check(
      'shared copy stored exactly two tag rows (alpha, beta) for the owner account',
      unionRows.length === 2 && unionRows.map(row => row.tag).join(',') === 'alpha,beta' && unionRows.every(row => row.account_id === owner.id),
      JSON.stringify(unionRows),
    );
    let duplicateRejected = false;
    try {
      db.prepare('INSERT INTO message_tags (message_id, tag, account_id, created_at) VALUES (?, ?, ?, ?)').run(
        unionItem.id,
        'alpha',
        owner.id,
        0,
      );
    } catch (error) {
      duplicateRejected = /UNIQUE|PRIMARY/i.test(String(error));
    }
    check('PRIMARY KEY(message_id, tag) rejects duplicate rows', duplicateRejected);

    // ---- permission guards -------------------------------------------------
    const anon = await api('/api/mail/tags');
    check('unauthenticated GET /api/mail/tags -> 401', anon.status === 401 && anon.body.error === 'unauthenticated', JSON.stringify(anon.body));
    const viewer = await api('/api/mail/tags', {cookie: viewerSession});
    check('viewer role GET /api/mail/tags -> 403', viewer.status === 403 && viewer.body.error === 'forbidden', JSON.stringify(viewer.body));

    const memberSwitch = await api('/api/mail/account', {method: 'POST', cookie: memberSession, body: {id: owner.id}});
    const memberCookieHeader = cookieFrom(memberSwitch.headers, ACCOUNT_COOKIE);
    requireCondition(memberSwitch.status === 200 && memberCookieHeader, `member switch: ${JSON.stringify(memberSwitch.body)}`);
    const memberTags = await api('/api/mail/tags', {cookie: `${memberSession}; ${memberCookieHeader}`});
    check('read grantee can read tags (scoped)', memberTags.status === 200, JSON.stringify(memberTags.body));
    const memberDelete = await api('/api/mail/tags/news', {method: 'DELETE', cookie: `${memberSession}; ${memberCookieHeader}`});
    check(
      'read grantee DELETE /api/mail/tags/:tag -> 403 read_only',
      memberDelete.status === 403 && memberDelete.body.reason === 'read_only',
      JSON.stringify(memberDelete.body),
    );

    // ---- DELETE the category (write) then re-read --------------------------
    const remove = await api('/api/mail/tags/news', {method: 'DELETE', cookie: ownerCookie});
    check(
      'owner DELETE /api/mail/tags/news -> {ok, tag, removed: 3}',
      remove.status === 200 && remove.body.ok === true && remove.body.tag === 'news' && remove.body.removed === 3,
      JSON.stringify(remove.body),
    );
    const afterDelete = await api('/api/mail/tags', {cookie: ownerCookie});
    const afterTags = afterDelete.body.items.map(item => item.tag);
    check('news category gone from tags', !afterTags.includes('news'), afterTags.join(','));
    check('remaining categories alpha,beta,promo and total 2', JSON.stringify(afterTags) === JSON.stringify(['alpha', 'beta', 'promo']) && afterDelete.body.total === 2, JSON.stringify(afterDelete.body));
    const afterNewsList = await api('/api/mail/list?folder=inbox&tag=news', {cookie: ownerCookie});
    check('tag=news list now empty', afterNewsList.status === 200 && afterNewsList.body.items.length === 0);
    const newsDetail = await api(`/api/mail/message/${bySubject('s-news-1').id}`, {cookie: ownerCookie});
    check('message keeps existing after its tag is removed', newsDetail.status === 200 && newsDetail.body.tags.length === 0, JSON.stringify(newsDetail.body?.tags));
    const idempotentDelete = await api('/api/mail/tags/news', {method: 'DELETE', cookie: ownerCookie});
    check('DELETE unknown tag is idempotent {removed: 0}', idempotentDelete.status === 200 && idempotentDelete.body.removed === 0);

    // ---- hard delete (empty Trash) drops the copy's tag rows -----------------
    const promoItem = bySubject('s-catchall');
    const moved = await api(`/api/mail/message/${promoItem.id}/move`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {folder: 'trash'},
    });
    check('tagged message moved to Trash', moved.status === 200, JSON.stringify(moved.body));
    const emptied = await api('/api/mail/trash', {method: 'DELETE', cookie: ownerCookie});
    check('owner emptied Trash (hard delete)', emptied.status === 200 && emptied.body.deleted === 1, JSON.stringify(emptied.body));
    const orphanTags = db.prepare('SELECT COUNT(*) AS count FROM message_tags WHERE message_id = ?').get(promoItem.id);
    check('hard delete removed the copy\'s message_tags rows', Number(orphanTags.count) === 0, `rows=${orphanTags.count}`);

    // ---- observed payloads for the report ----------------------------------
    console.log('\nobserved payloads:');
    console.log(`  GET /api/mail/tags -> ${JSON.stringify({items: afterDelete.body.items.slice(0, 1), total: afterDelete.body.total})}`);
    console.log(`  GET /api/mail/list?folder=inbox&tag=promo -> ${JSON.stringify({folder: promoList.body.folder, itemTags: promoList.body.items[0]?.tags})}`);
    console.log(`  GET /api/mail/message/:id tags -> ${JSON.stringify(unionDetail.body.tags)}`);
    console.log(`  SMTP responses -> ${JSON.stringify(sends.map(send => send.response))}`);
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
    console.log(`\nPASS: all plus-addressing / tag checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
