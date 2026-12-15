#!/usr/bin/env node
/**
 * End-to-end smoke test for calendar attendees + iTIP invitation email.
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real sessions, no
 * AUTH_DISABLED) with SEND_PROVIDER=local, so every invitation is observable as
 * a real Sent copy stored in the mailbox. It pre-creates an OLD-schema `events`
 * table before boot to exercise the additive `attendees`/`sequence` migrations.
 *
 * Covered:
 *   create      event with attendees -> 201, DTO attendees/sequence, Sent copy
 *               with invite.ics (text/calendar): METHOD:REQUEST, ORGANIZER, one
 *               ATTENDEE per invitee, UID, SEQUENCE 0, DTSTART/DTEND, SUMMARY,
 *               LOCATION, DESCRIPTION; raw MIME parses with postal-mime; the
 *               attachment is also readable through the app's attachment API
 *   no-op PATCH -> no email, SEQUENCE unchanged
 *   update      title+time -> REQUEST with SEQUENCE 1 (and matching DTSTART)
 *   attendees   remove one, add one -> REQUEST (SEQUENCE 2) to the current list
 *               + CANCEL (cancel.ics, SEQUENCE 2, STATUS:CANCELLED) to the
 *               removed attendee only
 *   delete      -> CANCEL to every attendee, SEQUENCE last+1
 *   clear       PATCH attendees: [] -> CANCEL to the dropped attendee(s), no REQUEST
 *   all-day     DATE-valued DTSTART/DTEND
 *   recurring   RRULE in the invite; feed stays METHOD:PUBLISH without iTIP fields
 *   plain event no attendees -> no email, no `invites`, response shape unchanged
 *   validation  bad email / >25 invitees -> 400 invalid_attendees, nothing stored
 *   failure     SMTP provider pointed at a dead port -> event still 201 with
 *               invites {sent:0, failed:1} (best-effort), then restored to local
 *   booking     still works and sends no invitation
 *   legacy row  old row (NULL attendees, sequence 0) reads/patch works
 *   auth        401 without a session
 *
 * Run from the app directory:
 *
 *   node scripts/calendar-invites-smoke.mjs
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import PostalMime from 'postal-mime';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `calendar-invites-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'adrian@tuci.dev';
const OWNER_NAME = 'Adrian';
const DAY_MS = 24 * 60 * 60 * 1000;

const failures = [];
const samples = {};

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
    'calendar-invites-smoke',
  );
  return `${SESSION_COOKIE}=${token}.${signature}`;
}

/** UTC `YYYYMMDDTHHMMSSZ` — the same value the calendar ICS builder emits. */
function icsUtc(ms) {
  const date = new Date(ms);
  const pad = value => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

function dateKeyUtc(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

const compactDate = key => key.replace(/-/g, '');

/** RFC 5545 unfolding: a line break followed by space/tab is a continuation. */
function unfold(ics) {
  return ics.replace(/\r?\n[ \t]/g, '');
}

function icsLines(ics) {
  return unfold(ics).replace(/\r\n/g, '\n').split('\n');
}

/** First content line of one property (`NAME` or `NAME;params:...`), or null. */
function icsLine(ics, name) {
  return (
    icsLines(ics).find(
      line => line === name || line.startsWith(`${name}:`) || line.startsWith(`${name};`),
    ) ?? null
  );
}

function icsAttendees(ics) {
  return icsLines(ics)
    .filter(line => line.startsWith('ATTENDEE'))
    .map(line => /:mailto:(.+)$/.exec(line)?.[1] ?? line);
}

function sameList(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sorted(values) {
  return [...values].sort();
}

function attachmentBytes(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (content instanceof ArrayBuffer) return Buffer.from(new Uint8Array(content));
  return Buffer.from(content ?? '');
}

/**
 * Decodes one attachment's base64 part straight out of the stored raw MIME, so
 * the test can assert the bytes on the wire (CRLF + 75-octet folding). postal-mime
 * deliberately normalizes text/calendar parts to UTF-8 with LF endings, so its
 * `attachment.content` cannot prove the wire format.
 */
function rawAttachmentText(raw, filename) {
  const marker = `name="${filename}"`;
  const markerIndex = raw.indexOf(marker);
  if (markerIndex < 0) return null;
  const bodyStart = raw.indexOf('\r\n\r\n', markerIndex);
  if (bodyStart < 0) return null;
  const rest = raw.slice(bodyStart + 4);
  const boundaryIndex = rest.search(/\r\n--/);
  const base64 = (boundaryIndex >= 0 ? rest.slice(0, boundaryIndex) : rest).replace(/\r\n/g, '');
  return Buffer.from(base64, 'base64').toString('utf8');
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});

  // Simulate a production DB created before invitations existed: only the old
  // `events` table (no attendees/sequence). The server's additive migrations
  // must add both columns without losing anything.
  const pre = new DatabaseSync(DB_PATH);
  pre.exec(`
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 0,
      timezone TEXT NOT NULL DEFAULT 'Europe/Bucharest',
      location TEXT,
      created_at INTEGER NOT NULL,
      rrule TEXT,
      exdates TEXT,
      rdates TEXT
    );
  `);
  pre.close();

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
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
    // Sender identity env fallbacks (branding feature): keep this smoke hermetic.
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
    APP_URL: `http://127.0.0.1:${httpPort}`,
    SEND_PROVIDER: 'local',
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
    const owner = db.prepare('SELECT id, email, name FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, `seeded account ${OWNER_EMAIL} missing`);
    const ownerCookie = issueSession(db, owner.id);
    const base = `http://127.0.0.1:${httpPort}`;
    const api = async (pathname, {method = 'GET', body, cookie} = {}) => {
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
      return {status: response.status, body: parsed, headers: response.headers, text};
    };

    // ---- schema migration on the old events table -------------------------
    const eventCols = new Set(
      db.prepare('PRAGMA table_info(events)').all().map(row => row.name),
    );
    check('migration added events.attendees', eventCols.has('attendees'), [...eventCols].join(','));
    check('migration added events.sequence', eventCols.has('sequence'), [...eventCols].join(','));
    const sendStatus = await api('/api/send/status', {cookie: ownerCookie});
    check(
      'disposable server sends via the local provider',
      sendStatus.status === 200 && sendStatus.body.provider === 'local',
      JSON.stringify(sendStatus.body),
    );

    // ---- Sent-mail helpers -------------------------------------------------
    // The Sent mailbox is created lazily by sendMail on the first send, so look
    // it up per call instead of caching a possibly-missing id at boot.
    const sentRows = () => {
      const mailbox = db
        .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'sent'")
        .get(owner.id);
      if (!mailbox) return [];
      return db
        .prepare(
          `SELECT id, uid, raw, subject, to_json, from_email FROM messages
            WHERE mailbox_id = ? ORDER BY uid`,
        )
        .all(mailbox.id);
    };
    const seenSentIds = new Set();
    const sawInApi = [];

    async function parseSent(row) {
      const parsed = await PostalMime.parse(row.raw, {attachmentEncoding: 'arraybuffer'});
      const attachments = (parsed.attachments ?? []).map(attachment => {
        const bytes = attachmentBytes(attachment.content);
        return {
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          // postal-mime normalizes text/calendar to LF; the wire copy is extracted
          // separately from `messages.raw` for CRLF/folding assertions.
          text: bytes.toString('utf8'),
          wireText: rawAttachmentText(row.raw, attachment.filename ?? ''),
          bytes,
        };
      });
      return {
        id: row.id,
        subject: parsed.subject ?? row.subject,
        from: (parsed.from?.address ?? row.from_email ?? '').toLowerCase(),
        to: (parsed.to ?? []).map(entry => (entry.address ?? '').toLowerCase()).filter(Boolean),
        text: parsed.text ?? '',
        attachments,
      };
    }

    /** New Sent copies (oldest first), parsed from raw MIME; also checks the API list. */
    async function newSent() {
      const rows = sentRows().filter(row => !seenSentIds.has(row.id));
      for (const row of rows) seenSentIds.add(row.id);
      const list = await api('/api/mail/list?folder=sent', {cookie: ownerCookie});
      const apiIds = new Set((list.body?.items ?? []).map(item => item.id));
      for (const row of rows) sawInApi.push(apiIds.has(row.id));
      const parsed = [];
      for (const row of rows) parsed.push(await parseSent(row));
      return parsed;
    }

    /** Reads one Sent copy through the app's API (metadata + parsed body/attachments). */
    async function sentViaApi(messageId) {
      const detail = await api(`/api/mail/message/${messageId}`, {cookie: ownerCookie});
      const list = await api(`/api/mail/message/${messageId}/attachments`, {cookie: ownerCookie});
      const first = list.body?.attachments?.[0];
      let downloaded = null;
      if (first) {
        const file = await api(`/api/mail/message/${messageId}/attachments/0`, {cookie: ownerCookie});
        downloaded = file.body?.contentBase64
          ? Buffer.from(file.body.contentBase64, 'base64').toString('utf8')
          : null;
      }
      return {detail: detail.body, attachments: list.body?.attachments ?? [], downloaded};
    }

    const eventWindow = encodeURIComponent(
      new Date(Date.now() - 30 * DAY_MS).toISOString(),
    ) + '&to=' + encodeURIComponent(new Date(Date.now() + 120 * DAY_MS).toISOString());
    const listEvents = () => api(`/api/calendar/events?from=${eventWindow}`, {cookie: ownerCookie});

    // Times: a future timed event, an all-day date, and a weekly series.
    const startMs = Date.parse(`${dateKeyUtc(Date.now() + 10 * DAY_MS)}T09:00:00.000Z`);
    const endMs = startMs + 30 * 60 * 1000;
    const nextWeekMs = Date.parse(`${dateKeyUtc(Date.now() + 12 * DAY_MS)}T09:00:00.000Z`);
    const allDayKey = dateKeyUtc(Date.now() + 20 * DAY_MS);
    const allDayNextKey = dateKeyUtc(Date.now() + 21 * DAY_MS);

    // ---- auth is still enforced -------------------------------------------
    const anon = await api(`/api/calendar/events?from=${eventWindow}`);
    check(
      'unauthenticated GET /api/calendar/events -> 401',
      anon.status === 401 && anon.body?.error === 'unauthenticated',
      JSON.stringify(anon.body),
    );
    const emptyList = await listEvents();
    check(
      'authenticated list starts empty',
      emptyList.status === 200 && Array.isArray(emptyList.body?.items) && emptyList.body.items.length === 0,
      JSON.stringify(emptyList.body),
    );

    // ---- validation: invalid / too many attendees --------------------------
    const badEmail = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Bad invitee',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        attendees: ['not-an-email'],
      },
    });
    check(
      'invalid attendee email -> 400 invalid_attendees',
      badEmail.status === 400 && badEmail.body?.error === 'invalid_attendees',
      JSON.stringify(badEmail.body),
    );
    const badEmailMixed = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Bad invitee 2',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        attendees: ['ok@example.com', 'broken@'],
      },
    });
    check(
      'one malformed address in a list -> 400 invalid_attendees',
      badEmailMixed.status === 400 && badEmailMixed.body?.error === 'invalid_attendees',
      JSON.stringify(badEmailMixed.body),
    );
    const tooMany = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Too many',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        attendees: Array.from({length: 26}, (_, index) => `guest${index}@example.com`),
      },
    });
    check(
      'more than 25 attendees -> 400 invalid_attendees',
      tooMany.status === 400 && tooMany.body?.error === 'invalid_attendees',
      JSON.stringify(tooMany.body),
    );
    check('invalid creates sent no email', (await newSent()).length === 0);
    check(
      'invalid creates stored no event',
      (await listEvents()).body.items.length === 0,
      JSON.stringify((await listEvents()).body.items),
    );

    // ---- create with attendees -> one REQUEST email -------------------------
    console.log('\ncreate event with attendees');
    const created = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Intro call',
        description: 'Discuss the Q1 plan',
        location: 'Zoom',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        timezone: 'Europe/Bucharest',
        // Duplicate + mixed case + surrounding spaces: stored lower-case, deduped.
        attendees: ['Adrian@Tuci.dev ', 'ana@acme.studio', 'adrian@tuci.dev'],
      },
    });
    check(
      'POST event with attendees -> 201',
      created.status === 201 && typeof created.body?.id === 'string',
      JSON.stringify(created.body),
    );
    const eventId = created.body.id;
    const eventUid = `${eventId}@morrow`;
    check(
      'DTO attendees are lower-case and deduped',
      sameList(created.body.attendees, ['adrian@tuci.dev', 'ana@acme.studio']),
      JSON.stringify(created.body.attendees),
    );
    check('DTO sequence starts at 0', created.body.sequence === 0, String(created.body.sequence));
    check(
      'create response reports invites {sent:1, failed:0}',
      created.body.invites?.sent === 1 && created.body.invites?.failed === 0,
      JSON.stringify(created.body.invites),
    );
    samples.createResponse = {
      id: created.body.id,
      uid: created.body.uid,
      title: created.body.title,
      attendees: created.body.attendees,
      sequence: created.body.sequence,
      invites: created.body.invites,
    };

    const createdList = await listEvents();
    const createdItem = createdList.body.items.find(item => item.id === eventId);
    check(
      'list occurrence carries attendees + sequence',
      createdItem?.attendees?.length === 2 && createdItem?.sequence === 0,
      JSON.stringify(createdItem),
    );

    const createSends = await newSent();
    check('create sent exactly one email', createSends.length === 1, `got ${createSends.length}`);
    const createMail = createSends[0];
    samples.createEmail = createMail
      ? {from: createMail.from, to: createMail.to, subject: createMail.subject, attachments: createMail.attachments.map(a => ({filename: a.filename, mimeType: a.mimeType}))}
      : null;
    check(
      'invitation subject is "Invitation: Intro call"',
      createMail?.subject === 'Invitation: Intro call',
      createMail?.subject,
    );
    check(
      'invitation From is the acting account',
      createMail?.from === OWNER_EMAIL,
      createMail?.from,
    );
    check(
      'invitation To lists every invitee',
      sameList(sorted(createMail?.to ?? []), ['adrian@tuci.dev', 'ana@acme.studio']),
      JSON.stringify(createMail?.to),
    );
    const createIcsAtt = createMail?.attachments?.[0];
    check(
      'invitation carries one invite.ics text/calendar attachment',
      createMail?.attachments?.length === 1 &&
        createIcsAtt?.filename === 'invite.ics' &&
        createIcsAtt?.mimeType === 'text/calendar',
      JSON.stringify(createMail?.attachments?.map(a => ({filename: a.filename, mimeType: a.mimeType}))),
    );
    const createIcs = createIcsAtt?.wireText ?? '';
    samples.createIcs = createIcs;
    // Wire checks the raw ICS itself: CRLF endings, folded at <= 75 octets.
    check('ICS uses CRLF line endings', createIcs.includes('\r\n') && !/(^|[^\r])\n/.test(createIcs));
    check(
      'ICS physical lines are folded at <= 75 octets',
      createIcs.split('\r\n').every(line => Buffer.byteLength(line, 'utf8') <= 75),
      createIcs.split('\r\n').map(l => Buffer.byteLength(l, 'utf8')).filter(n => n > 75).join(','),
    );
    check('ICS is METHOD:REQUEST', icsLine(createIcs, 'METHOD') === 'METHOD:REQUEST');
    check('ICS has VEVENT + VCALENDAR', !!icsLine(createIcs, 'BEGIN') && icsLines(createIcs).includes('END:VCALENDAR'));
    check(
      `ICS UID is the event uid (${eventUid})`,
      icsLine(createIcs, 'UID') === `UID:${eventUid}`,
      icsLine(createIcs, 'UID'),
    );
    check('ICS SEQUENCE:0', icsLine(createIcs, 'SEQUENCE') === 'SEQUENCE:0', icsLine(createIcs, 'SEQUENCE'));
    check(
      'ICS DTSTART/DTEND are the UTC instants',
      icsLine(createIcs, 'DTSTART') === `DTSTART:${icsUtc(startMs)}` &&
        icsLine(createIcs, 'DTEND') === `DTEND:${icsUtc(endMs)}`,
      `${icsLine(createIcs, 'DTSTART')} / ${icsLine(createIcs, 'DTEND')}`,
    );
    check(
      'ICS has SUMMARY/DESCRIPTION/LOCATION',
      icsLine(createIcs, 'SUMMARY') === 'SUMMARY:Intro call' &&
        icsLine(createIcs, 'DESCRIPTION') === 'DESCRIPTION:Discuss the Q1 plan' &&
        icsLine(createIcs, 'LOCATION') === 'LOCATION:Zoom',
      `${icsLine(createIcs, 'SUMMARY')} | ${icsLine(createIcs, 'DESCRIPTION')} | ${icsLine(createIcs, 'LOCATION')}`,
    );
    check(
      'ICS ORGANIZER is the acting account with CN',
      icsLine(createIcs, 'ORGANIZER') === `ORGANIZER;CN=${OWNER_NAME}:mailto:${OWNER_EMAIL}`,
      icsLine(createIcs, 'ORGANIZER'),
    );
    check(
      'ICS lists one ATTENDEE per invitee (ROLE/PARTSTAT/RSVP)',
      sameList(sorted(icsAttendees(createIcs)), ['adrian@tuci.dev', 'ana@acme.studio']) &&
        icsLines(createIcs).includes(
          'ATTENDEE;CN=adrian@tuci.dev;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:adrian@tuci.dev',
        ) &&
        icsLines(createIcs).includes(
          'ATTENDEE;CN=ana@acme.studio;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ana@acme.studio',
        ),
      JSON.stringify(icsLines(createIcs).filter(line => line.startsWith('ATTENDEE'))),
    );
    check('ICS STATUS:CONFIRMED', icsLine(createIcs, 'STATUS') === 'STATUS:CONFIRMED');
    check(
      'invitation body has date/time/timezone + organizer',
      typeof createMail?.text === 'string' &&
        createMail.text.includes('When:') &&
        createMail.text.includes('Europe/Bucharest') &&
        createMail.text.includes(`Organizer: ${OWNER_NAME} <${OWNER_EMAIL}>`),
      createMail?.text?.slice(0, 200),
    );

    // The Sent copy is readable through the app: detail body + attachment API.
    const createViaApi = await sentViaApi(createMail.id);
    check(
      'Sent copy visible through /api/mail/message/:id with body text',
      createViaApi.detail?.subject === 'Invitation: Intro call' &&
        typeof createViaApi.detail?.body === 'string' &&
        createViaApi.detail.body.includes('Intro call'),
      JSON.stringify(createViaApi.detail?.subject),
    );
    check(
      'attachment API lists invite.ics (text/calendar)',
      createViaApi.attachments.length === 1 &&
        createViaApi.attachments[0].filename === 'invite.ics' &&
        createViaApi.attachments[0].mimeType === 'text/calendar',
      JSON.stringify(createViaApi.attachments),
    );
    check(
      'attachment download returns the same ICS bytes',
      createViaApi.downloaded?.replace(/\r\n/g, '\n') === createIcsAtt?.text?.replace(/\r\n/g, '\n'),
      `downloaded=${createViaApi.downloaded?.length} ics=${createIcsAtt?.text?.length}`,
    );
    check(
      'postal-mime decoded text matches the wire ICS (LF-normalized)',
      unfold(createIcs).replace(/\r\n/g, '\n') ===
        unfold((createIcsAtt?.text ?? '').replace(/\r\n/g, '\n')),
      `wire=${createIcs.length} parsed=${createIcsAtt?.text?.length}`,
    );

    // ---- no-op PATCH sends nothing -----------------------------------------
    console.log('\nno-op update');
    const noop = await api(`/api/calendar/events/${eventId}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {title: 'Intro call'},
    });
    check(
      'no-op PATCH keeps sequence 0 and sends no email',
      noop.status === 200 && noop.body.sequence === 0 && noop.body.invites === undefined,
      JSON.stringify(noop.body),
    );
    check('no-op PATCH added no Sent copy', (await newSent()).length === 0);

    // ---- update title + time -> REQUEST with SEQUENCE 1 --------------------
    console.log('\nupdate title/time');
    const movedStart = startMs + 60 * 60 * 1000;
    const movedEnd = endMs + 60 * 60 * 1000;
    const updated = await api(`/api/calendar/events/${eventId}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        title: 'Intro call (moved)',
        startsAt: new Date(movedStart).toISOString(),
        endsAt: new Date(movedEnd).toISOString(),
      },
    });
    check(
      'PATCH title+time -> 200, sequence 1, invites {sent:1, failed:0}',
      updated.status === 200 &&
        updated.body.sequence === 1 &&
        updated.body.invites?.sent === 1 &&
        updated.body.invites?.failed === 0,
      JSON.stringify({sequence: updated.body.sequence, invites: updated.body.invites}),
    );
    const updateSends = await newSent();
    check('update sent exactly one email', updateSends.length === 1, `got ${updateSends.length}`);
    const updateMail = updateSends[0];
    const updateIcs = updateMail?.attachments?.[0]?.wireText ?? '';
    check(
      'update email is "Invitation: Intro call (moved)" with invite.ics',
      updateMail?.subject === 'Invitation: Intro call (moved)' &&
        updateMail?.attachments?.[0]?.filename === 'invite.ics' &&
        updateMail?.attachments?.[0]?.mimeType === 'text/calendar',
      `${updateMail?.subject} / ${updateMail?.attachments?.[0]?.filename}`,
    );
    check(
      'update ICS is REQUEST with SEQUENCE 1 and the new DTSTART/SUMMARY',
      icsLine(updateIcs, 'METHOD') === 'METHOD:REQUEST' &&
        icsLine(updateIcs, 'SEQUENCE') === 'SEQUENCE:1' &&
        icsLine(updateIcs, 'DTSTART') === `DTSTART:${icsUtc(movedStart)}` &&
        icsLine(updateIcs, 'SUMMARY') === 'SUMMARY:Intro call (moved)' &&
        icsLine(updateIcs, 'UID') === `UID:${eventUid}`,
      `${icsLine(updateIcs, 'SEQUENCE')} ${icsLine(updateIcs, 'DTSTART')} ${icsLine(updateIcs, 'SUMMARY')}`,
    );
    check(
      'update email still goes to every invitee',
      sameList(sorted(updateMail?.to ?? []), ['adrian@tuci.dev', 'ana@acme.studio']),
      JSON.stringify(updateMail?.to),
    );
    samples.updateEmail = {subject: updateMail?.subject, to: updateMail?.to};
    samples.updateIcsLines = icsLines(updateIcs).filter(line =>
      /^(METHOD|UID|SEQUENCE|DTSTART|DTEND|SUMMARY|ORGANIZER|ATTENDEE|STATUS)/.test(line),
    );

    // ---- attendee edit: REQUEST to current + CANCEL to the removed one ------
    console.log('\nupdate attendees (remove ana, add bogdan)');
    const attendeeEdit = await api(`/api/calendar/events/${eventId}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {attendees: ['adrian@tuci.dev', 'bogdan@example.com']},
    });
    check(
      'PATCH attendees -> 200, sequence 2, DTO list replaced, invites {sent:2, failed:0}',
      attendeeEdit.status === 200 &&
        attendeeEdit.body.sequence === 2 &&
        sameList(attendeeEdit.body.attendees, ['adrian@tuci.dev', 'bogdan@example.com']) &&
        attendeeEdit.body.invites?.sent === 2 &&
        attendeeEdit.body.invites?.failed === 0,
      JSON.stringify({attendees: attendeeEdit.body.attendees, sequence: attendeeEdit.body.sequence, invites: attendeeEdit.body.invites}),
    );
    const attendeeSends = await newSent();
    check('attendee edit sent two emails (REQUEST + CANCEL)', attendeeSends.length === 2, `got ${attendeeSends.length}`);
    const requestMail = attendeeSends.find(mail => mail.subject.startsWith('Invitation:'));
    const cancelMail = attendeeSends.find(mail => mail.subject.startsWith('Cancelled:'));
    const requestIcs = requestMail?.attachments?.[0]?.wireText ?? '';
    const cancelIcs = cancelMail?.attachments?.[0]?.wireText ?? '';
    check(
      'REQUEST goes to the new attendee list only',
      sameList(sorted(requestMail?.to ?? []), ['adrian@tuci.dev', 'bogdan@example.com']) &&
        sameList(sorted(icsAttendees(requestIcs)), ['adrian@tuci.dev', 'bogdan@example.com']),
      JSON.stringify({to: requestMail?.to, attendees: icsAttendees(requestIcs)}),
    );
    check(
      'REQUEST carries SEQUENCE 2 and is METHOD:REQUEST',
      icsLine(requestIcs, 'METHOD') === 'METHOD:REQUEST' &&
        icsLine(requestIcs, 'SEQUENCE') === 'SEQUENCE:2' &&
        icsLine(requestIcs, 'STATUS') === 'STATUS:CONFIRMED',
      `${icsLine(requestIcs, 'METHOD')} ${icsLine(requestIcs, 'SEQUENCE')}`,
    );
    check(
      'removed attendee gets CANCEL: To ana only, cancel.ics, METHOD:CANCEL, STATUS:CANCELLED, SEQUENCE 2',
      cancelMail?.subject === 'Cancelled: Intro call (moved)' &&
        sameList(cancelMail?.to ?? [], ['ana@acme.studio']) &&
        cancelMail?.attachments?.[0]?.filename === 'cancel.ics' &&
        cancelMail?.attachments?.[0]?.mimeType === 'text/calendar' &&
        icsLine(cancelIcs, 'METHOD') === 'METHOD:CANCEL' &&
        icsLine(cancelIcs, 'STATUS') === 'STATUS:CANCELLED' &&
        icsLine(cancelIcs, 'SEQUENCE') === 'SEQUENCE:2' &&
        icsLine(cancelIcs, 'UID') === `UID:${eventUid}` &&
        sameList(icsAttendees(cancelIcs), ['ana@acme.studio']),
      JSON.stringify({
        subject: cancelMail?.subject,
        to: cancelMail?.to,
        filename: cancelMail?.attachments?.[0]?.filename,
        method: icsLine(cancelIcs, 'METHOD'),
        status: icsLine(cancelIcs, 'STATUS'),
        sequence: icsLine(cancelIcs, 'SEQUENCE'),
        attendees: icsAttendees(cancelIcs),
      }),
    );
    check(
      'CANCEL for the removed attendee keeps the event UID/SUMMARY/DTSTART',
      icsLine(cancelIcs, 'SUMMARY') === 'SUMMARY:Intro call (moved)' &&
        icsLine(cancelIcs, 'DTSTART') === `DTSTART:${icsUtc(movedStart)}`,
      `${icsLine(cancelIcs, 'SUMMARY')} ${icsLine(cancelIcs, 'DTSTART')}`,
    );
    samples.cancelIcs = cancelIcs;
    samples.attendeeEditEmails = attendeeSends.map(mail => ({
      subject: mail.subject,
      to: mail.to,
      attachment: mail.attachments[0]?.filename,
    }));

    // ---- delete -> CANCEL to everyone, SEQUENCE last+1 ----------------------
    console.log('\ndelete event');
    const deleted = await api(`/api/calendar/events/${eventId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check(
      'DELETE event -> 200 {ok:true, invites:{sent:1, failed:0}}',
      deleted.status === 200 &&
        deleted.body.ok === true &&
        deleted.body.invites?.sent === 1 &&
        deleted.body.invites?.failed === 0,
      JSON.stringify(deleted.body),
    );
    samples.deleteResponse = deleted.body;
    const deleteSends = await newSent();
    const deleteMail = deleteSends[0];
    const deleteIcs = deleteMail?.attachments?.[0]?.wireText ?? '';
    check(
      'delete sent one "Cancelled: Intro call (moved)" to both current attendees',
      deleteSends.length === 1 &&
        deleteMail?.subject === 'Cancelled: Intro call (moved)' &&
        sameList(sorted(deleteMail?.to ?? []), ['adrian@tuci.dev', 'bogdan@example.com']),
      JSON.stringify({count: deleteSends.length, subject: deleteMail?.subject, to: deleteMail?.to}),
    );
    check(
      'delete CANCEL is METHOD:CANCEL, STATUS:CANCELLED, SEQUENCE 3 (last 2 + 1), cancel.ics',
      deleteMail?.attachments?.[0]?.filename === 'cancel.ics' &&
        icsLine(deleteIcs, 'METHOD') === 'METHOD:CANCEL' &&
        icsLine(deleteIcs, 'STATUS') === 'STATUS:CANCELLED' &&
        icsLine(deleteIcs, 'SEQUENCE') === 'SEQUENCE:3' &&
        icsLine(deleteIcs, 'UID') === `UID:${eventUid}` &&
        sameList(sorted(icsAttendees(deleteIcs)), ['adrian@tuci.dev', 'bogdan@example.com']),
      `${icsLine(deleteIcs, 'METHOD')} ${icsLine(deleteIcs, 'STATUS')} ${icsLine(deleteIcs, 'SEQUENCE')}`,
    );
    samples.deleteEmail = {subject: deleteMail?.subject, to: deleteMail?.to, attachment: deleteMail?.attachments?.[0]?.filename};
    check('deleted event is gone from the list', (await listEvents()).body.items.every(item => item.id !== eventId));
    check('deleting an unknown event -> 404', (await api('/api/calendar/events/nope', {method: 'DELETE', cookie: ownerCookie})).status === 404);

    // ---- clear attendees: CANCEL only, no REQUEST ---------------------------
    console.log('\nclear attendees on an event');
    const soloCreate = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Coffee',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        attendees: ['solo@example.com'],
      },
    });
    requireCondition(soloCreate.status === 201, `solo create: ${JSON.stringify(soloCreate.body)}`);
    const soloId = soloCreate.body.id;
    const soloCreateSends = await newSent();
    check('solo create sent one invite', soloCreateSends.length === 1 && soloCreateSends[0].to[0] === 'solo@example.com');
    const cleared = await api(`/api/calendar/events/${soloId}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {attendees: []},
    });
    check(
      'PATCH attendees:[] -> sequence 1, DTO attendees [], invites {sent:1, failed:0}',
      cleared.status === 200 &&
        cleared.body.sequence === 1 &&
        sameList(cleared.body.attendees, []) &&
        cleared.body.invites?.sent === 1 &&
        cleared.body.invites?.failed === 0,
      JSON.stringify(cleared.body),
    );
    const clearedSends = await newSent();
    const clearedMail = clearedSends[0];
    check(
      'clearing attendees sends only a CANCEL to the removed invitee (SEQUENCE 1)',
      clearedSends.length === 1 &&
        clearedMail?.subject === 'Cancelled: Coffee' &&
        sameList(clearedMail?.to ?? [], ['solo@example.com']) &&
        clearedMail?.attachments?.[0]?.filename === 'cancel.ics' &&
        icsLine(clearedMail?.attachments?.[0]?.wireText ?? '', 'METHOD') === 'METHOD:CANCEL' &&
        icsLine(clearedMail?.attachments?.[0]?.wireText ?? '', 'SEQUENCE') === 'SEQUENCE:1',
      JSON.stringify({count: clearedSends.length, subject: clearedMail?.subject, to: clearedMail?.to, sequence: icsLine(clearedMail?.attachments?.[0]?.wireText ?? '', 'SEQUENCE')}),
    );
    const clearedDelete = await api(`/api/calendar/events/${soloId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check(
      'deleting an event with no attendees -> plain {ok:true}, no invite email',
      clearedDelete.status === 200 &&
        clearedDelete.body.ok === true &&
        clearedDelete.body.invites === undefined &&
        (await newSent()).length === 0,
      JSON.stringify(clearedDelete.body),
    );

    // ---- all-day event -> DATE values --------------------------------------
    console.log('\nall-day event invite');
    const allDayCreate = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Team offsite',
        allDay: true,
        timezone: 'UTC',
        startsAt: `${allDayKey}T00:00:00.000Z`,
        endsAt: `${allDayNextKey}T00:00:00.000Z`,
        attendees: ['team@example.com'],
      },
    });
    requireCondition(allDayCreate.status === 201, `all-day create: ${JSON.stringify(allDayCreate.body)}`);
    const allDaySend = (await newSent())[0];
    const allDayIcs = allDaySend?.attachments?.[0]?.wireText ?? '';
    check(
      'all-day invite uses DTSTART/DTEND VALUE=DATE',
      icsLine(allDayIcs, 'DTSTART') === `DTSTART;VALUE=DATE:${compactDate(allDayKey)}` &&
        icsLine(allDayIcs, 'DTEND') === `DTEND;VALUE=DATE:${compactDate(allDayNextKey)}`,
      `${icsLine(allDayIcs, 'DTSTART')} / ${icsLine(allDayIcs, 'DTEND')}`,
    );
    check(
      'all-day invite body says all day',
      allDaySend?.text?.includes('all day') && allDaySend?.text?.includes('Team offsite'),
      allDaySend?.text?.slice(0, 160),
    );
    const allDayDeleted = await api(`/api/calendar/events/${allDayCreate.body.id}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    check('all-day delete sends CANCEL', allDayDeleted.body?.invites?.sent === 1 && (await newSent()).length === 1);

    // ---- recurring series: RRULE in invite, feed unchanged ------------------
    console.log('\nrecurring series invite + feed compatibility');
    const seriesCreate = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Weekly sync',
        startsAt: new Date(nextWeekMs).toISOString(),
        endsAt: new Date(nextWeekMs + 30 * 60 * 1000).toISOString(),
        timezone: 'Europe/Bucharest',
        rrule: 'FREQ=WEEKLY;COUNT=3',
        attendees: ['team@example.com', 'lead@example.com'],
      },
    });
    requireCondition(seriesCreate.status === 201, `series create: ${JSON.stringify(seriesCreate.body)}`);
    const seriesId = seriesCreate.body.id;
    const seriesSend = (await newSent())[0];
    const seriesIcs = seriesSend?.attachments?.[0]?.wireText ?? '';
    check(
      'recurring invite carries RRULE + series UID',
      icsLine(seriesIcs, 'RRULE') === 'RRULE:FREQ=WEEKLY;COUNT=3' &&
        icsLine(seriesIcs, 'UID') === `UID:${seriesId}@morrow` &&
        icsLine(seriesIcs, 'METHOD') === 'METHOD:REQUEST',
      `${icsLine(seriesIcs, 'RRULE')} ${icsLine(seriesIcs, 'UID')}`,
    );
    const seriesList = await listEvents();
    const seriesItems = seriesList.body.items.filter(item => item.id === seriesId);
    check(
      'recurring series still expands to 3 occurrences, each with attendees/sequence',
      seriesItems.length === 3 &&
        seriesItems.every(item => sameList(sorted(item.attendees ?? []), ['lead@example.com', 'team@example.com']) && item.sequence === 0),
      JSON.stringify(seriesItems.map(item => ({uid: item.uid, attendees: item.attendees}))),
    );
    const feed = await api(
      `/api/calendar/feed.ics?from=${encodeURIComponent(new Date(nextWeekMs - DAY_MS).toISOString())}&to=${encodeURIComponent(new Date(nextWeekMs + 30 * DAY_MS).toISOString())}`,
      {cookie: ownerCookie},
    );
    const feedIcs = feed.text;
    check(
      'ICS feed is still METHOD:PUBLISH with the RRULE master and no iTIP fields',
      feed.status === 200 &&
        feedIcs.includes('METHOD:PUBLISH') &&
        feedIcs.includes('RRULE:FREQ=WEEKLY;COUNT=3') &&
        feedIcs.includes(`UID:${seriesId}@morrow`) &&
        !feedIcs.includes('ORGANIZER') &&
        !feedIcs.includes('ATTENDEE') &&
        !feedIcs.includes('SEQUENCE:'),
      `status=${feed.status} len=${feedIcs.length}`,
    );
    const seriesDeleted = await api(`/api/calendar/events/${seriesId}`, {method: 'DELETE', cookie: ownerCookie});
    const seriesCancelSends = await newSent();
    check(
      'deleting a series sends CANCEL to both series invitees (SEQUENCE 1)',
      seriesDeleted.body?.invites?.sent === 1 &&
        seriesCancelSends.length === 1 &&
        seriesCancelSends[0].subject === 'Cancelled: Weekly sync' &&
        sameList(sorted(seriesCancelSends[0].to), ['lead@example.com', 'team@example.com']) &&
        icsLine(seriesCancelSends[0].attachments?.[0]?.wireText ?? '', 'SEQUENCE') === 'SEQUENCE:1',
      JSON.stringify({invites: seriesDeleted.body?.invites, subject: seriesCancelSends[0]?.subject, to: seriesCancelSends[0]?.to}),
    );

    // ---- plain event: no attendees -> behaviour + shape unchanged -----------
    console.log('\nplain event (no attendees)');
    const plainCreate = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Plain event',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
      },
    });
    check(
      'plain create -> 201 with attendees:[] sequence:0 and no invites field',
      plainCreate.status === 201 &&
        sameList(plainCreate.body.attendees, []) &&
        plainCreate.body.sequence === 0 &&
        !('invites' in plainCreate.body) &&
        (await newSent()).length === 0,
      JSON.stringify(plainCreate.body),
    );
    const plainRow = db.prepare('SELECT attendees, sequence FROM events WHERE id = ?').get(plainCreate.body.id);
    check('plain row stores NULL attendees, sequence 0', plainRow?.attendees === null && plainRow?.sequence === 0, JSON.stringify(plainRow));
    const plainPatch = await api(`/api/calendar/events/${plainCreate.body.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {title: 'Plain event (edited)'},
    });
    check(
      'plain PATCH -> 200, no invites field, sequence stays 0, no email',
      plainPatch.status === 200 &&
        plainPatch.body.title === 'Plain event (edited)' &&
        plainPatch.body.sequence === 0 &&
        plainPatch.body.invites === undefined &&
        (await newSent()).length === 0,
      JSON.stringify(plainPatch.body),
    );
    const plainDelete = await api(`/api/calendar/events/${plainCreate.body.id}`, {method: 'DELETE', cookie: ownerCookie});
    check(
      'plain DELETE -> {ok:true} with no invites field and no email',
      plainDelete.status === 200 &&
        plainDelete.body.ok === true &&
        !('invites' in plainDelete.body) &&
        (await newSent()).length === 0,
      JSON.stringify(plainDelete.body),
    );

    // ---- legacy row (NULL attendees, sequence 0) ---------------------------
    console.log('\nlegacy row');
    const legacyId = randomUUID();
    db.prepare(
      `INSERT INTO events (id, account_id, title, description, starts_at, ends_at, all_day, timezone, location, created_at, rrule, exdates, rdates, attendees, sequence)
       VALUES (?, ?, ?, NULL, ?, ?, 0, 'Europe/Bucharest', NULL, ?, NULL, NULL, NULL, NULL, 0)`,
    ).run(legacyId, owner.id, 'Legacy event', startMs, endMs, Date.now() - 10 * DAY_MS);
    const legacyList = await listEvents();
    const legacyItem = legacyList.body.items.find(item => item.id === legacyId);
    check(
      'legacy NULL-attendees row reads as attendees:[] sequence:0',
      legacyItem !== undefined && sameList(legacyItem.attendees, []) && legacyItem.sequence === 0,
      JSON.stringify(legacyItem),
    );
    const legacyPatch = await api(`/api/calendar/events/${legacyId}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {title: 'Legacy event (edited)'},
    });
    check(
      'legacy row still PATCHes like a plain event (no email)',
      legacyPatch.status === 200 &&
        legacyPatch.body.title === 'Legacy event (edited)' &&
        legacyPatch.body.invites === undefined &&
        (await newSent()).length === 0,
      JSON.stringify(legacyPatch.body),
    );
    await api(`/api/calendar/events/${legacyId}`, {method: 'DELETE', cookie: ownerCookie});

    // ---- best-effort failure: provider down, event write still succeeds -----
    console.log('\nbest-effort failure (SMTP provider pointed at a dead port)');
    const deadPort = await freePort();
    const switched = await api('/api/send/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {provider: 'smtp', smtp_url: `smtp://127.0.0.1:${deadPort}`},
    });
    requireCondition(switched.status === 200, `switch to dead smtp: ${JSON.stringify(switched.body)}`);
    const failedCreate = await api('/api/calendar/events', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        title: 'Call while provider down',
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        attendees: ['fail@example.com'],
      },
    });
    check(
      'failed send still returns 201 with the event stored and invites {sent:0, failed:1}',
      failedCreate.status === 201 &&
        typeof failedCreate.body.id === 'string' &&
        sameList(failedCreate.body.attendees, ['fail@example.com']) &&
        failedCreate.body.invites?.sent === 0 &&
        failedCreate.body.invites?.failed === 1,
      JSON.stringify({status: failedCreate.status, invites: failedCreate.body?.invites, id: failedCreate.body?.id}),
    );
    const failedList = await listEvents();
    check(
      'event write survived the failed invite (present in list)',
      failedList.body.items.some(item => item.id === failedCreate.body.id),
    );
    check('failed send stored no Sent copy', (await newSent()).length === 0);
    samples.failedInvite = {invites: failedCreate.body.invites, eventId: failedCreate.body.id};
    // Restore the local provider and confirm the pipeline recovers.
    const restored = await api('/api/send/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {provider: 'local', clear_smtp_url: true},
    });
    check(
      'provider restored to local',
      restored.status === 200 && restored.body?.provider === 'local',
      JSON.stringify(restored.body),
    );
    const retryDelete = await api(`/api/calendar/events/${failedCreate.body.id}`, {method: 'DELETE', cookie: ownerCookie});
    check(
      'delete after restore sends the CANCEL locally',
      retryDelete.body?.invites?.sent === 1 && (await newSent()).length === 1,
      JSON.stringify(retryDelete.body),
    );

    // ---- booking still works and does not invite ----------------------------
    console.log('\nbooking unchanged');
    const bookingDate = dateKeyUtc(Date.now() + 45 * DAY_MS);
    const slots = await api(`/api/book/adrian?date=${bookingDate}`, {cookie: ownerCookie});
    const freeSlot = (slots.body?.slots ?? []).find(slot => slot.available);
    check(
      'booking availability still returns free slots',
      slots.status === 200 && !!freeSlot,
      JSON.stringify(slots.body).slice(0, 200),
    );
    const beforeBookingSends = sentRows().length;
    const booking = await api('/api/book/adrian', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        name: 'Ana Pop',
        email: 'ana@acme.studio',
        startsAt: freeSlot.startsAt,
        timezone: slots.body.timezone,
      },
    });
    check(
      'booked slot -> 201 with event/confirmation/filename/ics and attendees []',
      booking.status === 201 &&
        booking.body?.ok === true &&
        booking.body?.event?.attendees !== undefined &&
        sameList(booking.body.event.attendees, []) &&
        booking.body.event.sequence === 0 &&
        typeof booking.body.confirmation === 'string' &&
        typeof booking.body.filename === 'string' &&
        typeof booking.body.ics === 'string',
      JSON.stringify(booking.body).slice(0, 300),
    );
    check(
      'booking ICS is still the METHOD:PUBLISH single-event calendar',
      booking.body?.ics?.includes('METHOD:PUBLISH') &&
        booking.body?.ics?.includes('BEGIN:VEVENT') &&
        !booking.body?.ics?.includes('METHOD:REQUEST') &&
        !booking.body?.ics?.includes('ORGANIZER') &&
        !booking.body?.ics?.includes('ATTENDEE'),
      booking.body?.ics?.slice(0, 120),
    );
    check(
      'booking sent no invitation email',
      sentRows().length === beforeBookingSends && (await newSent()).length === 0,
      `sent ${beforeBookingSends} -> ${sentRows().length}`,
    );
    const bookedAgain = await api('/api/book/adrian', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        name: 'Ana Pop',
        email: 'ana@acme.studio',
        startsAt: freeSlot.startsAt,
        timezone: slots.body.timezone,
      },
    });
    check(
      'booked slot is still taken (409 slot_taken)',
      bookedAgain.status === 409 && bookedAgain.body?.error === 'slot_taken',
      JSON.stringify(bookedAgain.body),
    );
    samples.booking = {
      status: booking.status,
      filename: booking.body.filename,
      confirmation: booking.body.confirmation,
      eventAttendees: booking.body.event.attendees,
    };

    // ---- every new Sent copy was visible through the mail API ---------------
    check(
      'every invitation Sent copy is visible through GET /api/mail/list?folder=sent',
      sawInApi.length > 0 && sawInApi.every(Boolean),
      `visible ${sawInApi.filter(Boolean).length}/${sawInApi.length}`,
    );

    // ---- observed payloads for the report ----------------------------------
    console.log('\nobserved payloads:');
    console.log('  create response ->', JSON.stringify(samples.createResponse));
    console.log('  create email ->', JSON.stringify(samples.createEmail));
    console.log('  create ICS (unfolded key lines):');
    for (const line of icsLines(samples.createIcs).filter(l => /^(METHOD|UID|SEQUENCE|DTSTART|DTEND|SUMMARY|DESCRIPTION|LOCATION|ORGANIZER|ATTENDEE|STATUS)/.test(l))) {
      console.log(`    ${line}`);
    }
    console.log('  update email ->', JSON.stringify(samples.updateEmail));
    console.log('  update ICS key lines ->', JSON.stringify(samples.updateIcsLines));
    console.log('  attendee-edit emails ->', JSON.stringify(samples.attendeeEditEmails));
    console.log('  cancel ICS (unfolded key lines):');
    for (const line of icsLines(samples.cancelIcs).filter(l => /^(METHOD|UID|SEQUENCE|DTSTART|SUMMARY|ORGANIZER|ATTENDEE|STATUS)/.test(l))) {
      console.log(`    ${line}`);
    }
    console.log('  delete response ->', JSON.stringify(samples.deleteResponse));
    console.log('  delete email ->', JSON.stringify(samples.deleteEmail));
    console.log('  failed invite ->', JSON.stringify(samples.failedInvite));
    console.log('  booking ->', JSON.stringify(samples.booking));

    // Sent inventory (subject / recipients / attachment).
    const inventory = [];
    for (const row of sentRows()) {
      const mail = await parseSent(row);
      inventory.push({
        subject: mail.subject,
        to: mail.to.join(','),
        attachment: mail.attachments[0]?.filename ?? null,
      });
    }
    console.log('  Sent inventory ->', JSON.stringify(inventory, null, 0));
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
    check('server process stopped', child.exitCode !== null || child.signalCode !== null, `exitCode=${child.exitCode} signal=${child.signalCode}`);
  }

  if (failures.length > 0) {
    console.error(`\nFAILED ${failures.length} check(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all calendar attendee / invitation checks succeeded (${RUN})`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
