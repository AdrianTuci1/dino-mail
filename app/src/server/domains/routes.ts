/**
 * Domains API: onboarding a receiving domain.
 *
 * Routes (all session-guarded with the roles matrix from server/roles.ts):
 *   GET    /api/domains                 domains.read   list domains
 *   POST   /api/domains                 domains.write  add {hostname[, zone_id][, dkim_selector]}
 *   DELETE /api/domains/:id             domains.write  remove a domain
 *   GET    /api/domains/:id/records     domains.read   the MX/SPF/DKIM/DMARC records
 *   POST   /api/domains/:id/apply       domains.write  create records in Cloudflare, or return them for manual setup
 *   POST   /api/domains/:id/verify      domains.write  resolve MX and compare with mail.<hostname>
 *
 * Mount (owned by app.ts, not by this file):
 *   app.route('/', domainsRoutes);
 *
 * Node-only: node:sqlite (shared db), node:crypto, node:dns/promises.
 */

import {resolveMx} from 'node:dns/promises';
import {Hono, type Context} from 'hono';
import type {AppEnv} from '../env.js';
import {requireRole, type AppVariables} from '../roles.js';
import {
  createDomain,
  deleteDomain,
  findDomainByHostname,
  getDomain,
  listDomains,
  publicDomain,
  setVerifiedAt,
  setZoneId,
  type DomainRow,
} from './schema.js';
import {
  DEFAULT_DKIM_SELECTOR,
  domainRecords,
  generateDkimKeyPair,
  manualInstructions,
  mxHost,
  normalizeHostname,
  normalizeSelector,
  type DomainRecord,
} from './records.js';
import {
  applyRecords,
  canApply,
  cloudflareToken,
  envZoneId,
  zoneForDomain,
  type ApplyOutcome,
} from './cloudflare.js';

type DomainsHonoEnv = {Bindings: AppEnv; Variables: AppVariables};

export const domainsRoutes = new Hono<DomainsHonoEnv>();

function badRequest(c: Context<DomainsHonoEnv>, code: string, message: string) {
  return c.json({error: code, message}, 400);
}

/** Parses a JSON body, returning null when it is absent or not an object. */
async function jsonBody(c: Context<DomainsHonoEnv>): Promise<Record<string, unknown> | null> {
  try {
    const body = await c.req.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The stored row (snake_case) -> the record specs generated from it. */
function recordsFor(row: DomainRow): DomainRecord[] {
  return domainRecords({
    hostname: row.hostname,
    dkimSelector: row.dkim_selector,
    dkimPublicKey: row.dkim_public_key,
  });
}

/** One domain plus what the client needs to decide the next action. */
function domainPayload(row: DomainRow) {
  return {
    ...publicDomain(row),
    mx_target: mxHost(row.hostname),
    can_apply: canApply(row),
  };
}

function dnsErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as {code?: unknown}).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return null;
}

function dnsErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as {code?: unknown}).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') {
      return 'no MX record was found for this domain';
    }
    if (typeof code === 'string' && code.length > 0) return `DNS lookup failed (${code})`;
  }
  return error instanceof Error ? error.message : String(error);
}

function applyDetail(outcome: ApplyOutcome): string {
  const parts = [`created ${outcome.created.length}`];
  if (outcome.skipped.length > 0) parts.push(`already present ${outcome.skipped.length}`);
  if (outcome.conflicts.length > 0) parts.push(`conflicts ${outcome.conflicts.length}`);
  return `Cloudflare DNS updated (${parts.join(', ')}). Existing records were not modified.`;
}

// ---------------------------------------------------------------------------
// List / add / delete
// ---------------------------------------------------------------------------

domainsRoutes.get('/api/domains', requireRole('domains.read'), c => {
  const items = listDomains().map(domainPayload);
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const zoneId = envZoneId();
  return c.json({
    items,
    total: items.length,
    cloudflare_configured: canApply({zone_id: zoneId}),
    // Optional, only used to deep-link the Cloudflare DNS page for the zone.
    // The installation-wide ids (never a token) are the fallback for domains
    // whose row predates per-domain zone capture, e.g. staticlabs.ro on the
    // live install whose zone_id is null while CLOUDFLARE_ZONE_ID is set.
    cloudflare_account_id: accountId.length > 0 ? accountId : null,
    cloudflare_zone_id: zoneId,
  });
});

domainsRoutes.post('/api/domains', requireRole('domains.write'), async c => {
  const body = await jsonBody(c);
  if (!body) {
    return badRequest(c, 'invalid_json', 'Expected a JSON body like {"hostname":"example.com"}.');
  }

  const hostname = normalizeHostname(body.hostname);
  if (!hostname) {
    return badRequest(
      c,
      'invalid_hostname',
      'Enter a DNS hostname such as example.com (no protocol, path, wildcard or trailing dot).',
    );
  }
  if (findDomainByHostname(hostname)) {
    return c.json(
      {error: 'domain_exists', message: `${hostname} has already been added.`},
      409,
    );
  }

  let dkimSelector = DEFAULT_DKIM_SELECTOR;
  if (body.dkim_selector !== undefined) {
    const selector = normalizeSelector(body.dkim_selector);
    if (!selector) {
      return badRequest(
        c,
        'invalid_selector',
        'The DKIM selector may only contain a-z, 0-9 and inner dashes (e.g. "dinomail").',
      );
    }
    dkimSelector = selector;
  }

  let zoneId: string | null = null;
  if (body.zone_id !== undefined && body.zone_id !== null && body.zone_id !== '') {
    if (typeof body.zone_id !== 'string' || body.zone_id.trim().length === 0) {
      return badRequest(c, 'invalid_zone_id', 'zone_id must be a non-empty string.');
    }
    zoneId = body.zone_id.trim();
  } else {
    // Capture the installation-wide zone at add time so the domain keeps its
    // zone even if the environment changes later.
    zoneId = envZoneId();
  }

  const keys = generateDkimKeyPair();
  const row = createDomain({
    hostname,
    zoneId,
    dkimSelector,
    dkimPrivateKey: keys.privateKeyPem,
    dkimPublicKey: keys.publicKeyPem,
  });

  return c.json({domain: domainPayload(row), records: recordsFor(row)}, 201);
});

domainsRoutes.delete('/api/domains/:id', requireRole('domains.write'), c => {
  const id = c.req.param('id');
  if (!deleteDomain(id)) {
    return c.json({error: 'not_found', message: 'No domain with that id.'}, 404);
  }
  return c.json({ok: true, deleted: id});
});

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

domainsRoutes.get('/api/domains/:id/records', requireRole('domains.read'), c => {
  const row = getDomain(c.req.param('id'));
  if (!row) return c.json({error: 'not_found', message: 'No domain with that id.'}, 404);
  const records = recordsFor(row);
  const cloudflare = canApply(row);
  return c.json({
    domain: domainPayload(row),
    records,
    apply_mode: cloudflare ? 'cloudflare' : 'manual',
    cloudflare_configured: cloudflareToken() !== null,
    instructions: cloudflare ? [] : manualInstructions(row.hostname),
  });
});

// ---------------------------------------------------------------------------
// Apply: create the records in Cloudflare, or return them for manual setup
// ---------------------------------------------------------------------------

domainsRoutes.post('/api/domains/:id/apply', requireRole('domains.write'), async c => {
  const row = getDomain(c.req.param('id'));
  if (!row) return c.json({error: 'not_found', message: 'No domain with that id.'}, 404);
  const records = recordsFor(row);

  const token = cloudflareToken();
  const zoneId = zoneForDomain(row);

  if (!token || !zoneId) {
    const detail = !token
      ? 'Cloudflare is not configured. Add the records at your DNS host, or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID to create them automatically.'
      : 'CLOUDFLARE_API_TOKEN is set but no zone id is known for this domain. Set CLOUDFLARE_ZONE_ID or re-add the domain with its zone_id.';
    return c.json(
      {
        mode: 'manual',
        cloudflare_configured: token !== null,
        domain: domainPayload(row),
        records,
        created: [] as DomainRecord[],
        skipped: [] as DomainRecord[],
        conflicts: [] as ApplyOutcome['conflicts'],
        detail,
        instructions: manualInstructions(row.hostname),
      },
      200,
    );
  }

  try {
    const outcome = await applyRecords(zoneId, records);
    // Persist a zone supplied by the environment so the domain keeps it even if
    // the environment changes later.
    const applied = row.zone_id === zoneId ? row : (setZoneId(row.id, zoneId) ?? row);
    return c.json({
      mode: 'cloudflare',
      cloudflare_configured: true,
      zone_id: zoneId,
      domain: domainPayload(applied),
      records,
      ...outcome,
      detail: applyDetail(outcome),
      instructions: outcome.conflicts.length > 0 ? manualInstructions(row.hostname) : [],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({
      mode: 'cloudflare',
      cloudflare_configured: true,
      zone_id: zoneId,
      domain: domainPayload(row),
      records,
      created: [] as DomainRecord[],
      skipped: [] as DomainRecord[],
      conflicts: [] as ApplyOutcome['conflicts'],
      warning: `Cloudflare sync failed: ${message}`,
      detail:
        'Cloudflare was configured but the records could not be created. Add them manually instead.',
      instructions: manualInstructions(row.hostname),
    });
  }
});

// ---------------------------------------------------------------------------
// Verify: ask a resolver for the domain's MX and compare it with our mail host
// ---------------------------------------------------------------------------

domainsRoutes.post('/api/domains/:id/verify', requireRole('domains.write'), async c => {
  const row = getDomain(c.req.param('id'));
  if (!row) return c.json({error: 'not_found', message: 'No domain with that id.'}, 404);

  const expected = mxHost(row.hostname);
  let actual: Array<{exchange: string; priority: number}> = [];
  let lookupError: string | null = null;

  try {
    actual = (await resolveMx(row.hostname)).map(entry => ({
      exchange: entry.exchange.toLowerCase().replace(/\.$/, ''),
      priority: entry.priority,
    }));
  } catch (error) {
    lookupError = dnsErrorMessage(error);
    const code = dnsErrorCode(error);
    if (code) lookupError = `${lookupError} (${code})`;
  }

  const matched = actual.some(entry => entry.exchange === expected.toLowerCase());
  const checkedAt = Date.now();
  const updated = setVerifiedAt(row.id, matched ? checkedAt : null);
  const domain = updated ? domainPayload(updated) : domainPayload(row);

  let message: string;
  if (matched) {
    message = `MX for ${row.hostname} points at ${expected}. Domain verified.`;
  } else if (lookupError) {
    message = `Could not confirm the MX record for ${row.hostname}: ${lookupError}. Expected ${expected}.`;
  } else if (actual.length === 0) {
    message = `${row.hostname} has no MX records yet. Expected ${expected}.`;
  } else {
    message = `MX for ${row.hostname} points at ${actual
      .map(entry => `${entry.exchange} (${entry.priority})`)
      .join(', ')}, not ${expected}.`;
  }

  return c.json({
    verified: matched,
    hostname: row.hostname,
    expected,
    actual,
    error: lookupError,
    checked_at: checkedAt,
    verified_at: matched ? checkedAt : null,
    domain,
    message,
  });
});
