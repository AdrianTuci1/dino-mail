#!/usr/bin/env node
/**
 * End-to-end smoke test for Forms: public endpoint, CORS, honeypot, rate limit,
 * stored submissions, notification email (Reply-To), admin CRUD, reply via
 * email and the Reply-To support added to the send pipeline.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real setup + login,
 * no AUTH_DISABLED) with SEND_PROVIDER=local so every outbound message is
 * observable as a real Sent copy. MAIL_FROM_NAME / MAIL_SIGNATURE_TEXT are set
 * so the notification and reply also prove the branding footer is preserved
 * alongside Reply-To.
 *
 * Covered:
 *   auth           admin routes 401 without a session; public endpoint sessionless
 *   recipients     accounts (including an added domain), exact alias, catch-all
 *                  marker (selectable:false), external allowed
 *   admin CRUD     create/patch/delete/rotate, custom token/slug validation
 *                  (lowercase 2–41, unique -> 409), field validation, random token
 *   public POST    JSON + urlencoded; flat fields kept (name/email/company/
 *                  message/source); visitor email_field + `email` fallback;
 *                  visitor_name from name/full_name/nume; stored submission
 *   CORS           preflight allowed/disallowed; POST allowed echoes origin +
 *                  Vary; POST disallowed 403 with no CORS headers; `*` wildcard;
 *                  unknown/inactive token 404; no CORS on the rest of the API
 *   JSON wins      urlencoded + Accept: application/json + success_redirect ->
 *                  200 JSON (no Location); browser form post -> 303 Location;
 *                  JSON content-type -> 200 JSON; honeypot mirrors success
 *   honeypot       `_gotcha` non-empty -> 200 {ok:true}, no store, no send
 *   rate limit     5/min per form+IP -> 429 + Retry-After; other IP unaffected;
 *                  preflight not counted
 *   validation     invalid/missing email, >50 fields, >5000-char value, >64 KB
 *                  body, nested field, malformed JSON, unsupported content type
 *   notification   To = recipient, Reply-To = visitor, From = form account with
 *                  display name + branding footer (text + HTML), subject, all
 *                  fields listed, Reply hint
 *   submissions    list (filter, pagination, newest first), detail (data, form,
 *                  reply_quote), PATCH read/unread, opening does not auto-read
 *   reply          text + quoted original (server adds quote if omitted),
 *                  quote-only/empty rejected, subject Re: <form name>, no
 *                  Reply-To, Sent copy, replied_at/reply_message_id, html path,
 *                  no-visitor-email -> 400
 *   isolation      acting account switch: forms/submissions/replies scoped;
 *                  foreign ids 404; reply from the sales account owns its Sent copy
 *   cascade        delete form removes submissions; old token 404
 *   rotate         old token 404, new token works, endpoint updated
 *   providers      Reply-To on the SMTP wire (throwaway sink) + Resend payload
 *                  (`reply_to`, omitted when unset) + stored raw MIME
 *
 * Run from the app directory:
 *
 *   node scripts/forms-smoke.mjs
 */

import {createHmac, randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import nodemailer from 'nodemailer';
import PostalMime from 'postal-mime';
import {SMTPServer} from 'smtp-server';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `forms-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const ENV_FROM_NAME = 'Staticlabs';
const ENV_SIGNATURE = 'Staticlabs — software that ships.\nhttps://staticlabs.ro';
const ADDED_DOMAIN = 'staticlabs.ro';
const APP_ORIGIN = 'https://staticlabs.ro';
const WWW_ORIGIN = 'https://www.staticlabs.ro';
const REDIRECT_URL = 'https://staticlabs.ro/thanks';

const failures = [];
const samples = {};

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

function rawHeader(raw, name) {
  const headerBlock = raw.split(/\r?\n\r?\n/)[0] ?? '';
  const line = headerBlock
    .split(/\r?\n/)
    .find(candidate => candidate.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line ? line.slice(line.indexOf(':') + 1).trim() : null;
}

function endsWithSignatureBlock(text, signatureText) {
  return (text ?? '').replace(/\n+$/, '').endsWith(`\n\n-- \n${signatureText}`);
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

/** Signed `morrow_account` switch cookie (see mail/routes.ts). */
function switchCookie(accountId) {
  const signature = createHmac('sha256', SESSION_SECRET)
    .update(`account:${accountId}`)
    .digest('base64url');
  return `morrow_account=${accountId}.${signature}`;
}

let ipSeq = 10;
/** Distinct client IP per public call so the rate limiter never interferes. */
function nextIp() {
  ipSeq += 1;
  return `198.51.100.${ipSeq}`;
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

    // -----------------------------------------------------------------------
    // Generic HTTP helpers
    // -----------------------------------------------------------------------
    const api = async (pathname, {method = 'GET', body, cookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      let payload;
      if (body !== undefined) {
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

    /** Public form POST with full control over headers/body. */
    const formPost = async (token, options = {}) => {
      const {
        json,
        raw,
        contentType = 'application/json',
        accept,
        origin,
        ip,
        headers: extra = {},
      } = options;
      const headers = {...extra};
      if (contentType !== null) headers['content-type'] = contentType;
      if (accept !== undefined) headers.accept = accept;
      if (origin !== undefined) headers.origin = origin;
      headers['x-forwarded-for'] = ip ?? nextIp();
      let body;
      if (raw !== undefined) body = raw;
      else if (json !== undefined) body = JSON.stringify(json);
      const response = await fetch(`${appUrl}/api/forms/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, headers: response.headers, body: parsed, text, response};
    };

    const formOptions = async (token, options = {}) => {
      const headers = {...(options.headers ?? {})};
      if (options.origin !== undefined) headers.origin = options.origin;
      if (options.method) headers['access-control-request-method'] = options.method;
      if (options.headersList) headers['access-control-request-headers'] = options.headersList;
      const response = await fetch(`${appUrl}/api/forms/${encodeURIComponent(token)}`, {
        method: 'OPTIONS',
        headers,
      });
      return {status: response.status, headers: response.headers};
    };

    // -----------------------------------------------------------------------
    // Sent-mail helpers (per account)
    // -----------------------------------------------------------------------
    const sentSeen = new Map();
    const sentRows = accountId => {
      const mailbox = db
        .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'sent'")
        .get(accountId);
      if (!mailbox) return [];
      return db
        .prepare(
          `SELECT id, uid, raw, subject, from_name, from_email, to_json, body_text, message_id
             FROM messages WHERE mailbox_id = ? ORDER BY uid`,
        )
        .all(mailbox.id);
    };
    const sentCount = accountId => sentRows(accountId).length;
    async function freshSent(accountId, label) {
      const rows = sentRows(accountId);
      let seen = sentSeen.get(accountId);
      if (!seen) {
        seen = new Set();
        sentSeen.set(accountId, seen);
      }
      const fresh = rows.filter(row => !seen.has(row.id));
      for (const row of rows) seen.add(row.id);
      requireCondition(fresh.length > 0, `no new Sent copy for ${label} (have ${rows.length})`);
      const parsed = [];
      for (const row of fresh) {
        parsed.push({row, parsed: await PostalMime.parse(row.raw)});
      }
      return parsed;
    }
    async function nextSent(accountId, label) {
      const fresh = await freshSent(accountId, label);
      return fresh[fresh.length - 1];
    }
    const submissionRows = formId =>
      db.prepare('SELECT * FROM form_submissions WHERE form_id = ? ORDER BY created_at, rowid').all(formId);
    const formRowById = formId => db.prepare('SELECT * FROM forms WHERE id = ?').get(formId);

    // =======================================================================
    // 0. Auth + setup
    // =======================================================================
    console.log('\n[0] auth + setup');
    const anonForms = await api('/api/admin/forms');
    check('GET /api/admin/forms without a session -> 401', anonForms.status === 401 && anonForms.body?.error === 'unauthenticated', JSON.stringify(anonForms.body));
    const anonCreate = await api('/api/admin/forms', {method: 'POST', body: {name: 'x'}});
    check('POST /api/admin/forms without a session -> 401', anonCreate.status === 401, JSON.stringify(anonCreate.body));
    const anonRecipients = await api('/api/admin/forms/recipients');
    check('GET /api/admin/forms/recipients without a session -> 401', anonRecipients.status === 401, JSON.stringify(anonRecipients.body));
    const unknownToken = await formPost('does-not-exist', {json: {email: 'a@b.com'}, origin: APP_ORIGIN});
    check('public POST unknown token -> 404 (no session needed)', unknownToken.status === 404 && unknownToken.body?.error === 'not_found' && unknownToken.headers.get('access-control-allow-origin') === null, JSON.stringify(unknownToken.body));

    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    check('owner setup succeeds', setup.status === 200, JSON.stringify(setup.body));
    const ownerCookie = cookieFromResponse(setup.response);
    check('setup returned a session cookie', /^morrow_session=/.test(ownerCookie));
    owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing after setup');

    // =======================================================================
    // 1. Fixtures: added domain, mailboxes, aliases, second account
    // =======================================================================
    console.log('\n[1] domain / mailboxes / aliases');
    const addDomain = await api('/api/domains', {
      method: 'POST',
      cookie: ownerCookie,
      body: {hostname: ADDED_DOMAIN},
    });
    check('add receiving domain staticlabs.ro', addDomain.status === 201, JSON.stringify(addDomain.body));

    const helloBox = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'hello', name: 'Staticlabs', roleType: 'personal', domain: ADDED_DOMAIN},
    });
    check('create mailbox hello@staticlabs.ro on the added domain', helloBox.status === 201 && helloBox.body?.item?.address === `hello@${ADDED_DOMAIN}`, JSON.stringify(helloBox.body));
    const salesBox = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'sales', name: 'Sales', roleType: 'personal'},
    });
    check('create mailbox sales@mail.staticlabs.ro', salesBox.status === 201, JSON.stringify(salesBox.body));
    const sales = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get('sales@mail.staticlabs.ro');
    requireCondition(sales, 'sales account missing');

    const supportAlias = await api('/api/aliases', {
      method: 'POST',
      cookie: ownerCookie,
      body: {address: 'support@mail.staticlabs.ro', accountId: owner.id},
    });
    check('create exact alias support@mail.staticlabs.ro', supportAlias.status === 201, JSON.stringify(supportAlias.body));
    const catchAll = await api('/api/aliases', {
      method: 'POST',
      cookie: ownerCookie,
      body: {address: `*@${ADDED_DOMAIN}`, accountId: owner.id},
    });
    check('create catch-all alias *@staticlabs.ro', catchAll.status === 201, JSON.stringify(catchAll.body));

    // =======================================================================
    // 2. Recipient suggestions
    // =======================================================================
    console.log('\n[2] recipient suggestions');
    const recipients = await api('/api/admin/forms/recipients', {cookie: ownerCookie});
    const recipientItems = recipients.body?.items ?? [];
    const byAddress = new Map(recipientItems.map(item => [item.address, item]));
    check('GET /api/admin/forms/recipients -> 200', recipients.status === 200, JSON.stringify(recipients.body).slice(0, 300));
    check(
      'recipients include account addresses (owner + added-domain mailbox) as selectable',
      byAddress.get(OWNER_EMAIL)?.kind === 'account' &&
        byAddress.get(OWNER_EMAIL)?.selectable === true &&
        byAddress.get(`hello@${ADDED_DOMAIN}`)?.kind === 'account' &&
        byAddress.get(`hello@${ADDED_DOMAIN}`)?.selectable === true,
      JSON.stringify(recipientItems),
    );
    check(
      'recipients include exact aliases as selectable',
      byAddress.get('support@mail.staticlabs.ro')?.kind === 'alias' &&
        byAddress.get('support@mail.staticlabs.ro')?.selectable === true,
    );
    check(
      'recipients include catch-all rules, clearly not selectable',
      byAddress.get(`*@${ADDED_DOMAIN}`)?.kind === 'catch_all' &&
        byAddress.get(`*@${ADDED_DOMAIN}`)?.selectable === false &&
        /cannot be a form recipient/i.test(byAddress.get(`*@${ADDED_DOMAIN}`)?.detail ?? ''),
      JSON.stringify(byAddress.get(`*@${ADDED_DOMAIN}`)),
    );
    check(
      'recipients report external addresses allowed + receiving domains',
      recipients.body?.external_allowed === true &&
        Array.isArray(recipients.body?.domains) &&
        recipients.body.domains.includes(ADDED_DOMAIN) &&
        recipients.body.domains.includes('mail.staticlabs.ro'),
      JSON.stringify({external: recipients.body?.external_allowed, domains: recipients.body?.domains}),
    );

    // =======================================================================
    // 3. Admin create/patch validation
    // =======================================================================
    console.log('\n[3] admin form validation');
    const invalidCases = [
      ['empty name', {name: '', recipient_address: OWNER_EMAIL}, 400, 'invalid_name'],
      ['name too long', {name: 'x'.repeat(121), recipient_address: OWNER_EMAIL}, 400, 'invalid_name'],
      ['multiline name', {name: 'Line\nBreak', recipient_address: OWNER_EMAIL}, 400, 'invalid_name'],
      ['invalid recipient', {name: 'A', recipient_address: 'not-an-email'}, 400, 'invalid_recipient'],
      ['catch-all recipient', {name: 'A', recipient_address: `*@${ADDED_DOMAIN}`}, 400, 'invalid_recipient'],
      ['origin with path', {name: 'A', recipient_address: OWNER_EMAIL, allowed_origins: ['https://staticlabs.ro/contact']}, 400, 'invalid_origins'],
      ['origin not a url', {name: 'A', recipient_address: OWNER_EMAIL, allowed_origins: ['staticlabs.ro']}, 400, 'invalid_origins'],
      ['javascript redirect', {name: 'A', recipient_address: OWNER_EMAIL, success_redirect: 'javascript:alert(1)'}, 400, 'invalid_redirect'],
      ['multiline redirect', {name: 'A', recipient_address: OWNER_EMAIL, success_redirect: 'https://staticlabs.ro/ok\nSet-Cookie: x=1'}, 400, 'invalid_redirect'],
      ['bad email_field', {name: 'A', recipient_address: OWNER_EMAIL, email_field: 'bad key!'}, 400, 'invalid_email_field'],
      ['non-string inbox_tag', {name: 'A', recipient_address: OWNER_EMAIL, inbox_tag: 42}, 400, 'invalid_inbox_tag'],
      ['too-long inbox_tag', {name: 'A', recipient_address: OWNER_EMAIL, inbox_tag: 'x'.repeat(33)}, 400, 'invalid_inbox_tag'],
      ['symbol-only inbox_tag', {name: 'A', recipient_address: OWNER_EMAIL, inbox_tag: '!!!'}, 400, 'invalid_inbox_tag'],
      ['non-boolean active', {name: 'A', recipient_address: OWNER_EMAIL, active: 'yes'}, 400, 'invalid_active'],
      ['uppercase custom token', {name: 'A', recipient_address: OWNER_EMAIL, public_token: 'Contact'}, 400, 'invalid_public_token'],
      ['too-short custom token', {name: 'A', recipient_address: OWNER_EMAIL, public_token: 'c'}, 400, 'invalid_public_token'],
      ['symbol custom token', {name: 'A', recipient_address: OWNER_EMAIL, public_token: 'contact_us'}, 400, 'invalid_public_token'],
      ['disagreeing public_token/slug', {name: 'A', recipient_address: OWNER_EMAIL, public_token: 'one-token', slug: 'other-token'}, 400, 'invalid_public_token'],
    ];
    for (const [label, payload, status, error] of invalidCases) {
      const result = await api('/api/admin/forms', {method: 'POST', cookie: ownerCookie, body: payload});
      check(`create rejects ${label}`, result.status === status && result.body?.error === error, `${result.status} ${JSON.stringify(result.body)}`);
    }
    const badJson = await fetch(`${appUrl}/api/admin/forms`, {
      method: 'POST',
      headers: {cookie: ownerCookie, 'content-type': 'application/json'},
      body: '{not json',
    });
    check('create rejects malformed JSON -> 400 invalid_json', badJson.status === 400, `HTTP ${badJson.status}`);

    // =======================================================================
    // 4. Create forms
    // =======================================================================
    console.log('\n[4] create forms');
    const contactRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        name: 'Contact staticlabs.ro',
        recipient_address: OWNER_EMAIL,
        allowed_origins: [APP_ORIGIN, WWW_ORIGIN],
        success_redirect: REDIRECT_URL,
        public_token: 'contact',
      },
    });
    const contactForm = contactRes.body?.item;
    check(
      'POST /api/admin/forms (custom token "contact") -> 201',
      contactRes.status === 201 &&
        contactForm?.public_token === 'contact' &&
        contactForm?.endpoint === `${appUrl}/api/forms/contact` &&
        contactForm?.name === 'Contact staticlabs.ro' &&
        contactForm?.recipient_address === OWNER_EMAIL &&
        JSON.stringify(contactForm?.allowed_origins) === JSON.stringify([APP_ORIGIN, WWW_ORIGIN]) &&
        contactForm?.success_redirect === REDIRECT_URL &&
        contactForm?.email_field === 'email' &&
        contactForm?.inbox_tag === 'form-contact' &&
        contactForm?.active === true &&
        contactForm?.store_submissions === true &&
        contactForm?.submissions?.total === 0 &&
        contactForm?.submissions?.unread === 0,
      JSON.stringify(contactRes.body),
    );
    requireCondition(contactForm, 'contact form missing');

    const dupToken = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Duplicate', recipient_address: OWNER_EMAIL, public_token: 'contact'},
    });
    check('duplicate custom token -> 409 token_taken', dupToken.status === 409 && dupToken.body?.error === 'token_taken', JSON.stringify(dupToken.body));
    const dupSlug = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Duplicate', recipient_address: OWNER_EMAIL, slug: 'contact'},
    });
    check('duplicate slug -> 409 token_taken', dupSlug.status === 409 && dupSlug.body?.error === 'token_taken', JSON.stringify(dupSlug.body));

    const supportRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Support', recipient_address: 'support@mail.staticlabs.ro', slug: 'support'},
    });
    const supportForm = supportRes.body?.item;
    check(
      'POST with slug alias "support" -> 201, defaults applied',
      supportRes.status === 201 &&
        supportForm?.public_token === 'support' &&
        Array.isArray(supportForm?.allowed_origins) &&
        supportForm.allowed_origins.length === 0 &&
        supportForm?.success_redirect === null &&
        supportForm?.inbox_tag === 'form-support' &&
        supportForm?.store_submissions === true,
      JSON.stringify(supportRes.body),
    );
    requireCondition(supportForm, 'support form missing');

    const captureRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        name: 'Lead capture (no store)',
        recipient_address: 'external@example.com',
        allowed_origins: [APP_ORIGIN],
        email_field: 'contact_email',
        inbox_tag: 'Leads!',
        store_submissions: false,
        public_token: 'capture',
      },
    });
    const captureForm = captureRes.body?.item;
    check(
      'POST external recipient + custom email_field + store_submissions=false -> 201',
      captureRes.status === 201 &&
        captureForm?.recipient_address === 'external@example.com' &&
        captureForm?.email_field === 'contact_email' &&
        captureForm?.inbox_tag === 'leads' &&
        captureForm?.store_submissions === false,
      JSON.stringify(captureRes.body),
    );
    requireCondition(captureForm, 'capture form missing');

    const rateRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Rate limit', recipient_address: OWNER_EMAIL, allowed_origins: ['*'], public_token: 'rate'},
    });
    const rateForm = rateRes.body?.item;
    check('POST wildcard origins form -> 201', rateRes.status === 201 && JSON.stringify(rateForm?.allowed_origins) === JSON.stringify(['*']), JSON.stringify(rateRes.body));
    requireCondition(rateForm, 'rate form missing');

    const inactiveRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Inactive form', recipient_address: OWNER_EMAIL, public_token: 'inactive'},
    });
    const inactiveForm = inactiveRes.body?.item;
    requireCondition(inactiveForm, 'inactive form missing');
    const deactivate = await api(`/api/admin/forms/${inactiveForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {active: false},
    });
    check('PATCH active:false -> 200', deactivate.status === 200 && deactivate.body?.item?.active === false, JSON.stringify(deactivate.body));

    const deleteRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Delete me', recipient_address: OWNER_EMAIL, public_token: 'delete-me'},
    });
    const deleteForm = deleteRes.body?.item;
    requireCondition(deleteForm, 'delete-me form missing');

    const rotateRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Rotate me', recipient_address: OWNER_EMAIL, public_token: 'rotate-me'},
    });
    const rotateForm = rotateRes.body?.item;
    requireCondition(rotateForm, 'rotate-me form missing');

    const randomRes = await api('/api/admin/forms', {
      method: 'POST',
      cookie: ownerCookie,
      body: {name: 'Random token draft', recipient_address: OWNER_EMAIL},
    });
    const randomForm = randomRes.body?.item;
    check(
      'POST without a token -> random URL-safe token >= 24 chars',
      randomRes.status === 201 &&
        typeof randomForm?.public_token === 'string' &&
        randomForm.public_token.length >= 24 &&
        /^[A-Za-z0-9_-]+$/.test(randomForm.public_token) &&
        randomForm.inbox_tag ===
          `form-${randomForm.public_token}`.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32),
      JSON.stringify(randomRes.body),
    );
    requireCondition(randomForm, 'random form missing');

    // PATCH: partial edit + validation + token stays stable.
    const patchRandom = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        name: 'Updated draft',
        allowed_origins: [APP_ORIGIN],
        success_redirect: 'https://staticlabs.ro/ok',
        email_field: 'contact_email',
        active: false,
        store_submissions: false,
      },
    });
    check(
      'PATCH form updates fields and keeps the token',
      patchRandom.status === 200 &&
        patchRandom.body?.item?.name === 'Updated draft' &&
        JSON.stringify(patchRandom.body?.item?.allowed_origins) === JSON.stringify([APP_ORIGIN]) &&
        patchRandom.body?.item?.success_redirect === 'https://staticlabs.ro/ok' &&
        patchRandom.body?.item?.email_field === 'contact_email' &&
        patchRandom.body?.item?.active === false &&
        patchRandom.body?.item?.store_submissions === false &&
        patchRandom.body?.item?.public_token === randomForm.public_token,
      JSON.stringify(patchRandom.body),
    );
    const patchTag = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {inbox_tag: 'Form-Draft!'},
    });
    check(
      'PATCH inbox_tag normalises like any category ("Form-Draft!" -> "form-draft")',
      patchTag.status === 200 && patchTag.body?.item?.inbox_tag === 'form-draft',
      JSON.stringify(patchTag.body?.item ?? patchTag.body),
    );
    const patchTagTooLong = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {inbox_tag: 'y'.repeat(33)},
    });
    check('PATCH inbox_tag longer than 32 chars -> 400 invalid_inbox_tag', patchTagTooLong.status === 400 && patchTagTooLong.body?.error === 'invalid_inbox_tag', JSON.stringify(patchTagTooLong.body));
    const patchTagSymbols = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {inbox_tag: '!!!'},
    });
    check('PATCH symbol-only inbox_tag -> 400 invalid_inbox_tag', patchTagSymbols.status === 400 && patchTagSymbols.body?.error === 'invalid_inbox_tag', JSON.stringify(patchTagSymbols.body));
    const patchTagNumber = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {inbox_tag: 7},
    });
    check('PATCH non-string inbox_tag -> 400 invalid_inbox_tag', patchTagNumber.status === 400 && patchTagNumber.body?.error === 'invalid_inbox_tag', JSON.stringify(patchTagNumber.body));
    const patchTagDisabled = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {inbox_tag: ''},
    });
    check("PATCH inbox_tag '' disables auto-tagging (DTO inbox_tag '')", patchTagDisabled.status === 200 && patchTagDisabled.body?.item?.inbox_tag === '', JSON.stringify(patchTagDisabled.body?.item ?? patchTagDisabled.body));
    const patchTagEmptyObject = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {name: 'Updated draft'},
    });
    check('PATCH omitting inbox_tag keeps the disabled value', patchTagEmptyObject.status === 200 && patchTagEmptyObject.body?.item?.inbox_tag === '', JSON.stringify(patchTagEmptyObject.body?.item ?? patchTagEmptyObject.body));
    const patchInvalid = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {recipient_address: 'bad'},
    });
    check('PATCH invalid recipient -> 400 invalid_recipient', patchInvalid.status === 400 && patchInvalid.body?.error === 'invalid_recipient', JSON.stringify(patchInvalid.body));
    const patchEmpty = await api(`/api/admin/forms/${randomForm.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {name: '   '},
    });
    check('PATCH blank name -> 400 invalid_name', patchEmpty.status === 400 && patchEmpty.body?.error === 'invalid_name', JSON.stringify(patchEmpty.body));
    const patchUnknown = await api('/api/admin/forms/00000000-0000-0000-0000-000000000000', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {name: 'Nope'},
    });
    check('PATCH unknown form -> 404', patchUnknown.status === 404 && patchUnknown.body?.error === 'not_found', JSON.stringify(patchUnknown.body));

    const listForms = await api('/api/admin/forms', {cookie: ownerCookie});
    check(
      'GET /api/admin/forms lists every form with counts + endpoint',
      listForms.status === 200 &&
        Array.isArray(listForms.body?.items) &&
        listForms.body.items.length === 8 &&
        listForms.body.items.every(item => typeof item.endpoint === 'string' && item.submissions && typeof item.submissions.total === 'number'),
      JSON.stringify({count: listForms.body?.items?.length}),
    );

    // =======================================================================
    // 5. CORS: preflight
    // =======================================================================
    console.log('\n[5] CORS preflight');
    const preAllowed = await formOptions('contact', {
      origin: APP_ORIGIN,
      method: 'POST',
      headersList: 'content-type',
    });
    check(
      'OPTIONS allowed origin -> 204 with ACAO echo, methods, headers, Vary',
      preAllowed.status === 204 &&
        preAllowed.headers.get('access-control-allow-origin') === APP_ORIGIN &&
        /POST/.test(preAllowed.headers.get('access-control-allow-methods') ?? '') &&
        /OPTIONS/.test(preAllowed.headers.get('access-control-allow-methods') ?? '') &&
        /content-type/i.test(preAllowed.headers.get('access-control-allow-headers') ?? '') &&
        /origin/i.test(preAllowed.headers.get('vary') ?? ''),
      JSON.stringify({status: preAllowed.status, acao: preAllowed.headers.get('access-control-allow-origin'), methods: preAllowed.headers.get('access-control-allow-methods'), headers: preAllowed.headers.get('access-control-allow-headers'), vary: preAllowed.headers.get('vary')}),
    );
    const preWww = await formOptions('contact', {origin: WWW_ORIGIN, method: 'POST', headersList: 'content-type'});
    check('OPTIONS second allowed origin (www) -> 204, ACAO echoes www', preWww.status === 204 && preWww.headers.get('access-control-allow-origin') === WWW_ORIGIN, JSON.stringify({status: preWww.status, acao: preWww.headers.get('access-control-allow-origin')}));
    const preEvil = await formOptions('contact', {origin: 'https://evil.example', method: 'POST', headersList: 'content-type'});
    check('OPTIONS disallowed origin -> 403 with no CORS headers', preEvil.status === 403 && preEvil.headers.get('access-control-allow-origin') === null, JSON.stringify({status: preEvil.status, acao: preEvil.headers.get('access-control-allow-origin')}));
    const preWildcard = await formOptions('rate', {origin: 'https://anything.example', method: 'POST', headersList: 'content-type'});
    check('OPTIONS wildcard form echoes any origin', preWildcard.status === 204 && preWildcard.headers.get('access-control-allow-origin') === 'https://anything.example' && /origin/i.test(preWildcard.headers.get('vary') ?? ''), JSON.stringify({status: preWildcard.status, acao: preWildcard.headers.get('access-control-allow-origin')}));
    const preUnknown = await formOptions('no-such-form', {origin: APP_ORIGIN, method: 'POST'});
    check('OPTIONS unknown token -> 404', preUnknown.status === 404, `HTTP ${preUnknown.status}`);
    const preInactive = await formOptions('inactive', {origin: APP_ORIGIN, method: 'POST'});
    check('OPTIONS inactive token -> 404', preInactive.status === 404, `HTTP ${preInactive.status}`);
    const preSink = await formOptions('support', {origin: APP_ORIGIN, method: 'POST'});
    check('OPTIONS form with no allowed origins -> 403', preSink.status === 403 && preSink.headers.get('access-control-allow-origin') === null, `HTTP ${preSink.status}`);
    const preNoOrigin = await formOptions('contact', {method: 'POST'});
    check('OPTIONS without Origin -> 204, no ACAO', preNoOrigin.status === 204 && preNoOrigin.headers.get('access-control-allow-origin') === null, JSON.stringify({status: preNoOrigin.status, acao: preNoOrigin.headers.get('access-control-allow-origin')}));

    // =======================================================================
    // 6. Public POST: the live site's exact contract (contact, urlencoded,
    //    Accept: application/json, origin staticlabs.ro, redirect configured)
    // =======================================================================
    console.log('\n[6] public POST: contact (urlencoded + Accept: application/json)');
    const contactBody = new URLSearchParams({
      name: 'Ana Popescu',
      email: 'ana@example.com',
      company: 'ACME SRL',
      message: 'Hello there, I would like a quote.\nSecond line.',
      source: 'staticlabs.ro/contact',
      _gotcha: '',
    }).toString();
    const contactPost = await formPost('contact', {
      raw: contactBody,
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      accept: 'application/json',
      origin: APP_ORIGIN,
      ip: '198.51.100.5',
      headers: {'user-agent': 'forms-smoke/1.0'},
    });
    check(
      'urlencoded + Accept: application/json + redirect configured -> 200 JSON (JSON wins)',
      contactPost.status === 200 &&
        contactPost.body?.ok === true &&
        typeof contactPost.body?.submissionId === 'string' &&
        contactPost.headers.get('location') === null &&
        /application\/json/.test(contactPost.headers.get('content-type') ?? ''),
      JSON.stringify({status: contactPost.status, body: contactPost.body, location: contactPost.headers.get('location'), ctype: contactPost.headers.get('content-type')}),
    );
    check(
      'allowed Origin is echoed (Access-Control-Allow-Origin + Vary: Origin)',
      contactPost.headers.get('access-control-allow-origin') === APP_ORIGIN &&
        /origin/i.test(contactPost.headers.get('vary') ?? ''),
      JSON.stringify({acao: contactPost.headers.get('access-control-allow-origin'), vary: contactPost.headers.get('vary')}),
    );
    const contactSubId = contactPost.body?.submissionId;
    requireCondition(contactSubId, 'contact submissionId missing');
    const contactSubRow = db.prepare('SELECT * FROM form_submissions WHERE id = ?').get(contactSubId);
    check(
      'submission stored with flat fields, visitor email/name, IP and UA',
      Boolean(contactSubRow) &&
        contactSubRow.form_id === contactForm.id &&
        contactSubRow.account_id === owner.id &&
        contactSubRow.visitor_email === 'ana@example.com' &&
        contactSubRow.visitor_name === 'Ana Popescu' &&
        contactSubRow.ip === '198.51.100.5' &&
        contactSubRow.user_agent === 'forms-smoke/1.0' &&
        JSON.parse(contactSubRow.data_json).name === 'Ana Popescu' &&
        JSON.parse(contactSubRow.data_json).company === 'ACME SRL' &&
        JSON.parse(contactSubRow.data_json).source === 'staticlabs.ro/contact' &&
        !('_gotcha' in JSON.parse(contactSubRow.data_json)),
      JSON.stringify(contactSubRow ?? null),
    );
    const contactNotification = await nextSent(owner.id, 'contact notification');
    samples.notificationSubject = contactNotification.row.subject;
    samples.notificationRaw = contactNotification.row.raw;
    samples.notificationText = contactNotification.parsed.text;
    samples.notificationHtml = contactNotification.parsed.html;
    check(
      'notification To = form recipient, From = form account with display name',
      contactNotification.row.to_json === JSON.stringify([OWNER_EMAIL]) &&
        rawHeader(contactNotification.row.raw, 'to') === OWNER_EMAIL &&
        rawHeader(contactNotification.row.raw, 'from') === `${ENV_FROM_NAME} <${OWNER_EMAIL}>` &&
        contactNotification.row.from_name === ENV_FROM_NAME,
      JSON.stringify({to: contactNotification.row.to_json, from: rawHeader(contactNotification.row.raw, 'from')}),
    );
    check(
      'notification Reply-To = visitor email (additive, branding kept)',
      rawHeader(contactNotification.row.raw, 'reply-to') === 'ana@example.com' &&
        rawHeader(contactNotification.row.raw, 'reply-to') !== null,
      rawHeader(contactNotification.row.raw, 'reply-to'),
    );
    check(
      'notification carries form category headers: X-DinoMail-Form-Tag=form-contact, X-DinoMail-Form=contact, X-DinoMail-Form-Group=forms',
      rawHeader(contactNotification.row.raw, 'x-dinomail-form-tag') === 'form-contact' &&
        rawHeader(contactNotification.row.raw, 'x-dinomail-form') === 'contact' &&
        rawHeader(contactNotification.row.raw, 'x-dinomail-form-group') === 'forms',
      JSON.stringify({
        tag: rawHeader(contactNotification.row.raw, 'x-dinomail-form-tag'),
        form: rawHeader(contactNotification.row.raw, 'x-dinomail-form'),
        group: rawHeader(contactNotification.row.raw, 'x-dinomail-form-group'),
      }),
    );
    check(
      'notification subject = New form submission: <form name> — <visitor email>',
      contactNotification.row.subject === 'New form submission: Contact staticlabs.ro — ana@example.com',
      contactNotification.row.subject,
    );
    const notificationText = contactNotification.parsed.text ?? '';
    check(
      'notification text lists every field as Label: value (incl. source)',
      notificationText.includes('Name: Ana Popescu') &&
        notificationText.includes('Email: ana@example.com') &&
        notificationText.includes('Company: ACME SRL') &&
        notificationText.includes('Message: Hello there, I would like a quote.\nSecond line.') &&
        notificationText.includes('Source: staticlabs.ro/contact'),
      notificationText,
    );
    check(
      'notification text has metadata + Reply-To hint and the branding signature footer',
      notificationText.includes('Submitted: ') &&
        notificationText.includes('Form: Contact staticlabs.ro') &&
        notificationText.includes('IP: 198.51.100.5') &&
        notificationText.includes(`Origin: ${APP_ORIGIN}`) &&
        notificationText.includes('Reply to this email to answer Ana Popescu <ana@example.com> directly.') &&
        endsWithSignatureBlock(notificationText, ENV_SIGNATURE),
      JSON.stringify(notificationText.slice(-400)),
    );
    const notificationHtml = contactNotification.parsed.html ?? '';
    check(
      'notification HTML lists fields + reply hint and carries the branded signature block',
      notificationHtml.includes('New submission for <b>Contact staticlabs.ro</b>') &&
        notificationHtml.includes('Ana Popescu') &&
        notificationHtml.includes('ACME SRL') &&
        notificationHtml.includes('staticlabs.ro/contact') &&
        notificationHtml.includes('Reply to this email to answer') &&
        notificationHtml.includes('<div data-dino-mail-signature') &&
        notificationHtml.includes('Staticlabs — software that ships.'),
      notificationHtml.slice(-500),
    );
    check(
      'notification Sent copy stored in the form account Sent mailbox',
      rawHeader(contactNotification.row.raw, 'reply-to') === 'ana@example.com',
    );

    // =======================================================================
    // 7. Public POST: JSON, second allowed origin, no Origin, visitor name
    // =======================================================================
    console.log('\n[7] public POST: JSON + origins + visitor_name variants');
    const jsonPost = await formPost('contact', {
      json: {name: 'Ion Ionescu', email: 'ion@example.com', company: 'Beta', message: 'JSON hello', source: 'staticlabs.ro/contact'},
      origin: WWW_ORIGIN,
      ip: nextIp(),
    });
    check(
      'JSON POST with second allowed origin -> 200 JSON + ACAO echo',
      jsonPost.status === 200 &&
        jsonPost.body?.ok === true &&
        typeof jsonPost.body?.submissionId === 'string' &&
        jsonPost.headers.get('access-control-allow-origin') === WWW_ORIGIN,
      JSON.stringify({status: jsonPost.status, body: jsonPost.body, acao: jsonPost.headers.get('access-control-allow-origin')}),
    );
    const jsonNotification = await nextSent(owner.id, 'JSON notification');
    check(
      'JSON submission stored + notification Reply-To visitor',
      Boolean(db.prepare('SELECT 1 FROM form_submissions WHERE id = ?').get(jsonPost.body.submissionId)) &&
        rawHeader(jsonNotification.row.raw, 'reply-to') === 'ion@example.com' &&
        jsonNotification.row.subject === 'New form submission: Contact staticlabs.ro — ion@example.com' &&
        (jsonNotification.row.body_text ?? '').includes('Company: Beta') &&
        (jsonNotification.row.body_text ?? '').includes('Message: JSON hello'),
      JSON.stringify({subject: jsonNotification.row.subject, replyTo: rawHeader(jsonNotification.row.raw, 'reply-to')}),
    );

    const noOriginPost = await formPost('contact', {
      json: {name: 'Server Caller', email: 'server@example.com', message: 'No Origin header'},
      ip: nextIp(),
    });
    check(
      'POST without Origin (server-to-server) -> 200 JSON, no ACAO',
      noOriginPost.status === 200 &&
        noOriginPost.body?.ok === true &&
        noOriginPost.headers.get('access-control-allow-origin') === null,
      JSON.stringify({status: noOriginPost.status, acao: noOriginPost.headers.get('access-control-allow-origin')}),
    );
    const noOriginNotification = await nextSent(owner.id, 'no-origin notification');
    check('no-Origin post still notifies (Reply-To visitor)', rawHeader(noOriginNotification.row.raw, 'reply-to') === 'server@example.com');

    const blockedOriginPost = await formPost('contact', {
      json: {name: 'Mallory', email: 'mallory@evil.example', message: 'blocked'},
      origin: 'https://evil.example',
      ip: nextIp(),
    });
    check(
      'POST from a disallowed origin -> 403 with no CORS headers, nothing stored/sent',
      blockedOriginPost.status === 403 &&
        blockedOriginPost.body?.error === 'origin_not_allowed' &&
        blockedOriginPost.headers.get('access-control-allow-origin') === null &&
        blockedOriginPost.headers.get('location') === null,
      JSON.stringify({status: blockedOriginPost.status, body: blockedOriginPost.body, acao: blockedOriginPost.headers.get('access-control-allow-origin')}),
    );

    // Form with no allowed origins: browser Origin rejected, no-Origin allowed.
    const supportBlocked = await formPost('support', {
      json: {name: 'Edge', email: 'edge@example.com', message: 'from browser'},
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('form with empty allowed_origins rejects a browser Origin with 403', supportBlocked.status === 403 && supportBlocked.body?.error === 'origin_not_allowed', JSON.stringify(supportBlocked.body));
    const supportPost = await formPost('support', {
      raw: new URLSearchParams({
        full_name: 'Maria Ionescu',
        email: 'maria@example.com',
        message: 'Support request',
      }).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ip: nextIp(),
    });
    check('urlencoded POST without Origin on a no-origin form -> 200 JSON', supportPost.status === 200 && supportPost.body?.ok === true, JSON.stringify(supportPost.body));
    const supportNotification = await nextSent(owner.id, 'support notification');
    check(
      'support notification goes to the alias recipient; visitor_name from full_name; Reply-To visitor',
      supportNotification.row.to_json === JSON.stringify(['support@mail.staticlabs.ro']) &&
        rawHeader(supportNotification.row.raw, 'reply-to') === 'maria@example.com' &&
        supportNotification.row.subject === 'New form submission: Support — maria@example.com' &&
        db.prepare('SELECT visitor_name FROM form_submissions WHERE id = ?').get(supportPost.body.submissionId)?.visitor_name === 'Maria Ionescu',
      JSON.stringify({to: supportNotification.row.to_json, subject: supportNotification.row.subject, replyTo: rawHeader(supportNotification.row.raw, 'reply-to')}),
    );
    check(
      'support notification headers: X-DinoMail-Form-Tag=form-support, X-DinoMail-Form=support',
      rawHeader(supportNotification.row.raw, 'x-dinomail-form-tag') === 'form-support' &&
        rawHeader(supportNotification.row.raw, 'x-dinomail-form') === 'support' &&
        rawHeader(supportNotification.row.raw, 'x-dinomail-form-group') === 'forms',
      JSON.stringify({
        tag: rawHeader(supportNotification.row.raw, 'x-dinomail-form-tag'),
        form: rawHeader(supportNotification.row.raw, 'x-dinomail-form'),
      }),
    );
    const numePost = await formPost('support', {
      json: {nume: 'Andrei Pop', email: 'andrei@example.com', message: 'Nume variant'},
      ip: nextIp(),
    });
    const numeRow = db.prepare('SELECT visitor_name FROM form_submissions WHERE id = ?').get(numePost.body?.submissionId);
    check('visitor_name falls back to nume', numePost.status === 200 && numeRow?.visitor_name === 'Andrei Pop', JSON.stringify(numeRow));
    await nextSent(owner.id, 'nume notification');

    // =======================================================================
    // 8. Redirect rule: JSON wins; browser form post -> 303; email_field
    // =======================================================================
    console.log('\n[8] redirect rule + email_field + store_submissions=0');
    const browserPost = await formPost('contact', {
      raw: new URLSearchParams({name: 'Browser Visitor', email: 'browser@example.com', message: 'Browser form post'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check(
      'browser form post (urlencoded + text/html Accept) with redirect -> 303 Location, CORS headers',
      browserPost.status === 303 &&
        browserPost.headers.get('location') === REDIRECT_URL &&
        browserPost.headers.get('access-control-allow-origin') === APP_ORIGIN &&
        /origin/i.test(browserPost.headers.get('vary') ?? ''),
      JSON.stringify({status: browserPost.status, location: browserPost.headers.get('location'), acao: browserPost.headers.get('access-control-allow-origin')}),
    );
    const browserNotification = await nextSent(owner.id, 'browser redirect notification');
    check('browser redirect submission is stored + notified', Boolean(browserNotification) && db.prepare('SELECT COUNT(*) AS c FROM form_submissions WHERE form_id = ?').get(contactForm.id)?.c >= 4, JSON.stringify({subject: browserNotification.row.subject}));
    const curlRedirect = await formPost('contact', {
      raw: new URLSearchParams({name: 'Curl Visitor', email: 'curl@example.com', message: 'No explicit Accept'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('urlencoded POST without a JSON Accept (curl-style) -> 303 redirect', curlRedirect.status === 303 && curlRedirect.headers.get('location') === REDIRECT_URL, JSON.stringify({status: curlRedirect.status, location: curlRedirect.headers.get('location')}));
    await nextSent(owner.id, 'curl redirect notification');
    const jsonWithHtmlAccept = await formPost('contact', {
      json: {name: 'JSON Wins', email: 'jsonwins@example.com', message: 'JSON content type + HTML Accept'},
      accept: 'text/html',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check(
      'JSON content-type + text/html Accept + redirect configured -> 200 JSON, no Location',
      jsonWithHtmlAccept.status === 200 &&
        jsonWithHtmlAccept.body?.ok === true &&
        jsonWithHtmlAccept.headers.get('location') === null,
      JSON.stringify({status: jsonWithHtmlAccept.status, location: jsonWithHtmlAccept.headers.get('location')}),
    );
    await nextSent(owner.id, 'json-wins notification');

    // email_field: configured field is authoritative; `email` is a fallback.
    const capBadEmail = await formPost('capture', {
      raw: new URLSearchParams({name: 'Bad Email', contact_email: 'not-an-email', message: 'x'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('configured email_field with an invalid value -> 400 invalid_email', capBadEmail.status === 400 && capBadEmail.body?.error === 'invalid_email', JSON.stringify(capBadEmail.body));
    const capNoEmail = await formPost('capture', {
      json: {name: 'No Email', message: 'x'},
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('missing visitor email -> 400 invalid_email', capNoEmail.status === 400 && capNoEmail.body?.error === 'invalid_email', JSON.stringify(capNoEmail.body));
    const capOk = await formPost('capture', {
      raw: new URLSearchParams({name: 'Lead Person', contact_email: 'lead@example.com', company: 'LeadCo', message: 'Interested'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check(
      'configured email_field valid + store_submissions=false -> 200 {ok:true} without submissionId',
      capOk.status === 200 && capOk.body?.ok === true && !('submissionId' in (capOk.body ?? {})),
      JSON.stringify(capOk.body),
    );
    const capNotification = await nextSent(owner.id, 'capture notification');
    check(
      'store_submissions=false: notification still sent to external recipient, Reply-To visitor, nothing stored',
      rawHeader(capNotification.row.raw, 'to') === 'external@example.com' &&
        rawHeader(capNotification.row.raw, 'reply-to') === 'lead@example.com' &&
        submissionRows(captureForm.id).length === 0,
      JSON.stringify({to: rawHeader(capNotification.row.raw, 'to'), replyTo: rawHeader(capNotification.row.raw, 'reply-to'), stored: submissionRows(captureForm.id).length}),
    );
    const capFallback = await formPost('capture', {
      json: {name: 'Fallback Person', email: 'fallback@example.com', message: 'Using email fallback'},
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    const capFallbackNotification = await nextSent(owner.id, 'capture fallback notification');
    check(
      'email_field fallback: `email` accepted when the configured field is absent',
      capFallback.status === 200 && capFallback.body?.ok === true && rawHeader(capFallbackNotification.row.raw, 'reply-to') === 'fallback@example.com',
      JSON.stringify({status: capFallback.status, replyTo: rawHeader(capFallbackNotification.row.raw, 'reply-to')}),
    );

    // =======================================================================
    // 9. Honeypot
    // =======================================================================
    console.log('\n[9] honeypot');
    const beforeHoneypot = {
      stored: db.prepare('SELECT COUNT(*) AS c FROM form_submissions').get().c,
      sent: sentCount(owner.id),
    };
    const hpForm = await formPost('contact', {
      raw: new URLSearchParams({name: 'Bot', email: 'bot@example.com', message: 'spam', _gotcha: 'I am a bot'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('honeypot (urlencoded + Accept: application/json) -> 200 {ok:true}, no submissionId', hpForm.status === 200 && hpForm.body?.ok === true && !('submissionId' in (hpForm.body ?? {})), JSON.stringify(hpForm.body));
    const hpJson = await formPost('contact', {
      json: {name: 'Bot', email: 'bot2@example.com', message: 'spam', _gotcha: 'filled'},
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('honeypot (JSON) -> 200 {ok:true}, no submissionId', hpJson.status === 200 && hpJson.body?.ok === true && !('submissionId' in (hpJson.body ?? {})), JSON.stringify(hpJson.body));
    const hpBrowser = await formPost('contact', {
      raw: new URLSearchParams({name: 'Bot', email: 'bot3@example.com', message: 'spam', _gotcha: 'filled'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'text/html',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('honeypot mirrors the browser redirect response (303), nothing stored/sent', hpBrowser.status === 303 && hpBrowser.headers.get('location') === REDIRECT_URL, JSON.stringify({status: hpBrowser.status, location: hpBrowser.headers.get('location')}));
    const afterHoneypot = {
      stored: db.prepare('SELECT COUNT(*) AS c FROM form_submissions').get().c,
      sent: sentCount(owner.id),
    };
    check(
      'honeypot stores nothing and sends nothing',
      afterHoneypot.stored === beforeHoneypot.stored && afterHoneypot.sent === beforeHoneypot.sent,
      JSON.stringify({beforeHoneypot, afterHoneypot}),
    );

    // =======================================================================
    // 10. Payload validation
    // =======================================================================
    console.log('\n[10] payload validation');
    const beforeValidation = {
      stored: db.prepare('SELECT COUNT(*) AS c FROM form_submissions').get().c,
      sent: sentCount(owner.id),
    };
    const fiftyOne = {};
    for (let i = 0; i < 50; i += 1) fiftyOne[`field_${i}`] = 'x';
    fiftyOne.email = 'many@example.com';
    const validationCases = [
      ['malformed JSON', {raw: '{bad json', contentType: 'application/json', accept: 'application/json'}, 400, 'invalid_json'],
      ['JSON array body', {json: [1, 2, 3], accept: 'application/json'}, 400, 'invalid_body'],
      ['nested JSON value', {json: {email: 'a@b.com', nested: {x: 1}}, accept: 'application/json'}, 400, 'invalid_field'],
      ['>50 fields', {json: fiftyOne, accept: 'application/json'}, 400, 'too_many_fields'],
      ['value >5000 chars', {json: {email: 'long@example.com', message: 'x'.repeat(5001)}, accept: 'application/json'}, 400, 'field_too_long'],
      ['body >64 KB', {raw: JSON.stringify({email: 'big@example.com', message: 'y'.repeat(70000)}), contentType: 'application/json', accept: 'application/json'}, 400, 'body_too_large'],
      ['unsupported content type', {raw: 'email=a@b.com', contentType: 'text/plain', accept: 'application/json'}, 415, 'unsupported_media_type'],
      ['invalid email syntax', {json: {email: 'not-an-email', message: 'x'}, accept: 'application/json'}, 400, 'invalid_email'],
      ['empty email', {json: {email: '   ', message: 'x'}, accept: 'application/json'}, 400, 'invalid_email'],
      ['email with display name', {json: {email: 'Ana <ana@example.com>', message: 'x'}, accept: 'application/json'}, 400, 'invalid_email'],
    ];
    for (const [label, options, status, error] of validationCases) {
      const result = await formPost('contact', {...options, origin: APP_ORIGIN, ip: nextIp()});
      check(
        `${label} -> ${status} ${error}`,
        result.status === status && result.body?.error === error,
        `${result.status} ${JSON.stringify(result.body)}`,
      );
    }
    const longValueResult = await formPost('contact', {
      json: {email: 'long2@example.com', message: 'x'.repeat(5001)},
      accept: 'application/json',
      origin: APP_ORIGIN,
      ip: nextIp(),
    });
    check('field_too_long names the offending field', longValueResult.body?.field === 'message', JSON.stringify(longValueResult.body));
    const getForm = await fetch(`${appUrl}/api/forms/contact`, {headers: {origin: APP_ORIGIN}});
    check('GET /api/forms/:token -> 405 with Allow: POST, OPTIONS', getForm.status === 405 && /POST/.test(getForm.headers.get('allow') ?? '') && /OPTIONS/.test(getForm.headers.get('allow') ?? ''), `HTTP ${getForm.status} allow=${getForm.headers.get('allow')}`);
    const getUnknown = await fetch(`${appUrl}/api/forms/no-such-form`);
    check('GET unknown token -> 404', getUnknown.status === 404, `HTTP ${getUnknown.status}`);
    const afterValidation = {
      stored: db.prepare('SELECT COUNT(*) AS c FROM form_submissions').get().c,
      sent: sentCount(owner.id),
    };
    check('failed validation stores/sends nothing', afterValidation.stored === beforeValidation.stored && afterValidation.sent === beforeValidation.sent, JSON.stringify({beforeValidation, afterValidation}));

    // =======================================================================
    // 11. Unknown + inactive token
    // =======================================================================
    console.log('\n[11] unknown / inactive tokens');
    const inactivePost = await formPost('inactive', {json: {email: 'a@b.com', message: 'x'}, ip: nextIp()});
    check('public POST to inactive form -> 404 (same as unknown)', inactivePost.status === 404 && inactivePost.body?.error === 'not_found', JSON.stringify(inactivePost.body));
    const inactiveGet = await fetch(`${appUrl}/api/forms/inactive`);
    check('GET inactive form -> 404', inactiveGet.status === 404, `HTTP ${inactiveGet.status}`);

    // =======================================================================
    // 12. Rate limit (5/min, 20/hour) per form + IP
    // =======================================================================
    console.log('\n[12] rate limit');
    const rateBefore = sentCount(owner.id);
    for (let i = 0; i < 5; i += 1) {
      const result = await formPost('rate', {
        json: {name: `Rate ${i}`, email: `rate${i}@example.com`, message: `attempt ${i}`},
        origin: 'https://anything.example',
        ip: '203.0.113.7',
      });
      check(`rate-limit attempt ${i + 1}/5 -> 200`, result.status === 200 && result.body?.ok === true, `${result.status} ${JSON.stringify(result.body)}`);
    }
    check('5 rate-limit attempts produced 5 notifications', sentCount(owner.id) === rateBefore + 5, `${sentCount(owner.id) - rateBefore}`);
    await freshSent(owner.id, 'rate-limit notifications');
    const rateSixth = await formPost('rate', {
      json: {name: 'Rate 6', email: 'rate6@example.com', message: 'attempt 6'},
      origin: 'https://anything.example',
      ip: '203.0.113.7',
    });
    const retryAfter = Number(rateSixth.headers.get('retry-after') ?? '0');
    check(
      '6th attempt in a minute -> 429 rate_limited with Retry-After (and CORS headers)',
      rateSixth.status === 429 &&
        rateSixth.body?.error === 'rate_limited' &&
        Number.isFinite(retryAfter) &&
        retryAfter >= 1 &&
        retryAfter <= 60 &&
        rateSixth.body?.retryAfterSeconds === retryAfter &&
        rateSixth.headers.get('access-control-allow-origin') === 'https://anything.example',
      JSON.stringify({status: rateSixth.status, body: rateSixth.body, retryAfter, acao: rateSixth.headers.get('access-control-allow-origin')}),
    );
    const rateStored = submissionRows(rateForm.id);
    check('the 429 was not stored or notified', rateStored.length === 5 && sentCount(owner.id) === rateBefore + 5, JSON.stringify({stored: rateStored.length, sent: sentCount(owner.id) - rateBefore}));
    const rateOtherIp = await formPost('rate', {
      json: {name: 'Other IP', email: 'other@example.com', message: 'other ip'},
      ip: '203.0.113.8',
    });
    const rateStoredAfter = submissionRows(rateForm.id);
    check('another IP is not rate limited by the first IP (6th stored)', rateOtherIp.status === 200 && rateOtherIp.body?.ok === true && rateStoredAfter.length === 6, `${rateOtherIp.status} ${JSON.stringify(rateOtherIp.body)} stored=${rateStoredAfter.length}`);
    await freshSent(owner.id, 'rate other-ip notification');
    const ratePreflight = await formOptions('rate', {origin: 'https://anything.example', method: 'POST', headersList: 'content-type'});
    check('preflight is not rate limited (still 204 after the 429)', ratePreflight.status === 204, `HTTP ${ratePreflight.status}`);

    // =======================================================================
    // 13. Admin submissions: list / filter / pagination / detail / read
    // =======================================================================
    console.log('\n[13] admin submissions list/detail/read');
    const allSubs = await api('/api/admin/forms/submissions', {cookie: ownerCookie});
    const allItems = allSubs.body?.items ?? [];
    const totalSubs = db.prepare('SELECT COUNT(*) AS c FROM form_submissions WHERE account_id = ?').get(owner.id).c;
    check(
      'GET /api/admin/forms/submissions -> newest first, total matches DB',
      allSubs.status === 200 &&
        allSubs.body?.total === totalSubs &&
        allItems.length === Math.min(50, totalSubs) &&
        allItems.every((item, index) => index === 0 || allItems[index - 1].created_at >= item.created_at) &&
        allItems.every(item => typeof item.preview === 'string' && typeof item.form_name === 'string' && typeof item.read === 'boolean' && typeof item.replied === 'boolean'),
      JSON.stringify({status: allSubs.status, total: allSubs.body?.total, db: totalSubs, items: allItems.length}),
    );
    const contactSubs = await api(`/api/admin/forms/submissions?form_id=${encodeURIComponent(contactForm.id)}`, {cookie: ownerCookie});
    const contactItems = contactSubs.body?.items ?? [];
    check(
      'submissions filter by form_id returns only that form',
      contactSubs.status === 200 &&
        contactItems.length > 0 &&
        contactItems.every(item => item.form_id === contactForm.id && item.form_name === 'Contact staticlabs.ro') &&
        contactSubs.body?.total === contactItems.length,
      JSON.stringify({status: contactSubs.status, total: contactSubs.body?.total, first: contactItems[0]}),
    );
    const page = await api(`/api/admin/forms/submissions?form_id=${encodeURIComponent(contactForm.id)}&limit=2&offset=1`, {cookie: ownerCookie});
    check(
      'pagination limit/offset returns the requested slice',
      page.status === 200 &&
        page.body?.limit === 2 &&
        page.body?.offset === 1 &&
        page.body?.items?.length === 2 &&
        page.body.items[0]?.id === contactItems[1]?.id &&
        page.body.items[1]?.id === contactItems[2]?.id,
      JSON.stringify({status: page.status, ids: page.body?.items?.map(i => i.id), expected: contactItems.slice(1, 3).map(i => i.id)}),
    );
    const badLimit = await api('/api/admin/forms/submissions?limit=abc', {cookie: ownerCookie});
    check('invalid limit -> 400 invalid_limit', badLimit.status === 400 && badLimit.body?.error === 'invalid_limit', JSON.stringify(badLimit.body));
    const unknownFilter = await api('/api/admin/forms/submissions?form_id=00000000-0000-0000-0000-000000000000', {cookie: ownerCookie});
    check('filter by unknown/foreign form -> 404', unknownFilter.status === 404 && unknownFilter.body?.error === 'not_found', JSON.stringify(unknownFilter.body));

    // The first contact submission is Ana's (oldest = last in newest-first).
    const anaItem = contactItems.find(item => item.visitor_email === 'ana@example.com');
    requireCondition(anaItem, 'ana submission missing from admin list');
    check(
      'list item has preview, visitor name/email, read/replied flags',
      anaItem.visitor_name === 'Ana Popescu' &&
        anaItem.preview.includes('Hello there') &&
        anaItem.read === false &&
        anaItem.replied === false,
      JSON.stringify(anaItem),
    );
    const anaDetail = await api(`/api/admin/forms/submissions/${anaItem.id}`, {cookie: ownerCookie});
    const detailItem = anaDetail.body?.item;
    check(
      'GET submission detail -> full data, labelled fields, form, quote and null reply state',
      anaDetail.status === 200 &&
        detailItem?.data?.company === 'ACME SRL' &&
        detailItem?.data?.source === 'staticlabs.ro/contact' &&
        detailItem?.fields?.some(field => field.key === 'source' && field.label === 'Source' && field.value === 'staticlabs.ro/contact') &&
        detailItem?.fields?.some(field => field.key === 'name' && field.label === 'Name') &&
        detailItem?.form?.id === contactForm.id &&
        detailItem?.form?.name === 'Contact staticlabs.ro' &&
        detailItem?.form?.recipient_address === OWNER_EMAIL &&
        detailItem?.visitor_email === 'ana@example.com' &&
        detailItem?.reply === null &&
        detailItem?.reply_message_id === null &&
        detailItem?.replied_at === null &&
        detailItem?.read === false &&
        detailItem?.reply_quote?.startsWith('Original form submission — Contact staticlabs.ro\nFrom: Ana Popescu <ana@example.com>\nSubmitted: ') &&
        detailItem.reply_quote.includes('Company: ACME SRL') &&
        detailItem.reply_quote.includes('Source: staticlabs.ro/contact'),
      JSON.stringify(detailItem).slice(0, 900),
    );
    check('GET detail does not mark the submission read', detailItem?.read === false && db.prepare('SELECT read_at FROM form_submissions WHERE id = ?').get(anaItem.id)?.read_at === null);

    const beforeReadForms = await api('/api/admin/forms', {cookie: ownerCookie});
    const contactBeforeRead = beforeReadForms.body.items.find(item => item.id === contactForm.id);
    const markRead = await api(`/api/admin/forms/submissions/${anaItem.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {read: true},
    });
    check(
      'PATCH read:true -> read=true + read_at set, unread count drops by one',
      markRead.status === 200 && markRead.body?.item?.read === true && typeof markRead.body?.item?.read_at === 'number',
      JSON.stringify(markRead.body).slice(0, 300),
    );
    const afterReadForms = await api('/api/admin/forms', {cookie: ownerCookie});
    const contactAfterRead = afterReadForms.body.items.find(item => item.id === contactForm.id);
    check(
      'GET /api/admin/forms counts reflect the read state',
      contactAfterRead.submissions.total === contactBeforeRead.submissions.total &&
        contactAfterRead.submissions.unread === contactBeforeRead.submissions.unread - 1,
      JSON.stringify({before: contactBeforeRead.submissions, after: contactAfterRead.submissions}),
    );
    const markUnread = await api(`/api/admin/forms/submissions/${anaItem.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {read: false},
    });
    check('PATCH read:false -> unread again', markUnread.status === 200 && markUnread.body?.item?.read === false && markUnread.body?.item?.read_at === null, JSON.stringify(markUnread.body).slice(0, 200));
    const patchBadRead = await api(`/api/admin/forms/submissions/${anaItem.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {read: 'yes'},
    });
    check('PATCH read with a non-boolean -> 400', patchBadRead.status === 400 && patchBadRead.body?.error === 'invalid_request', JSON.stringify(patchBadRead.body));
    const patchUnknownSub = await api('/api/admin/forms/submissions/00000000-0000-0000-0000-000000000000', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {read: true},
    });
    check('PATCH unknown submission -> 404', patchUnknownSub.status === 404, JSON.stringify(patchUnknownSub.body));

    // =======================================================================
    // 14. Reply via email
    // =======================================================================
    console.log('\n[14] reply via email');
    const replyUrl = `/api/admin/forms/submissions/${anaItem.id}/reply`;
    const replyBefore = sentCount(owner.id);
    const replyEmpty = await api(replyUrl, {method: 'POST', cookie: ownerCookie, body: {text: '   '}});
    check('reply with empty text -> 400 empty_reply', replyEmpty.status === 400 && replyEmpty.body?.error === 'empty_reply', JSON.stringify(replyEmpty.body));
    const replyQuoteOnly = await api(replyUrl, {
      method: 'POST',
      cookie: ownerCookie,
      body: {text: `\n\n---\n${detailItem.reply_quote}`},
    });
    check('reply with only the quoted original -> 400 empty_reply (no accidental empty reply)', replyQuoteOnly.status === 400 && replyQuoteOnly.body?.error === 'empty_reply', JSON.stringify(replyQuoteOnly.body));
    const replyBadHtml = await api(replyUrl, {method: 'POST', cookie: ownerCookie, body: {text: 'Hi', html: 42}});
    check('reply with non-string html -> 400 invalid_html', replyBadHtml.status === 400 && replyBadHtml.body?.error === 'invalid_html', JSON.stringify(replyBadHtml.body));
    const replyUnknown = await api('/api/admin/forms/submissions/00000000-0000-0000-0000-000000000000/reply', {
      method: 'POST',
      cookie: ownerCookie,
      body: {text: 'Hello?'},
    });
    check('reply to unknown submission -> 404', replyUnknown.status === 404, JSON.stringify(replyUnknown.body));
    check('rejected replies sent nothing', sentCount(owner.id) === replyBefore, `${sentCount(owner.id) - replyBefore}`);

    const replyBodyText = 'Hi Ana,\n\nThanks for reaching out — we will send the quote tomorrow.';
    // UI-style: reply text typed above the prefilled quote (server must not duplicate it).
    const replySend = await api(replyUrl, {
      method: 'POST',
      cookie: ownerCookie,
      body: {text: `${replyBodyText}\n\n---\n${detailItem.reply_quote}`},
    });
    const replySent = replySend.body;
    check(
      'POST reply -> 200 {ok, provider, id} (local provider, Sent copy id)',
      replySend.status === 200 &&
        replySent?.ok === true &&
        replySent?.provider === 'local' &&
        typeof replySent?.id === 'string' &&
        typeof replySent?.messageId === 'string' &&
        typeof replySent?.replied_at === 'number',
      JSON.stringify(replySent),
    );
    requireCondition(replySent?.id, 'reply id missing');
    const replyCopy = await nextSent(owner.id, 'reply copy');
    samples.replyRaw = replyCopy.row.raw;
    samples.replyText = replyCopy.parsed.text;
    check(
      'reply Sent copy: To = visitor, subject Re: <form name>, no Reply-To',
      replyCopy.row.to_json === JSON.stringify(['ana@example.com']) &&
        rawHeader(replyCopy.row.raw, 'to') === 'ana@example.com' &&
        replyCopy.row.subject === 'Re: Contact staticlabs.ro' &&
        rawHeader(replyCopy.row.raw, 'reply-to') === null,
      JSON.stringify({to: replyCopy.row.to_json, subject: replyCopy.row.subject, replyTo: rawHeader(replyCopy.row.raw, 'reply-to')}),
    );
    check(
      'reply Sent copy: From = acting account with display name; stored in the owner Sent mailbox',
      rawHeader(replyCopy.row.raw, 'from') === `${ENV_FROM_NAME} <${OWNER_EMAIL}>` &&
        replyCopy.row.from_email === OWNER_EMAIL &&
        replyCopy.row.id === replySent.id &&
        rawHeader(replyCopy.row.raw, 'message-id') === replySent.messageId,
      JSON.stringify({from: rawHeader(replyCopy.row.raw, 'from'), id: replyCopy.row.id, replyId: replySent.id, mid: rawHeader(replyCopy.row.raw, 'message-id'), replyMid: replySent.messageId}),
    );
    const replyText = replyCopy.parsed.text ?? '';
    check(
      'reply text: typed reply, separator, quoted original once (no duplicate), branding footer',
      replyText.startsWith(replyBodyText) &&
        replyText.includes('\n\n---\nOriginal form submission — Contact staticlabs.ro') &&
        replyText.includes('From: Ana Popescu <ana@example.com>') &&
        replyText.includes('Message: Hello there, I would like a quote.\nSecond line.') &&
        (replyText.match(/Original form submission — Contact staticlabs.ro/g) ?? []).length === 1 &&
        endsWithSignatureBlock(replyText, ENV_SIGNATURE) &&
        !replyCopy.parsed.html,
      JSON.stringify(replyText),
    );
    const detailAfterReply = await api(`/api/admin/forms/submissions/${anaItem.id}`, {cookie: ownerCookie});
    const repliedDetail = detailAfterReply.body?.item;
    check(
      'reply marks the submission read + replied (replied_at, reply_message_id = Sent copy id, reply history)',
      repliedDetail?.read === true &&
        repliedDetail?.replied === true &&
        typeof repliedDetail?.replied_at === 'number' &&
        repliedDetail?.reply_message_id === replySent.id &&
        repliedDetail?.reply?.id === replySent.id &&
        repliedDetail?.reply?.subject === 'Re: Contact staticlabs.ro' &&
        (repliedDetail?.reply?.text ?? '').includes(replyBodyText) &&
        Array.isArray(repliedDetail?.reply?.to) &&
        repliedDetail.reply.to[0] === 'ana@example.com',
      JSON.stringify({read: repliedDetail?.read, replied: repliedDetail?.replied, reply_message_id: repliedDetail?.reply_message_id, reply: repliedDetail?.reply}).slice(0, 700),
    );
    const contactAfterReply = (await api('/api/admin/forms', {cookie: ownerCookie})).body.items.find(item => item.id === contactForm.id);
    check('form unread count stays consistent after reply (read was set)', contactAfterReply.submissions.unread === contactBeforeRead.submissions.unread - 1, JSON.stringify(contactAfterReply.submissions));
    const listAfterReply = (await api(`/api/admin/forms/submissions?form_id=${encodeURIComponent(contactForm.id)}`, {cookie: ownerCookie})).body.items.find(item => item.id === anaItem.id);
    check('submissions list shows replied=true', listAfterReply?.replied === true && listAfterReply?.read === true, JSON.stringify(listAfterReply));

    // Reply text WITHOUT the quote: the server appends the canonical quote once.
    const replyNoQuote = await api(replyUrl, {method: 'POST', cookie: ownerCookie, body: {text: 'Second reply without a quote.'}});
    requireCondition(replyNoQuote.status === 200, `second reply failed: ${JSON.stringify(replyNoQuote.body)}`);
    const replyNoQuoteCopy = await nextSent(owner.id, 'reply-without-quote copy');
    const noQuoteText = replyNoQuoteCopy.parsed.text ?? '';
    check(
      'reply without a quoted original: server appends the quote once',
      noQuoteText.startsWith('Second reply without a quote.') &&
        noQuoteText.includes('\n\n---\nOriginal form submission — Contact staticlabs.ro') &&
        (noQuoteText.match(/Original form submission — Contact staticlabs.ro/g) ?? []).length === 1 &&
        (noQuoteText.match(/-- \nStaticlabs — software that ships\./g) ?? []).length === 1 &&
        rawHeader(replyNoQuoteCopy.row.raw, 'reply-to') === null,
      JSON.stringify(noQuoteText.slice(0, 400)),
    );

    // HTML reply: quoted original is appended as escaped HTML; branding HTML block.
    const replyHtml = await api(replyUrl, {
      method: 'POST',
      cookie: ownerCookie,
      body: {text: 'HTML reply text', html: '<p>HTML reply <b>text</b></p>'},
    });
    requireCondition(replyHtml.status === 200, `html reply failed: ${JSON.stringify(replyHtml.body)}`);
    const replyHtmlCopy = await nextSent(owner.id, 'html reply copy');
    const htmlOut = replyHtmlCopy.parsed.html ?? '';
    check(
      'html reply: caller HTML + quoted original as escaped <pre> + branding HTML footer, text quote also present',
      htmlOut.includes('<p>HTML reply <b>text</b></p>') &&
        htmlOut.includes('Original form submission — Contact staticlabs.ro') &&
        htmlOut.includes('From: Ana Popescu &lt;ana@example.com&gt;') &&
        htmlOut.includes('data-dino-mail-signature') &&
        (replyHtmlCopy.parsed.text ?? '').includes('HTML reply text') &&
        (replyHtmlCopy.parsed.text ?? '').includes('Original form submission — Contact staticlabs.ro'),
      JSON.stringify(htmlOut.slice(0, 500)),
    );
    const detailAfterHtml = (await api(`/api/admin/forms/submissions/${anaItem.id}`, {cookie: ownerCookie})).body.item;
    check('latest reply is tracked after multiple replies', detailAfterHtml.reply_message_id === replyHtml.body.id && detailAfterHtml.reply?.subject === 'Re: Contact staticlabs.ro', JSON.stringify({reply_message_id: detailAfterHtml.reply_message_id, expected: replyHtml.body.id}));

    // Legacy/manual submission without a visitor email: reply -> 400, quote shows (no email).
    db.prepare(
      `INSERT INTO form_submissions (id, form_id, account_id, data_json, visitor_email, visitor_name, ip, user_agent, created_at, read_at, replied_at, reply_message_id)
       VALUES (?, ?, ?, ?, NULL, ?, NULL, NULL, ?, NULL, NULL, NULL)`,
    ).run('legacy-no-email-sub', deleteForm.id, owner.id, JSON.stringify({message: 'Left without an email'}), 'Legacy Visitor', Date.now());
    const legacyDetail = await api('/api/admin/forms/submissions/legacy-no-email-sub', {cookie: ownerCookie});
    check(
      'legacy submission without visitor email: detail works, quote shows the name without an email, read stays false',
      legacyDetail.status === 200 &&
        legacyDetail.body?.item?.visitor_email === null &&
        legacyDetail.body.item.reply_quote.includes('From: Legacy Visitor\n') &&
        !legacyDetail.body.item.reply_quote.includes('<') &&
        legacyDetail.body.item.read === false,
      JSON.stringify(legacyDetail.body?.item).slice(0, 400),
    );
    const legacyReply = await api('/api/admin/forms/submissions/legacy-no-email-sub/reply', {
      method: 'POST',
      cookie: ownerCookie,
      body: {text: 'Cannot send this'},
    });
    check('reply to a submission without visitor email -> 400 no_visitor_email', legacyReply.status === 400 && legacyReply.body?.error === 'no_visitor_email', JSON.stringify(legacyReply.body));
    check('legacy reply attempt sent nothing', sentCount(owner.id) === replyBefore + 3, `${sentCount(owner.id) - replyBefore}`);

    // =======================================================================
    // 15. Acting-account isolation
    // =======================================================================
    console.log('\n[15] acting-account isolation (owner <-> sales)');
    const salesCookie = `${ownerCookie}; ${switchCookie(sales.id)}`;
    const salesForms = await api('/api/admin/forms', {cookie: salesCookie});
    check('sales acting account sees no owner forms', salesForms.status === 200 && salesForms.body?.items?.length === 0, JSON.stringify(salesForms.body).slice(0, 300));
    const salesCreate = await api('/api/admin/forms', {
      method: 'POST',
      cookie: salesCookie,
      body: {name: 'Sales inquiry', recipient_address: sales.email, public_token: 'sales', allowed_origins: []},
    });
    const salesForm = salesCreate.body?.item;
    check('sales can create its own form (custom token "sales")', salesCreate.status === 201 && salesForm?.public_token === 'sales' && salesForm?.recipient_address === sales.email, JSON.stringify(salesCreate.body));
    requireCondition(salesForm, 'sales form missing');
    const salesPost = await formPost('sales', {json: {name: 'Buyer', email: 'buyer@example.com', message: 'Interested in the product'}, ip: nextIp()});
    const salesSubId = salesPost.body?.submissionId;
    check('public post to sales form stores under the sales account', salesPost.status === 200 && Boolean(salesSubId) && db.prepare('SELECT account_id FROM form_submissions WHERE id = ?').get(salesSubId)?.account_id === sales.id, JSON.stringify(salesPost.body));
    const salesNotification = await nextSent(sales.id, 'sales notification');
    check(
      'notification for sales form is sent from the sales account (From sales@mail.staticlabs.ro) with Reply-To visitor',
      rawHeader(salesNotification.row.raw, 'from') === `${ENV_FROM_NAME} <${sales.email}>` &&
        rawHeader(salesNotification.row.raw, 'to') === sales.email &&
        rawHeader(salesNotification.row.raw, 'reply-to') === 'buyer@example.com',
      JSON.stringify({from: rawHeader(salesNotification.row.raw, 'from'), to: rawHeader(salesNotification.row.raw, 'to'), replyTo: rawHeader(salesNotification.row.raw, 'reply-to')}),
    );
    const salesView = await api(`/api/admin/forms/submissions/${salesSubId}`, {cookie: salesCookie});
    check('sales acting account sees its own submission', salesView.status === 200 && salesView.body?.item?.form_name === 'Sales inquiry', JSON.stringify(salesView.body).slice(0, 200));
    const salesForeign = [
      ['form PATCH', `/api/admin/forms/${contactForm.id}`, 'PATCH', {name: 'Hijacked'}],
      ['form DELETE', `/api/admin/forms/${contactForm.id}`, 'DELETE', undefined],
      ['form rotate', `/api/admin/forms/${contactForm.id}/rotate-token`, 'POST', undefined],
      ['submission detail', `/api/admin/forms/submissions/${anaItem.id}`, 'GET', undefined],
      ['submission reply', `/api/admin/forms/submissions/${anaItem.id}/reply`, 'POST', {text: 'Hijacked reply'}],
      ['submissions filter', `/api/admin/forms/submissions?form_id=${encodeURIComponent(contactForm.id)}`, 'GET', undefined],
    ];
    for (const [label, pathname, method, body] of salesForeign) {
      const result = await api(pathname, {method, cookie: salesCookie, ...(body !== undefined ? {body} : {})});
      check(`sales acting account cannot touch owner ${label} -> 404`, result.status === 404, `${result.status} ${JSON.stringify(result.body)}`);
    }
    check(
      'owner form + submission untouched by the sales attempts',
      Boolean(formRowById(contactForm.id)) &&
        db.prepare('SELECT replied_at FROM form_submissions WHERE id = ?').get(anaItem.id)?.replied_at !== null &&
        db.prepare('SELECT COUNT(*) AS c FROM form_submissions WHERE id = ?').get(anaItem.id)?.c === 1,
    );
    // Owner cannot see the sales form/submission either.
    const ownerFormsAfter = await api('/api/admin/forms', {cookie: ownerCookie});
    check('owner acting account does not see the sales form in its list', !ownerFormsAfter.body.items.some(item => item.id === salesForm.id), JSON.stringify(ownerFormsAfter.body.items.map(i => i.name)));
    const ownerForeignSub = await api(`/api/admin/forms/submissions/${salesSubId}`, {cookie: ownerCookie});
    check('owner acting account gets 404 for a sales submission', ownerForeignSub.status === 404, `${ownerForeignSub.status} ${JSON.stringify(ownerForeignSub.body)}`);
    const ownerForeignFilter = await api(`/api/admin/forms/submissions?form_id=${encodeURIComponent(salesForm.id)}`, {cookie: ownerCookie});
    check('owner acting account gets 404 filtering by the sales form', ownerForeignFilter.status === 404, `${ownerForeignFilter.status}`);
    const ownerAllSubs = await api('/api/admin/forms/submissions', {cookie: ownerCookie});
    check('owner default submission list excludes the sales submission', !ownerAllSubs.body.items.some(item => item.id === salesSubId));
    // Sales replies to its own visitor: Sent copy belongs to sales.
    const ownerSentBeforeSalesReply = sentCount(owner.id);
    const salesReply = await api(`/api/admin/forms/submissions/${salesSubId}/reply`, {
      method: 'POST',
      cookie: salesCookie,
      body: {text: 'Hi Buyer,\n\nHappy to help — sending details now.'},
    });
    check('sales reply -> 200', salesReply.status === 200 && salesReply.body?.ok === true, JSON.stringify(salesReply.body));
    const salesReplyCopy = await nextSent(sales.id, 'sales reply copy');
    check(
      'sales reply is sent from the sales account and stored in sales Sent (owner Sent unchanged)',
      rawHeader(salesReplyCopy.row.raw, 'from') === `${ENV_FROM_NAME} <${sales.email}>` &&
        salesReplyCopy.row.from_email === sales.email &&
        salesReplyCopy.row.subject === 'Re: Sales inquiry' &&
        rawHeader(salesReplyCopy.row.raw, 'reply-to') === null &&
        rawHeader(salesReplyCopy.row.raw, 'to') === 'buyer@example.com' &&
        sentCount(owner.id) === ownerSentBeforeSalesReply,
      JSON.stringify({from: rawHeader(salesReplyCopy.row.raw, 'from'), subject: salesReplyCopy.row.subject, ownerSent: sentCount(owner.id) - ownerSentBeforeSalesReply}),
    );
    const ownerDeleteSales = await api(`/api/admin/forms/${salesForm.id}`, {method: 'DELETE', cookie: ownerCookie});
    check('owner acting account cannot delete the sales form -> 404', ownerDeleteSales.status === 404, `${ownerDeleteSales.status}`);

    // =======================================================================
    // 16. Delete cascade
    // =======================================================================
    console.log('\n[16] delete cascade');
    const deletePost = await formPost('delete-me', {json: {name: 'To Delete', email: 'todelete@example.com', message: 'Then delete'}, ip: nextIp()});
    const deleteSubId = deletePost.body?.submissionId;
    requireCondition(deletePost.status === 200 && deleteSubId, 'delete-me submission failed');
    await nextSent(owner.id, 'delete-me notification');
    check('delete-me has its submission (and the legacy no-email row)', submissionRows(deleteForm.id).length === 2, `${submissionRows(deleteForm.id).length}`);
    const deleteCall = await api(`/api/admin/forms/${deleteForm.id}`, {method: 'DELETE', cookie: ownerCookie});
    check('DELETE form -> 200 {ok:true, deleted}', deleteCall.status === 200 && deleteCall.body?.ok === true && deleteCall.body?.deleted === deleteForm.id, JSON.stringify(deleteCall.body));
    check(
      'delete cascades submissions (DB: form + submissions gone)',
      !formRowById(deleteForm.id) && submissionRows(deleteForm.id).length === 0 && !db.prepare('SELECT 1 FROM form_submissions WHERE id = ?').get(deleteSubId),
      JSON.stringify({form: Boolean(formRowById(deleteForm.id)), subs: submissionRows(deleteForm.id).length}),
    );
    const deletePostAfter = await formPost('delete-me', {json: {email: 'x@example.com', message: 'x'}, ip: nextIp()});
    check('public POST to deleted form token -> 404', deletePostAfter.status === 404, `HTTP ${deletePostAfter.status}`);
    const deleteDetailAfter = await api(`/api/admin/forms/submissions/${deleteSubId}`, {cookie: ownerCookie});
    check('detail of a cascaded submission -> 404', deleteDetailAfter.status === 404, `HTTP ${deleteDetailAfter.status}`);
    const deleteFilterAfter = await api(`/api/admin/forms/submissions?form_id=${encodeURIComponent(deleteForm.id)}`, {cookie: ownerCookie});
    check('filter by deleted form -> 404', deleteFilterAfter.status === 404, `HTTP ${deleteFilterAfter.status}`);
    const deleteAgain = await api(`/api/admin/forms/${deleteForm.id}`, {method: 'DELETE', cookie: ownerCookie});
    check('DELETE again -> 404', deleteAgain.status === 404, `HTTP ${deleteAgain.status}`);
    const deleteSalesAsSales = await api(`/api/admin/forms/${salesForm.id}`, {method: 'DELETE', cookie: salesCookie});
    check('sales can delete its own form (cascade)', deleteSalesAsSales.status === 200 && submissionRows(salesForm.id).length === 0, JSON.stringify(deleteSalesAsSales.body));

    // =======================================================================
    // 17. Rotate token
    // =======================================================================
    console.log('\n[17] rotate token');
    const rotateBefore = await formPost('rotate-me', {json: {name: 'Before Rotate', email: 'before@example.com', message: 'old token'}, ip: nextIp()});
    check('old token works before rotation', rotateBefore.status === 200 && rotateBefore.body?.ok === true, JSON.stringify(rotateBefore.body));
    await nextSent(owner.id, 'rotate-me before notification');
    const rotateCall = await api(`/api/admin/forms/${rotateForm.id}/rotate-token`, {method: 'POST', cookie: ownerCookie});
    const rotated = rotateCall.body?.item;
    check(
      'POST rotate-token -> 200, new random token, endpoint updated',
      rotateCall.status === 200 &&
        rotated?.id === rotateForm.id &&
        rotated.public_token !== 'rotate-me' &&
        typeof rotated.public_token === 'string' &&
        rotated.public_token.length >= 24 &&
        rotated.endpoint === `${appUrl}/api/forms/${rotated.public_token}`,
      JSON.stringify(rotateCall.body),
    );
    requireCondition(rotated, 'rotated form missing');
    const oldTokenPost = await formPost('rotate-me', {json: {email: 'old@example.com', message: 'old'}, ip: nextIp()});
    check('old token is invalid after rotation -> 404', oldTokenPost.status === 404 && oldTokenPost.body?.error === 'not_found', JSON.stringify(oldTokenPost.body));
    const newTokenPost = await formPost(rotated.public_token, {json: {name: 'After Rotate', email: 'after@example.com', message: 'new token'}, ip: nextIp()});
    check('new token works -> 200', newTokenPost.status === 200 && newTokenPost.body?.ok === true, JSON.stringify(newTokenPost.body));
    await nextSent(owner.id, 'rotate-me after notification');
    const rotateUnknown = await api('/api/admin/forms/00000000-0000-0000-0000-000000000000/rotate-token', {method: 'POST', cookie: ownerCookie});
    check('rotate unknown form -> 404', rotateUnknown.status === 404, `HTTP ${rotateUnknown.status}`);
    const rotatedList = (await api('/api/admin/forms', {cookie: ownerCookie})).body.items.find(item => item.id === rotateForm.id);
    check('forms list shows the rotated token/endpoint', rotatedList?.public_token === rotated.public_token && rotatedList?.endpoint === rotated.endpoint, JSON.stringify({token: rotatedList?.public_token}));
    const patchRotated = await api(`/api/admin/forms/${rotateForm.id}`, {method: 'PATCH', cookie: ownerCookie, body: {name: 'Rotate me (renamed)'}});
    check('PATCH after rotation keeps the new token', patchRotated.status === 200 && patchRotated.body?.item?.public_token === rotated.public_token && patchRotated.body?.item?.name === 'Rotate me (renamed)', JSON.stringify(patchRotated.body).slice(0, 200));

    // =======================================================================
    // 18. Reply-To on the SMTP wire (nodemailer) + Resend payload
    // =======================================================================
    console.log('\n[18] Reply-To provider paths');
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
    check('send config switches to the local SMTP relay', setSmtp.status === 200 && setSmtp.body?.provider === 'smtp', JSON.stringify(setSmtp.body));
    const smtpPost = await formPost('support', {
      raw: new URLSearchParams({name: 'Smtp Visitor', email: 'smtp-visitor@example.com', message: 'Via the SMTP relay'}).toString(),
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ip: nextIp(),
    });
    check('public post while provider=smtp -> 200', smtpPost.status === 200 && smtpPost.body?.ok === true, JSON.stringify(smtpPost.body));
    for (let attempt = 0; attempt < 40 && sinkMessages.length === 0; attempt += 1) await sleep(100);
    requireCondition(sinkMessages.length === 1, `SMTP sink captured ${sinkMessages.length} message(s)`);
    const wire = sinkMessages[0];
    const wireParsed = await PostalMime.parse(wire.raw);
    samples.smtpWireReplyTo = rawHeader(wire.raw, 'reply-to');
    check(
      'SMTP wire (nodemailer): Reply-To = visitor, To = recipient, From = form account display name, footer kept',
      rawHeader(wire.raw, 'reply-to') === 'smtp-visitor@example.com' &&
        wire.rcpt.length === 1 &&
        wire.rcpt[0] === 'support@mail.staticlabs.ro' &&
        rawHeader(wire.raw, 'from') === `${ENV_FROM_NAME} <${OWNER_EMAIL}>` &&
        endsWithSignatureBlock(wireParsed.text ?? '', ENV_SIGNATURE),
      JSON.stringify({replyTo: rawHeader(wire.raw, 'reply-to'), rcpt: wire.rcpt, from: rawHeader(wire.raw, 'from')}),
    );
    const smtpSent = await nextSent(owner.id, 'smtp notification');
    check('SMTP notification Sent copy also carries Reply-To', rawHeader(smtpSent.row.raw, 'reply-to') === 'smtp-visitor@example.com' && smtpSent.row.subject === 'New form submission: Support — smtp-visitor@example.com', JSON.stringify({replyTo: rawHeader(smtpSent.row.raw, 'reply-to'), subject: smtpSent.row.subject}));
    check(
      'SMTP wire (nodemailer): custom form headers sent (X-DinoMail-Form-Tag=form-support, X-DinoMail-Form=support, X-DinoMail-Form-Group=forms)',
      rawHeader(wire.raw, 'x-dinomail-form-tag') === 'form-support' &&
        rawHeader(wire.raw, 'x-dinomail-form') === 'support' &&
        rawHeader(wire.raw, 'x-dinomail-form-group') === 'forms',
      JSON.stringify({
        tag: rawHeader(wire.raw, 'x-dinomail-form-tag'),
        form: rawHeader(wire.raw, 'x-dinomail-form'),
        group: rawHeader(wire.raw, 'x-dinomail-form-group'),
      }),
    );
    check(
      'SMTP notification Sent raw MIME keeps the custom form headers',
      rawHeader(smtpSent.row.raw, 'x-dinomail-form-tag') === 'form-support' &&
        rawHeader(smtpSent.row.raw, 'x-dinomail-form') === 'support' &&
        rawHeader(smtpSent.row.raw, 'x-dinomail-form-group') === 'forms',
      JSON.stringify({
        tag: rawHeader(smtpSent.row.raw, 'x-dinomail-form-tag'),
        form: rawHeader(smtpSent.row.raw, 'x-dinomail-form'),
      }),
    );
    const restoreLocal = await api('/api/send/config', {method: 'PUT', cookie: ownerCookie, body: {provider: 'local'}});
    check('send config restored to local', restoreLocal.status === 200 && restoreLocal.body?.provider === 'local', JSON.stringify(restoreLocal.body));
    await new Promise(resolve => smtpSink.close(resolve));
    smtpSink = null;

    // Resend path: child process with a stubbed fetch captures the API payload.
    const resendDir = path.join(DATA_DIR, 'resend-child');
    mkdirSync(resendDir, {recursive: true});
    const resendDb = path.join(resendDir, 'mail.db');
    const resendScript = path.join(resendDir, 'run.mjs');
    writeFileSync(
      resendScript,
      `import path from 'node:path';\n` +
        `import {pathToFileURL} from 'node:url';\n` +
        `const calls = [];\n` +
        `globalThis.fetch = async (url, init = {}) => {\n` +
        `  calls.push({url: String(url), method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : null});\n` +
        `  return new Response(JSON.stringify({id: 're_test_123'}), {status: 200, headers: {'content-type': 'application/json'}});\n` +
        `};\n` +
        `const {sendMail} = await import(pathToFileURL(path.join(process.cwd(), 'src/server/mail/send/index.ts')).href);\n` +
        `const withReply = await sendMail({to: 'recipient@example.com', subject: 'With reply-to', text: 'Hello', replyTo: 'visitor@example.com'});\n` +
        `const without = await sendMail({to: 'recipient@example.com', subject: 'No reply-to', text: 'Hello'});\n` +
        `const withHeaders = await sendMail({to: 'recipient@example.com', subject: 'With custom headers', text: 'Hello', headers: {\n` +
        `  'X-DinoMail-Form-Tag': 'form-contact',\n` +
        `  'X-DinoMail-Form': 'contact',\n` +
        `  'X-DinoMail-Form-Group': 'forms',\n` +
        `  'From': 'evil@example.com',\n` +
        `  'Subject': 'hijacked',\n` +
        `  'X-Folded': 'safe\\r\\nBcc: evil@example.com',\n` +
        `  'Bad Header': 'nope',\n` +
        `  'X-Empty': '   ',\n` +
        `  'x-dinomail-form': 'duplicate-dropped',\n` +
        `}});\n` +
        `console.log('RESULT:' + JSON.stringify({calls, withReply, without, withHeaders}));\n`,
    );
    const resendEnv = {...process.env};
    for (const key of ['SMTP_URL', 'DKIM_DOMAIN', 'DKIM_SELECTOR', 'DKIM_PRIVATE_KEY', 'AUTH_DISABLED']) {
      delete resendEnv[key];
    }
    Object.assign(resendEnv, {
      MAIL_DB_PATH: resendDb,
      ADMIN_EMAIL: OWNER_EMAIL,
      ADMIN_NAME: OWNER_NAME,
      SESSION_SECRET,
      APP_URL: appUrl,
      SEND_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      MAIL_FROM: OWNER_EMAIL,
      MAIL_FROM_NAME: ENV_FROM_NAME,
      MAIL_SIGNATURE_TEXT: ENV_SIGNATURE,
    });
    const resendChild = spawn(process.execPath, ['--import', 'tsx', resendScript], {
      cwd: APP_DIR,
      env: resendEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let resendOut = '';
    let resendErr = '';
    resendChild.stdout.on('data', chunk => {
      resendOut += chunk.toString();
    });
    resendChild.stderr.on('data', chunk => {
      resendErr += chunk.toString();
    });
    const resendExit = await new Promise(resolve => resendChild.once('exit', code => resolve(code)));
    const resultLine = resendOut
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('RESULT:'))
      .pop();
    requireCondition(resendExit === 0 && resultLine, `resend child failed (exit ${resendExit}): ${resendErr.slice(-1500)}`);
    const resendResult = JSON.parse(resultLine.slice('RESULT:'.length));
    samples.resendPayloads = resendResult.calls.map(call => call.body);
    const [resendWith, resendWithout, resendWithHeaders] = resendResult.calls;
    check(
      'Resend payload: `reply_to` sent when replyTo is set; omitted when absent',
      resendWith?.url.endsWith('/emails') &&
        resendWith?.body?.reply_to === 'visitor@example.com' &&
        resendWith?.body?.from === `${ENV_FROM_NAME} <${OWNER_EMAIL}>` &&
        resendWith?.body?.to?.[0] === 'recipient@example.com' &&
        resendWithout?.body?.reply_to === undefined &&
        !('reply_to' in (resendWithout?.body ?? {})),
      JSON.stringify(resendResult.calls),
    );
    check(
      'Resend payload: custom headers sent as `headers` (sanitised: reserved names dropped, CRLF flattened, duplicates dropped); absent when no headers',
      resendWithHeaders?.body?.headers &&
        resendWithHeaders.body.headers['X-DinoMail-Form-Tag'] === 'form-contact' &&
        resendWithHeaders.body.headers['X-DinoMail-Form'] === 'contact' &&
        resendWithHeaders.body.headers['X-DinoMail-Form-Group'] === 'forms' &&
        resendWithHeaders.body.headers['X-Folded'] === 'safe Bcc: evil@example.com' &&
        !('From' in resendWithHeaders.body.headers) &&
        !('Subject' in resendWithHeaders.body.headers) &&
        !('Bad Header' in resendWithHeaders.body.headers) &&
        !('X-Empty' in resendWithHeaders.body.headers) &&
        !('headers' in (resendWith?.body ?? {})) &&
        !('headers' in (resendWithout?.body ?? {})),
      JSON.stringify({
        headers: resendWithHeaders?.body?.headers,
        withReplyKeys: Object.keys(resendWith?.body ?? {}),
        withoutKeys: Object.keys(resendWithout?.body ?? {}),
      }),
    );
    check(
      'Resend sendMail returns the provider message id + Sent copy id',
      resendResult.withReply?.provider === 'resend' &&
        resendResult.withReply?.messageId === 're_test_123' &&
        typeof resendResult.withReply?.id === 'string',
      JSON.stringify(resendResult.withReply),
    );
    const resendDbHandle = new DatabaseSync(resendDb);
    try {
      const rows = resendDbHandle
        .prepare("SELECT subject, raw, from_name FROM messages WHERE subject IN ('With reply-to', 'No reply-to', 'With custom headers') ORDER BY rowid")
        .all();
      const withRow = rows.find(row => row.subject === 'With reply-to');
      const withoutRow = rows.find(row => row.subject === 'No reply-to');
      const headersRow = rows.find(row => row.subject === 'With custom headers');
      check(
        'Resend Sent raw MIME: Reply-To written when set, absent when unset, display name kept',
        Boolean(withRow) &&
          Boolean(withoutRow) &&
          rawHeader(withRow.raw, 'reply-to') === 'visitor@example.com' &&
          rawHeader(withoutRow.raw, 'reply-to') === null &&
          rawHeader(withRow.raw, 'from') === `${ENV_FROM_NAME} <${OWNER_EMAIL}>`,
        JSON.stringify({withReplyTo: rawHeader(withRow?.raw ?? '', 'reply-to'), withoutReplyTo: rawHeader(withoutRow?.raw ?? '', 'reply-to')}),
      );
      check(
        'Resend Sent raw MIME keeps custom headers (reserved From/Subject not overridden, CRLF flattened); no headers when unset',
        Boolean(headersRow) &&
          rawHeader(headersRow.raw, 'x-dinomail-form-tag') === 'form-contact' &&
          rawHeader(headersRow.raw, 'x-dinomail-form') === 'contact' &&
          rawHeader(headersRow.raw, 'x-dinomail-form-group') === 'forms' &&
          rawHeader(headersRow.raw, 'x-folded') === 'safe Bcc: evil@example.com' &&
          rawHeader(headersRow.raw, 'from') === `${ENV_FROM_NAME} <${OWNER_EMAIL}>` &&
          rawHeader(headersRow.raw, 'subject') === 'With custom headers' &&
          rawHeader(headersRow.raw, 'bad header') === null &&
          rawHeader(withRow.raw, 'x-dinomail-form') === null &&
          rawHeader(withoutRow.raw, 'x-folded') === null,
        JSON.stringify({
          headers: headersRow ? (headersRow.raw.split(/\r?\n\r?\n/)[0] ?? '').split(/\r?\n/).filter(line => /^(x-|from|subject)/i.test(line)) : null,
        }),
      );
    } finally {
      resendDbHandle.close();
    }

    // =======================================================================
    // 19. CORS is scoped to /api/forms/* only
    // =======================================================================
    console.log('\n[19] CORS scope');
    const corsCases = [
      ['GET /api/health', () => fetch(`${appUrl}/api/health`, {headers: {origin: APP_ORIGIN}})],
      ['GET /api/me', () => fetch(`${appUrl}/api/me`, {headers: {origin: APP_ORIGIN, cookie: ownerCookie}})],
      ['GET /api/admin/forms', () => fetch(`${appUrl}/api/admin/forms`, {headers: {origin: APP_ORIGIN, cookie: ownerCookie}})],
      ['POST /api/admin/forms', () => fetch(`${appUrl}/api/admin/forms`, {method: 'POST', headers: {origin: APP_ORIGIN, cookie: ownerCookie, 'content-type': 'application/json'}, body: JSON.stringify({name: 'No CORS here', recipient_address: OWNER_EMAIL, public_token: 'no-cors-here'})})],
    ];
    for (const [label, run] of corsCases) {
      const response = await run();
      check(`${label} carries no Access-Control-Allow-Origin`, response.headers.get('access-control-allow-origin') === null, JSON.stringify({status: response.status, acao: response.headers.get('access-control-allow-origin')}));
    }

    // =======================================================================
    // 20. Unit checks: rate-limit windows (minute + hour) and Reply-To header
    //     folding/encoding (synthetic timestamps, no waiting)
    // =======================================================================
    console.log('\n[20] unit checks: rate-limit windows + Reply-To header encoding');
    const unitDir = path.join(DATA_DIR, 'unit-child');
    mkdirSync(unitDir, {recursive: true});
    const unitScript = path.join(unitDir, 'run.mjs');
    writeFileSync(
      unitScript,
      `import path from 'node:path';\n` +
        `import {pathToFileURL} from 'node:url';\n` +
        `const load = rel => import(pathToFileURL(path.join(process.cwd(), rel)).href);\n` +
        `const rl = await load('src/server/forms/rate-limit.ts');\n` +
        `const mime = await load('src/server/mail/send/mime.ts');\n` +
        `const inbox = await load('src/server/forms/inbox-tag.ts');\n` +
        `const t0 = 1_000_000_000_000;\n` +
        `// minute window: 5 allowed at the same instant, 6th denied with Retry-After 60s\n` +
        `const minute = [];\n` +
        `for (let i = 0; i < 6; i += 1) minute.push(rl.checkFormRateLimit('f-minute', 'ip-a', t0));\n` +
        `const deniedAgain = rl.checkFormRateLimit('f-minute', 'ip-a', t0 + 5000);\n` +
        `// hour window: 20 hits spaced 61s apart (so never 5/min), 21st denied by the hour cap\n` +
        `const hour = [];\n` +
        `for (let i = 0; i < 21; i += 1) hour.push(rl.checkFormRateLimit('f-hour', 'ip-b', t0 + i * 61_000));\n` +
        `// a different form+IP is unaffected\n` +
        `const other = rl.checkFormRateLimit('f-hour', 'ip-c', t0 + 21 * 61_000);\n` +
        `const headers = {\n` +
        `  plain: mime.replyToHeader('visitor@example.com'),\n` +
        `  folded: mime.replyToHeader('one@example.com, two@example.com, three@example.com, four@example.com, five@example.com'),\n` +
        `  nonAscii: mime.replyToHeader('Ștefan <stefan@example.com>'),\n` +
        `  injected: mime.replyToHeader('visitor@example.com\\r\\nBcc: evil@example.com'),\n` +
        `};\n` +
        `const customHeaders = mime.sanitizeCustomHeaders({\n` +
        `  'X-DinoMail-Form-Tag': 'form-contact',\n` +
        `  'From': 'evil@example.com',\n` +
        `  'Subject': 'hijacked',\n` +
        `  'X-Folded': 'a\\r\\nBcc: evil@example.com',\n` +
        `  'Bad Name': 'x',\n` +
        `  'X-Empty': '   ',\n` +
        `  'X-Long': 'y'.repeat(1200),\n` +
        `  'x-long': 'duplicate',\n` +
        `});\n` +
        `const inboxTags = {\n` +
        `  contact: inbox.defaultInboxTag('contact'),\n` +
        `  longToken: inbox.defaultInboxTag('A'.repeat(40)),\n` +
        `  nullRow: inbox.effectiveInboxTag({public_token: 'contact', inbox_tag: null}),\n` +
        `  emptyRow: inbox.effectiveInboxTag({public_token: 'contact', inbox_tag: ''}),\n` +
        `  normalized: inbox.effectiveInboxTag({public_token: 'contact', inbox_tag: 'Form-Contact!'}),\n` +
        `  headersOn: inbox.notificationFormHeaders({public_token: 'contact', inbox_tag: 'Form-Contact!'}),\n` +
        `  headersOff: inbox.notificationFormHeaders({public_token: 'contact', inbox_tag: ''}),\n` +
        `};\n` +
        `console.log('RESULT:' + JSON.stringify({minute, deniedAgain, hour, other, headers, customHeaders, inboxTags, limits: {min: rl.FORM_RATE_LIMIT_PER_MINUTE, hour: rl.FORM_RATE_LIMIT_PER_HOUR}}));\n`,
    );
    const unitChild = spawn(process.execPath, ['--import', 'tsx', unitScript], {
      cwd: APP_DIR,
      env: {...process.env, SESSION_SECRET, MAIL_DB_PATH: path.join(unitDir, 'unit.db')},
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
    requireCondition(unitExit === 0 && unitLine, `unit child failed (exit ${unitExit}): ${unitErr.slice(-1000)}`);
    const unit = JSON.parse(unitLine.slice('RESULT:'.length));
    check(
      'rate limit: 5/minute allowed, 6th denied by minute window with Retry-After <= 60s',
      unit.limits.min === 5 &&
        unit.minute.slice(0, 5).every(d => d.allowed === true) &&
        unit.minute[5]?.allowed === false &&
        unit.minute[5]?.reason === 'minute' &&
        unit.minute[5]?.retryAfterSeconds === 60 &&
        unit.deniedAgain?.allowed === false &&
        unit.deniedAgain?.retryAfterSeconds === 55,
      JSON.stringify({limits: unit.limits, minute: unit.minute, deniedAgain: unit.deniedAgain}),
    );
    check(
      'rate limit: 20/hour allowed, 21st denied by hour window; other form/IP unaffected',
      unit.limits.hour === 20 &&
        unit.hour.slice(0, 20).every(d => d.allowed === true) &&
        unit.hour[20]?.allowed === false &&
        unit.hour[20]?.reason === 'hour' &&
        unit.hour[20]?.retryAfterSeconds === 2380 &&
        unit.other?.allowed === true,
      JSON.stringify({hour: unit.hour.slice(18), other: unit.other}),
    );
    check(
      'Reply-To raw MIME header: plain address untouched, long comma list folded, non-ASCII encoded, CRLF flattened',
      unit.headers.plain === 'visitor@example.com' &&
        unit.headers.folded ===
          'one@example.com,\r\n two@example.com,\r\n three@example.com,\r\n four@example.com,\r\n five@example.com' &&
        unit.headers.nonAscii.startsWith('=?UTF-8?B?') &&
        unit.headers.injected === 'visitor@example.com Bcc: evil@example.com' &&
        !unit.headers.injected.includes('\r') &&
        !unit.headers.injected.includes('\n'),
      JSON.stringify(unit.headers),
    );
    check(
      'sanitizeCustomHeaders: keeps X-* in order, drops reserved From/Subject + invalid names + empty, flattens CRLF, caps value at 1000, drops case-insensitive duplicates',
      JSON.stringify(unit.customHeaders.map(header => header.name)) ===
        JSON.stringify(['X-DinoMail-Form-Tag', 'X-Folded', 'X-Long']) &&
        unit.customHeaders[0]?.value === 'form-contact' &&
        unit.customHeaders[1]?.value === 'a Bcc: evil@example.com' &&
        unit.customHeaders[2]?.value.length === 1000 &&
        !unit.customHeaders[1]?.value.includes('\n') &&
        !unit.customHeaders[1]?.value.includes('\r'),
      JSON.stringify(unit.customHeaders),
    );
    check(
      'inbox-tag helpers: default form-<token> (truncated to 32), NULL row -> default, "" -> disabled, normalised, header sets',
      unit.inboxTags.contact === 'form-contact' &&
        unit.inboxTags.longToken.length === 32 &&
        unit.inboxTags.longToken.startsWith('form-') &&
        unit.inboxTags.nullRow === 'form-contact' &&
        unit.inboxTags.emptyRow === null &&
        unit.inboxTags.normalized === 'form-contact' &&
        unit.inboxTags.headersOn['X-DinoMail-Form-Tag'] === 'form-contact' &&
        unit.inboxTags.headersOn['X-DinoMail-Form'] === 'contact' &&
        unit.inboxTags.headersOn['X-DinoMail-Form-Group'] === 'forms' &&
        !('X-DinoMail-Form-Tag' in unit.inboxTags.headersOff) &&
        unit.inboxTags.headersOff['X-DinoMail-Form'] === 'contact' &&
        unit.inboxTags.headersOff['X-DinoMail-Form-Group'] === 'forms',
      JSON.stringify(unit.inboxTags),
    );

    // =======================================================================
    // 20b. Legacy migration: an existing forms table without inbox_tag gets the
    //      column lazily and existing rows are backfilled with form-<token>.
    // =======================================================================
    console.log('\n[20b] unit checks: lazy inbox_tag migration + backfill');
    const migrationDir = path.join(DATA_DIR, 'migration-child');
    mkdirSync(migrationDir, {recursive: true});
    const migrationDb = path.join(migrationDir, 'mail.db');
    const migrationScript = path.join(migrationDir, 'run.mjs');
    writeFileSync(
      migrationScript,
      `import {DatabaseSync} from 'node:sqlite';\n` +
        `import path from 'node:path';\n` +
        `import {pathToFileURL} from 'node:url';\n` +
        `const dbPath = process.env.MAIL_DB_PATH;\n` +
        `const legacy = new DatabaseSync(dbPath);\n` +
        `legacy.exec(\`CREATE TABLE forms (\n` +
        `  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL,\n` +
        `  public_token TEXT NOT NULL UNIQUE, recipient_address TEXT NOT NULL,\n` +
        `  allowed_origins TEXT NOT NULL DEFAULT '', success_redirect TEXT,\n` +
        `  email_field TEXT NOT NULL DEFAULT 'email', active INTEGER NOT NULL DEFAULT 1,\n` +
        `  store_submissions INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL\n` +
        `)\`);\n` +
        `const now = Date.now();\n` +
        `legacy.prepare(\`INSERT INTO forms (id, account_id, name, public_token, recipient_address, allowed_origins, success_redirect, email_field, active, store_submissions, created_at, updated_at) VALUES ('legacy-contact', 'acc-1', 'Contact staticlabs.ro', 'contact', 'hello@staticlabs.ro', '', NULL, 'email', 1, 1, ?, ?)\`).run(now, now);\n` +
        `legacy.close();\n` +
        `const store = await import(pathToFileURL(path.join(process.cwd(), 'src/server/forms/store.ts')).href);\n` +
        `const forms = store.listForms('acc-1', 'https://mail.staticlabs.ro');\n` +
        `const view = forms.find(item => item.public_token === 'contact');\n` +
        `const raw = new DatabaseSync(dbPath).prepare('SELECT inbox_tag FROM forms WHERE id = ?').get('legacy-contact');\n` +
        `console.log('RESULT:' + JSON.stringify({view, raw}));\n`,
    );
    const migrationChild = spawn(process.execPath, ['--import', 'tsx', migrationScript], {
      cwd: APP_DIR,
      env: {...process.env, SESSION_SECRET, MAIL_DB_PATH: migrationDb},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let migrationOut = '';
    let migrationErr = '';
    migrationChild.stdout.on('data', chunk => {
      migrationOut += chunk.toString();
    });
    migrationChild.stderr.on('data', chunk => {
      migrationErr += chunk.toString();
    });
    const migrationExit = await new Promise(resolve => migrationChild.once('exit', code => resolve(code)));
    const migrationLine = migrationOut
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('RESULT:'))
      .pop();
    requireCondition(
      migrationExit === 0 && migrationLine,
      `migration child failed (exit ${migrationExit}): ${migrationErr.slice(-1000)}`,
    );
    const migration = JSON.parse(migrationLine.slice('RESULT:'.length));
    check(
      'legacy forms table without inbox_tag: column added, existing "contact" row backfilled to form-contact, DTO exposes it',
      migration.raw?.inbox_tag === 'form-contact' &&
        migration.view?.inbox_tag === 'form-contact' &&
        migration.view?.public_token === 'contact',
      JSON.stringify(migration),
    );

    // =======================================================================
    // 21. Form notification categories: headers -> loopback SMTP ingest ->
    //     message_tags -> GET /api/mail/tags + filtered list (Mail → Categories)
    // =======================================================================
    console.log('\n[21] form notification categories (loopback ingest + Mail categories)');
    const smtpClient = () =>
      nodemailer.createTransport({host: '127.0.0.1', port: smtpPort, secure: false, ignoreTLS: true});
    async function deliverRaw(raw, to, envelopeFrom = OWNER_EMAIL) {
      const transport = smtpClient();
      try {
        await transport.sendMail({envelope: {from: envelopeFrom, to}, raw});
      } finally {
        transport.close();
      }
    }
    async function waitForInboxMessage(accountId, messageId, label) {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const row = db
          .prepare(
            `SELECT m.id, m.mailbox_id, m.subject, m.from_email, m.raw, m.message_id
               FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
              WHERE m.account_id = ? AND mb.role = 'inbox' AND m.message_id = ?`,
          )
          .get(accountId, messageId);
        if (row) return row;
        await sleep(100);
      }
      throw new Error(`loopback message not delivered: ${label} (${messageId})`);
    }
    const tagsOf = messageId =>
      db
        .prepare('SELECT tag FROM message_tags WHERE message_id = ? ORDER BY tag')
        .all(messageId)
        .map(row => row.tag);
    const rawMail = ({from, to, subject, messageId, headers = {}, body = 'loopback body'}) =>
      [
        `From: ${from}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Message-ID: ${messageId}`,
        'Date: Wed, 16 Dec 2026 01:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '',
        body,
        '',
      ].join('\r\n');

    const tagsBefore = await api('/api/mail/tags', {cookie: ownerCookie});
    check(
      'GET /api/mail/tags starts empty for the owner account (no categories before loopback delivery)',
      tagsBefore.status === 200 && tagsBefore.body?.items?.length === 0 && tagsBefore.body?.total === 0,
      JSON.stringify(tagsBefore.body),
    );

    // The real notification, re-delivered through the local SMTP listener exactly
    // as Resend/MX would loop it back: headers must survive the round trip.
    const sentContact = db
      .prepare(
        `SELECT m.message_id, m.raw, m.subject FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE m.account_id = ? AND mb.role = 'sent'
            AND m.subject LIKE 'New form submission: Contact staticlabs.ro — %'
          ORDER BY m.uid DESC LIMIT 1`,
      )
      .get(owner.id);
    requireCondition(sentContact, 'contact notification Sent copy missing');
    await deliverRaw(sentContact.raw, OWNER_EMAIL);
    const contactInbox = await waitForInboxMessage(owner.id, sentContact.message_id, 'contact notification');
    check(
      'loopback delivery keeps X-DinoMail-Form-Tag / X-DinoMail-Form / X-DinoMail-Form-Group in the stored Inbox raw MIME',
      rawHeader(contactInbox.raw, 'x-dinomail-form-tag') === 'form-contact' &&
        rawHeader(contactInbox.raw, 'x-dinomail-form') === 'contact' &&
        rawHeader(contactInbox.raw, 'x-dinomail-form-group') === 'forms',
      JSON.stringify({
        tag: rawHeader(contactInbox.raw, 'x-dinomail-form-tag'),
        form: rawHeader(contactInbox.raw, 'x-dinomail-form'),
        group: rawHeader(contactInbox.raw, 'x-dinomail-form-group'),
      }),
    );
    check(
      'ingest tags the contact notification copy with forms + form-contact in message_tags',
      JSON.stringify(tagsOf(contactInbox.id)) === JSON.stringify(['form-contact', 'forms']),
      JSON.stringify(tagsOf(contactInbox.id)),
    );

    // Alias recipient: support@mail.staticlabs.ro resolves to the owner account.
    const sentSupport = db
      .prepare(
        `SELECT m.message_id, m.raw, m.subject FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE m.account_id = ? AND mb.role = 'sent'
            AND m.subject LIKE 'New form submission: Support — %'
          ORDER BY m.uid DESC LIMIT 1`,
      )
      .get(owner.id);
    requireCondition(sentSupport, 'support notification Sent copy missing');
    await deliverRaw(sentSupport.raw, 'support@mail.staticlabs.ro');
    const supportInbox = await waitForInboxMessage(owner.id, sentSupport.message_id, 'support notification');
    check(
      'alias-recipient notification (support@ -> owner) is tagged forms + form-support',
      JSON.stringify(tagsOf(supportInbox.id)) === JSON.stringify(['form-support', 'forms']),
      JSON.stringify(tagsOf(supportInbox.id)),
    );

    // Plain mail without form headers: nothing changes.
    const plainMid = `<plain-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: 'friend@example.com',
        to: OWNER_EMAIL,
        subject: 'Plain loopback message',
        messageId: plainMid,
      }),
      OWNER_EMAIL,
    );
    const plainInbox = await waitForInboxMessage(owner.id, plainMid, 'plain message');
    check(
      'plain message without form headers is not tagged',
      tagsOf(plainInbox.id).length === 0,
      JSON.stringify(tagsOf(plainInbox.id)),
    );

    // ---- forged / tampered headers: the guard rejects each of them ----------
    const forgedFromMid = `<forged-from-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: 'attacker@evil.example',
        to: OWNER_EMAIL,
        subject: 'Forged form headers (wrong sender)',
        messageId: forgedFromMid,
        headers: {
          'X-DinoMail-Form-Tag': 'form-contact',
          'X-DinoMail-Form': 'contact',
          'X-DinoMail-Form-Group': 'forms',
        },
      }),
      OWNER_EMAIL,
    );
    const forgedFrom = await waitForInboxMessage(owner.id, forgedFromMid, 'forged sender message');
    check(
      'forged form headers from a non-owner sender are ignored (no tags)',
      tagsOf(forgedFrom.id).length === 0,
      JSON.stringify(tagsOf(forgedFrom.id)),
    );

    // Valid form token + owner From, but the tag header does not match the form
    // configuration (rate -> form-rate): the tag is ignored.
    const tamperedMid = `<tampered-tag-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: `Staticlabs <${OWNER_EMAIL}>`,
        to: OWNER_EMAIL,
        subject: 'Tampered tag header',
        messageId: tamperedMid,
        headers: {'X-DinoMail-Form-Tag': 'hacked', 'X-DinoMail-Form': 'rate'},
      }),
      OWNER_EMAIL,
    );
    const tampered = await waitForInboxMessage(owner.id, tamperedMid, 'tampered tag message');
    check(
      'tampered X-DinoMail-Form-Tag (hacked ≠ configured form-rate) is ignored (no tags)',
      tagsOf(tampered.id).length === 0,
      JSON.stringify(tagsOf(tampered.id)),
    );

    // Tag header without a form token: no form identity -> ignored.
    const noTokenMid = `<no-token-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: `Staticlabs <${OWNER_EMAIL}>`,
        to: OWNER_EMAIL,
        subject: 'Tag without token',
        messageId: noTokenMid,
        headers: {'X-DinoMail-Form-Tag': 'form-contact'},
      }),
      OWNER_EMAIL,
    );
    const noToken = await waitForInboxMessage(owner.id, noTokenMid, 'no-token message');
    check(
      'X-DinoMail-Form-Tag without X-DinoMail-Form token is ignored (no tags)',
      tagsOf(noToken.id).length === 0,
      JSON.stringify(tagsOf(noToken.id)),
    );

    // Unknown form token with a matching-looking tag: ignored.
    const unknownTokenMid = `<unknown-token-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: `Staticlabs <${OWNER_EMAIL}>`,
        to: OWNER_EMAIL,
        subject: 'Unknown form token',
        messageId: unknownTokenMid,
        headers: {'X-DinoMail-Form-Tag': 'form-contact', 'X-DinoMail-Form': 'no-such-form'},
      }),
      OWNER_EMAIL,
    );
    const unknownFormTokenMsg = await waitForInboxMessage(owner.id, unknownTokenMid, 'unknown-token message');
    check(
      'unknown X-DinoMail-Form token is ignored (no tags)',
      tagsOf(unknownFormTokenMsg.id).length === 0,
      JSON.stringify(tagsOf(unknownFormTokenMsg.id)),
    );

    // External-recipient form (capture -> external@example.com): even when the
    // notification lands in a local inbox, the recipient does not resolve to the
    // delivered account, so the guard rejects it.
    const sentCapture = db
      .prepare(
        `SELECT m.message_id, m.raw, m.subject FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE m.account_id = ? AND mb.role = 'sent'
            AND m.subject LIKE 'New form submission: Lead capture (no store) — %'
          ORDER BY m.uid DESC LIMIT 1`,
      )
      .get(owner.id);
    requireCondition(sentCapture, 'capture notification Sent copy missing');
    check(
      'external-recipient notification still carries X-DinoMail-Form-Tag=leads / X-DinoMail-Form=capture headers',
      rawHeader(sentCapture.raw, 'x-dinomail-form-tag') === 'leads' &&
        rawHeader(sentCapture.raw, 'x-dinomail-form') === 'capture',
      JSON.stringify({
        tag: rawHeader(sentCapture.raw, 'x-dinomail-form-tag'),
        form: rawHeader(sentCapture.raw, 'x-dinomail-form'),
      }),
    );
    await deliverRaw(sentCapture.raw, OWNER_EMAIL);
    const captureInbox = await waitForInboxMessage(owner.id, sentCapture.message_id, 'capture notification');
    check(
      'notification for an external-recipient form is NOT tagged when delivered to a local inbox (recipient does not resolve to it)',
      tagsOf(captureInbox.id).length === 0,
      JSON.stringify(tagsOf(captureInbox.id)),
    );

    // Tagging disabled form ("random" form was PATCHed to inbox_tag: '').
    const disabledMid = `<disabled-form-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: `Staticlabs <${OWNER_EMAIL}>`,
        to: OWNER_EMAIL,
        subject: 'Notification for a form with tagging disabled',
        messageId: disabledMid,
        headers: {'X-DinoMail-Form': randomForm.public_token, 'X-DinoMail-Form-Group': 'forms'},
      }),
      OWNER_EMAIL,
    );
    const disabled = await waitForInboxMessage(owner.id, disabledMid, 'disabled-form message');
    check(
      'form with inbox_tag disabled sends no X-DinoMail-Form-Tag and ingest adds no tag',
      tagsOf(disabled.id).length === 0,
      JSON.stringify(tagsOf(disabled.id)),
    );
    const disabledOldTagMid = `<disabled-old-tag-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: `Staticlabs <${OWNER_EMAIL}>`,
        to: OWNER_EMAIL,
        subject: 'Notification for a disabled form with a stale tag header',
        messageId: disabledOldTagMid,
        headers: {'X-DinoMail-Form-Tag': 'form-draft', 'X-DinoMail-Form': randomForm.public_token},
      }),
      OWNER_EMAIL,
    );
    const disabledOldTag = await waitForInboxMessage(owner.id, disabledOldTagMid, 'disabled-form stale-tag message');
    check(
      'disabled form ignores even a stale tag header that matches its old category (no tags)',
      tagsOf(disabledOldTag.id).length === 0,
      JSON.stringify(tagsOf(disabledOldTag.id)),
    );

    // Case-insensitive + folded header names/values read from raw MIME.
    const foldedMid = `<folded-${RUN}@loopback.test>`;
    const foldedRaw = [
      `From: ${OWNER_EMAIL}`,
      `To: ${OWNER_EMAIL}`,
      'Subject: Folded form headers',
      `Message-ID: ${foldedMid}`,
      'x-dinomail-form-tag: form-',
      ' contact',
      'x-dinomail-form: contact',
      'x-dinomail-form-group: forms',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Folded header body',
      '',
    ].join('\r\n');
    await deliverRaw(foldedRaw, OWNER_EMAIL);
    const foldedInbox = await waitForInboxMessage(owner.id, foldedMid, 'folded-headers message');
    check(
      'lowercase + folded X-DinoMail-Form-Tag ("form-" / " contact") is unfolded and tagged forms + form-contact',
      JSON.stringify(tagsOf(foldedInbox.id)) === JSON.stringify(['form-contact', 'forms']),
      JSON.stringify(tagsOf(foldedInbox.id)),
    );

    // ---- Mail → Categories reads (the sidebar + filter the UI consumes) ------
    const tagsNow = await api('/api/mail/tags', {cookie: ownerCookie});
    const tagMap = new Map((tagsNow.body?.items ?? []).map(item => [item.tag, item]));
    check(
      'GET /api/mail/tags lists forms (3), form-contact (2), form-support (1) with counts/unread (Mail → Categories)',
      tagsNow.status === 200 &&
        tagMap.get('forms')?.count === 3 &&
        tagMap.get('forms')?.unread === 3 &&
        tagMap.get('form-contact')?.count === 2 &&
        tagMap.get('form-contact')?.unread === 2 &&
        tagMap.get('form-support')?.count === 1 &&
        tagMap.get('form-support')?.unread === 1 &&
        tagsNow.body?.total === 3,
      JSON.stringify(tagsNow.body),
    );
    const contactList = await api('/api/mail/list?folder=inbox&tag=form-contact', {cookie: ownerCookie});
    check(
      'GET /api/mail/list?folder=inbox&tag=form-contact returns only the two contact notifications (with tags[])',
      contactList.status === 200 &&
        contactList.body?.items?.length === 2 &&
        contactList.body.items.every(item => item.tags.includes('form-contact') && item.tags.includes('forms')) &&
        contactList.body.items.some(item => item.id === contactInbox.id) &&
        contactList.body.items.some(item => item.id === foldedInbox.id),
      JSON.stringify(contactList.body?.items?.map(item => ({id: item.id, tags: item.tags}))),
    );
    const formsList = await api('/api/mail/list?folder=inbox&tag=forms', {cookie: ownerCookie});
    check(
      'GET /api/mail/list?folder=inbox&tag=forms returns all 3 form notifications (no plain/forged/capture mail)',
      formsList.status === 200 &&
        formsList.body?.items?.length === 3 &&
        formsList.body.items.every(item => item.tags.includes('forms')) &&
        formsList.body.items.some(item => item.id === supportInbox.id) &&
        !formsList.body.items.some(item => item.id === plainInbox.id),
      JSON.stringify(formsList.body?.items?.map(item => ({id: item.id, tags: item.tags}))),
    );
    const supportList = await api('/api/mail/list?folder=inbox&tag=form-support', {cookie: ownerCookie});
    check(
      'GET /api/mail/list?folder=inbox&tag=form-support returns only the support notification',
      supportList.status === 200 &&
        supportList.body?.items?.length === 1 &&
        supportList.body.items[0]?.id === supportInbox.id &&
        supportList.body.items[0]?.tags.includes('form-support'),
      JSON.stringify(supportList.body?.items?.map(item => ({id: item.id, tags: item.tags}))),
    );
    check(
      'non-notification mail (form reply Sent copy) carries no X-DinoMail-* headers',
      rawHeader(samples.replyRaw ?? '', 'x-dinomail-form') === null &&
        rawHeader(samples.replyRaw ?? '', 'x-dinomail-form-tag') === null &&
        rawHeader(samples.replyRaw ?? '', 'x-dinomail-form-group') === null,
      JSON.stringify({
        form: rawHeader(samples.replyRaw ?? '', 'x-dinomail-form'),
        tag: rawHeader(samples.replyRaw ?? '', 'x-dinomail-form-tag'),
      }),
    );

    // =======================================================================
    // 22. Tag existing notifications (POST /api/admin/forms/:id/tag-existing)
    // =======================================================================
    console.log('\n[22] tag existing notifications');
    // Old-style notifications: From = form owner, matching subject, no
    // X-DinoMail-* headers (what landed in the inbox before this feature).
    const oldIds = [];
    for (const [index, visitor] of ['old-one@example.com', 'old-two@example.com'].entries()) {
      const mid = `<old-notification-${index}-${RUN}@loopback.test>`;
      await deliverRaw(
        rawMail({
          from: `${ENV_FROM_NAME} <${OWNER_EMAIL}>`,
          to: OWNER_EMAIL,
          subject: `New form submission: Contact staticlabs.ro — ${visitor}`,
          messageId: mid,
          body: 'Old notification body',
        }),
        OWNER_EMAIL,
      );
      const row = await waitForInboxMessage(owner.id, mid, `old notification ${index}`);
      oldIds.push(row.id);
    }
    check(
      'old-style notifications start untagged',
      oldIds.every(id => tagsOf(id).length === 0),
      JSON.stringify(oldIds.map(id => tagsOf(id))),
    );
    // Decoy: same subject, different sender -> must not be tagged.
    const wrongSenderMid = `<old-wrong-sender-${RUN}@loopback.test>`;
    await deliverRaw(
      rawMail({
        from: 'notifications@elsewhere.example',
        to: OWNER_EMAIL,
        subject: 'New form submission: Contact staticlabs.ro — decoy@example.com',
        messageId: wrongSenderMid,
        body: 'Same subject, different sender',
      }),
      OWNER_EMAIL,
    );
    const wrongSender = await waitForInboxMessage(owner.id, wrongSenderMid, 'wrong-sender decoy');

    const tagExisting = await api(`/api/admin/forms/${contactForm.id}/tag-existing`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    check(
      'POST /api/admin/forms/:id/tag-existing tags the 2 old notifications (matched 4 incl. the 2 already-tagged loopback copies)',
      tagExisting.status === 200 &&
        tagExisting.body?.ok === true &&
        tagExisting.body?.tagged === 2 &&
        tagExisting.body?.matched === 4 &&
        JSON.stringify(tagExisting.body?.tags) === JSON.stringify(['forms', 'form-contact']) &&
        tagExisting.body?.inbox_tag === 'form-contact' &&
        tagExisting.body?.account === OWNER_EMAIL &&
        tagExisting.body?.reason === null,
      JSON.stringify(tagExisting.body),
    );
    check(
      'old notifications now carry forms + form-contact; same-subject decoy with a different sender stays untagged',
      oldIds.every(id => JSON.stringify(tagsOf(id)) === JSON.stringify(['form-contact', 'forms'])) &&
        tagsOf(wrongSender.id).length === 0,
      JSON.stringify({
        old: oldIds.map(id => tagsOf(id)),
        wrongSender: tagsOf(wrongSender.id),
      }),
    );
    const tagExistingAgain = await api(`/api/admin/forms/${contactForm.id}/tag-existing`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    check(
      'tag-existing is idempotent: second call tagged 0, matched 4, no duplicate rows',
      tagExistingAgain.status === 200 &&
        tagExistingAgain.body?.tagged === 0 &&
        tagExistingAgain.body?.matched === 4 &&
        oldIds.every(id => tagsOf(id).length === 2),
      JSON.stringify(tagExistingAgain.body),
    );
    const taggedSent = db
      .prepare(
        `SELECT COUNT(*) AS c FROM message_tags mt
           JOIN messages m ON m.id = mt.message_id
           JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE m.account_id = ? AND mb.role = 'sent' AND mt.tag IN ('forms', 'form-contact')`,
      )
      .get(owner.id);
    check(
      'tag-existing never tags Sent copies (only received notifications)',
      taggedSent?.c === 0,
      JSON.stringify(taggedSent),
    );
    const tagsAfterExisting = await api('/api/mail/tags', {cookie: ownerCookie});
    const tagMapAfter = new Map((tagsAfterExisting.body?.items ?? []).map(item => [item.tag, item]));
    check(
      'categories after tag-existing: forms 5, form-contact 4, form-support 1; total 5',
      tagsAfterExisting.status === 200 &&
        tagMapAfter.get('forms')?.count === 5 &&
        tagMapAfter.get('form-contact')?.count === 4 &&
        tagMapAfter.get('form-support')?.count === 1 &&
        tagsAfterExisting.body?.total === 5,
      JSON.stringify(tagsAfterExisting.body),
    );
    const contactListAfter = await api('/api/mail/list?folder=inbox&tag=form-contact', {cookie: ownerCookie});
    check(
      'GET /api/mail/list?folder=inbox&tag=form-contact now returns the 4 contact notifications (old + new)',
      contactListAfter.status === 200 &&
        contactListAfter.body?.items?.length === 4 &&
        oldIds.every(id => contactListAfter.body.items.some(item => item.id === id)),
      JSON.stringify(contactListAfter.body?.items?.map(item => item.id)),
    );

    // Alias recipient: support@ resolves to the owner account; its loopback copy
    // is already tagged, so tagging is a no-op that still reports the match.
    const supportTagExisting = await api(`/api/admin/forms/${supportForm.id}/tag-existing`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    check(
      'tag-existing resolves an alias recipient to its owning account (support -> owner): matched 1, tagged 0',
      supportTagExisting.status === 200 &&
        supportTagExisting.body?.matched === 1 &&
        supportTagExisting.body?.tagged === 0 &&
        supportTagExisting.body?.account === OWNER_EMAIL &&
        JSON.stringify(supportTagExisting.body?.tags) === JSON.stringify(['forms', 'form-support']),
      JSON.stringify(supportTagExisting.body),
    );

    // External recipient: nothing local to tag.
    const captureTagExisting = await api(`/api/admin/forms/${captureForm.id}/tag-existing`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    check(
      'tag-existing for an external-recipient form is a no-op: tagged 0, matched 0, reason external_recipient, account null',
      captureTagExisting.status === 200 &&
        captureTagExisting.body?.ok === true &&
        captureTagExisting.body?.tagged === 0 &&
        captureTagExisting.body?.matched === 0 &&
        captureTagExisting.body?.reason === 'external_recipient' &&
        captureTagExisting.body?.account === null &&
        JSON.stringify(captureTagExisting.body?.tags) === '[]',
      JSON.stringify(captureTagExisting.body),
    );
    // Disabled tagging (random form was PATCHed to inbox_tag: '').
    const disabledTagExisting = await api(`/api/admin/forms/${randomForm.id}/tag-existing`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    check(
      'tag-existing for a form with tagging disabled is a no-op: reason inbox_tag_disabled, inbox_tag "", tags []',
      disabledTagExisting.status === 200 &&
        disabledTagExisting.body?.tagged === 0 &&
        disabledTagExisting.body?.matched === 0 &&
        disabledTagExisting.body?.reason === 'inbox_tag_disabled' &&
        disabledTagExisting.body?.inbox_tag === '' &&
        JSON.stringify(disabledTagExisting.body?.tags) === '[]',
      JSON.stringify(disabledTagExisting.body),
    );
    const anonTagExisting = await api(`/api/admin/forms/${contactForm.id}/tag-existing`, {method: 'POST'});
    check('tag-existing without a session -> 401', anonTagExisting.status === 401, `${anonTagExisting.status} ${JSON.stringify(anonTagExisting.body)}`);
    const salesTagExisting = await api(`/api/admin/forms/${contactForm.id}/tag-existing`, {
      method: 'POST',
      cookie: salesCookie,
    });
    check('tag-existing for a foreign form -> 404', salesTagExisting.status === 404, `${salesTagExisting.status} ${JSON.stringify(salesTagExisting.body)}`);
    const unknownTagExisting = await api('/api/admin/forms/00000000-0000-0000-0000-000000000000/tag-existing', {
      method: 'POST',
      cookie: ownerCookie,
    });
    check('tag-existing for an unknown form -> 404', unknownTagExisting.status === 404, `${unknownTagExisting.status} ${JSON.stringify(unknownTagExisting.body)}`);

    // =======================================================================
    // Summary
    // =======================================================================
    console.log('\n--- samples ---');
    console.log(`notification subject: ${samples.notificationSubject}`);
    console.log(`notification Reply-To: ${rawHeader(samples.notificationRaw ?? '', 'reply-to')}`);
    console.log(`notification raw headers:\n${(samples.notificationRaw ?? '').split(/\r?\n\r?\n/)[0]}`);
    console.log(`notification text:\n${samples.notificationText}`);
    console.log(`notification html tail:\n${(samples.notificationHtml ?? '').slice(-420)}`);
    console.log(`reply subject: ${samples.replyRaw ? rawHeader(samples.replyRaw, 'subject') : '(n/a)'}`);
    console.log(`reply Reply-To: ${samples.replyRaw ? String(rawHeader(samples.replyRaw, 'reply-to')) : '(n/a)'}`);
    console.log(`reply text tail:\n${(samples.replyText ?? '').slice(-420)}`);
    console.log(`SMTP wire Reply-To: ${samples.smtpWireReplyTo}`);
    console.log(`Resend payloads: ${JSON.stringify(samples.resendPayloads)}`);
    console.log(`form categories: ${JSON.stringify(tagsAfterExisting.body)}`);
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
    console.log(`\nPASS: all forms checks succeeded (${RUN})`);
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
