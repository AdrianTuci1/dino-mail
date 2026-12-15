/**
 * External quicklinks shared by Admin → Mailboxes and Admin → Domains.
 *
 * The Cloudflare link is the exact zone DNS page whenever both the account id
 * and a zone id are known: either the domain row's own `zone_id` or the
 * installation-wide `cloudflare_zone_id` fallback from GET /api/domains (the
 * production staticlabs.ro row predates per-domain zone capture and stores
 * `zone_id = NULL`). Without those env ids the link falls back to the generic
 * Cloudflare dashboard, never to a broken URL.
 */

import {ArrowUpRight, Cloud, KeyRound, Send} from 'lucide-react';

export const RESEND_DOMAINS_URL = 'https://resend.com/domains';
export const RESEND_API_KEYS_URL = 'https://resend.com/api-keys';
export const CLOUDFLARE_DASHBOARD_URL = 'https://dash.cloudflare.com/';

/**
 * Cloudflare zone DNS records URL, or the generic dashboard when the account
 * and/or zone id are not configured. Both ids are public identifiers (they
 * already appear in the Cloudflare dashboard URL); no token ever reaches here.
 */
export function cloudflareDnsUrl(
  cloudflareAccountId: string | null | undefined,
  cloudflareZoneId: string | null | undefined,
): string {
  const account = typeof cloudflareAccountId === 'string' ? cloudflareAccountId.trim() : '';
  const zone = typeof cloudflareZoneId === 'string' ? cloudflareZoneId.trim() : '';
  return account.length > 0 && zone.length > 0
    ? `https://dash.cloudflare.com/${account}/${zone}/dns/records`
    : CLOUDFLARE_DASHBOARD_URL;
}

/** True when the URL is the exact zone page rather than the generic fallback. */
export function isExactCloudflareUrl(url: string): boolean {
  return url !== CLOUDFLARE_DASHBOARD_URL;
}

export function ResendDomainsLink() {
  return (
    <a
      className="qlink"
      data-qlink="resend-domains"
      href={RESEND_DOMAINS_URL}
      target="_blank"
      rel="noreferrer"
      title="Open Resend → Domains">
      <Send size={13} strokeWidth={1.7} aria-hidden />
      Resend domains
      <ArrowUpRight size={12} strokeWidth={1.7} className="ql-ext" aria-hidden />
    </a>
  );
}

export function ResendKeysLink() {
  return (
    <a
      className="qlink"
      data-qlink="resend-keys"
      href={RESEND_API_KEYS_URL}
      target="_blank"
      rel="noreferrer"
      title="Open Resend → API Keys">
      <KeyRound size={13} strokeWidth={1.7} aria-hidden />
      Resend API keys
      <ArrowUpRight size={12} strokeWidth={1.7} className="ql-ext" aria-hidden />
    </a>
  );
}

export function CloudflareDnsLink({
  accountId,
  zoneId,
  zoneHostname,
}: {
  accountId: string | null | undefined;
  zoneId: string | null | undefined;
  /** Optional label fragment for the exact-zone tooltip. */
  zoneHostname?: string;
}) {
  const url = cloudflareDnsUrl(accountId, zoneId);
  const exact = isExactCloudflareUrl(url);
  const title = exact
    ? `Open ${zoneHostname ? `${zoneHostname} ` : 'the zone '}DNS records in Cloudflare`
    : 'Open Cloudflare (set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ZONE_ID for the exact zone DNS page)';
  return (
    <a
      className={`qlink${exact ? '' : ' fallback'}`}
      data-qlink="cloudflare"
      data-exact={exact ? 'true' : 'false'}
      href={url}
      target="_blank"
      rel="noreferrer"
      title={title}>
      <Cloud size={13} strokeWidth={1.7} aria-hidden />
      Cloudflare DNS
      <ArrowUpRight size={12} strokeWidth={1.7} className="ql-ext" aria-hidden />
    </a>
  );
}

/** Quicklinks row: Cloudflare DNS + Resend domains + Resend API keys. */
export function Quicklinks({
  cloudflareAccountId,
  cloudflareZoneId,
  zoneHostname,
}: {
  cloudflareAccountId: string | null | undefined;
  cloudflareZoneId: string | null | undefined;
  zoneHostname?: string;
}) {
  return (
    <div className="quicklinks" data-quicklinks>
      <span className="ql-label">Quicklinks</span>
      <CloudflareDnsLink
        accountId={cloudflareAccountId}
        zoneId={cloudflareZoneId}
        zoneHostname={zoneHostname}
      />
      <ResendDomainsLink />
      <ResendKeysLink />
    </div>
  );
}
