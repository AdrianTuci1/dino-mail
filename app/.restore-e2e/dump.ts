/** Stable fingerprint of one database: counts, blobs, message raws, reader view. */
import {readFileSync} from 'node:fs';
import {db} from '../src/server/mail/db.ts';
import {getMessage, listByFolder} from '../src/server/mail/api.ts';
import {listAttachments, readAttachment} from '../src/server/mail/attachments.ts';
import {getAttachmentStore} from '../src/server/storage/attachments.ts';
import {blobs, counts} from './lib.ts';
import {createHash} from 'node:crypto';

const account = db.prepare('SELECT id FROM accounts ORDER BY created_at LIMIT 1').get() as unknown as
  | {id: string}
  | undefined;
const accountId = account?.id ?? '';

const messageRows = db
  .prepare(
    `SELECT m.id, m.subject, m.uid, m.account_id, m.mailbox_id, m.raw, m.seen, m.flagged, mb.role AS folder
       FROM messages m LEFT JOIN mailboxes mb ON mb.id = m.mailbox_id
      ORDER BY m.id`,
  )
  .all() as unknown as Array<Record<string, any>>;

const store = getAttachmentStore();
const stored = [];
for (const blob of blobs()) {
  const bytes = await store.get(blob.sha256);
  stored.push({
    sha256: blob.sha256,
    size: blob.size,
    mimeType: blob.mimeType,
    filename: blob.filename,
    bytesLen: bytes ? bytes.byteLength : null,
    bytesSha: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
  });
}

const readable = [];
for (const row of messageRows) {
  const detail = getMessage(accountId, row.id);
  const attachments = await listAttachments(row.id, accountId);
  const attachmentBytes = [];
  for (const attachment of attachments ?? []) {
    const read = await readAttachment(row.id, attachment.index, accountId);
    attachmentBytes.push({
      index: attachment.index,
      filename: attachment.filename,
      size: attachment.size,
      ok: read.ok,
      sha256:
        read.ok && read.attachment
          ? createHash('sha256').update(Buffer.from(read.attachment.bytes)).digest('hex')
          : null,
    });
  }
  readable.push({
    id: row.id,
    subject: row.subject,
    folder: row.folder,
    uid: row.uid,
    seen: row.seen,
    flagged: row.flagged,
    rawSha: createHash('sha256').update(String(row.raw ?? '')).digest('hex'),
    apiSubject: detail?.subject ?? null,
    apiBody: detail?.bodyText ?? null,
    attachments: attachmentBytes,
  });
}

const dataHash = createHash('sha256');
const tableNames = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all() as unknown as Array<{name: string}>;
for (const {name} of tableNames) {
  dataHash.update(`\n${name}\n`);
  const rows = db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
  dataHash.update(JSON.stringify(rows));
}

const tags = db.prepare('SELECT message_id, tag FROM message_tags ORDER BY message_id, tag').all();
const folders = accountId ? listByFolder(accountId, 'inbox').map(item => item.id) : [];

console.log(
  JSON.stringify(
    {
      file: process.env.MAIL_DB_PATH,
      counts: counts(),
      accountId,
      stored,
      readable,
      tags,
      inboxList: folders,
      dataHash: dataHash.digest('hex'),
      schemaHash: createHash('sha256')
        .update(
          JSON.stringify(
            db
              .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
              .all(),
          ),
        )
        .digest('hex'),
      fileBytes: process.env.MAIL_DB_PATH ? readFileSync(process.env.MAIL_DB_PATH).length : null,
    },
    null,
    2,
  ),
);
