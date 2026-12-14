import {useCallback, useEffect, useState, type CSSProperties} from 'react';
import {Ban, CheckCircle2, Copy, KeyRound, Plus, RotateCw, UserPlus} from 'lucide-react';
import {navigate} from '../router';
import {
  createInvite,
  createPasswordReset,
  fetchAccountList,
  setAccountDisabled,
  type AccountLink,
  type AccountSummary,
} from '../settings-api';

/**
 * Admin → Accounts.
 *
 * Every app account is also a mailbox address in this store (the seed account,
 * accounts created from Admin → Mailboxes, invited members). This screen shows
 * them with their message counts and exposes the account lifecycle: invite,
 * password reset, disable/enable. One-time links are shown once for the admin to
 * share; sending them by email needs a configured outbound provider (the API
 * reports `emailSent` either way).
 *
 * Visual language is copied from screens/Admin.tsx: `.admin` page, `.chips`
 * filters, `.mtable`/`.mhead`/`.mrow2` flat rows, no cards.
 */

const MONO: CSSProperties = {
  fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
  fontSize: 11,
  wordBreak: 'break-all',
  color: 'var(--ink2)',
};

/** One grid template for header and rows so the columns always line up. */
const COLS = 'minmax(190px,1.6fr) minmax(110px,1fr) .55fr .55fr minmax(92px,.8fr) .6fr minmax(224px,auto)';

type Filter = 'all' | 'personal' | 'shared' | 'disabled';

const FILTERS: ReadonlyArray<{key: Filter; label: string}> = [
  {key: 'all', label: 'All'},
  {key: 'personal', label: 'Personal'},
  {key: 'shared', label: 'Shared'},
  {key: 'disabled', label: 'Disabled'},
];

type Busy = {kind: 'invite' | 'reset' | 'disable'; id: string} | null;

interface LinkState {
  kind: 'invite' | 'reset';
  email: string;
  url: string;
  emailSent: boolean;
  expiresAt: string;
}

interface Notice {
  tone: 'ok' | 'warn' | 'error';
  text: string;
}

function matchesFilter(account: AccountSummary, filter: Filter): boolean {
  switch (filter) {
    case 'personal':
      return account.roleType === 'personal' && !account.disabled;
    case 'shared':
      return account.roleType === 'shared' && !account.disabled;
    case 'disabled':
      return account.disabled;
    default:
      return true;
  }
}

function roleBadge(role: string): string {
  return role === 'owner' || role === 'admin' ? 'badge info' : 'badge';
}

function errorBadgeStyle(tone: Notice['tone']): CSSProperties | undefined {
  return tone === 'error' ? {background: '#FDECEC', color: 'var(--error)'} : undefined;
}

/**
 * Accounts admin screen. Mounted at `/admin/accounts` by the app shell with no
 * props; it fetches everything itself and re-reads the list after each mutation.
 */
export function AccountsAdminScreen() {
  const [accounts, setAccounts] = useState<AccountSummary[] | null>(null);
  const [sessionAccount, setSessionAccount] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<Busy>(null);
  const [link, setLink] = useState<LinkState | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const reload = useCallback(async (): Promise<AccountSummary[] | null> => {
    const result = await fetchAccountList();
    if (!result.ok) {
      setLoadError(result.message);
      return null;
    }
    setLoadError(null);
    const items = result.data.items ?? [];
    setAccounts(items);
    setSessionAccount(result.data.sessionAccount ?? null);
    return items;
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function invite(account: AccountSummary): Promise<void> {
    if (busy) return;
    setBusy({kind: 'invite', id: account.id});
    setNotice(null);
    const result = await createInvite(account.id);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    const data: AccountLink = result.data;
    const url = data.inviteUrl ?? '';
    setLink({
      kind: 'invite',
      email: data.email ?? account.email,
      url,
      emailSent: data.emailSent === true,
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    });
    setNotice({tone: 'ok', text: `Invite link created for ${data.email ?? account.email}.`});
  }

  async function reset(account: AccountSummary): Promise<void> {
    if (busy) return;
    setBusy({kind: 'reset', id: account.id});
    setNotice(null);
    const result = await createPasswordReset(account.id);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    const data: AccountLink = result.data;
    setLink({
      kind: 'reset',
      email: data.email ?? account.email,
      url: data.resetUrl ?? '',
      emailSent: data.emailSent === true,
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    });
    setNotice({tone: 'ok', text: `Reset link created for ${data.email ?? account.email}.`});
  }

  async function toggleDisabled(account: AccountSummary): Promise<void> {
    if (busy) return;
    setBusy({kind: 'disable', id: account.id});
    setNotice(null);
    const result = await setAccountDisabled(account.id, !account.disabled);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setNotice({
      tone: 'ok',
      text: `${account.email} ${account.disabled ? 'enabled' : 'disabled'}.`,
    });
    await reload();
  }

  const all = accounts ?? [];
  const visible = all.filter(account => matchesFilter(account, filter));
  const inviteBusy = busy?.kind === 'invite' ? busy.id : null;
  const resetBusy = busy?.kind === 'reset' ? busy.id : null;
  const disableBusy = busy?.kind === 'disable' ? busy.id : null;

  return (
    <div className="admin">
      <div className="adminhead">
        <h1>Accounts</h1>
        <span className="count">{all.length}</span>
        <div className="spacer" />
        <button className="btn secondary sm" onClick={() => void reload()}>
          <RotateCw size={14} strokeWidth={1.7} aria-hidden />
          Refresh
        </button>
        <button className="btn primary sm" onClick={() => navigate('/admin')}>
          <Plus size={14} strokeWidth={1.7} aria-hidden />
          New mailbox
        </button>
      </div>

      <div className="chips">
        {FILTERS.map(item => (
          <span
            key={item.key}
            className={`chip${filter === item.key ? ' on' : ''}`}
            onClick={() => setFilter(item.key)}>
            {item.label}
          </span>
        ))}
      </div>

      <div style={{padding: '0 26px 26px'}}>
        <div className="mtable" style={{minWidth: 900}}>
          <div className="mhead" style={{gridTemplateColumns: COLS}}>
            <span>Account</span>
            <span>Name</span>
            <span>Role</span>
            <span>Type</span>
            <span>Messages</span>
            <span>Status</span>
            <span />
          </div>

          {accounts === null && loadError === null ? (
            <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default'}}>
              <span style={{fontSize: 12, color: 'var(--ink3)'}}>Loading accounts…</span>
            </div>
          ) : null}

          {loadError ? (
            <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default'}}>
              <span style={{fontSize: 12, color: 'var(--error)'}}>{loadError}</span>
            </div>
          ) : null}

          {accounts !== null && !loadError && visible.length === 0 ? (
            <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default'}}>
              <span style={{fontSize: 12, color: 'var(--ink3)'}}>
                {all.length === 0
                  ? 'No accounts yet — create the first mailbox in Admin.'
                  : 'No accounts match this filter.'}
              </span>
            </div>
          ) : null}

          {visible.map(account => {
            const isSelf = account.id === sessionAccount;
            return (
              <div key={account.id} className="mrow2" style={{gridTemplateColumns: COLS, cursor: 'default'}}>
                <div className="mcell">
                  <span
                    className="av"
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 9,
                      background: account.disabled ? '#F0F0F1' : '#E9EEF7',
                      color: account.disabled ? 'var(--ink3)' : '#33507A',
                      display: 'grid',
                      placeItems: 'center',
                      fontSize: 10,
                      fontWeight: 700,
                      flex: 'none',
                    }}>
                    {(account.name || account.email).trim().slice(0, 2).toUpperCase() || '··'}
                  </span>
                  <div style={{minWidth: 0}}>
                    <div className="nm2" style={{wordBreak: 'break-all'}}>
                      {account.email}
                    </div>
                    {isSelf ? (
                      <div style={{fontSize: 10.5, color: 'var(--ink3)', marginTop: 1}}>this is you</div>
                    ) : null}
                  </div>
                </div>
                <span style={{fontSize: 12, color: 'var(--ink2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'}}>
                  {account.name || '—'}
                </span>
                <span className={roleBadge(account.role)}>{account.role}</span>
                <span className={`badge${account.roleType === 'shared' ? ' info' : ''}`}>{account.roleType}</span>
                <span style={{fontSize: 12, color: 'var(--ink2)'}}>
                  {account.counts.messages}
                  {account.counts.unread > 0 ? (
                    <span style={{color: 'var(--ink3)'}}> · {account.counts.unread} unread</span>
                  ) : null}
                </span>
                <span className={`badge ${account.disabled ? 'warn' : 'ok'}`}>
                  {account.disabled ? 'disabled' : 'active'}
                </span>
                <div style={{display: 'flex', gap: 4, justifySelf: 'end'}}>
                  {isSelf ? (
                    <span style={{fontSize: 11, color: 'var(--ink3)'}}>manage in Settings</span>
                  ) : (
                    <>
                      <button
                        className="btn ghost sm"
                        style={{height: 24, padding: '0 7px', fontSize: 11}}
                        disabled={busy !== null || account.disabled}
                        title={account.disabled ? 'Enable the account first' : 'Create a one-time invite link'}
                        onClick={() => void invite(account)}>
                        <UserPlus size={13} strokeWidth={1.7} aria-hidden />
                        {inviteBusy === account.id ? '…' : 'Invite'}
                      </button>
                      <button
                        className="btn ghost sm"
                        style={{height: 24, padding: '0 7px', fontSize: 11}}
                        disabled={busy !== null || account.disabled}
                        title={account.disabled ? 'Enable the account first' : 'Create a one-time password reset link'}
                        onClick={() => void reset(account)}>
                        <KeyRound size={13} strokeWidth={1.7} aria-hidden />
                        {resetBusy === account.id ? '…' : 'Reset'}
                      </button>
                      <button
                        className="btn ghost sm"
                        style={{height: 24, padding: '0 7px', fontSize: 11, color: account.disabled ? undefined : 'var(--error)'}}
                        disabled={busy !== null}
                        onClick={() => void toggleDisabled(account)}>
                        {account.disabled ? (
                          <CheckCircle2 size={13} strokeWidth={1.7} aria-hidden />
                        ) : (
                          <Ban size={13} strokeWidth={1.7} aria-hidden />
                        )}
                        {disableBusy === account.id ? '…' : account.disabled ? 'Enable' : 'Disable'}
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* One-time link for the last Invite/Reset action. */}
        {link ? (
          <div
            style={{
              marginTop: 12,
              padding: '11px 12px',
              background: '#FAFBFF',
              borderRadius: 10,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}>
            <div style={{display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
              <span className={`badge ${link.emailSent ? 'ok' : 'warn'}`}>
                {link.emailSent ? 'email sent' : 'email not sent'}
              </span>
              <b style={{fontSize: 12.5}}>
                {link.kind === 'invite' ? 'Invite' : 'Password reset'} link for {link.email}
              </b>
              <div style={{flex: 1}} />
              <button className="btn secondary sm" onClick={() => void navigator.clipboard?.writeText(link.url)}>
                <Copy size={13} strokeWidth={1.7} aria-hidden />
                Copy link
              </button>
              <button className="btn ghost sm" onClick={() => setLink(null)}>
                Dismiss
              </button>
            </div>
            <code style={MONO}>{link.url || 'link unavailable'}</code>
            <div style={{fontSize: 11, color: 'var(--ink3)', lineHeight: 1.5}}>
              Valid 24h, single use.{' '}
              {link.emailSent
                ? 'An email with this link was sent by the configured outbound provider.'
                : 'No outbound provider delivered it — share the link yourself.'}
              {link.expiresAt ? ` Expires ${new Date(link.expiresAt).toLocaleString()}.` : ''}
            </div>
          </div>
        ) : null}

        {notice ? (
          <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 12}}>
            <span
              className={`badge ${notice.tone === 'ok' ? 'ok' : 'warn'}`}
              style={errorBadgeStyle(notice.tone)}>
              {notice.tone === 'ok' ? 'ok' : notice.tone === 'warn' ? 'attention' : 'error'}
            </span>
            <span style={{fontSize: 12, color: 'var(--ink2)'}}>{notice.text}</span>
          </div>
        ) : null}

        <div style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap'}}>
          <span className="count">{all.length}</span>
          <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>
            accounts · {all.filter(item => item.disabled).length} disabled ·{' '}
            {all.filter(item => item.roleType === 'shared').length} shared
          </span>
          <div style={{flex: 1}} />
          <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>
            Created accounts need an invite (or admin-set password) before they can sign in.
          </span>
        </div>
      </div>
    </div>
  );
}
