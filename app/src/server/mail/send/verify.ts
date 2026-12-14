/**
 * POST /api/send/verify — ask Resend how the domain is doing.
 *
 * Calls GET https://api.resend.com/domains with the stored key and reports the
 * per-domain status (Resend runs DKIM/SPF checks on its side). The stored
 * `domain`/`verified_at` are refreshed when the domain is found.
 */

import {SendApiError} from './errors.js';
import {resolveSendConfig, saveSendConfig} from './config-store.js';
import {
  findResendDomain,
  getResendDomain,
  listResendDomains,
  type ResendDomain,
} from './resend.js';

export interface VerifiedRecord {
  purpose: string;
  type: string;
  name: string;
  value: string;
  /** pending | verified | failure | not_started */
  status: string;
}

export interface VerifiedDomain {
  id: string;
  name: string;
  status: string;
  verified: boolean;
  records: VerifiedRecord[];
}

export interface VerifyResult {
  provider: 'resend';
  domain: string;
  verified: boolean;
  domains: VerifiedDomain[];
  checked_at: number;
  message: string;
}

function toVerifiedDomain(domain: ResendDomain): VerifiedDomain {
  return {
    id: domain.id,
    name: domain.name,
    status: domain.status,
    verified: domain.status === 'verified',
    records: (domain.records ?? []).map(record => ({
      purpose: (record.record ?? record.type ?? 'record').toUpperCase(),
      type: (record.type ?? '').toUpperCase(),
      name: record.name ?? '',
      value: record.value ?? '',
      status: record.status ?? 'unknown',
    })),
  };
}

/** Resend's list endpoint is not guaranteed to include the DNS records. */
async function withRecords(key: string, domain: ResendDomain): Promise<ResendDomain> {
  if (domain.records && domain.records.length > 0) return domain;
  try {
    return await getResendDomain(key, domain.id);
  } catch {
    return domain;
  }
}

export async function verifySending(): Promise<VerifyResult> {
  const config = resolveSendConfig();
  if (!config.resend_api_key) {
    throw new SendApiError(
      400,
      'no_api_key',
      'No Resend API key is configured. Save a key in the Sending settings, then verify.',
    );
  }

  const listed = await listResendDomains(config.resend_api_key);
  const domains = await Promise.all(listed.map(domain => withRecords(config.resend_api_key as string, domain)));
  const verifiedDomains = domains.map(toVerifiedDomain);

  const match = findResendDomain(domains, config.domain);
  const verified = match?.status === 'verified';

  if (match) {
    saveSendConfig({
      domain: match.name.trim().toLowerCase(),
      verified_at: verified ? Date.now() : null,
    });
  }

  let message: string;
  if (!match) {
    message = `Resend does not list ${config.domain}. Add the domain at resend.com/domains first, then verify again.`;
  } else if (verified) {
    message = `Resend reports ${match.name} as verified. DKIM and SPF are in place.`;
  } else {
    message = `Resend reports ${match.name} as ${match.status}. Add or fix the records below at your DNS host.`;
  }

  return {
    provider: 'resend',
    domain: match?.name.trim().toLowerCase() ?? config.domain,
    verified,
    domains: verifiedDomains,
    checked_at: Date.now(),
    message,
  };
}
