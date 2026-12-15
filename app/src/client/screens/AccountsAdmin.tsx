import {useCallback, useEffect, useState, type CSSProperties} from 'react';
import {
  ArrowRightLeft,
  Ban,
  CheckCircle2,
  KeyRound,
  Plus,
  RotateCw,
  Settings,
  UserPlus,
} from 'lucide-react';
import {ACCOUNT_SWITCHED_EVENT, notifyAccountsChanged, selectMailAccount} from '../api';
import {navigate} from '../router';
import {AccountLinkModal, type AccountLinkState} from '../AccountLinkModal';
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
 * them with their message counts and exposes the account lifecycle:
 *
 *   - **Switch** — owner/admin (and any session with grants) can make another
 *     account the acting mailbox right here; it calls POST /api/mail/account and
 *     opens /mail, matching the topbar switcher. The acting account carries a
 *     `current` badge so the list always says where mail currently lands.
 *   - **Reset** — available for every account including yourself. The one-time
 *     link is shown in the shared centered result modal (with `emailSent` and
 *     the provider that accepted it); your own row keeps the "manage in
 *     Settings" shortcut for changing the password/profile in-app.
 *   - **Invite** — for other accounts (first password); **Disable/Enable** —
 *     owner/admin lifecycle.
 *
 * Visual language is copied from screens/Admin.tsx: `.admin` page, `.chips`
 * filters, `.mtable`/`.mhead`/`.mrow2` flat rows, no cards. The reset/invite
 * result is the same `AccountLinkModal` used by the Mailboxes drawer.
 */

/** One grid template for header and rows so the columns always line up. */
const COLS = 'minmax(190px,1.6fr) minmax(100px,1fr) .55fr .55fr minmax(90px,.8fr) .6fr minmax(300px,auto)';

const ACTION: CSSProperties = {height: 24, padding: '0 7px', fontSize: 11};

type Filter = 'all' | 'personal' | 'shared' | 'disabled';

const FILTERS: ReadonlyArray<{key: Filter; label: string}> = [
  {key: 'all', label: 'All'},
  {key: 'personal', label: 'Personal'},
  {key: 'shared', label: 'Shared'},
  {key: 'disabled', label: 'Disabled'},
];

type Busy = {kind: 'invite' | 'reset' | 'disable' | 'switch'; id: string} | null;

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
  return tone === 'error' ? {background: 'var(--err-bg)', color: 'var(--error)'} : undefined;
}

/**
 * Accounts admin screen. Mounted at `/admin/accounts` by the app shell with no
 * props; it fetches everything itself and re-reads the list after each mutation.
 */
export function AccountsAdminScreen() {
  const [accounts, setAccounts] = useState<AccountSummary[] | null>(null);
  const [sessionAccount, setSessionAccount] = useState<string | null>(null);
  /** Acting account mail endpoints use (the switch cookie, or the session). */
  const [current, setCurrent] = useState<string | null>(null);
  const [canSwitch, setCanSwitch] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<Busy>(null);
  const [link, setLink] = useState<AccountLinkState | null>(null);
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
    setCurrent(result.data.current ?? null);
    setCanSwitch(result.data.canSwitch === true);
    return items;
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  function linkFrom(data: AccountLink, kind: 'invite' | 'reset', fallbackEmail: string): AccountLinkState {
    return {
      kind,
      email: data.email ?? fallbackEmail,
      url: (kind === 'invite' ? data.inviteUrl : data.resetUrl) ?? '',
      emailSent: data.emailSent === true,
      emailProvider: data.emailProvider ?? null,
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    };
  }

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
    setLink(linkFrom(result.data, 'invite', account.email));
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
    setLink(linkFrom(result.data, 'reset', account.email));
  }

  /**
   * Makes another mailbox the acting account for this browser. Uses the same
   * endpoint as the topbar switcher, then notifies the shell (which resets the
   * folder/category state and refreshes counts) and opens /mail.
   */
  async function switchTo(account: AccountSummary): Promise<void> {
    if (busy) return;
    setBusy({kind: 'switch', id: account.id});
    setNotice(null);
    const result = await selectMailAccount(account.id);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setCurrent(result.data.current);
    window.dispatchEvent(new CustomEvent(ACCOUNT_SWITCHED_EVENT));
    navigate('/mail');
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
    notifyAccountsChanged();
    await reload();
  }

  const all = accounts ?? [];
  const visible = all.filter(account => matchesFilter(account, filter));
  const inviteBusy = busy?.kind === 'invite' ? busy.id : null;
  const resetBusy = busy?.kind === 'reset' ? busy.id : null;
  const disableBusy = busy?.kind === 'disable' ? busy.id : null;
  const switchBusy = busy?.kind === 'switch' ? busy.id : null;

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
        <div className="mtable" style={{minWidth: 960}}>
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
            const isCurrent = account.id === current;
            // Switching: owner/admin may pick any enabled account; a member may
            // switch to its own account or to a granted mailbox (the API decides
            // for granted accounts and returns `canSwitch`). Disabled accounts
            // are refused by POST /api/mail/account, so no button for them.
            const canSwitchTo =
              !isCurrent && !account.disabled && (canSwitch || account.id === sessionAccount);
            return (
              <div
                key={account.id}
                className="mrow2"
                data-account-row={account.email}
                data-current={isCurrent ? 'true' : 'false'}
                style={{gridTemplateColumns: COLS, cursor: 'default'}}>
                <div className="mcell">
                  <span
                    className="av"
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 9,
                      background: account.disabled ? 'var(--chip-bg)' : 'var(--chip-accent-bg)',
                      color: account.disabled ? 'var(--ink3)' : 'var(--chip-accent-ink)',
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
                    <div style={{display: 'flex', alignItems: 'center', gap: 5, marginTop: 2, flexWrap: 'wrap'}}>
                      {isCurrent ? (
                        <span
                          className="badge ok"
                          data-current-badge
                          style={{fontSize: 9.5, padding: '1px 6px'}}>
                          current
                        </span>
                      ) : null}
                      {isSelf ? (
                        <span style={{fontSize: 10.5, color: 'var(--ink3)'}}>this is you</span>
                      ) : null}
                    </div>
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
                <div style={{display: 'flex', gap: 4, justifySelf: 'end', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap'}}>
                  {canSwitchTo ? (
                    <button
                      className="btn ghost sm"
                      data-action="switch"
                      style={ACTION}
                      disabled={busy !== null}
                      title={`Switch the acting mailbox to ${account.email} and open Mail`}
                      onClick={() => void switchTo(account)}>
                      <ArrowRightLeft size={13} strokeWidth={1.7} aria-hidden />
                      {switchBusy === account.id ? '…' : 'Switch'}
                    </button>
                  ) : null}
                  {isSelf ? (
                    <button
                      className="btn ghost sm"
                      data-action="settings"
                      style={ACTION}
                      title="Manage your own password, signature and profile in Settings"
                      onClick={() => navigate('/settings')}>
                      <Settings size={13} strokeWidth={1.7} aria-hidden />
                      manage in Settings
                    </button>
                  ) : (
                    <button
                      className="btn ghost sm"
                      data-action="invite"
                      style={ACTION}
                      disabled={busy !== null || account.disabled}
                      title={account.disabled ? 'Enable the account first' : 'Create a one-time invite link'}
                      onClick={() => void invite(account)}>
                      <UserPlus size={13} strokeWidth={1.7} aria-hidden />
                      {inviteBusy === account.id ? '…' : 'Invite'}
                    </button>
                  )}
                  <button
                    className="btn ghost sm"
                    data-action="reset"
                    style={ACTION}
                    disabled={busy !== null || account.disabled}
                    title={
                      account.disabled
                        ? 'Enable the account first'
                        : isSelf
                          ? 'Create a one-time password reset link for your own account'
                          : 'Create a one-time password reset link'
                    }
                    onClick={() => void reset(account)}>
                    <KeyRound size={13} strokeWidth={1.7} aria-hidden />
                    {resetBusy === account.id ? '…' : 'Reset'}
                  </button>
                  {!isSelf ? (
                    <button
                      className="btn ghost sm"
                      data-action="toggle-disabled"
                      style={{...ACTION, color: account.disabled ? undefined : 'var(--error)'}}
                      disabled={busy !== null}
                      onClick={() => void toggleDisabled(account)}>
                      {account.disabled ? (
                        <CheckCircle2 size={13} strokeWidth={1.7} aria-hidden />
                      ) : (
                        <Ban size={13} strokeWidth={1.7} aria-hidden />
                      )}
                      {disableBusy === account.id ? '…' : account.disabled ? 'Enable' : 'Disable'}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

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
            Switch changes the mailbox Mail acts on (same as the topbar switcher). Created accounts
            need an invite (or admin-set password) before they can sign in.
          </span>
        </div>
      </div>

      {link ? <AccountLinkModal link={link} onDismiss={() => setLink(null)} /> : null}
    </div>
  );
}
