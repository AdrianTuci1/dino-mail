/**
 * `GET /api/admin/backup` — stream the whole installation as NDJSON, gzipped
 * when the client accepts it.
 *
 * Owner only (`backup.manage`): a full-install export includes every account,
 * session and credential, so it is effectively root and `admin` cannot call it.
 * The response is a download: `Content-Disposition` names the
 * file `morrow-backup-<iso>.ndjson.gz` (legacy name kept for restore-script
 * compatibility; `.ndjson` when the client does not
 * accept gzip), and the body is produced by `storage/backup.ts` as a stream, so
 * a multi-hundred-MB store is never buffered in memory.
 *
 * This is the Worker/remote counterpart of `scripts/backup.mjs`; restore is out
 * of scope in this phase, but the format is documented as importable.
 */

import {Hono} from 'hono';
import type {AppEnv} from '../env.js';
import {requireRole} from '../roles.js';
import type {AppVariables} from '../roles.js';
import {backupLines} from './backup.js';
import {canGzip, gzipStream, textStream} from './streams.js';

type BackupEnv = {Bindings: AppEnv; Variables: AppVariables};

export const backupRoutes = new Hono<BackupEnv>();

/**
 * `Content-Disposition` file name: ISO timestamp safe for filesystems. The
 * `morrow-backup-` prefix is kept across the DinoMail rename so the restore
 * script's file matching and existing backup archives keep working.
 */
export function backupFilename(createdAt: Date, gzipped: boolean): string {
  const stamp = createdAt.toISOString().replace(/[:.]/g, '-');
  return `morrow-backup-${stamp}.ndjson${gzipped ? '.gz' : ''}`;
}

backupRoutes.get('/api/admin/backup', requireRole('backup.manage'), c => {
  const acceptEncoding = c.req.header('accept-encoding') ?? '';
  const gzipped = canGzip() && /(^|,)\s*gzip\s*(;|,|$)/i.test(acceptEncoding);
  const createdAt = new Date();
  const stream = textStream(backupLines(c.env));
  return c.body(gzipped ? gzipStream(stream) : stream, 200, {
    'content-type': gzipped ? 'application/gzip' : 'application/x-ndjson',
    'content-disposition': `attachment; filename="${backupFilename(createdAt, gzipped)}"`,
    ...(gzipped ? {'content-encoding': 'gzip'} : {}),
    'cache-control': 'private, no-store',
    vary: 'accept-encoding',
  });
});
