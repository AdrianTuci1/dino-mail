#!/usr/bin/env node
/**
 * End-to-end smoke test for DinoMail's self-contained IMAP server.
 *
 * It talks to a running dev server over real sockets (imapflow client + an SMTP
 * seed through nodemailer) and checks the pieces Apple Mail needs:
 *   - LIST / SELECT and message discovery
 *   - FETCH ENVELOPE and BODYSTRUCTURE (multipart/alternative)
 *   - FETCH RFC822.HEADER
 *   - APPEND to Drafts (created on demand) with APPENDUID
 *   - MOVE to Archive (created on demand) with COPYUID
 *   - UID STORE \Deleted + UID EXPUNGE
 *   - real IDLE: unsolicited EXISTS when a new message is delivered via SMTP
 *
 * Start a disposable server first (do not reuse the dev instance's DB):
 *
 *   cd app
 *   PORT=3100 IMAP_PORT=1144 SMTP_IN_PORT=2626 MAIL_DB_PATH=./data/test-imap.db \
 *     AUTH_DISABLED=1 node --import tsx src/server/node.ts
 *
 * Then, from another terminal:
 *
 *   cd app
 *   node scripts/imap-smoke.mjs
 *
 * Env overrides: IMAP_HOST, IMAP_PORT (1144), SMTP_IN_PORT (2626),
 * IMAP_USER, IMAP_PASS.
 *
 * `AUTH_DISABLED=1` lets `LOGIN you@localhost secret` work without creating an
 * account password. If the disposable server has a certificate configured
 * (`IMAP_TLS_MODE=starttls|both`) the login must happen after STARTTLS — this
 * smoke talks plain TCP, so keep TLS off for it (see
 * `scripts/mail-security-smoke.mjs` for the TLS/login-throttle checks).
 */

import {ImapFlow} from 'imapflow';
import nodemailer from 'nodemailer';

const HOST = process.env.IMAP_HOST ?? '127.0.0.1';
const IMAP_PORT = Number(process.env.IMAP_PORT ?? 1144);
const SMTP_PORT = Number(process.env.SMTP_IN_PORT ?? 2626);
const USER = process.env.IMAP_USER ?? 'you@localhost';
const PASS = process.env.IMAP_PASS ?? 'secret';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(message) {
  console.log(message);
}

function fail(message) {
  throw new Error(message);
}

async function waitFor(fn, {timeout = 20000, interval = 250, label = 'condition'} = {}) {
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
  const reason = lastError ? ` (last error: ${lastError.message})` : '';
  fail(`Timed out waiting for ${label}${reason}`);
}

const smtp = nodemailer.createTransport({
  host: HOST,
  port: SMTP_PORT,
  secure: false,
  ignoreTLS: true,
});

async function seedMessage(subject) {
  await smtp.sendMail({
    from: 'Smoke Test <smoke@example.com>',
    to: USER,
    subject,
    text: `${subject}\n\nPlain-text body line one.\nLine two.`,
    html: `<p>${subject}</p><p>HTML body</p>`,
    messageId: `<${RUN}-${Math.random().toString(36).slice(2, 8)}@smoke.example>`,
  });
}

async function findUid(client, subject) {
  const matches = await client.search({subject}, {uid: true});
  return Array.isArray(matches) && matches.length > 0 ? matches[0] : null;
}

async function main() {
  log(`DinoMail IMAP smoke test against ${HOST}:${IMAP_PORT} (run ${RUN})`);

  const client = new ImapFlow({
    host: HOST,
    port: IMAP_PORT,
    secure: false,
    auth: {user: USER, pass: PASS},
    logger: false,
  });
  client.on('error', error => log(`[imap client error] ${error.message}`));

  await client.connect();
  log('connected');

  // --- 1. LIST ---------------------------------------------------------------
  let mailboxes = await client.list();
  log(`mailboxes: ${mailboxes.map(mailbox => mailbox.path).join(', ')}`);
  if (!mailboxes.some(mailbox => mailbox.path === 'INBOX')) fail('INBOX is not listed');

  // --- 2. seed a message, SELECT INBOX, FETCH --------------------------------
  const envelopeSubject = `Smoke envelope ${RUN}`;
  await seedMessage(envelopeSubject);
  await client.mailboxOpen('INBOX');
  const inboxUid = await waitFor(() => findUid(client, envelopeSubject), {
    label: 'seeded message to appear in INBOX',
  });
  log(`seeded message uid: ${inboxUid}`);

  const fetched = await client.fetchOne(
    inboxUid,
    {uid: true, envelope: true, bodyStructure: true, headers: ['FROM', 'SUBJECT'], size: true},
    {uid: true},
  );
  if (!fetched) fail('FETCH of the seeded message returned nothing');
  const envelope = fetched.envelope;
  if (!envelope) fail('ENVELOPE is missing from the FETCH response');
  if (!envelope.subject?.includes(envelopeSubject)) fail(`unexpected ENVELOPE subject: ${envelope.subject}`);
  if (!envelope.from?.[0]?.address) fail('ENVELOPE from address is missing');
  log(`envelope subject: ${JSON.stringify(envelope.subject)}`);
  log(`envelope from: ${JSON.stringify(envelope.from)}`);

  const structure = fetched.bodyStructure;
  if (!structure) fail('BODYSTRUCTURE is missing from the FETCH response');
  // imapflow's bodyStructure.type can already be the full `type/subtype` string.
  const fullType = part => (part.subtype ? `${part.type}/${part.subtype}` : part.type);
  const childTypes = (structure.childNodes ?? []).map(fullType);
  log(`bodyStructure type: ${fullType(structure)} (children: ${childTypes.join(', ') || 'none'})`);
  if (!fullType(structure).startsWith('multipart/')) fail(`expected a multipart, got ${fullType(structure)}`);
  if (!childTypes.includes('text/plain')) fail('BODYSTRUCTURE has no text/plain child');
  if (!childTypes.includes('text/html')) fail('BODYSTRUCTURE has no text/html child');

  const headers = fetched.headers?.toString('utf8') ?? '';
  log(`RFC822.HEADER bytes: ${fetched.headers?.length ?? 0} (has Subject: ${/^subject:/im.test(headers)})`);
  if (!/^subject:/im.test(headers)) fail('BODY[HEADER] does not contain the Subject field');
  log(`RFC822.SIZE: ${fetched.size}`);

  // --- 3. APPEND a draft (Drafts mailbox is created on demand) ---------------
  const draftSubject = `Smoke draft ${RUN}`;
  const draftRaw = Buffer.from(
    [
      `From: ${USER}`,
      'To: friend@example.com',
      `Subject: ${draftSubject}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Draft body written over APPEND.',
      '',
    ].join('\r\n'),
  );
  const appendResult = await client.append('Drafts', draftRaw, ['\\Draft'], new Date());
  if (!appendResult || !appendResult.uid) fail('APPEND did not return an APPENDUID');
  log(`appended draft uid: ${appendResult.uid} (mailbox: ${appendResult.destination})`);

  mailboxes = await client.list();
  log(`mailboxes after APPEND: ${mailboxes.map(mailbox => mailbox.path).join(', ')}`);
  if (!mailboxes.some(mailbox => mailbox.path === 'Drafts')) fail('Drafts mailbox was not created/listed');
  await client.mailboxOpen('Drafts');
  const draftUid = await waitFor(() => findUid(client, draftSubject), {label: 'appended draft'});
  if (draftUid !== appendResult.uid) fail(`draft uid mismatch: APPENDUID ${appendResult.uid} vs search ${draftUid}`);

  // --- 4. MOVE to Archive (created on demand) --------------------------------
  await client.mailboxOpen('INBOX');
  const moveResult = await client.messageMove({uid: inboxUid}, 'Archive', {uid: true});
  if (!moveResult || !moveResult.uidMap || moveResult.uidMap.size === 0) fail('MOVE did not return a COPYUID map');
  const archiveUid = moveResult.uidMap.get(inboxUid);
  log(`moved message uid ${inboxUid} INBOX -> Archive as uid ${archiveUid}`);

  mailboxes = await client.list();
  log(`mailboxes after MOVE: ${mailboxes.map(mailbox => mailbox.path).join(', ')}`);
  if (!mailboxes.some(mailbox => mailbox.path === 'Archive')) fail('Archive mailbox was not created/listed');
  await client.mailboxOpen('Archive');
  const movedUid = await waitFor(() => findUid(client, envelopeSubject), {label: 'moved message in Archive'});
  log(`moved message confirmed in Archive (uid ${movedUid})`);

  // --- 5. UID STORE \Deleted + UID EXPUNGE ----------------------------------
  const expungeSubject = `Smoke expunge ${RUN}`;
  await seedMessage(expungeSubject);
  await client.mailboxOpen('INBOX');
  const expungeUid = await waitFor(() => findUid(client, expungeSubject), {label: 'message to expunge'});
  const existsBefore = client.mailbox.exists;
  await client.messageDelete({uid: expungeUid}, {uid: true});
  await waitFor(() => client.mailbox.exists === existsBefore - 1, {label: 'EXPUNGE to shrink the mailbox'});
  log(`expunged message uid ${expungeUid} (EXISTS ${existsBefore} -> ${client.mailbox.exists})`);

  // --- 6. real IDLE ----------------------------------------------------------
  await client.mailboxOpen('INBOX');
  const existsBeforeIdle = client.mailbox.exists;
  let resolveExists;
  const existsReceived = new Promise(resolve => {
    resolveExists = resolve;
  });
  const onExists = data => {
    log(`idle EXISTS: ${data.prevCount} -> ${data.count} (${data.path})`);
    resolveExists(data);
  };
  client.once('exists', onExists);
  const idlePromise = client.idle().catch(error => log(`idle ended: ${error.message}`));
  await sleep(500); // make sure IDLE is established before delivering mail
  const idleSubject = `Smoke idle ${RUN}`;
  await seedMessage(idleSubject);
  const idleEvent = await Promise.race([
    existsReceived,
    sleep(15000).then(() => fail('no unsolicited EXISTS arrived while idling')),
  ]);
  client.off('exists', onExists);
  if (idleEvent.count <= existsBeforeIdle) fail('EXISTS did not report the new message');
  await waitFor(() => findUid(client, idleSubject), {label: 'idle-delivered message'});

  // End IDLE, then close the session.
  await client.logout();
  await idlePromise;

  log('');
  log('PASS: LIST, ENVELOPE, BODYSTRUCTURE, BODY[HEADER], APPEND+APPENDUID, MOVE+COPYUID, UID EXPUNGE, IDLE EXISTS');
}

main().catch(error => {
  console.error('');
  console.error(`FAIL: ${error.message}`);
  // The IMAP client may still hold the socket open; do not leave the process hanging.
  process.exit(1);
});
