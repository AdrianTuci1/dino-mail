/** Disposable IMAP listener for the restored-database readability check. */
import {startImapServer} from '../src/server/mail/imap.ts';

const port = Number(process.env.IMAP_PORT ?? 2143);
startImapServer(port, '127.0.0.1');
console.log(`imap ready 127.0.0.1:${port}`);
