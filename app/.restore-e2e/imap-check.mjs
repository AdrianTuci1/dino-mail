/** Reads every message of INBOX over real IMAP and prints subjects + BODY[] hashes. */
import {createHash} from 'node:crypto';
import {ImapFlow} from 'imapflow';

const port = Number(process.env.IMAP_PORT ?? 2143);
const client = new ImapFlow({
  host: '127.0.0.1',
  port,
  secure: false,
  auth: {user: process.env.IMAP_USER ?? 'you@localhost', pass: process.env.IMAP_PASS ?? 'secret'},
  logger: false,
});
await client.connect();
const output = {mailboxes: [], messages: []};
const lock = await client.getMailboxLock('INBOX');
try {
  output.mailboxes = await client.list();
  for await (const message of client.fetch('1:*', {uid: true, envelope: true, source: true, bodyStructure: true})) {
    output.messages.push({
      uid: message.uid,
      subject: message.envelope?.subject ?? null,
      rawSha: createHash('sha256').update(message.source ?? Buffer.alloc(0)).digest('hex'),
      bodyStructure: Boolean(message.bodyStructure),
    });
  }
} finally {
  lock.release();
}
await client.logout();
console.log(JSON.stringify(output, null, 2));
