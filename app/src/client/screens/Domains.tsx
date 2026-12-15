/**
 * Admin → Domains: onboarding the domains this installation receives mail for.
 *
 * Self-contained on purpose: the screen has no props and talks to /api/domains
 * itself (the App shell only decides that /admin/domains renders it). One flat
 * table of domains, inline add form, per-row Expand/Apply/Verify, the generated
 * MX/SPF/DKIM/DMARC records with copy buttons, and a side drawer with the
 * selected domain's setup details.
 *
 * Design language: existing classes from styles.css (.admin/.adminhead/.chips/
 * .chip/.roster/.mtable/.mhead/.mrow2/.mcell/.badge/.btn/.drawer/.rowline) plus
 * inline styles; flat rows, no cards.
 */

import {Fragment, useEffect, useState, type CSSProperties} from 'react';
import {ArrowRight, Check, ChevronDown, ChevronRight, CircleAlert, Copy, Plus} from 'lucide-react';
import {Modal} from '../Modal';
import {Quicklinks} from '../quicklinks';
import {cloudflareDnsUrl as buildCloudflareDnsUrl} from '../quicklinks';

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
  wordBreak: 'break-all',
  color: 'var(--ink2)',
};

const ROW: CSSProperties = {marginBottom: 10};

/** Domain row columns: hostname, status, DKIM, records, actions, chevron. */
const GRID = 'minmax(170px,1.5fr) 104px 88px minmax(100px,1fr) 150px 28px';

/** Record row columns: purpose, type, name, content, TTL, copy. */
const RECORD_GRID = '76px 46px minmax(104px,1fr) minmax(190px,1.8fr) 44px 62px';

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

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = {...record};
  delete next[key];
  return next;
}

function noticeBadge(tone: Notice['tone']): {className: string; style?: CSSProperties; label: string} {
  if (tone === 'ok') return {className: 'badge ok', label: 'ok'};
  if (tone === 'warn') return {className: 'badge warn', label: 'attention'};
  return {className: 'badge warn', style: {background: 'var(--err-bg)', color: 'var(--error)'}, label: 'error'};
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

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [records, setRecords] = useState<Record<string, RecordsResponse>>({});
  const [recordsBusy, setRecordsBusy] = useState<string | null>(null);
  const [busy, setBusy] = useState<{id: string; action: 'apply' | 'verify' | 'delete'} | null>(
    null,
  );
  const [applied, setApplied] = useState<Record<string, ApplyResponse>>({});
  const [verified, setVerified] = useState<Record<string, VerifyResponse>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  // `owner` is the only role the server lets write domains; admins get a
  // read-only view. Unknown role (failed /api/me) still shows the buttons —
  // the server is the real gate.
  const canWrite = role === null || role === 'owner';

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
    if (selectedId && !result.data.items.some(item => item.id === selectedId)) {
      setSelectedId(null);
    }
    if (expandedId && !result.data.items.some(item => item.id === expandedId)) {
      setExpandedId(null);
    }
  }

  async function loadRecords(id: string): Promise<void> {
    setRecordsBusy(id);
    const result = await request<RecordsResponse>(`/api/domains/${id}/records`);
    setRecordsBusy(current => (current === id ? null : current));
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setRecords(current => ({...current, [id]: result.data}));
  }

  function toggleExpanded(domain: DomainSummary): void {
    if (expandedId === domain.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(domain.id);
    setSelectedId(domain.id);
    if (!records[domain.id]) void loadRecords(domain.id);
  }

  function selectDomain(domain: DomainSummary): void {
    setSelectedId(domain.id);
    if (!records[domain.id]) void loadRecords(domain.id);
  }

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
  // once the role is known. Strip the query so refresh stays on the list.
  useEffect(() => {
    if (loading) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('add') !== '1') return;
    window.history.replaceState({}, '', '/admin/domains');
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
    setHostname('');
    setZoneId('');
    setAddOpen(false);
    setDomains(current => [result.data.domain, ...current]);
    setSelectedId(result.data.domain.id);
    setExpandedId(result.data.domain.id);
    setNotice({
      tone: 'ok',
      text: `${result.data.domain.hostname} added. Publish the four records below, then click Verify.`,
    });
    await loadRecords(result.data.domain.id);
  }

  async function applyDomain(id: string): Promise<void> {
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
    setNotice({
      tone: result.data.warning || result.data.conflicts.length > 0 ? 'warn' : 'ok',
      text: result.data.warning ?? result.data.detail,
    });
  }

  async function verifyDomain(id: string): Promise<void> {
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
    if (!target) return;
    const question = `Delete ${target.hostname} from this installation? The stored DKIM key is removed; DNS records are not touched.`;
    if (typeof window !== 'undefined' && !window.confirm(question)) return;
    setBusy({id, action: 'delete'});
    setNotice(null);
    const result = await request<{ok: boolean; deleted: string}>(`/api/domains/${id}`, {
      method: 'DELETE',
    });
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setDomains(current => current.filter(domain => domain.id !== id));
    setRecords(current => withoutKey(current, id));
    setApplied(current => withoutKey(current, id));
    setVerified(current => withoutKey(current, id));
    if (selectedId === id) setSelectedId(null);
    if (expandedId === id) setExpandedId(null);
    setNotice({tone: 'ok', text: `${target.hostname} removed.`});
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
  const selectedDomain = domains.find(domain => domain.id === selectedId) ?? null;
  const selectedInfo = selectedDomain ? records[selectedDomain.id] : undefined;
  const selectedVerify = selectedDomain ? verified[selectedDomain.id] : undefined;
  const badge = notice ? noticeBadge(notice.tone) : null;

  return (
    <div className="admin">
      <div className="adminhead" style={{flexWrap: 'wrap', rowGap: 8}}>
        <h1>Domains</h1>
        <span className="count">{domains.length}</span>
        <div className="spacer" />
        <Quicklinks cloudflareAccountId={cfAccountId} cloudflareZoneId={cfZoneId} />
        {canWrite ? (
          <button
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

      <div className="chips">
        {(['all', 'verified', 'pending'] as const).map(value => (
          <span
            key={value}
            className={`chip${filter === value ? ' on' : ''}`}
            style={{cursor: 'pointer'}}
            onClick={() => setFilter(value)}>
            {value === 'all' ? 'All' : value === 'verified' ? 'Verified' : 'Pending'}
          </span>
        ))}
      </div>

      {notice && badge ? (
        <div style={{display: 'flex', alignItems: 'center', gap: 8, margin: '0 26px 12px'}}>
          <span className={badge.className} style={badge.style}>
            {badge.label}
          </span>
          <span style={{fontSize: 12, color: 'var(--ink2)'}}>{notice.text}</span>
        </div>
      ) : null}

      {loadError ? (
        <div style={{display: 'flex', alignItems: 'center', gap: 8, margin: '0 26px 12px'}}>
          <span className="badge warn" style={{background: 'var(--err-bg)', color: 'var(--error)'}}>
            error
          </span>
          <span style={{fontSize: 12, color: 'var(--ink2)'}}>{loadError}</span>
        </div>
      ) : null}

      <div className="roster">
        <div className="mtable" style={{minWidth: 0}}>
          <div className="mhead" style={{gridTemplateColumns: GRID}}>
            <span>Hostname</span>
            <span>Status</span>
            <span>DKIM</span>
            <span>Records</span>
            <span>Setup</span>
            <span />
          </div>

          {loading ? (
            <div style={{padding: 16, fontSize: 12, color: 'var(--ink3)'}}>Loading domains…</div>
          ) : filtered.length === 0 ? (
            domains.length === 0 ? (
              <div style={{padding: 18, fontSize: 12, color: 'var(--ink3)', lineHeight: 1.6}}>
                <div>
                  No domains yet. Add the domain you receive mail for; DinoMail generates the MX,
                  SPF, DKIM and DMARC records and checks them for you.
                </div>
                {canWrite ? (
                  <button
                    className="btn primary sm"
                    data-action="add-domain-empty"
                    style={{marginTop: 10}}
                    onClick={openAdd}>
                    <Plus size={14} strokeWidth={1.7} aria-hidden />
                    Add domain
                  </button>
                ) : null}
              </div>
            ) : (
              <div style={{padding: 18, fontSize: 12, color: 'var(--ink3)', lineHeight: 1.6}}>
                No domains match this filter.
              </div>
            )
          ) : (
            filtered.map(domain => {
              const info = records[domain.id];
              const recs = info?.records ?? [];
              const applyResult = applied[domain.id];
              const verifyResult = verified[domain.id];
              const expanded = expandedId === domain.id;
              const rowBusy = busy?.id === domain.id ? busy.action : null;
              const conflictKeys = new Set((applyResult?.conflicts ?? []).map(item => recordKey(item.record)));

              return (
                <Fragment key={domain.id}>
                  <div
                    className="mrow2"
                    style={{gridTemplateColumns: GRID}}
                    onClick={() => toggleExpanded(domain)}>
                    <div className="mcell">
                      <div style={{minWidth: 0}}>
                        <div className="nm2">{domain.hostname}</div>
                        <div className="ow2" style={{marginTop: 1, display: 'flex', alignItems: 'center', gap: 4}}>
                          MX
                          <ArrowRight size={10} strokeWidth={1.7} aria-hidden />
                          {domain.mx_target}
                        </div>
                      </div>
                    </div>
                    <span className={`badge ${domain.verified ? 'ok' : 'warn'}`}>
                      {domain.verified ? (
                        <Check size={10} strokeWidth={2} aria-hidden />
                      ) : (
                        <CircleAlert size={10} strokeWidth={2} aria-hidden />
                      )}
                      {domain.verified ? 'verified' : 'pending'}
                    </span>
                    <span className="badge" title="DKIM selector">
                      {domain.dkim_selector}
                    </span>
                    <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                      {recs.length > 0 ? `${recs.length} records` : expanded ? 'loading…' : 'view'}
                    </span>
                    <span
                      style={{display: 'flex', gap: 6, justifyContent: 'flex-end'}}
                      onClick={event => event.stopPropagation()}>
                      <button
                        className="btn secondary sm"
                        disabled={!canWrite || busy !== null}
                        title="Create the records in Cloudflare, or show them for manual setup"
                        onClick={() => void applyDomain(domain.id)}>
                        {rowBusy === 'apply' ? 'Applying…' : 'Apply'}
                      </button>
                      <button
                        className="btn secondary sm"
                        disabled={!canWrite || busy !== null}
                        title="Check the domain's MX record with DNS"
                        onClick={() => void verifyDomain(domain.id)}>
                        {rowBusy === 'verify' ? 'Checking…' : 'Verify'}
                      </button>
                    </span>
                    <span className="iconbtn" style={{justifySelf: 'end'}}>
                      {expanded ? (
                        <ChevronDown size={15} strokeWidth={1.7} aria-hidden />
                      ) : (
                        <ChevronRight size={15} strokeWidth={1.7} aria-hidden />
                      )}
                    </span>
                  </div>

                  {expanded ? (
                    <div
                      style={{
                        borderBottom: '1px solid var(--line2)',
                        background: 'var(--muted-cell)',
                        padding: '10px 14px 12px',
                      }}
                      onClick={event => event.stopPropagation()}>
                      <div style={{display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8}}>
                        <span
                          style={{
                            fontSize: 10,
                            letterSpacing: '.1em',
                            textTransform: 'uppercase',
                            color: 'var(--ink3)',
                            fontWeight: 700,
                          }}>
                          DNS records
                        </span>
                        {info ? (
                          <span className={`badge ${info.apply_mode === 'cloudflare' ? 'ok' : 'warn'}`}>
                            {info.apply_mode}
                          </span>
                        ) : null}
                        {applyResult?.warning ? (
                          <span className="badge warn">apply failed</span>
                        ) : null}
                        <div className="spacer" />
                        {recordsBusy === domain.id ? (
                          <span style={{fontSize: 11, color: 'var(--ink3)'}}>Loading…</span>
                        ) : null}
                        <a
                          className="btn ghost sm"
                          style={{height: 24, padding: '0 7px', fontSize: 11, textDecoration: 'none'}}
                          href={cloudflareDnsUrl(domain)}
                          target="_blank"
                          rel="noreferrer"
                          title="Open this zone's DNS records in the Cloudflare dashboard">
                          Open Cloudflare ↗
                        </a>
                        <button
                          className="btn ghost sm"
                          style={{height: 24, padding: '0 7px', fontSize: 11}}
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
                      </div>

                      {recs.length === 0 && recordsBusy !== domain.id ? (
                        <div style={{fontSize: 12, color: 'var(--ink3)'}}>
                          Could not load the records for this domain.
                        </div>
                      ) : null}

                      {recs.length > 0 ? (
                        <>
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: RECORD_GRID,
                              gap: 10,
                              padding: '4px 0 7px',
                              fontSize: 9.5,
                              letterSpacing: '.08em',
                              textTransform: 'uppercase',
                              color: 'var(--ink3)',
                              fontWeight: 700,
                              borderBottom: '1px solid var(--line2)',
                            }}>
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
                              <div
                                key={key}
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: RECORD_GRID,
                                  gap: 10,
                                  alignItems: 'center',
                                  padding: '7px 0',
                                  borderBottom: '1px solid var(--line2)',
                                  fontSize: 11.5,
                                }}>
                                <span style={{display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'flex-start'}}>
                                  <span className="badge" style={{fontSize: 9.5}}>
                                    {record.purpose}
                                  </span>
                                  {conflict ? (
                                    <span className="badge warn" style={{fontSize: 9.5}}>
                                      conflict
                                    </span>
                                  ) : null}
                                </span>
                                <span style={{fontWeight: 650}}>
                                  {record.type}
                                  {record.type === 'MX' && record.priority !== undefined ? (
                                    <span style={{color: 'var(--ink3)', fontWeight: 500}}>
                                      {' '}
                                      {record.priority}
                                    </span>
                                  ) : null}
                                </span>
                                <span style={MONO} title={record.fqdn}>
                                  {record.name}
                                </span>
                                <span style={MONO}>{record.value}</span>
                                <span style={{color: 'var(--ink3)'}}>{record.ttl}</span>
                                <span style={{textAlign: 'right'}}>
                                  <button
                                    className="btn ghost sm"
                                    style={{height: 24, padding: '0 7px', fontSize: 11}}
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
                                  <span style={{gridColumn: '1 / -1', fontSize: 10.5, color: 'var(--error)'}}>
                                    Left unchanged — existing content:{' '}
                                    {conflictItem.existing.map(item => item.content).join(' / ')}
                                  </span>
                                ) : null}
                              </div>
                            );
                          })}

                          <div style={{marginTop: 8, fontSize: 11, color: 'var(--ink3)', lineHeight: 1.6}}>
                            <div>
                              Names are relative to <b style={{color: 'var(--ink2)'}}>{domain.hostname}</b>
                              {recs[0] ? <> (full name for the MX: {recs[0].fqdn})</> : null}. The MX target{' '}
                              <b style={{color: 'var(--ink2)'}}>{domain.mx_target}</b> must resolve to this
                              server.
                            </div>
                            {info && info.instructions.length > 0 ? (
                              <ol style={{margin: '6px 0 0', paddingLeft: 16}}>
                                {info.instructions.map(line => (
                                  <li key={line} style={{marginBottom: 2}}>
                                    {line}
                                  </li>
                                ))}
                              </ol>
                            ) : null}
                            {applyResult ? (
                              <div style={{marginTop: 6}}>
                                <b style={{color: 'var(--ink2)'}}>Apply:</b> {applyResult.detail}
                                {applyResult.warning ? (
                                  <div style={{color: 'var(--error)', marginTop: 2}}>
                                    {applyResult.warning}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                            {verifyResult ? (
                              <div style={{marginTop: 6, color: verifyResult.verified ? 'var(--ink2)' : 'var(--error)'}}>
                                <b>Verify:</b> {verifyResult.message}
                                {verifyResult.actual.length > 0 ? (
                                  <span>
                                    {' '}
                                    (resolver saw: {verifyResult.actual
                                      .map(entry => `${entry.exchange} ${entry.priority}`)
                                      .join(', ')})
                                  </span>
                                ) : null}
                              </div>
                            ) : null}
                            <div style={{marginTop: 6}}>
                              After Verify passes, create mailboxes for this domain in Admin →
                              Mailboxes.
                            </div>
                          </div>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </Fragment>
              );
            })
          )}
        </div>

        {selectedDomain ? (
          <aside className="drawer">
            <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
              <h3 style={{margin: 0}}>{selectedDomain.hostname}</h3>
              <span className={`badge ${selectedDomain.verified ? 'ok' : 'warn'}`}>
                {selectedDomain.verified ? (
                  <Check size={10} strokeWidth={2} aria-hidden />
                ) : (
                  <CircleAlert size={10} strokeWidth={2} aria-hidden />
                )}
                {selectedDomain.verified ? 'verified' : 'pending'}
              </span>
            </div>
            <div style={{fontSize: 11.5, color: 'var(--ink3)'}}>Receiving domain</div>
            <div style={{display: 'flex', gap: 6, margin: '10px 0', flexWrap: 'wrap'}}>
              <span className="badge">RSA-2048 DKIM</span>
              {selectedInfo ? (
                <span className={`badge ${selectedInfo.apply_mode === 'cloudflare' ? 'info' : 'warn'}`}>
                  {selectedInfo.apply_mode}
                </span>
              ) : null}
              {selectedDomain.can_apply ? <span className="badge ok">cloudflare</span> : null}
            </div>
            <div className="rowline">
              <span>MX target</span>
              <span>{selectedDomain.mx_target}</span>
            </div>
            <div className="rowline">
              <span>DKIM selector</span>
              <span>{selectedDomain.dkim_selector}</span>
            </div>
            <div className="rowline">
              <span>Zone id</span>
              <span style={{wordBreak: 'break-all', textAlign: 'right'}}>
                {selectedDomain.zone_id ?? (cfZoneId ? `${cfZoneId} (env)` : 'manual')}
              </span>
            </div>
            <div className="rowline">
              <span>Added</span>
              <span>{timeLabel(selectedDomain.created_at)}</span>
            </div>
            <div className="rowline">
              <span>Verified</span>
              <span>{selectedDomain.verified_at ? timeLabel(selectedDomain.verified_at) : 'not yet'}</span>
            </div>
            <div style={{display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap'}}>
              <button
                className="btn secondary sm"
                style={{flex: '1 1 112px', justifyContent: 'center', whiteSpace: 'nowrap'}}
                disabled={!canWrite || busy !== null}
                onClick={() => void applyDomain(selectedDomain.id)}>
                {busy?.id === selectedDomain.id && busy.action === 'apply' ? 'Applying…' : 'Apply records'}
              </button>
              <button
                className="btn secondary sm"
                style={{flex: '1 1 100px', justifyContent: 'center', whiteSpace: 'nowrap'}}
                disabled={!canWrite || busy !== null}
                onClick={() => void verifyDomain(selectedDomain.id)}>
                {busy?.id === selectedDomain.id && busy.action === 'verify' ? 'Checking…' : 'Check DNS'}
              </button>
              <a
                className="btn secondary sm"
                style={{flex: '1 1 100%', justifyContent: 'center', textDecoration: 'none', whiteSpace: 'nowrap'}}
                href={cloudflareDnsUrl(selectedDomain)}
                target="_blank"
                rel="noreferrer"
                title="Open this zone's DNS records in the Cloudflare dashboard">
                Open Cloudflare ↗
              </a>
            </div>
            {canWrite ? (
              <button
                className="btn sm"
                style={{width: '100%', justifyContent: 'center', marginTop: 8, background: 'var(--danger)', color: 'var(--on-danger)'}}
                disabled={busy !== null}
                onClick={() => void removeDomain(selectedDomain.id)}>
                {busy?.id === selectedDomain.id && busy.action === 'delete' ? 'Deleting…' : 'Delete domain'}
              </button>
            ) : (
              <div style={{marginTop: 10, fontSize: 11, color: 'var(--ink3)'}}>
                Only the owner can add, apply, verify or delete domains.
              </div>
            )}
            {selectedVerify ? (
              <div
                style={{
                  marginTop: 10,
                  fontSize: 11,
                  lineHeight: 1.5,
                  color: selectedVerify.verified ? 'var(--ink2)' : 'var(--error)',
                }}>
                {selectedVerify.message}
              </div>
            ) : null}
            {selectedDomain.can_apply ? null : (
              <div style={{marginTop: 10, fontSize: 11, color: 'var(--ink3)', lineHeight: 1.5}}>
                Cloudflare is not configured: apply shows the records for manual entry, then
                Verify checks them with DNS.
              </div>
            )}
          </aside>
        ) : null}
      </div>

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
    </div>
  );
}
