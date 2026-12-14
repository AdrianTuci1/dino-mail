/** Disposable e2e helpers for the restore work (temporary, deleted afterwards). */
import {createHash} from 'node:crypto';
import {db} from '../src/server/mail/db.ts';
import {listBlobMetadata} from '../src/server/storage/catalog.ts';

export function counts(): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as unknown as Array<{name: string}>;
  const out: Record<string, number> = {};
  for (const {name} of tables) {
    out[name] = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as unknown as {n: number}).n,
    );
  }
  return out;
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Deterministic pseudo-random bytes (base64-safe patterns are not needed). */
export function bytesOfSize(size: number, seed = 7): Buffer {
  const buffer = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let index = 0; index < size; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    buffer[index] = state & 0xff;
  }
  return buffer;
}

/** Wraps base64 at 76 columns like a real MIME encoder. */
function base64Lines(bytes: Buffer): string {
  const encoded = bytes.toString('base64');
  const lines: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += 76) lines.push(encoded.slice(offset, offset + 76));
  return lines.join('\r\n');
}

export interface FixtureAttachment {
  filename: string;
  mimeType: string;
  data: Buffer;
}

export function mimeMessage(input: {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId: string;
  attachments?: FixtureAttachment[];
}): Buffer {
  const boundary = `b-${input.messageId.replace(/[^a-z0-9]/gi, '')}`;
  const parts: string[] = [
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Subject: ${input.subject}`,
    `Message-ID: ${input.messageId}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
  ];
  if (!input.attachments || input.attachments.length === 0) {
    parts.push('Content-Type: text/plain; charset=utf-8', '', input.body, '');
    return Buffer.from(parts.join('\r\n'));
  }
  parts.push(`Content-Type: multipart/mixed; boundary="${boundary}"`, '', `--${boundary}`);
  parts.push('Content-Type: text/plain; charset=utf-8', '', input.body);
  for (const attachment of input.attachments) {
    parts.push(`--${boundary}`);
    parts.push(`Content-Type: ${attachment.mimeType}; name="${attachment.filename}"`);
    parts.push('Content-Transfer-Encoding: base64');
    parts.push(`Content-Disposition: attachment; filename="${attachment.filename}"`);
    parts.push('', base64Lines(attachment.data));
  }
  parts.push(`--${boundary}--`, '');
  return Buffer.from(parts.join('\r\n'));
}

/** Stable snapshot of attachment catalog rows. */
export function blobs(): Array<{sha256: string; size: number; mimeType: string; filename: string}> {
  return listBlobMetadata().map(meta => ({
    sha256: meta.sha256,
    size: meta.size,
    mimeType: meta.mimeType,
    filename: meta.filename,
  }));
}

export function tableColumns(table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as unknown as Array<{name: string}>).map(
    row => row.name,
  );
}
