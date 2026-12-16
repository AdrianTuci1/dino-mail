import {useCallback, useEffect, useState} from 'react';
import {AccountAvatar} from '../AccountAvatar';
import {
  AlertTriangle,
  ArrowRightLeft,
  Ban,
  CheckCircle2,
  KeyRound,
  Plus,
  RotateCw,
  Settings,
  ShieldCheck,
  ShieldOff,
  UserPlus,
} from 'lucide-react';
import {ACCOUNT_SWITCHED_EVENT, notifyAccountsChanged, selectMailAccount} from '../api';
import {navigate} from '../router';
import {AccountLinkModal, type AccountLinkState} from '../AccountLinkModal';
import {
  createInvite,
  createPasswordReset,
  fetchAccountList,
  resetAccountTwoFactor,
  setAccountDisabled,
  type AccountLink,
  type AccountSummary,
} from '../settings-api';
import '../admin-extra.css';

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
 * Layout follows the rest of Admin (admin-extra.css): the same header pattern
 * with a one-line subtitle, filter chips with counts + a summary line, and the
 * flat `.mtable` rows (which stack into cards on phones). The reset/invite
 * result is the same `AccountLinkModal` used by the mailbox detail view.
 */

type Filter = 'all' | 'personal' | 'shared' | 'disabled';

const FILTERS: ReadonlyArray<{key: Filter; label: string}> = [
  {key: 'all', label: 'All'},
  {key: 'personal', label: 'Personal'},
  {key: 'shared', label: 'Shared'},
  {key: 'disabled', label: 'Disabled'},
];

type Busy = {kind: 'invite' | 'reset' | 'disable' | 'switch' | 'reset-2fa'; id: string} | null;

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

/**
 * Accounts admin screen. Mounted at `/admin/accounts` by the app shell with no
 * props; it fetches everything itself and re-reads the list after each mutation.
 */
export function AccountsAdminScreen() {
  // Cache-busting value for account avatar URLs (refreshes on identity changes).
  const [avatarBust, setAvatarBust] = useState(() => Date.now());
  useEffect(() => {
    function onIdentityChanged(): void {
      setAvatarBust(Date.now());
    }
    window.addEventListener('dino-mail:identity-changed', onIdentityChanged);
    return () => window.removeEventListener('dino-mail:identity-changed', onIdentityChanged);
  }, []);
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
      text: account.disabled
        ? `${account.email} enabled — it can sign in and receive mail again.`
        : `${account.email} disabled — it can no longer sign in or receive mail. Messages are kept.`,
    });
    notifyAccountsChanged();
    await reload();
  }

  /**
   * Lost-device recovery: removes the target's TOTP enrolment + challenges and
   * signs it out everywhere (password and app passwords stay). The server
   * enforces owner protection and refuses self-reset; the button mirrors those
   * rules so an ineligible row never offers the action.
   */
  async function resetTwoFactor(account: AccountSummary): Promise<void> {
    if (busy) return;
    setBusy({kind: 'reset-2fa', id: account.id});
    setNotice(null);
    const result = await resetAccountTwoFactor(account.id);
    setBusy(null);
    if (!result.ok) {
      setNotice({tone: 'error', text: result.message});
      return;
    }
    setNotice({
      tone: 'ok',
      text:
        result.data.hadTwoFactor === true
          ? `${account.email} two-factor reset — 2FA was removed and every session was signed out. The password and app passwords are unchanged; the account can sign in with its password and enrol a new authenticator.`
          : `${account.email} had no two-factor enrolment to reset; any active sessions were still signed out.`,
    });
    await reload();
  }

  const all = accounts ?? [];
  const visible = all.filter(account => matchesFilter(account, filter));
  const disabledCount = all.filter(account => account.disabled).length;
  const sharedCount = all.filter(account => account.roleType === 'shared').length;
  // The signed-in role decides whether the owner row's Reset 2FA is offered
  // (the server enforces the same owner_protected rule).
  const sessionRole = all.find(account => account.id === sessionAccount)?.role ?? null;
  const inviteBusy = busy?.kind === 'invite' ? busy.id : null;
  const resetBusy = busy?.kind === 'reset' ? busy.id : null;
  const disableBusy = busy?.kind === 'disable' ? busy.id : null;
  const switchBusy = busy?.kind === 'switch' ? busy.id : null;
  const resetTwoFactorBusy = busy?.kind === 'reset-2fa' ? busy.id : null;
  const loading = accounts === null;

  /** Same notice strip as Mailboxes / Domains (admin-extra.css `.ax-notice`). */
  const noticeBanner =
    notice !== null ? (
      <div
        className={`ax-notice ${notice.tone}`}
        data-notice={notice.tone}
        role={notice.tone === 'error' ? 'alert' : 'status'}>
        <span className="ax-notice-text">{notice.text}</span>
      </div>
    ) : null;

  return (
    <div className="admin" data-admin-view="accounts">
      <div className="adminhead ax-head">
        <div className="ax-head-main">
          <div className="ax-head-title">
            <h1>Accounts</h1>
            <span className="count">{all.length}</span>
          </div>
          <p className="ax-sub">
            Invite people, reset passwords, disable accounts and switch mailboxes.
          </p>
        </div>
        <div className="ax-head-actions">
          <button
            type="button"
            className="btn secondary sm"
            data-action="refresh-accounts"
            title="Reload the accounts list"
            disabled={busy !== null}
            onClick={() => void reload()}>
            <RotateCw size={14} strokeWidth={1.7} aria-hidden />
            Refresh
          </button>
          <button
            type="button"
            className="btn primary sm"
            data-action="new-mailbox"
            title="Create a mailbox on the Mailboxes page"
            onClick={() => navigate('/admin')}>
            <Plus size={14} strokeWidth={1.7} aria-hidden />
            New mailbox
          </button>
        </div>
      </div>

      {noticeBanner}
      {loadError && accounts !== null ? (
        <div className="ax-notice error" role="alert">
          <span className="ax-notice-text">{loadError}</span>
        </div>
      ) : null}

      <div className="ax-toolbar">
        <div className="chips" role="group" aria-label="Filter accounts">
          {FILTERS.map(item => (
            <button
              key={item.key}
              type="button"
              className={`chip${filter === item.key ? ' on' : ''}`}
              aria-pressed={filter === item.key}
              onClick={() => setFilter(item.key)}>
              {item.label}
              <span className="ax-chip-count">
                {all.filter(account => matchesFilter(account, item.key)).length}
              </span>
            </button>
          ))}
        </div>
        <span className="ax-summary" data-account-summary>
          <b>{all.length}</b> {all.length === 1 ? 'account' : 'accounts'} · <b>{sharedCount}</b>{' '}
          shared · <b>{disabledCount}</b> disabled
        </span>
      </div>

      <div className="ax-body">
        {loading && !loadError ? (
          <div className="ax-loading" role="status">
            <span className="ax-spin" aria-hidden />
            Loading accounts…
          </div>
        ) : loadError && accounts === null ? (
          <div className="ax-empty" role="alert">
            <span className="ax-empty-icon ax-empty-icon-error">
              <AlertTriangle size={18} strokeWidth={1.8} aria-hidden />
            </span>
            <h2>Couldn&apos;t load accounts</h2>
            <p>{loadError} Check that the server is running, then try again.</p>
            <div className="ax-empty-actions">
              <button type="button" className="btn primary sm" onClick={() => void reload()}>
                <RotateCw size={14} strokeWidth={1.7} aria-hidden />
                Try again
              </button>
            </div>
          </div>
        ) : all.length === 0 ? (
          <div className="ax-empty" data-empty="accounts">
            <span className="ax-empty-icon">
              <UserPlus size={18} strokeWidth={1.8} aria-hidden />
            </span>
            <h2>No accounts yet</h2>
            <p>Create the first mailbox in Admin → Mailboxes; every mailbox is also an account.</p>
            <div className="ax-empty-actions">
              <button type="button" className="btn primary sm" onClick={() => navigate('/admin')}>
                <Plus size={14} strokeWidth={1.7} aria-hidden />
                Go to Mailboxes
              </button>
            </div>
          </div>
        ) : visible.length === 0 ? (
          <div className="ax-empty" data-empty="accounts-filter">
            <span className="ax-empty-icon">
              <UserPlus size={18} strokeWidth={1.8} aria-hidden />
            </span>
            <h2>No {filter} accounts</h2>
            <p>Nothing matches this filter right now.</p>
            <div className="ax-empty-actions">
              <button type="button" className="btn secondary sm" onClick={() => setFilter('all')}>
                Show all accounts
              </button>
            </div>
          </div>
        ) : (
          <div className="ax-table-scroll">
            <div className="mtable ax-accounts-table">
              <div className="mhead ax-row-head">
                <span>Account</span>
                <span>Name</span>
                <span>Role</span>
                <span>Type</span>
                <span>Messages</span>
                <span>Status</span>
                <span />
              </div>

              {visible.map(account => {
                const isSelf = account.id === sessionAccount;
                const isCurrent = account.id === current;
                const ownerTarget = account.role === 'owner';
                const actorIsOwner = sessionRole === 'owner';
                // Reset 2FA is the lost-device recovery: only for enrolled
                // accounts other than yourself, and never the owner row for a
                // non-owner admin (the server answers owner_protected).
                const showResetTwoFactor = account.twoFactorEnabled === true && !isSelf;
                const resetTwoFactorBlocked =
                  ownerTarget && !actorIsOwner
                    ? 'Only an owner may reset the owner account'
                    : account.disabled
                      ? 'Enable the account first'
                      : null;
                // Switching: owner/admin may pick any enabled account; a member may
                // switch to its own account or to a granted mailbox (the API decides
                // for granted accounts and returns `canSwitch`). Disabled accounts
                // are refused by POST /api/mail/account, so no button for them.
                const canSwitchTo =
                  !isCurrent && !account.disabled && (canSwitch || account.id === sessionAccount);
                return (
                  <div
                    key={account.id}
                    className="mrow2 ax-account-row"
                    data-account-row={account.email}
                    data-current={isCurrent ? 'true' : 'false'}
                    data-two-factor={account.twoFactorEnabled === true ? 'true' : 'false'}
                    style={{cursor: 'default'}}>
                    <div className="mcell ax-acct-account">
                      <AccountAvatar
                        email={account.email}
                        name={account.name}
                        size={30}
                        radius={9}
                        className="av ax-acct-avatar"
                        cacheBust={avatarBust}
                        style={account.disabled ? {opacity: 0.55} : undefined}
                      />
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
                          {account.twoFactorEnabled === true ? (
                            <span
                              className="badge info"
                              data-two-factor-badge
                              title="Two-factor authentication is enabled for this account"
                              style={{fontSize: 9.5, padding: '1px 6px', display: 'inline-flex', alignItems: 'center', gap: 3}}>
                              <ShieldCheck size={10} strokeWidth={2} aria-hidden />
                              2FA
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <span className="ax-acct-name" title={account.name || account.email}>
                      {account.name || '—'}
                    </span>
                    <span className={`${roleBadge(account.role)} ax-acct-role`}>{account.role}</span>
                    <span className={`badge ax-acct-type${account.roleType === 'shared' ? ' info' : ''}`}>
                      {account.roleType}
                    </span>
                    <span className="ax-acct-messages">
                      {account.counts.messages}
                      {account.counts.unread > 0 ? (
                        <span style={{color: 'var(--ink3)'}}> · {account.counts.unread} unread</span>
                      ) : null}
                    </span>
                    <span className={`badge ax-acct-status ${account.disabled ? 'warn' : 'ok'}`}>
                      {account.disabled ? 'disabled' : 'active'}
                    </span>
                    <div className="ax-acct-actions">
                      {canSwitchTo ? (
                        <button
                          type="button"
                          className="btn secondary sm"
                          data-action="switch"
                          disabled={busy !== null}
                          title={`Switch the acting mailbox to ${account.email} and open Mail`}
                          onClick={() => void switchTo(account)}>
                          <ArrowRightLeft size={13} strokeWidth={1.7} aria-hidden />
                          {switchBusy === account.id ? '…' : 'Switch'}
                        </button>
                      ) : null}
                      {isSelf ? (
                        <button
                          type="button"
                          className="btn ghost sm"
                          data-action="settings"
                          title="Manage your own password, signature and profile in Settings"
                          onClick={() => navigate('/settings')}>
                          <Settings size={13} strokeWidth={1.7} aria-hidden />
                          manage in Settings
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn ghost sm"
                          data-action="invite"
                          disabled={busy !== null || account.disabled}
                          title={account.disabled ? 'Enable the account first' : 'Create a one-time invite link'}
                          onClick={() => void invite(account)}>
                          <UserPlus size={13} strokeWidth={1.7} aria-hidden />
                          {inviteBusy === account.id ? '…' : 'Invite'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn ghost sm"
                        data-action="reset"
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
                      {showResetTwoFactor ? (
                        <button
                          type="button"
                          className="btn ghost sm"
                          data-action="reset-2fa"
                          disabled={busy !== null || resetTwoFactorBlocked !== null}
                          title={
                            resetTwoFactorBlocked ??
                            `Reset 2FA for ${account.email}: remove the authenticator and sign the account out everywhere (password and app passwords stay)`
                          }
                          onClick={() => void resetTwoFactor(account)}>
                          <ShieldOff size={13} strokeWidth={1.7} aria-hidden />
                          {resetTwoFactorBusy === account.id ? '…' : 'Reset 2FA'}
                        </button>
                      ) : null}
                      {!isSelf ? (
                        <button
                          type="button"
                          className={`btn ghost sm${account.disabled ? ' ax-enable' : ''}`}
                          data-action="toggle-disabled"
                          disabled={busy !== null}
                          title={
                            account.disabled
                              ? `Enable ${account.email} so it can sign in and receive mail again`
                              : `Disable ${account.email} (messages are kept; re-enable any time)`
                          }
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
          </div>
        )}

        <div className="ax-notes">
          <p className="ax-hint">
            <b>Switch</b> changes the mailbox Mail acts on — the same as the topbar switcher — and
            opens Mail. Created accounts need an invite (or an admin-set password) before they can
            sign in; <b>Reset</b> works for every account, including your own. A <b>2FA</b> badge
            marks enrolled accounts; <b>Reset 2FA</b> is the lost-device recovery — it removes the
            authenticator and signs the account out everywhere, while the password and app
            passwords stay. Disable your own 2FA from Settings.
          </p>
        </div>
      </div>

      {link ? <AccountLinkModal link={link} onDismiss={() => setLink(null)} /> : null}
    </div>
  );
}
