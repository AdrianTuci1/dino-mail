/**
 * `node:fs` for Cloudflare Workers.
 *
 * Workers have no writable filesystem, and the only file the Node server reads
 * is an optional DKIM private key path. Everything is aliased to this file
 * (`wrangler.jsonc` → `alias`) so the shared store and DKIM modules bundle:
 *
 * - `mkdirSync` is a no-op: the database lives in Durable Object storage, not
 *   on disk, and `mail/db.ts` calls it before opening the store.
 * - `existsSync` reports false and `readFileSync` throws a helpful error: a DKIM
 *   key must be provided inline through the `DKIM_PRIVATE_KEY` secret on
 *   Workers (there is no PEM file to read).
 */

/**
 * Access-mode bits used by `accessSync`; mirror the POSIX values from
 * `node:fs.constants` so `Settings → Backup` builds on Workers even though it
 * never calls the filesystem there.
 */
export const constants = {F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1} as const;

/** No-op: the store's directory setup has no meaning in a Worker. */
export function mkdirSync(_path?: unknown, _options?: unknown): void {}

/** No files exist in a Worker; a file-backed config is treated as absent. */
export function existsSync(_path?: unknown): boolean {
  return false;
}

function fileSystemUnavailable(operation: string): never {
  throw new Error(
    `node:fs.${operation} is not available on Cloudflare Workers. ` +
      'Set DKIM_PRIVATE_KEY to an inline PEM secret instead of a file path.',
  );
}

export function readFileSync(_path?: unknown, _options?: unknown): never {
  return fileSystemUnavailable('readFileSync');
}

export function writeFileSync(_path?: unknown, _data?: unknown, _options?: unknown): never {
  return fileSystemUnavailable('writeFileSync');
}

export function appendFileSync(_path?: unknown, _data?: unknown, _options?: unknown): never {
  return fileSystemUnavailable('appendFileSync');
}

export function unlinkSync(_path?: unknown): never {
  return fileSystemUnavailable('unlinkSync');
}

export function statSync(_path?: unknown): never {
  return fileSystemUnavailable('statSync');
}

export function lstatSync(_path?: unknown): never {
  return fileSystemUnavailable('lstatSync');
}

export function accessSync(_path?: unknown, _mode?: unknown): never {
  return fileSystemUnavailable('accessSync');
}

export function renameSync(_oldPath?: unknown, _newPath?: unknown): never {
  return fileSystemUnavailable('renameSync');
}

export function readdirSync(_path?: unknown, _options?: unknown): never {
  return fileSystemUnavailable('readdirSync');
}

export function createReadStream(_path?: unknown, _options?: unknown): never {
  return fileSystemUnavailable('createReadStream');
}

export function createWriteStream(_path?: unknown, _options?: unknown): never {
  return fileSystemUnavailable('createWriteStream');
}

const fs = {
  constants,
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
  statSync,
  lstatSync,
  accessSync,
  renameSync,
  readdirSync,
  createReadStream,
  createWriteStream,
};

export default fs;
