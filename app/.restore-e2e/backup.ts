/** Writes the NDJSON backup of the current MAIL_DB_PATH database (plain + gzip). */
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {backupLines} from '../src/server/storage/backup.ts';

const out = process.argv[2];
if (!out) throw new Error('usage: backup.ts <out.ndjson>');

const chunks: Buffer[] = [];
for await (const line of backupLines()) chunks.push(Buffer.from(line, 'utf8'));
const plain = Buffer.concat(chunks);
writeFileSync(out, plain);
const gz = `${out}.gz`;
writeFileSync(gz, gzipSync(plain));

const lines = plain.toString('utf8').split('\n').filter(Boolean);
const manifest = JSON.parse(lines[0]!);
const end = JSON.parse(lines[lines.length - 1]!);
const gzBytes = readFileSync(gz);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
console.log(
  JSON.stringify(
    {
      plain: out,
      plainBytes: plain.length,
      plainSha: digest(plain),
      gzip: gz,
      gzipBytes: gzBytes.length,
      gzipSha: digest(gzBytes),
      lines: lines.length,
      manifest,
      end,
    },
    null,
    2,
  ),
);
