/**
 * Domains schema: the domains this installation receives mail for.
 *
 * One row per receiving domain. The DKIM key pair is generated once at add
 * time (RSA-2048, node:crypto) and stored on the row, because the DNS TXT
 * record must never change without a rotation; the private key is for signing
 * outbound mail for that domain and is never returned by the API.
 *
 * Runs on import, after `mail/db.ts` has opened the shared SQLite file. Every
 * statement is `IF NOT EXISTS`, so re-importing (or restarting) is safe and
 * never wipes a domain or key.
 *
 * Node-only (node:sqlite), like the rest of the local store.
 */

import {randomUUID} from 'node:crypto';
import {db} from '../mail/db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS domains (
    id TEXT PRIMARY KEY,
    hostname TEXT NOT NULL UNIQUE,
    zone_id TEXT,
    dkim_selector TEXT NOT NULL,
    dkim_private_key TEXT NOT NULL,
    dkim_public_key TEXT NOT NULL,
    verified_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS domains_created ON domains(created_at DESC);
`);

/** The stored row. `dkim_private_key` never leaves the server. */
export interface DomainRow {
  id: string;
  hostname: string;
  zone_id: string | null;
  dkim_selector: string;
  dkim_private_key: string;
  dkim_public_key: string;
  verified_at: number | null;
  created_at: number;
}

/** What the API and the UI see: no private key, just proof one exists. */
export interface DomainSummary {
  id: string;
  hostname: string;
  zone_id: string | null;
  dkim_selector: string;
  verified: boolean;
  verified_at: number | null;
  created_at: number;
  has_private_key: boolean;
}

/** Drops the secret parts of a row. Every route returns this shape. */
export function publicDomain(row: DomainRow): DomainSummary {
  return {
    id: row.id,
    hostname: row.hostname,
    zone_id: row.zone_id,
    dkim_selector: row.dkim_selector,
    verified: row.verified_at !== null,
    verified_at: row.verified_at,
    created_at: row.created_at,
    has_private_key: row.dkim_private_key.length > 0,
  };
}

const COLUMNS =
  'id, hostname, zone_id, dkim_selector, dkim_private_key, dkim_public_key, verified_at, created_at';

/** Newest first: the UI lists the most recently added domain on top. */
export function listDomains(): DomainRow[] {
  return db
    .prepare(`SELECT ${COLUMNS} FROM domains ORDER BY created_at DESC, hostname ASC`)
    .all() as unknown as DomainRow[];
}

export function getDomain(id: string): DomainRow | undefined {
  return db.prepare(`SELECT ${COLUMNS} FROM domains WHERE id = ?`).get(id) as unknown as
    | DomainRow
    | undefined;
}

/** Case-insensitive hostname lookup; hostnames are stored lowercase. */
export function findDomainByHostname(hostname: string): DomainRow | undefined {
  return db
    .prepare(`SELECT ${COLUMNS} FROM domains WHERE hostname = ?`)
    .get(hostname.trim().toLowerCase()) as unknown as DomainRow | undefined;
}

export interface NewDomain {
  hostname: string;
  zoneId: string | null;
  dkimSelector: string;
  dkimPrivateKey: string;
  dkimPublicKey: string;
}

/** Inserts a domain and returns the stored row. Callers check duplicates first. */
export function createDomain(input: NewDomain): DomainRow {
  const id = randomUUID();
  const createdAt = Date.now();
  db.prepare(
    `INSERT INTO domains
       (id, hostname, zone_id, dkim_selector, dkim_private_key, dkim_public_key, verified_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    id,
    input.hostname,
    input.zoneId,
    input.dkimSelector,
    input.dkimPrivateKey,
    input.dkimPublicKey,
    createdAt,
  );
  const row = getDomain(id);
  if (!row) throw new Error('domain insert did not persist');
  return row;
}

/** Deletes a domain (its DKIM keys go with it). Returns false when unknown. */
export function deleteDomain(id: string): boolean {
  const result = db.prepare('DELETE FROM domains WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}

/**
 * Records the result of a DNS verification check. A failed check clears
 * `verified_at`, so the UI never shows a stale "verified" badge after DNS
 * breaks.
 */
export function setVerifiedAt(id: string, verifiedAt: number | null): DomainRow | undefined {
  db.prepare('UPDATE domains SET verified_at = ? WHERE id = ?').run(verifiedAt, id);
  return getDomain(id);
}

/** Stores a Cloudflare zone id discovered/overridden after creation. */
export function setZoneId(id: string, zoneId: string | null): DomainRow | undefined {
  db.prepare('UPDATE domains SET zone_id = ? WHERE id = ?').run(zoneId, id);
  return getDomain(id);
}
