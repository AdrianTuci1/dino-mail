/** Seeds a disposable source database through the real ingest path. */
import {db, defaultAccount, ensureMailbox, inboxMailboxId} from '../src/server/mail/db.ts';
import {ingestRaw} from '../src/server/mail/ingest.ts';
import {bytesOfSize, counts, blobs, mimeMessage, sha256} from './lib.ts';

const accountId = defaultAccount.id;
const inbox = inboxMailboxId(accountId);
const sent = ensureMailbox(accountId, 'Sent', 'sent');

const big = bytesOfSize(1536 * 1024, 11); // 1.5 MiB -> two 1 MiB chunks in the store
const small = Buffer.from('a small text attachment\n', 'utf8');

const id1 = await ingestRaw(
  mimeMessage({
    from: 'Alice <alice@example.com>',
    to: 'you@localhost',
    subject: 'Quarterly report',
    body: 'Attached is the quarterly report.',
    messageId: '<report-1@example.com>',
    attachments: [
      {filename: 'big.bin', mimeType: 'application/octet-stream', data: big},
      {filename: 'notes.txt', mimeType: 'text/plain', data: small},
    ],
  }),
  'you@localhost',
  {accountId, mailboxId: inbox, tags: ['news', 'money']},
);

const id2 = await ingestRaw(
  mimeMessage({
    from: 'Bob <bob@example.com>',
    to: 'you@localhost',
    subject: 'Duplicate payload',
    body: 'Same bytes again (dedupe test).',
    messageId: '<dedupe-2@example.com>',
    attachments: [{filename: 'big.bin', mimeType: 'application/octet-stream', data: big}],
  }),
  'you@localhost',
  {accountId, mailboxId: inbox, tags: ['news']},
);

const id3 = await ingestRaw(
  mimeMessage({
    from: 'you@localhost',
    to: 'bob@example.com',
    subject: 'Sent hello',
    body: 'Hello from the outbox.',
    messageId: '<sent-3@example.com>',
  }),
  'bob@example.com',
  {accountId, mailboxId: sent},
);

const rows = [id1, id2, id3].map(id =>
  db.prepare('SELECT id, subject, length(raw) AS n FROM messages WHERE id = ?').get(id),
);

console.log(
  JSON.stringify(
    {
      accountId,
      mailboxes: {inbox, sent},
      messageIds: {report: id1, dedupe: id2, sent: id3},
      rows,
      counts: counts(),
      blobs: blobs(),
      bigBytes: big.toString('hex').slice(0, 16),
      bigSha: sha256(big),
      smallSha: sha256(small),
    },
    null,
    2,
  ),
);
