/** Runs the server restore engine against the current MAIL_DB_PATH. */
import {createReadStream} from 'node:fs';
import {restoreNdjsonStream, restoreNdjsonText} from '../src/server/storage/restore.ts';

const [file, mode = 'merge', dry = '0'] = process.argv.slice(2);
if (!file) throw new Error('usage: restore.ts <file.ndjson[.gz]> [merge|replace] [1|0]');
const options = {mode: mode as 'merge' | 'replace', dryRun: dry === '1'};

let report;
try {
  if (file.endsWith('.gz')) {
    const {createGunzip} = await import('node:zlib');
    report = await restoreNdjsonStream(createReadStream(file).pipe(createGunzip()), options);
  } else {
    report = await restoreNdjsonStream(createReadStream(file), options);
  }
} catch (error) {
  console.log(JSON.stringify({threw: true, name: (error as Error).name, message: (error as Error).message}, null, 2));
  process.exitCode = 2;
  throw error;
}
console.log(JSON.stringify(report, null, 2));
