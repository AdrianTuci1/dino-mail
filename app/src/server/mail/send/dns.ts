/**
 * POST /api/send/dns — publish the DNS records Resend asks for.
 *
 * Resend owns the records (SPF, DKIM, DMARC, feedback MX) for a domain; we
 * fetch them with the stored API key. When CLOUDFLARE_API_TOKEN and
 * CLOUDFLARE_ZONE_ID are set, the records are created in Cloudflare DNS.
 *
 * Safety rules:
 * - POST only: existing records are never edited or overwritten.
 * - A record that already exists with the exact same content is skipped.
 * - A record with the same type+name but different content is reported as a
 *   conflict and left untouched.
 * - Calling this twice is safe: the second call skips everything.
 *
 * Without Cloudflare credentials the records are returned for manual setup.
 */

import {SendApiError} from './errors.js';
import {resolveSendConfig} from './config-store.js';
import {
  findResendDomain,
  getResendDomain,
  listResendDomains,
  type ResendDomain,
  type ResendDomainRecord,
} from './resend.js';

const CLOUDFLARE_BASE = 'https://api.cloudflare.com/client/v4';

export interface DnsRecord {
  purpose: string;
  type: string;
  name: string;
  value: string;
  /** Cloudflare wants 1 for "Auto"; numeric TTLs are clamped to >= 60. */
  ttl: number;
  priority?: number;
  /** Resend's own status for the record (pending/verified/...). */
  status?: string;
}

export interface DnsConflict {
  record: DnsRecord;
  existing: Array<{id: string; content: string}>;
  message: string;
}

export interface DnsResult {
  mode: 'manual' | 'cloudflare';
  /** True when Cloudflare credentials were present and sync was attempted. */
  cloudflare_configured: boolean;
  domain: string;
  records: DnsRecord[];
  created: DnsRecord[];
  skipped: DnsRecord[];
  conflicts: DnsConflict[];
  /** Set when Cloudflare was configured but the sync could not complete. */
  warning?: string;
  detail: string;
  instructions: string[];
}

function cloudflareToken(): string | null {
  const value = process.env.CLOUDFLARE_API_TOKEN;
  return value && value.trim().length > 0 ? value.trim() : null;
}

function cloudflareZoneId(): string | null {
  const value = process.env.CLOUDFLARE_ZONE_ID;
  return value && value.trim().length > 0 ? value.trim() : null;
}

export function cloudflareConfigured(): boolean {
  return cloudflareToken() !== null && cloudflareZoneId() !== null;
}

const TTL_AUTO = 1;

function normalizeTtl(ttl: string | number | undefined): number {
  if (typeof ttl === 'number' && Number.isFinite(ttl)) return Math.max(60, Math.floor(ttl));
  if (typeof ttl === 'string' && /^\d+$/.test(ttl.trim())) {
    return Math.max(60, Number(ttl.trim()));
  }
  return TTL_AUTO;
}

function purposeFor(record: ResendDomainRecord): string {
  const label = typeof record.record === 'string' ? record.record.trim() : '';
  if (label.length > 0) return label.toUpperCase();
  return (record.type ?? 'record').toUpperCase();
}

function qualifyName(name: string | undefined, domain: string): string {
  const raw = (name ?? '').trim().replace(/\.$/, '');
  const zone = domain.trim().toLowerCase().replace(/\.$/, '');
  if (raw.length === 0 || raw === '@') return zone;
  const lower = raw.toLowerCase();
  if (lower === zone || lower.endsWith(`.${zone}`)) return lower;
  return `${lower}.${zone}`;
}

/** Resend can return TXT values quoted; Cloudflare wants the raw value. */
function cleanValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function normalizeDnsRecords(domain: string, records: ResendDomainRecord[]): DnsRecord[] {
  const out: DnsRecord[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (!record || typeof record.type !== 'string' || typeof record.value !== 'string') continue;
    const type = record.type.trim().toUpperCase();
    if (type.length === 0) continue;
    const value = cleanValue(record.value);
    const name = qualifyName(record.name, domain);
    if (value.length === 0) continue;
    const key = `${type}|${name}|${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ttl = normalizeTtl(record.ttl);
    out.push({
      purpose: purposeFor(record),
      type,
      name,
      value,
      ttl,
      ...(typeof record.priority === 'number' ? {priority: record.priority} : {}),
      ...(record.status ? {status: record.status} : {}),
    });
  }
  return out;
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
      body?.errors?.find(item => typeof item.message === 'string' && item.message.length > 0)?.message ??
      `Cloudflare returned HTTP ${response.status}`;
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

function comparableValue(type: string, value: string): string {
  const cleaned = cleanValue(value);
  return type === 'TXT' ? cleaned : cleaned.toLowerCase();
}

function sameContent(existing: CloudflareRecord, wanted: DnsRecord): boolean {
  if (comparableValue(existing.type, existing.content) !== comparableValue(wanted.type, wanted.value)) {
    return false;
  }
  if (wanted.type === 'MX' && typeof wanted.priority === 'number') {
    return (existing.priority ?? null) === wanted.priority;
  }
  return true;
}

async function createCloudflareRecord(
  token: string,
  zoneId: string,
  record: DnsRecord,
): Promise<void> {
  await cloudflareRequest<CloudflareRecord>(token, `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
    method: 'POST',
    body: JSON.stringify({
      type: record.type,
      name: record.name,
      content: record.value,
      ttl: record.ttl,
      proxied: false,
      ...(record.type === 'MX' ? {priority: record.priority ?? 10} : {}),
    }),
  });
}

interface SyncOutcome {
  created: DnsRecord[];
  skipped: DnsRecord[];
  conflicts: DnsConflict[];
}

/** Creates the missing records in Cloudflare, never touching existing ones. */
async function syncCloudflare(records: DnsRecord[]): Promise<SyncOutcome> {
  const token = cloudflareToken();
  const zoneId = cloudflareZoneId();
  if (!token || !zoneId) throw new Error('Cloudflare is not configured');

  const existing = await listZoneRecords(token, zoneId);
  const byNameType = new Map<string, CloudflareRecord[]>();
  for (const record of existing) {
    const key = `${record.type.toUpperCase()}|${record.name.toLowerCase()}`;
    const list = byNameType.get(key);
    if (list) list.push(record);
    else byNameType.set(key, [record]);
  }

  const outcome: SyncOutcome = {created: [], skipped: [], conflicts: []};
  for (const record of records) {
    const sameSlot = byNameType.get(`${record.type}|${record.name.toLowerCase()}`) ?? [];
    if (sameSlot.some(item => sameContent(item, record))) {
      outcome.skipped.push(record);
      continue;
    }
    if (sameSlot.length > 0) {
      outcome.conflicts.push({
        record,
        existing: sameSlot.map(item => ({id: item.id, content: item.content})),
        message: `${record.type} ${record.name} already exists with different content; left unchanged.`,
      });
      continue;
    }
    await createCloudflareRecord(token, zoneId, record);
    outcome.created.push(record);
  }
  return outcome;
}

function manualInstructions(domain: string): string[] {
  return [
    `Open the DNS settings for ${domain} at your DNS host.`,
    'Add each record below exactly as shown (type, name, value).',
    'Leave any record that already has the same value alone; do not replace a record with different content.',
    'Save the zone, then click Verify in this panel.',
  ];
}

async function domainRecords(apiKey: string, domainName: string): Promise<DnsRecord[]> {
  const listed = await listResendDomains(apiKey);
  const match = findResendDomain(listed, domainName);
  if (!match) {
    throw new SendApiError(
      400,
      'domain_not_found',
      `Resend does not list ${domainName}. Add the domain at resend.com/domains first, then try again.`,
    );
  }
  let domain: ResendDomain = match;
  if (!domain.records || domain.records.length === 0) {
    domain = await getResendDomain(apiKey, domain.id);
  }
  const records = normalizeDnsRecords(domain.name, domain.records ?? []);
  if (records.length === 0) {
    throw new SendApiError(
      400,
      'no_records',
      `Resend has not published DNS records for ${domain.name} yet. Verify the domain in Resend, then try again.`,
    );
  }
  return records;
}

export async function syncDns(): Promise<DnsResult> {
  const config = resolveSendConfig();
  if (!config.resend_api_key) {
    throw new SendApiError(
      400,
      'no_api_key',
      'A Resend API key is required to fetch the DNS records Resend publishes.',
    );
  }
  if (!config.domain || config.domain === 'localhost' || !config.domain.includes('.')) {
    throw new SendApiError(
      400,
      'no_domain',
      'Set a from address on a real domain (or set a domain) before creating DNS records.',
    );
  }

  const records = await domainRecords(config.resend_api_key, config.domain);
  const base: DnsResult = {
    mode: 'manual',
    cloudflare_configured: cloudflareConfigured(),
    domain: config.domain,
    records,
    created: [],
    skipped: [],
    conflicts: [],
    detail: '',
    instructions: manualInstructions(config.domain),
  };

  if (!cloudflareConfigured()) {
    return {
      ...base,
      detail:
        'Cloudflare is not configured. Add these records at your DNS host, or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID to create them automatically.',
    };
  }

  try {
    const outcome = await syncCloudflare(records);
    const parts = [`created ${outcome.created.length}`];
    if (outcome.skipped.length > 0) parts.push(`already present ${outcome.skipped.length}`);
    if (outcome.conflicts.length > 0) parts.push(`conflicts ${outcome.conflicts.length}`);
    return {
      ...base,
      mode: 'cloudflare',
      ...outcome,
      detail: `Cloudflare DNS updated (${parts.join(', ')}). Existing records were not modified.`,
      instructions: [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      warning: `Cloudflare sync failed: ${message}`,
      detail: 'Cloudflare was configured but the records could not be created. Add them manually instead.',
    };
  }
}
