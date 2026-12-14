/**
 * Cloudflare DNS apply step for receiving domains.
 *
 * The same safety rules as the sending-side DNS sync (mail/send/dns.ts):
 *   - only create records, never edit or delete existing ones;
 *   - a record that already has exactly the wanted content is skipped;
 *   - a record with the same type+name but different content is a conflict and
 *     is reported, not overwritten;
 *   - the operation is idempotent: a second POST /apply creates nothing.
 *
 * Credentials are optional. Without CLOUDFLARE_API_TOKEN the route falls back to
 * `{mode:'manual', records}` and the UI prints the records for hand entry.
 *
 * Node-only: `fetch` on Node >= 18 is global; the module reads process.env.
 */

import type {DomainRecord} from './records.js';

const CLOUDFLARE_BASE = 'https://api.cloudflare.com/client/v4';

export interface CloudflareConflict {
  record: DomainRecord;
  existing: Array<{id: string; content: string}>;
  message: string;
}

export interface ApplyOutcome {
  created: DomainRecord[];
  skipped: DomainRecord[];
  conflicts: CloudflareConflict[];
}

/** The token, when configured (trimmed, never empty). */
export function cloudflareToken(): string | null {
  const value = process.env.CLOUDFLARE_API_TOKEN;
  return value && value.trim().length > 0 ? value.trim() : null;
}

/** The installation-wide zone id from the environment. */
export function envZoneId(): string | null {
  const value = process.env.CLOUDFLARE_ZONE_ID;
  return value && value.trim().length > 0 ? value.trim() : null;
}

/**
 * The zone to write to for a domain: the zone captured when the domain was
 * added, else the current environment value.
 */
export function zoneForDomain(domain: {zone_id: string | null}): string | null {
  return domain.zone_id && domain.zone_id.trim().length > 0 ? domain.zone_id.trim() : envZoneId();
}

/** True when an apply would actually talk to Cloudflare for this domain. */
export function canApply(domain: {zone_id: string | null}): boolean {
  return cloudflareToken() !== null && zoneForDomain(domain) !== null;
}

interface CloudflareRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  result: T;
  result_info?: {page?: number; total_pages?: number};
  errors?: Array<{code?: number; message?: string}>;
}

async function cloudflareRequest<T>(
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<CloudflareEnvelope<T>> {
  let response: Response;
  try {
    response = await fetch(`${CLOUDFLARE_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not reach Cloudflare: ${detail}`);
  }

  const text = await response.text();
  let body: CloudflareEnvelope<T> | null = null;
  try {
    body = text.length > 0 ? (JSON.parse(text) as CloudflareEnvelope<T>) : null;
  } catch {
    body = null;
  }
  if (!response.ok || !body || body.success === false) {
    const message =
      body?.errors?.find(item => typeof item.message === 'string' && item.message.length > 0)
        ?.message ?? `Cloudflare returned HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

async function listZoneRecords(token: string, zoneId: string): Promise<CloudflareRecord[]> {
  const all: CloudflareRecord[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const envelope = await cloudflareRequest<CloudflareRecord[]>(
      token,
      `/zones/${encodeURIComponent(zoneId)}/dns_records?per_page=100&page=${page}`,
    );
    all.push(...(envelope.result ?? []));
    const totalPages = envelope.result_info?.total_pages ?? 1;
    if (page >= totalPages) break;
  }
  return all;
}

/** Resend-style hosts sometimes quote TXT values; Cloudflare stores them raw. */
function cleanValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function comparableValue(type: string, value: string): string {
  const cleaned = cleanValue(value);
  return type.toUpperCase() === 'TXT' ? cleaned : cleaned.toLowerCase();
}

function sameContent(existing: CloudflareRecord, wanted: DomainRecord): boolean {
  if (comparableValue(existing.type, existing.content) !== comparableValue(wanted.type, wanted.value)) {
    return false;
  }
  if (wanted.type === 'MX') {
    return (existing.priority ?? null) === (wanted.priority ?? 10);
  }
  return true;
}

async function createCloudflareRecord(
  token: string,
  zoneId: string,
  record: DomainRecord,
): Promise<void> {
  await cloudflareRequest<CloudflareRecord>(
    token,
    `/zones/${encodeURIComponent(zoneId)}/dns_records`,
    {
      method: 'POST',
      body: JSON.stringify({
        type: record.type,
        name: record.fqdn,
        content: record.value,
        ttl: record.ttl,
        proxied: false,
        ...(record.type === 'MX' ? {priority: record.priority ?? 10} : {}),
      }),
    },
  );
}

/**
 * Creates the missing records for a domain in the zone. Existing records are
 * never modified: identical ones are skipped, different ones are conflicts.
 */
export async function applyRecords(
  zoneId: string,
  records: DomainRecord[],
): Promise<ApplyOutcome> {
  const token = cloudflareToken();
  if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not configured');

  const existing = await listZoneRecords(token, zoneId);
  const bySlot = new Map<string, CloudflareRecord[]>();
  for (const record of existing) {
    const key = `${record.type.toUpperCase()}|${record.name.toLowerCase().replace(/\.$/, '')}`;
    const list = bySlot.get(key);
    if (list) list.push(record);
    else bySlot.set(key, [record]);
  }

  const outcome: ApplyOutcome = {created: [], skipped: [], conflicts: []};
  for (const record of records) {
    const slot = bySlot.get(`${record.type}|${record.fqdn.toLowerCase()}`) ?? [];
    if (slot.some(item => sameContent(item, record))) {
      outcome.skipped.push(record);
      continue;
    }
    if (slot.length > 0) {
      outcome.conflicts.push({
        record,
        existing: slot.map(item => ({id: item.id, content: item.content})),
        message: `${record.type} ${record.fqdn} already exists with different content; left unchanged.`,
      });
      continue;
    }
    await createCloudflareRecord(token, zoneId, record);
    outcome.created.push(record);
  }
  return outcome;
}
