/**
 * Admin → Domains: onboarding the domains this installation receives mail for.
 *
 * Self-contained on purpose: the screen has no props and talks to /api/domains
 * itself (the App shell only decides that /admin/domains renders it). Two
 * separate views share the `/admin/domains` route:
 *
 *   - the list (`/admin/domains`): header + quicklinks + filter chips + a
 *     compact domain table. Every row is a real link to its detail view; the
 *     Add domain action opens the existing centered modal (also auto-opened by
 *     `/admin/domains?add=1`).
 *   - the detail (`/admin/domains?domain=<id>`): "← Back to Domains", hostname
 *     and status, generated MX/SPF/DKIM/DMARC records with Copy / Copy all /
 *     Open Cloudflare, setup metadata (MX target, DKIM selector, zone id with
 *     the env fallback, added/verified), Apply records, Check DNS, Open
 *     Cloudflare and Delete (in-app confirmation). There is no permanent side
 *     drawer and no ambiguous inline selection.
 *
 * History uses pushState/popstate so reload, deep links, browser Back/Forward
 * and the explicit Back button all work without editing App.tsx (screen
 * detection is path-based; the query belongs to this screen).
 *
 * Design language: shared `.admin`/`.adminhead` header + `.ax-*` classes from
 * admin-extra.css on top of the theme tokens in styles.css.
 */

import {useCallback, useEffect, useRef, useState, type CSSProperties} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  CircleAlert,
  Cloud,
  Copy,
  Globe,
  Plus,
  RotateCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {Modal} from '../Modal';
import {Quicklinks} from '../quicklinks';
import {cloudflareDnsUrl as buildCloudflareDnsUrl} from '../quicklinks';
import {navigate} from '../router';
import '../admin-extra.css';

interface DomainSummary {
  id: string;
  hostname: string;
  zone_id: string | null;
  dkim_selector: string;
  verified: boolean;
  verified_at: number | null;
  created_at: number;
  has_private_key: boolean;
  mx_target: string;
  can_apply: boolean;
}

interface DnsRecord {
  purpose: string;
  type: 'MX' | 'TXT';
  name: string;
  fqdn: string;
  value: string;
  ttl: number;
  priority?: number;
  description: string;
}

interface DomainList {
  items: DomainSummary[];
  total: number;
  cloudflare_configured: boolean;
  cloudflare_account_id?: string | null;
  /** Installation-wide zone id (CLOUDFLARE_ZONE_ID); fallback for legacy rows. */
  cloudflare_zone_id?: string | null;
}

interface RecordsResponse {
  domain: DomainSummary;
  records: DnsRecord[];
  apply_mode: 'manual' | 'cloudflare';
  cloudflare_configured: boolean;
  instructions: string[];
}

interface ApplyConflict {
  record: DnsRecord;
  existing: Array<{id: string; content: string}>;
  message: string;
}

interface ApplyResponse {
  mode: 'manual' | 'cloudflare';
  cloudflare_configured: boolean;
  zone_id?: string;
  domain: DomainSummary;
  records: DnsRecord[];
  created: DnsRecord[];
  skipped: DnsRecord[];
  conflicts: ApplyConflict[];
  warning?: string;
  detail: string;
  instructions: string[];
}

interface VerifyResponse {
  verified: boolean;
  hostname: string;
  expected: string;
  actual: Array<{exchange: string; priority: number}>;
  error: string | null;
  checked_at: number;
  verified_at: number | null;
  domain: DomainSummary;
  message: string;
}

interface Me {
  email: string;
  role: string;
}

interface Notice {
  tone: 'ok' | 'warn' | 'error';
  text: string;
}

type ApiResult<T> = {ok: true; data: T} | {ok: false; message: string; status: number};

const FIELD: CSSProperties = {
  height: 30,
  width: '100%',
  border: '1px solid var(--line)',
  borderRadius: 8,
  padding: '0 9px',
  fontSize: 12.5,
  color: 'var(--ink)',
  background: 'var(--surface)',
  outline: 'none',
};

const LABEL: CSSProperties = {
  display: 'block',
  fontSize: 10,
  letterSpacing: '.1em',
  textTransform: 'uppercase',
  color: 'var(--ink3)',
  fontWeight: 700,
  marginBottom: 5,
};

const MONO: CSSProperties = {
  fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
  fontSize: 10.5,
  wordBreak: 'break-word',
  color: 'var(--ink2)',
};

const ROW: CSSProperties = {marginBottom: 10};

async function request<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(url, init);
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return {ok: true, data: body as T};
    const fields =
      typeof body === 'object' && body !== null
        ? (body as {message?: unknown; error?: unknown})
        : {};
    const message =
      typeof fields.message === 'string'
        ? fields.message
        : `Request failed with HTTP ${response.status}.`;
    return {ok: false, message, status: response.status};
  } catch {
    return {ok: false, message: 'Could not reach the server.', status: 0};
  }
}

function recordKey(record: DnsRecord): string {
  return `${record.type}|${record.fqdn}`;
}

function timeLabel(value: number | null): string {
  if (!value) return 'never';
  return new Date(value).toLocaleString();
}

function dateLabel(value: number): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('ro-RO', {day: 'numeric', month: 'short', year: 'numeric'});
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = {...record};
  delete next[key];
  return next;
}

/** `/admin/domains?domain=<id>` — the separate domain detail view. */
function readDomainParam(): string | null {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('domain');
  return value && value.trim().length > 0 ? value : null;
}

function domainDetailUrl(id: string): string {
  return `/admin/domains?domain=${encodeURIComponent(id)}`;
}

function NoticeBanner({notice, onDismiss}: {notice: Notice; onDismiss?: () => void}) {
  return (
    <div
      className={`ax-notice ${notice.tone}`}
      data-notice={notice.tone}
      role={notice.tone === 'error' ? 'alert' : 'status'}>
      <span className="ax-notice-text">{notice.text}</span>
      {onDismiss ? (
        <button
          type="button"
          className="ax-notice-close"
          aria-label="Dismiss message"
          title="Dismiss"
          onClick={onDismiss}>
          <X size={13} strokeWidth={1.8} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

export function DomainsScreen() {
  const [domains, setDomains] = useState<DomainSummary[]>([]);
  const [cfAccountId, setCfAccountId] = useState<string | null>(null);
  const [cfZoneId, setCfZoneId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'verified' | 'pending'>('all');

  const [addOpen, setAddOpen] = useState(false);
  const [hostname, setHostname] = useState('');
  const [zoneId, setZoneId] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  /** Domain id from `?domain=`; null = the full-width list view. */
  const [detailId, setDetailId] = useState<string | null>(() => readDomainParam());
  const [records, setRecords] = useState<Record<string, RecordsResponse>>({});
  const [recordsBusy, setRecordsBusy] = useState<string | null>(null);
  const [recordsError, setRecordsError] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<{id: string; action: 'apply' | 'verify' | 'delete'} | null>(
    null,
  );
  const [applied, setApplied] = useState<Record<string, ApplyResponse>>({});
  const [verified, setVerified] = useState<Record<string, VerifyResponse>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  /** Domain awaiting the delete confirmation modal. */
  const [confirmDelete, setConfirmDelete] = useState<DomainSummary | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // `owner` is the only role the server lets write domains; admins get a
  // read-only view. Unknown role (failed /api/me) still shows the buttons —
  // the server is the real gate.
  const canWrite = role === null || role === 'owner';
  const loadingView = loading && domains.length === 0;

  /**
   * Deep link to the zone's DNS records page. A row's own `zone_id` wins; when
   * it is null (e.g. the production staticlabs.ro row, added before per-domain
   * zone capture) the installation-wide `cloudflare_zone_id` from the API is
   * used, exactly like the server-side apply step's `zoneForDomain`.
   */
  function cloudflareDnsUrl(domain: DomainSummary): string {
    return buildCloudflareDnsUrl(cfAccountId, domain.zone_id ?? cfZoneId);
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [meResult, listResult] = await Promise.all([
        request<Me>('/api/me'),
        request<DomainList>('/api/domains'),
      ]);
      if (cancelled) return;
      if (meResult.ok) setRole(meResult.data.role);
      if (listResult.ok) {
        setDomains(listResult.data.items);
        setCfAccountId(listResult.data.cloudflare_account_id ?? null);
        setCfZoneId(listResult.data.cloudflare_zone_id ?? null);
        setLoadError(null);
      } else {
        setLoadError(listResult.message);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Browser Back/Forward between the list and a detail view (same pathname).
  useEffect(() => {
    const sync = () => setDetailId(readDomainParam());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  // Each view starts at the top of the Admin scroll container.
  useEffect(() => {
    rootRef.current?.scrollTo({top: 0});
  }, [detailId]);

  const openDomain = useCallback((domain: DomainSummary): void => {
    window.history.pushState({axView: 'domain', fromList: true}, '', domainDetailUrl(domain.id));
    setNotice(null);
    setDetailId(domain.id);
  }, []);

  const backToList = useCallback((): void => {
    // Came from the list: go back one entry so browser Forward reopens the
    // detail. Deep link / reload: replace the entry so "Back" always lands on
    // the list instead of leaving the app.
    if (window.history.state?.fromList === true) {
      window.history.back();
      return;
    }
    window.history.replaceState({}, '', '/admin/domains');
    setDetailId(null);
  }, []);

  // `router.navigate('/admin/domains')` is a no-op while the pathname is
  // already `/admin/domains` (only the query differs), so the sidebar "Domains"
  // entry is routed back to the list here. (A proper fix belongs in
  // router.navigate; this keeps Domains working without editing App.tsx.)
  useEffect(() => {
    if (!detailId) return;
    function handleClick(event: MouseEvent): void {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const nav = target.closest('aside.side .nav');
      if (nav && (nav.textContent ?? '').replace(/\s+/g, ' ').trim() === 'Domains') {
        backToList();
      }
    }
    document.addEventListener('click', handleClick, true);
    return () => document.removeEventListener('click', handleClick, true);
  }, [detailId, backToList]);

  async function refreshDomains(): Promise<void> {
    const result = await request<DomainList>('/api/domains');
    if (!result.ok) {
      setLoadError(result.message);
      return;
    }
    setLoadError(null);
    setDomains(result.data.items);
    setCfAccountId(result.data.cloudflare_account_id ?? null);
    setCfZoneId(result.data.cloudflare_zone_id ?? null);
    if (detailId && !result.data.items.some(item => item.id === detailId)) {
      window.history.replaceState({}, '', '/admin/domains');
      setDetailId(null);
    }
  }

  async function loadRecords(id: string): Promise<void> {
    setRecordsBusy(id);
    setRecordsError(current => {
      if (!(id in current)) return current;
      const next = {...current};
      delete next[id];
      return next;
    });
    const result = await request<RecordsResponse>(`/api/domains/${id}/records`);
    setRecordsBusy(current => (current === id ? null : current));
    if (!result.ok) {
      setRecordsError(current => ({...current, [id]: result.message}));
      return;
    }
    setRecords(current => ({...current, [id]: result.data}));
  }

  // Load the generated records when a domain's detail view opens (deep link,
  // reload, row click or right after adding a domain).
  useEffect(() => {
    if (!detailId) return;
    if (records[detailId] || recordsError[detailId] || recordsBusy === detailId) return;
    void loadRecords(detailId);
    // loadRecords is stable enough for this guarded fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailId, records, recordsError, recordsBusy]);

  /** Opens the centered Add domain modal with a clean form. */
  function openAdd(): void {
    setHostname('');
    setZoneId('');
    setAddError(null);
    setAddOpen(true);
  }

  function closeAdd(): void {
    if (addBusy) return;
    setAddOpen(false);
    setAddError(null);
  }

  // `/admin/domains?add=1` (the Admin "Add domain" action) auto-opens the modal
  // once the role is known. Strip `add` so refresh stays on the list.
  useEffect(() => {
    if (loading) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('add') !== '1') return;
    params.delete('add');
    const search = params.toString();
    window.history.replaceState({}, '', `/admin/domains${search.length > 0 ? `?${search}` : ''}`);
    if (canWrite) {
      openAdd();
    } else {
      setNotice({tone: 'warn', text: 'Only the owner can add domains.'});
    }
    // Only runs when loading finishes; `role` is what canWrite derives from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, role]);

  async function addDomain(): Promise<void> {
    const name = hostname.trim();
    if (name.length === 0) {
      setAddError('Enter the domain you want to receive mail for (e.g. example.com).');
      return;
    }
    setAddBusy(true);
    setAddError(null);
    setNotice(null);
    const result = await request<{domain: DomainSummary; records: DnsRecord[]}>('/api/domains', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        hostname: name,
        ...(zoneId.trim().length > 0 ? {zone_id: zoneId.trim()} : {}),
      }),
    });
    setAddBusy(false);
    if (!result.ok) {
      setAddError(result.message);
      return;
    }
    const created = result.data.domain;
    setHostname('');
    setZoneId('');
    setAddOpen(false);
    setDomains(current => [created, ...current.filter(item => item.id !== created.id)]);
    setNotice({
      tone: 'ok',
      text: `${created.hostname} added. Publish the four records below, then click Check DNS.`,
    });
    // Open the new domain's separate detail view so the records are right there.
    window.history.pushState({axView: 'domain', fromList: true}, '', domainDetailUrl(created.id));
    setDetailId(created.id);
  }

  async function applyDomain(id: string): Promise<void> {
    if (busy) return;
    setBusy({id, action: 'apply'});
    setNotice(null);
    const result = await request<ApplyResponse>(`/api/domains/${id}/apply`, {method: 'POST'});
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setApplied(current => ({...current, [id]: result.data}));
    setRecords(current => ({
      ...current,
      [id]: {
        domain: result.data.domain,
        records: result.data.records,
        apply_mode: result.data.mode,
        cloudflare_configured: result.data.cloudflare_configured,
        instructions: result.data.instructions,
      },
    }));
    setDomains(current => current.map(domain => (domain.id === id ? result.data.domain : domain)));
    setNotice({
      tone: result.data.warning || result.data.conflicts.length > 0 ? 'warn' : 'ok',
      text: result.data.warning ?? result.data.detail,
    });
  }

  async function verifyDomain(id: string): Promise<void> {
    if (busy) return;
    setBusy({id, action: 'verify'});
    setNotice(null);
    const result = await request<VerifyResponse>(`/api/domains/${id}/verify`, {method: 'POST'});
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setVerified(current => ({...current, [id]: result.data}));
    setDomains(current =>
      current.map(domain =>
        domain.id === id
          ? {...domain, verified: result.data.verified, verified_at: result.data.verified_at}
          : domain,
      ),
    );
    setNotice({tone: result.data.verified ? 'ok' : 'warn', text: result.data.message});
  }

  async function removeDomain(id: string): Promise<void> {
    const target = domains.find(domain => domain.id === id);
    if (!target || busy) return;
    setBusy({id, action: 'delete'});
    setNotice(null);
    const result = await request<{ok: boolean; deleted: string}>(`/api/domains/${id}`, {
      method: 'DELETE',
    });
    setBusy(null);
    if (!result.ok) {
      setConfirmDelete(null);
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setConfirmDelete(null);
    setDomains(current => current.filter(domain => domain.id !== id));
    setRecords(current => withoutKey(current, id));
    setRecordsError(current => withoutKey(current, id));
    setApplied(current => withoutKey(current, id));
    setVerified(current => withoutKey(current, id));
    setNotice({
      tone: 'ok',
      text: `${target.hostname} removed. Its DNS records were left untouched.`,
    });
    // Back to the list; replace the detail entry so browser Back does not
    // reopen the deleted domain.
    window.history.replaceState({}, '', '/admin/domains');
    setDetailId(null);
    await refreshDomains();
  }

  async function copy(text: string, key: string): Promise<void> {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(current => (current === key ? null : current)), 1400);
    } catch {
      setNotice({tone: 'warn', text: 'Clipboard is not available in this browser — copy the value by hand.'});
    }
  }

  const filtered = domains.filter(domain => {
    if (filter === 'verified') return domain.verified;
    if (filter === 'pending') return !domain.verified;
    return true;
  });
  const verifiedCount = domains.filter(domain => domain.verified).length;
  const pendingCount = domains.length - verifiedCount;
  const detailDomain = detailId ? (domains.find(domain => domain.id === detailId) ?? null) : null;

  const backButton = (
    <button type="button" className="ax-back" data-action="back-to-domains" onClick={backToList}>
      <ArrowLeft size={14} strokeWidth={1.8} aria-hidden />
      Back to Domains
    </button>
  );

  function renderDetail() {
    if (!detailDomain) {
      return (
        <div data-domain-detail="missing">
          <div className="adminhead ax-head">
            <div className="ax-head-main">
              {backButton}
              <div className="ax-head-title">
                <h1>{loadError ? 'Domains unavailable' : loading ? 'Domain' : 'Domain not found'}</h1>
              </div>
              <p className="ax-sub">
                {loadError
                  ? 'The domains list could not be loaded.'
                  : loading
                    ? 'Loading the domain…'
                    : 'This domain may have been removed, or the link is out of date.'}
              </p>
            </div>
          </div>
          <div className="ax-body">
            {loadingView && !loadError ? (
              <div className="ax-loading" role="status">
                <span className="ax-spin" aria-hidden />
                Loading domain…
              </div>
            ) : loadError ? (
              <div className="ax-empty" role="alert">
                <span className="ax-empty-icon ax-empty-icon-error">
                  <AlertTriangle size={18} strokeWidth={1.8} aria-hidden />
                </span>
                <h2>Couldn&apos;t load domains</h2>
                <p>{loadError} Check that the server is running, then try again.</p>
                <div className="ax-empty-actions">
                  <button type="button" className="btn primary sm" onClick={() => void refreshDomains()}>
                    <RotateCw size={14} strokeWidth={1.7} aria-hidden />
                    Try again
                  </button>
                </div>
              </div>
            ) : (
              <div className="ax-empty" data-empty="domain-not-found">
                <span className="ax-empty-icon">
                  <Globe size={18} strokeWidth={1.8} aria-hidden />
                </span>
                <h2>Domain not found</h2>
                <p>
                  No domain matches this link. It may have been removed, or the link is out of date.
                  Go back to the list to pick a domain.
                </p>
                <div className="ax-empty-actions">
                  <button
                    type="button"
                    className="btn primary sm"
                    data-action="back-to-domains-empty"
                    onClick={backToList}>
                    <ArrowLeft size={14} strokeWidth={1.8} aria-hidden />
                    Back to Domains
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      );
    }

    const domain = detailDomain;
    const info = records[domain.id];
    const recs = info?.records ?? [];
    const applyResult = applied[domain.id];
    const verifyResult = verified[domain.id];
    const rowBusy = busy?.id === domain.id ? busy.action : null;
    const recError = recordsError[domain.id];
    const recordsLoading = recordsBusy === domain.id || (recs.length === 0 && !recError && !info);
    const conflictKeys = new Set((applyResult?.conflicts ?? []).map(item => recordKey(item.record)));
    const effectiveZone = domain.zone_id ?? (cfZoneId ? `${cfZoneId} (env)` : 'manual');

    return (
      <div data-domain-detail={domain.id}>
        <div className="adminhead ax-head">
          <div className="ax-head-main">
            {backButton}
            <div className="ax-head-title">
              <h1>{domain.hostname}</h1>
              <span className={`badge ${domain.verified ? 'ok' : 'warn'}`}>
                {domain.verified ? (
                  <Check size={10} strokeWidth={2} aria-hidden />
                ) : (
                  <CircleAlert size={10} strokeWidth={2} aria-hidden />
                )}
                {domain.verified ? 'verified' : 'pending'}
              </span>
              {domain.can_apply ? <span className="badge info">cloudflare</span> : null}
            </div>
            <p className="ax-sub">
              Receiving domain · MX <b>{domain.mx_target}</b> · DKIM selector{' '}
              <b>{domain.dkim_selector}</b>
            </p>
          </div>
          <div className="ax-head-actions">
            <button
              type="button"
              className="btn primary sm"
              data-action="apply-domain"
              disabled={!canWrite || busy !== null}
              title={
                !canWrite
                  ? 'Only the owner can apply records'
                  : domain.can_apply
                    ? 'Create the missing records in Cloudflare, or show them for manual setup'
                    : 'Show the records and instructions for manual setup'
              }
              onClick={() => void applyDomain(domain.id)}>
              <Cloud size={14} strokeWidth={1.7} aria-hidden />
              {rowBusy === 'apply' ? 'Applying…' : 'Apply records'}
            </button>
            <button
              type="button"
              className="btn secondary sm"
              data-action="verify-domain"
              disabled={!canWrite || busy !== null}
              title={!canWrite ? 'Only the owner can check DNS' : "Check this domain's MX record with DNS"}
              onClick={() => void verifyDomain(domain.id)}>
              <RotateCw size={14} strokeWidth={1.7} aria-hidden />
              {rowBusy === 'verify' ? 'Checking…' : 'Check DNS'}
            </button>
            <a
              className="btn secondary sm ax-link-btn"
              data-action="open-cloudflare"
              href={cloudflareDnsUrl(domain)}
              target="_blank"
              rel="noreferrer"
              title="Open this zone's DNS records in the Cloudflare dashboard">
              Open Cloudflare ↗
            </a>
            {!canWrite ? <span className="badge">read only</span> : null}
          </div>
        </div>

        {notice ? <NoticeBanner notice={notice} onDismiss={() => setNotice(null)} /> : null}
        {loadError ? (
          <NoticeBanner notice={{tone: 'error', text: loadError}} onDismiss={() => setLoadError(null)} />
        ) : null}
        {!canWrite ? (
          <div className="ax-notice" data-readonly-note>
            <span className="ax-notice-text">
              Read-only: only the owner can add, apply, verify or delete domains. You can still
              view the setup details and copy the DNS records.
            </span>
          </div>
        ) : null}

        <div className="ax-detail">
          <div className="ax-detail-grid">
            <div className="ax-col">
              <section className="ax-card" aria-labelledby="ax-domain-records">
                <div className="ax-card-head">
                  <div>
                    <h2 className="ax-card-title" id="ax-domain-records">
                      <Globe size={14} strokeWidth={1.7} aria-hidden />
                      DNS records
                    </h2>
                    <p className="ax-card-sub">
                      Publish these four records at your DNS host, then click <b>Check DNS</b>.
                      Names are relative to <b>{domain.hostname}</b>
                      {recs[0] ? <> (full name for the MX: {recs[0].fqdn})</> : null}. The MX target{' '}
                      <b>{domain.mx_target}</b> must resolve to this server.
                    </p>
                  </div>
                  <div className="ax-card-tools">
                    {info ? (
                      <span className={`badge ${info.apply_mode === 'cloudflare' ? 'info' : 'warn'}`}>
                        {info.apply_mode}
                      </span>
                    ) : null}
                    {applyResult?.warning ? <span className="badge warn">apply failed</span> : null}
                    <button
                      type="button"
                      className="btn ghost sm"
                      data-action="copy-all-records"
                      disabled={recs.length === 0}
                      title="Copy every record as type, name, content (tab-separated)"
                      onClick={() => {
                        const text = recs
                          .map(record => `${record.type}\t${record.fqdn}\t${record.value}`)
                          .join('\n');
                        void copy(text, `all:${domain.id}`);
                      }}>
                      {copied === `all:${domain.id}` ? (
                        <>
                          <Check size={13} strokeWidth={1.7} aria-hidden />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy size={13} strokeWidth={1.7} aria-hidden />
                          Copy all
                        </>
                      )}
                    </button>
                    <a
                      className="btn ghost sm ax-link-btn"
                      href={cloudflareDnsUrl(domain)}
                      target="_blank"
                      rel="noreferrer"
                      title="Open this zone's DNS records in the Cloudflare dashboard">
                      Open Cloudflare ↗
                    </a>
                  </div>
                </div>
                <div className="ax-card-body">
                  {recordsLoading ? (
                    <div className="ax-loading" role="status">
                      <span className="ax-spin" aria-hidden />
                      Loading DNS records…
                    </div>
                  ) : recError ? (
                    <div className="ax-inline-error" role="alert">
                      Could not load the records for this domain: {recError}
                      <button
                        type="button"
                        className="btn secondary sm"
                        data-action="retry-records"
                        onClick={() => void loadRecords(domain.id)}>
                        Try again
                      </button>
                    </div>
                  ) : recs.length === 0 ? (
                    <div className="ax-inline-error">
                      No DNS records were returned for this domain.
                      <button
                        type="button"
                        className="btn secondary sm"
                        data-action="retry-records"
                        onClick={() => void loadRecords(domain.id)}>
                        Load records
                      </button>
                    </div>
                  ) : (
                    <div className="ax-records" data-records>
                      <div className="ax-rec-head" aria-hidden="true">
                        <span>Purpose</span>
                        <span>Type</span>
                        <span>Name</span>
                        <span>Content</span>
                        <span>TTL</span>
                        <span />
                      </div>
                      {recs.map(record => {
                        const key = recordKey(record);
                        const conflict = conflictKeys.has(key);
                        const conflictItem = applyResult?.conflicts.find(
                          item => recordKey(item.record) === key,
                        );
                        return (
                          <div key={key} className="ax-record-row" data-record={key}>
                            <span className="ax-rec-purpose">
                              <span className="badge">{record.purpose}</span>
                              {conflict ? <span className="badge warn">conflict</span> : null}
                            </span>
                            <span className="ax-rec-type">
                              {record.type}
                              {record.type === 'MX' && record.priority !== undefined ? (
                                <span className="ax-muted"> {record.priority}</span>
                              ) : null}
                            </span>
                            <span
                              className="ax-rec-name"
                              data-label="Name"
                              style={MONO}
                              title={record.fqdn}>
                              {record.name}
                            </span>
                            <span className="ax-rec-value" data-label="Content" style={MONO}>
                              {record.value}
                            </span>
                            <span className="ax-rec-ttl" data-label="TTL">
                              {record.ttl}
                            </span>
                            <span className="ax-rec-copy">
                              <button
                                type="button"
                                className="btn ghost sm"
                                data-action="copy-record"
                                aria-label={`Copy ${record.purpose} ${record.type} value`}
                                title={`Copy the ${record.purpose} value`}
                                onClick={() => void copy(record.value, key)}>
                                {copied === key ? (
                                  <>
                                    <Check size={13} strokeWidth={1.7} aria-hidden />
                                    Copied
                                  </>
                                ) : (
                                  <>
                                    <Copy size={13} strokeWidth={1.7} aria-hidden />
                                    Copy
                                  </>
                                )}
                              </button>
                            </span>
                            {conflict && conflictItem ? (
                              <span className="ax-rec-conflict">
                                Left unchanged — existing content:{' '}
                                {conflictItem.existing.map(item => item.content).join(' / ')}
                              </span>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {info && info.instructions.length > 0 ? (
                    <div className="ax-rec-notes">
                      <ol>
                        {info.instructions.map(line => (
                          <li key={line}>{line}</li>
                        ))}
                      </ol>
                    </div>
                  ) : null}

                  {applyResult ? (
                    <div
                      className={`ax-result${applyResult.warning || applyResult.conflicts.length > 0 ? ' ax-result-warn' : ''}`}
                      data-result="apply">
                      <b>Apply:</b> {applyResult.detail}
                      {applyResult.warning ? (
                        <>
                          {' '}
                          <b>{applyResult.warning}</b>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  {verifyResult ? (
                    <div
                      className={`ax-result${verifyResult.verified ? '' : ' ax-result-error'}`}
                      data-result="verify">
                      <b>Check DNS:</b> {verifyResult.message}
                      {verifyResult.actual.length > 0 ? (
                        <>
                          {' '}
                          Resolver saw:{' '}
                          {verifyResult.actual
                            .map(entry => `${entry.exchange} ${entry.priority}`)
                            .join(', ')}
                          .
                        </>
                      ) : null}
                    </div>
                  ) : null}

                  <p className="ax-hint">
                    After Check DNS passes, create mailboxes for this domain in{' '}
                    <button
                      type="button"
                      className="ax-inline-link"
                      onClick={() => navigate('/admin')}>
                      Admin → Mailboxes
                    </button>
                    .
                  </p>
                </div>
              </section>
            </div>

            <div className="ax-col">
              <section className="ax-card" aria-labelledby="ax-domain-setup">
                <div className="ax-card-head">
                  <div>
                    <h2 className="ax-card-title" id="ax-domain-setup">
                      <ShieldCheck size={14} strokeWidth={1.7} aria-hidden />
                      Setup details
                    </h2>
                    <p className="ax-card-sub">Everything DinoMail knows about this domain.</p>
                  </div>
                </div>
                <div className="ax-card-body">
                  <div className="ax-info-list">
                    <div className="ax-info-row">
                      <span className="ax-info-key">Status</span>
                      <span className="ax-info-val">
                        <span className={`badge ${domain.verified ? 'ok' : 'warn'}`}>
                          {domain.verified ? 'verified' : 'pending'}
                        </span>
                      </span>
                    </div>
                    <div className="ax-info-row">
                      <span className="ax-info-key">MX target</span>
                      <span className="ax-info-val">{domain.mx_target}</span>
                    </div>
                    <div className="ax-info-row">
                      <span className="ax-info-key">DKIM selector</span>
                      <span className="ax-info-val">{domain.dkim_selector}</span>
                    </div>
                    <div className="ax-info-row">
                      <span className="ax-info-key">DKIM key</span>
                      <span className="ax-info-val">RSA-2048</span>
                    </div>
                    <div className="ax-info-row">
                      <span className="ax-info-key">Zone id</span>
                      <span className="ax-info-val" data-domain-zone>
                        {effectiveZone}
                      </span>
                    </div>
                    <div className="ax-info-row">
                      <span className="ax-info-key">Added</span>
                      <span className="ax-info-val">{timeLabel(domain.created_at)}</span>
                    </div>
                    <div className="ax-info-row">
                      <span className="ax-info-key">Verified</span>
                      <span className="ax-info-val">
                        {domain.verified_at ? timeLabel(domain.verified_at) : 'not yet'}
                      </span>
                    </div>
                  </div>
                  {info ? (
                    <p className="ax-hint">
                      Apply mode: <b>{info.apply_mode}</b>.{' '}
                      {info.apply_mode === 'cloudflare'
                        ? 'Apply creates missing records in Cloudflare; existing records are never overwritten.'
                        : 'Cloudflare is not configured: Apply returns the records and instructions for manual entry, then Check DNS verifies MX.'}
                    </p>
                  ) : null}
                  {!domain.can_apply ? (
                    <p className="ax-hint">
                      Cloudflare is not configured for this domain: Apply shows the records for
                      manual entry, then Check DNS checks them with DNS.
                    </p>
                  ) : null}
                </div>
              </section>

              {canWrite ? (
                <section className="ax-card ax-danger" aria-labelledby="ax-domain-danger">
                  <div className="ax-card-head">
                    <div>
                      <h2 className="ax-card-title" id="ax-domain-danger">
                        <AlertTriangle size={14} strokeWidth={1.7} aria-hidden />
                        Delete domain
                      </h2>
                      <p className="ax-card-sub">
                        Removes <b>{domain.hostname}</b> from this installation and drops its
                        stored DKIM key pair. DNS records at your provider are left untouched, and
                        existing mailboxes and messages are kept.
                      </p>
                    </div>
                  </div>
                  <div className="ax-card-body">
                    <div className="ax-actions">
                      <button
                        type="button"
                        className="btn danger-ghost sm"
                        data-action="delete-domain"
                        disabled={busy !== null}
                        title="Delete this domain from DinoMail"
                        onClick={() => setConfirmDelete(domain)}>
                        <Trash2 size={14} strokeWidth={1.7} aria-hidden />
                        {rowBusy === 'delete' ? 'Deleting…' : 'Delete domain'}
                      </button>
                    </div>
                  </div>
                </section>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  function renderList() {
    return (
      <>
        <div className="adminhead ax-head">
          <div className="ax-head-main">
            <div className="ax-head-title">
              <h1>Domains</h1>
              <span className="count">{domains.length}</span>
            </div>
            <p className="ax-sub">
              Add receiving domains, publish their DNS records and check MX.
            </p>
          </div>
          <div className="ax-head-actions">
            <button
              type="button"
              className="btn secondary sm"
              data-action="refresh-domains"
              title="Reload the domains list"
              onClick={() => void refreshDomains()}>
              <RotateCw size={14} strokeWidth={1.7} aria-hidden />
              Refresh
            </button>
            {canWrite ? (
              <button
                type="button"
                className="btn primary sm"
                data-action="add-domain"
                onClick={openAdd}>
                <Plus size={14} strokeWidth={1.7} aria-hidden />
                Add domain
              </button>
            ) : (
              <span className="badge">read only</span>
            )}
          </div>
        </div>

        <Quicklinks cloudflareAccountId={cfAccountId} cloudflareZoneId={cfZoneId} />

        {notice ? <NoticeBanner notice={notice} onDismiss={() => setNotice(null)} /> : null}
        {loadError && domains.length > 0 ? (
          <NoticeBanner notice={{tone: 'error', text: loadError}} onDismiss={() => setLoadError(null)} />
        ) : null}

        <div className="ax-toolbar">
          <div className="chips" role="group" aria-label="Filter domains">
            {(['all', 'verified', 'pending'] as const).map(value => {
              const count = value === 'all' ? domains.length : value === 'verified' ? verifiedCount : pendingCount;
              return (
                <button
                  key={value}
                  type="button"
                  className={`chip${filter === value ? ' on' : ''}`}
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}>
                  {value === 'all' ? 'All' : value === 'verified' ? 'Verified' : 'Pending'}
                  <span className="ax-chip-count">{count}</span>
                </button>
              );
            })}
          </div>
          <span className="ax-summary" data-domain-summary>
            <b>{domains.length}</b> {domains.length === 1 ? 'domain' : 'domains'} ·{' '}
            <b>{verifiedCount}</b> verified · <b>{pendingCount}</b> pending
          </span>
        </div>

        <div className="roster ax-roster">
          {loadingView && !loadError ? (
            <div className="ax-loading" role="status">
              <span className="ax-spin" aria-hidden />
              Loading domains…
            </div>
          ) : loadError && domains.length === 0 ? (
            <div className="ax-empty" role="alert">
              <span className="ax-empty-icon ax-empty-icon-error">
                <AlertTriangle size={18} strokeWidth={1.8} aria-hidden />
              </span>
              <h2>Couldn&apos;t load domains</h2>
              <p>{loadError} Check that the server is running, then try again.</p>
              <div className="ax-empty-actions">
                <button type="button" className="btn primary sm" onClick={() => void refreshDomains()}>
                  <RotateCw size={14} strokeWidth={1.7} aria-hidden />
                  Try again
                </button>
              </div>
            </div>
          ) : domains.length === 0 ? (
            <div className="ax-empty" data-empty="domains">
              <span className="ax-empty-icon">
                <Globe size={18} strokeWidth={1.8} aria-hidden />
              </span>
              <h2>No domains yet</h2>
              <p>
                Add the domain you receive mail for. DinoMail generates the MX, SPF, DKIM and DMARC
                records and checks them for you.
              </p>
              <div className="ax-empty-actions">
                {canWrite ? (
                  <button
                    type="button"
                    className="btn primary sm"
                    data-action="add-domain-empty"
                    onClick={openAdd}>
                    <Plus size={14} strokeWidth={1.7} aria-hidden />
                    Add domain
                  </button>
                ) : (
                  <span className="ax-hint">Only the owner can add domains.</span>
                )}
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <div className="ax-empty" data-empty="domains-filter">
              <span className="ax-empty-icon">
                <Globe size={18} strokeWidth={1.8} aria-hidden />
              </span>
              <h2>No {filter} domains</h2>
              <p>Nothing matches this filter right now.</p>
              <div className="ax-empty-actions">
                <button
                  type="button"
                  className="btn secondary sm"
                  onClick={() => setFilter('all')}>
                  Show all domains
                </button>
              </div>
            </div>
          ) : (
            <div className="mtable ax-domains">
              <div className="mhead ax-row-head">
                <span>Hostname</span>
                <span>Status</span>
                <span>DKIM selector</span>
                <span>Added</span>
                <span />
              </div>
              {filtered.map(domain => (
                <a
                  key={domain.id}
                  className="mrow2 ax-row-link ax-domain-row"
                  data-domain-row={domain.hostname}
                  data-domain-id={domain.id}
                  href={domainDetailUrl(domain.id)}
                  title={`Manage ${domain.hostname}`}
                  onClick={event => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                      return;
                    }
                    event.preventDefault();
                    openDomain(domain);
                  }}>
                  <div className="mcell ax-dom-host">
                    <div style={{minWidth: 0}}>
                      <div className="nm2">{domain.hostname}</div>
                      <div className="ow2 ax-dom-mx" style={{marginTop: 1, display: 'flex', alignItems: 'center', gap: 4}}>
                        MX
                        <ArrowRight size={10} strokeWidth={1.7} aria-hidden />
                        {domain.mx_target}
                      </div>
                    </div>
                  </div>
                  <span className={`badge ax-dom-status ${domain.verified ? 'ok' : 'warn'}`}>
                    {domain.verified ? (
                      <Check size={10} strokeWidth={2} aria-hidden />
                    ) : (
                      <CircleAlert size={10} strokeWidth={2} aria-hidden />
                    )}
                    {domain.verified ? 'verified' : 'pending'}
                  </span>
                  <span className="badge ax-dom-dkim" title="DKIM selector">
                    {domain.dkim_selector}
                  </span>
                  <span className="ax-dom-added" data-label="Added">
                    {dateLabel(domain.created_at)}
                  </span>
                  <span className="ax-row-cta" aria-hidden="true">
                    Manage
                    <ChevronRight size={14} strokeWidth={1.8} />
                  </span>
                </a>
              ))}
            </div>
          )}
        </div>
      </>
    );
  }

  return (
    <div className="admin" ref={rootRef} data-admin-view={detailId ? 'domain-detail' : 'domains'}>
      {detailId ? renderDetail() : renderList()}

      {addOpen ? (
        <Modal
          name="add-domain"
          title="Add domain"
          subtitle="Onboard a domain this installation receives mail for."
          size="sm"
          busy={addBusy}
          onClose={closeAdd}
          footer={
            <>
              <button
                type="button"
                className="btn primary sm"
                data-action="submit-add-domain"
                disabled={addBusy || !canWrite}
                onClick={() => void addDomain()}>
                {addBusy ? 'Adding…' : 'Add domain'}
              </button>
              <div className="spacer" />
              <button
                type="button"
                className="btn secondary sm"
                disabled={addBusy}
                onClick={closeAdd}>
                Cancel
              </button>
            </>
          }>
          {!canWrite ? (
            <div style={{fontSize: 12, color: 'var(--ink3)', marginBottom: 10, lineHeight: 1.5}}>
              Only the owner can add domains. You can still inspect the domains below.
            </div>
          ) : null}
          <div style={ROW}>
            <label style={LABEL} htmlFor="domain-hostname">
              Hostname
            </label>
            <input
              id="domain-hostname"
              autoFocus
              style={FIELD}
              value={hostname}
              disabled={addBusy || !canWrite}
              placeholder="example.com"
              autoComplete="off"
              onChange={event => setHostname(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') void addDomain();
              }}
            />
          </div>
          <div style={ROW}>
            <label style={LABEL} htmlFor="domain-zone">
              Cloudflare zone id (optional)
            </label>
            <input
              id="domain-zone"
              style={FIELD}
              value={zoneId}
              disabled={addBusy || !canWrite}
              placeholder="or set CLOUDFLARE_ZONE_ID"
              autoComplete="off"
              onChange={event => setZoneId(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') void addDomain();
              }}
            />
          </div>
          <div className="tiny" style={{lineHeight: 1.55}}>
            Adding a domain generates its RSA-2048 DKIM key pair on the server. The private key
            never leaves the server. Leave the zone id empty to capture{' '}
            <b style={{color: 'var(--ink2)'}}>CLOUDFLARE_ZONE_ID</b> at add time.
          </div>
          {addError ? (
            <div style={{fontSize: 12, color: 'var(--error)', marginTop: 8, lineHeight: 1.5}}>
              {addError}
            </div>
          ) : null}
        </Modal>
      ) : null}

      {confirmDelete ? (
        <Modal
          name="delete-domain"
          title="Delete domain?"
          subtitle={confirmDelete.hostname}
          size="sm"
          busy={busy?.action === 'delete'}
          onClose={() => {
            if (busy === null) setConfirmDelete(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn danger sm"
                data-action="confirm-delete-domain"
                disabled={busy !== null}
                onClick={() => void removeDomain(confirmDelete.id)}>
                <Trash2 size={14} strokeWidth={1.7} aria-hidden />
                {busy?.action === 'delete' ? 'Deleting…' : 'Delete domain'}
              </button>
              <div className="spacer" />
              <button
                type="button"
                className="btn secondary sm"
                data-action="cancel-delete-domain"
                disabled={busy?.action === 'delete'}
                onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
            </>
          }>
          <div className="ax-confirm">
            <span className="ax-confirm-icon" aria-hidden="true">
              <AlertTriangle size={18} strokeWidth={1.8} />
            </span>
            <div className="ax-confirm-body">
              <p className="ax-confirm-lead">
                This removes <b>{confirmDelete.hostname}</b> from DinoMail and deletes its stored
                DKIM key pair.
              </p>
              <p className="ax-hint">
                DNS records at your provider are <b>not</b> changed. Existing mailboxes and
                messages on this domain are kept, but new mail for this domain will no longer be
                routed here. This cannot be undone from the UI.
              </p>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
