/**
 * Password hashing: node:crypto scrypt, one random salt per password.
 *
 * Stored format is `scrypt$N$salt$hash` (salt and derived key base64url), so the
 * cost factor travels with the hash and can be raised later without a migration.
 * No new dependencies: scrypt ships with Node. Auth is Node-only, like the local
 * SQLite store.
 */

import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';

/** Cost factor for new hashes. Raise over time; stored N wins when verifying. */
const SCRYPT_N = 16384;
const BLOCK_SIZE = 8;
const PARALLELIZATION = 1;
const KEY_LENGTH = 32;
const SALT_BYTES = 16;

/** Used for unknown accounts so a failed lookup costs the same as a bad password. */
const DUMMY_SALT = randomBytes(SALT_BYTES);

function derive(password: string, salt: Buffer, cost: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      KEY_LENGTH,
      {N: cost, r: BLOCK_SIZE, p: PARALLELIZATION},
      (error, key) => {
        if (error) reject(error);
        else resolve(key);
      },
    );
  });
}

/** Hashes a plaintext password for storage. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, SCRYPT_N);
  return `scrypt$${SCRYPT_N}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** Verifies a password against a stored hash. Never throws on malformed input. */
export async function verifyPassword(
  stored: string | null | undefined,
  password: string,
): Promise<boolean> {
  if (!stored) {
    // Same work as a real verification: a missing account must not be faster.
    await derive(password, DUMMY_SALT, SCRYPT_N).catch(() => undefined);
    return false;
  }

  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;

  const cost = Number(parts[1]);
  const salt = Buffer.from(parts[2] ?? '', 'base64url');
  const expected = Buffer.from(parts[3] ?? '', 'base64url');
  if (!Number.isInteger(cost) || cost < 2 || salt.length === 0 || expected.length === 0) {
    return false;
  }

  try {
    const actual = await derive(password, salt, cost);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
