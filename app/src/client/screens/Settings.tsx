import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
} from 'react';
import {
  CalendarClock,
  CalendarDays,
  ChevronRight,
  Copy,
  Globe,
  LogOut,
  Mailbox,
  RotateCw,
  Trash2,
  Upload,
  Users,
  type LucideIcon,
} from 'lucide-react';
import {navigate} from '../router';
import {
  changeAccountPassword,
  createAppPassword,
  fetchAccountList,
  fetchCalendarSettings,
  fetchSendStatus,
  fetchSessionAccount,
  fetchSenderIdentity,
  listAppPasswords,
  notifyIdentityChanged,
  revokeAppPassword,
  saveSenderIdentity,
  signOut,
  type AccountSummary,
  type AppPasswordSummary,
  type CalendarSettings,
  type CreatedAppPassword,
  type SenderIdentity,
  type SenderIdentityUpdate,
  type SendStatus,
  type SessionAccount,
} from '../settings-api';

/**
 * Account settings: profile, self-service password change, app passwords for
 * mail clients, read-only delivery/booking context and the workspace links.
 *
 * No card borders: sections are flat rows separated by the same hairlines the
 * admin screens use (`.mtable` for tabular data, plain rows elsewhere).
 */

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

const FIELD_ERROR: CSSProperties = {
  marginTop: 4,
  fontSize: 11,
  lineHeight: 1.35,
  color: 'var(--error)',
};

const MONO: CSSProperties = {
  fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
  fontSize: 11,
  wordBreak: 'break-all',
  color: 'var(--ink2)',
};

const PAGE: CSSProperties = {padding: '18px 26px 34px', maxWidth: 980};

const SECTION: CSSProperties = {marginBottom: 30};

const ROW_HEAD: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 10,
  paddingBottom: 8,
  borderBottom: '1px solid var(--line)',
};

const H2: CSSProperties = {fontSize: 15, margin: 0, letterSpacing: '-.01em'};

const NOTE: CSSProperties = {fontSize: 11.5, color: 'var(--ink3)'};

const FLAT_ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  padding: '9px 0',
  borderBottom: '1px solid var(--line2)',
  fontSize: 12.5,
};

const TAPPABLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  width: '100%',
  textAlign: 'left',
  padding: '10px 0',
  borderBottom: '1px solid var(--line2)',
  cursor: 'pointer',
};

interface Notice {
  tone: 'ok' | 'warn' | 'error';
  text: string;
}

/** One row of GET /api/agent-tokens. The secret is never part of the list. */
interface AgentTokenSummary {
  id: string;
  label: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  active: boolean;
}

/** POST /api/agent-tokens: `token` is present exactly once, in this response. */
interface CreatedAgentToken extends AgentTokenSummary {
  token: string;
}

/** Agent token scopes, shown as checkboxes. */
const AGENT_SCOPES = [
  {key: 'read', label: 'Read', hint: 'folders, messages, threads'},
  {key: 'send', label: 'Send', hint: 'reply, send, flags, move'},
  {key: 'calendar', label: 'Calendar', hint: 'read events'},
  {key: 'calendar.write', label: 'Calendar write', hint: 'create, edit, delete events'},
  {key: 'delete', label: 'Delete', hint: 'permanent delete'},
] as const;

type AgentScopeKey = (typeof AGENT_SCOPES)[number]['key'];

/**
 * Settings-local agent-token calls. The shared settings-api.ts module is left
 * untouched on purpose (the agent API is self-contained); these follow the same
 * same-origin fetch / never-throw style.
 */
async function fetchAgentTokens(): Promise<AgentTokenSummary[]> {
  try {
    const response = await fetch('/api/agent-tokens');
    if (!response.ok) return [];
    const body = (await response.json()) as {items?: AgentTokenSummary[]};
    return body.items ?? [];
  } catch {
    return [];
  }
}

async function createAgentToken(input: {
  label: string;
  scopes: string[];
}): Promise<{ok: true; created: CreatedAgentToken} | {ok: false; message: string}> {
  try {
    const response = await fetch('/api/agent-tokens', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => null)) as
      | (CreatedAgentToken & {error?: string; message?: string})
      | null;
    if (!response.ok || !body || typeof body.token !== 'string') {
      return {ok: false, message: body?.message ?? 'Could not create the token.'};
    }
    return {ok: true, created: body};
  } catch {
    return {ok: false, message: 'Could not reach the server.'};
  }
}

async function revokeAgentToken(id: string): Promise<{ok: true} | {ok: false; message: string}> {
  try {
    const response = await fetch(`/api/agent-tokens/${encodeURIComponent(id)}`, {method: 'DELETE'});
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {message?: string} | null;
      return {ok: false, message: body?.message ?? 'Could not revoke the token.'};
    }
    return {ok: true};
  } catch {
    return {ok: false, message: 'Could not reach the server.'};
  }
}

interface PasswordErrors {
  current?: string;
  next?: string;
  confirm?: string;
}

function fmtDateTime(value: number | null): string {
  if (!value) return 'never';
  return new Date(value).toLocaleString();
}

function fmtDay(value: number | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString(undefined, {day: 'numeric', month: 'short', year: 'numeric'});
}

// ---------------------------------------------------------------------------
// Sender identity & signature helpers (limits mirror server/branding/store.ts).
// ---------------------------------------------------------------------------

const DISPLAY_NAME_MAX = 120;
const SIGNATURE_MAX = 4000;
const AVATAR_MAX_BYTES = 512 * 1024;
const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type AvatarMime = (typeof AVATAR_TYPES)[number];

/** A picked (not yet saved) profile image: base64 + a data-URL preview. */
interface AvatarDraft {
  mimeType: AvatarMime;
  contentBase64: string;
  previewUrl: string;
}

const TEXTAREA: CSSProperties = {
  ...FIELD,
  height: 'auto',
  minHeight: 82,
  padding: '8px 9px',
  lineHeight: 1.5,
  resize: 'vertical',
  fontFamily: 'inherit',
};

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

/** One-line preview of an env default signature for the hint under the fields. */
function signaturePreview(value: string, max = 80): string {
  const flat = value.replace(/\s*\n\s*/g, ' / ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function noticeBadge(tone: Notice['tone']): {className: string; label: string} {
  if (tone === 'ok') return {className: 'badge ok', label: 'ok'};
  if (tone === 'warn') return {className: 'badge warn', label: 'attention'};
  return {className: 'badge warn', label: 'error'};
}

/** Colour error badges red without touching the shared stylesheet. */
function noticeBadgeStyle(tone: Notice['tone']): CSSProperties | undefined {
  return tone === 'error' ? {background: '#FDECEC', color: 'var(--error)'} : undefined;
}

function SectionHead({title, note, count}: {title: string; note?: string; count?: number}) {
  return (
    <div style={ROW_HEAD}>
      <h2 style={H2}>{title}</h2>
      {count !== undefined ? <span className="count">{count}</span> : null}
      <div style={{flex: 1}} />
      {note ? <span style={NOTE}>{note}</span> : null}
    </div>
  );
}

function FlatRow({label, value, mono}: {label: string; value: string; mono?: boolean}) {
  return (
    <div style={FLAT_ROW}>
      <span style={{color: 'var(--ink2)', minWidth: 130}}>{label}</span>
      <span style={{color: 'var(--ink)', wordBreak: 'break-word', ...(mono ? MONO : null)}}>{value}</span>
    </div>
  );
}

/**
 * Account settings screen. Mounted at `/settings` by the app shell with no
 * required props; `onSignOut` is an optional hook for the shell so it can flip
 * its own auth state instead of a reload.
 */
export function SettingsScreen({
  onSignOut,
}: {
  onSignOut?: () => void | Promise<void>;
} = {}) {
  const [me, setMe] = useState<SessionAccount | null>(null);
  const [accounts, setAccounts] = useState<{items: AccountSummary[]; sessionAccount: string; current: string; currentPermission: string} | null>(null);
  const [booking, setBooking] = useState<CalendarSettings | null>(null);
  const [send, setSend] = useState<SendStatus | null>(null);
  const [appPasswords, setAppPasswords] = useState<AppPasswordSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Sender identity & signature (display name, footer text, profile image).
  const [identity, setIdentity] = useState<SenderIdentity | null>(null);
  const [identityDisplayName, setIdentityDisplayName] = useState('');
  const [identitySignature, setIdentitySignature] = useState('');
  const [avatarDraft, setAvatarDraft] = useState<AvatarDraft | 'remove' | null>(null);
  const [identityBusy, setIdentityBusy] = useState(false);
  const [identityNotice, setIdentityNotice] = useState<Notice | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  // Change password form.
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordErrors, setPasswordErrors] = useState<PasswordErrors>({});
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState<Notice | null>(null);

  // App passwords.
  const [appLabel, setAppLabel] = useState('Apple Mail');
  const [appProtocols, setAppProtocols] = useState({imap: true, smtp: true});
  const [appCreated, setAppCreated] = useState<CreatedAppPassword | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const [appRevoking, setAppRevoking] = useState<string | null>(null);
  const [appNotice, setAppNotice] = useState<Notice | null>(null);

  // Agent access: bearer tokens for MCP servers / other HTTP agents.
  const [agentTokens, setAgentTokens] = useState<AgentTokenSummary[] | null>(null);
  const [agentLabel, setAgentLabel] = useState('MCP agent');
  const [agentScopes, setAgentScopes] = useState<Record<AgentScopeKey, boolean>>({
    read: true,
    send: true,
    calendar: true,
    'calendar.write': false,
    delete: false,
  });
  const [agentCreated, setAgentCreated] = useState<CreatedAgentToken | null>(null);
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentRevoking, setAgentRevoking] = useState<string | null>(null);
  const [agentNotice, setAgentNotice] = useState<Notice | null>(null);

  const [signingOut, setSigningOut] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    const [session, list, calendarSettings, sendStatus, passwords, tokens, senderIdentity] = await Promise.all([
      fetchSessionAccount(),
      fetchAccountList(),
      fetchCalendarSettings(),
      fetchSendStatus(),
      listAppPasswords(),
      fetchAgentTokens(),
      fetchSenderIdentity(),
    ]);

    if (!session.ok) {
      setLoadError(session.message);
      return;
    }
    setMe(session.data);
    if (list.ok) {
      setAccounts({
        items: list.data.items ?? [],
        sessionAccount: list.data.sessionAccount,
        current: list.data.current,
        currentPermission: list.data.currentPermission,
      });
    } else {
      setAccounts(null);
    }
    setBooking(calendarSettings.ok ? calendarSettings.data : null);
    setSend(sendStatus.ok ? sendStatus.data : null);
    if (passwords.ok) setAppPasswords(passwords.data.items ?? []);
    else setAppPasswords([]);
    setAgentTokens(tokens);
    if (senderIdentity.ok) {
      setIdentity(senderIdentity.data);
      setIdentityDisplayName(senderIdentity.data.displayName);
      setIdentitySignature(senderIdentity.data.signatureText);
      setAvatarDraft(null);
    } else {
      setIdentity(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const sessionAccount = accounts?.sessionAccount
    ? accounts.items.find(item => item.id === accounts.sessionAccount) ?? null
    : null;
  const isAdmin = me?.role === 'owner' || me?.role === 'admin' || accounts?.currentPermission === 'manage';
  const initials = (me?.email ?? '··').trim().slice(0, 2).toUpperCase() || '··';
  // The account the identity section (and outgoing mail) applies to: the acting
  // account, which is the session's own unless an owner/admin switched.
  const actingEmail = accounts
    ? (accounts.items.find(item => item.id === accounts.current)?.email ?? me?.email ?? '')
    : (me?.email ?? '');
  const profileAvatarUrl = identity?.avatarUrl ?? null;
  const avatarPreview: string | null =
    avatarDraft === 'remove'
      ? null
      : avatarDraft !== null
        ? avatarDraft.previewUrl
        : profileAvatarUrl;

  async function submitPassword(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (passwordBusy) return;
    setPasswordNotice(null);

    const errors: PasswordErrors = {};
    if (currentPassword.length === 0) errors.current = 'Enter your current password.';
    if (nextPassword.length < 8) errors.next = 'Use at least 8 characters.';
    if (nextPassword.length > 0 && nextPassword === currentPassword) {
      errors.next = 'Choose a password different from the current one.';
    }
    if (confirmPassword !== nextPassword) errors.confirm = 'The confirmation does not match.';
    if (Object.keys(errors).length > 0) {
      setPasswordErrors(errors);
      return;
    }
    setPasswordErrors({});
    setPasswordBusy(true);
    // `me` is required for the account id; fall back to the `self` alias the
    // server accepts so the form still works if /api/me has no id yet.
    const accountId = me?.id && me.id.length > 0 ? me.id : 'self';
    const result = await changeAccountPassword(accountId, {
      newPassword: nextPassword,
      oldPassword: currentPassword,
    });
    setPasswordBusy(false);
    if (!result.ok) {
      if (result.error === 'invalid_credentials') {
        setPasswordErrors({current: 'The current password is incorrect.'});
      } else if (result.error === 'weak_password') {
        setPasswordErrors({next: 'Use at least 8 characters.'});
      } else if (result.error === 'old_password_required') {
        setPasswordErrors({current: 'Enter your current password.'});
      } else {
        setPasswordNotice({tone: 'error', text: result.message});
      }
      return;
    }
    setCurrentPassword('');
    setNextPassword('');
    setConfirmPassword('');
    setPasswordNotice({
      tone: 'ok',
      text: 'Password updated. Every other session was signed out; this browser stays signed in.',
    });
  }

  // -------------------------------------------------------------------------
  // Sender identity & signature
  // -------------------------------------------------------------------------

  async function pickAvatar(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.target;
    const file = input.files?.[0] ?? null;
    // Reset so picking the same file again still fires change.
    input.value = '';
    if (!file) return;
    setIdentityNotice(null);
    const mime = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
    if (!(AVATAR_TYPES as readonly string[]).includes(mime)) {
      setIdentityNotice({tone: 'error', text: 'Upload a PNG, JPEG or WebP image.'});
      return;
    }
    if (file.size === 0) {
      setIdentityNotice({tone: 'error', text: 'That file is empty.'});
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setIdentityNotice({tone: 'error', text: 'Profile images can be up to 512 KiB.'});
      return;
    }
    try {
      const contentBase64 = await readFileAsBase64(file);
      if (contentBase64.length === 0) throw new Error('empty');
      setAvatarDraft({
        mimeType: mime as AvatarMime,
        contentBase64,
        previewUrl: `data:${mime};base64,${contentBase64}`,
      });
    } catch {
      setIdentityNotice({tone: 'error', text: 'Could not read that image. Try another file.'});
    }
  }

  function removeAvatar(): void {
    if (identityBusy) return;
    setIdentityNotice(null);
    // A saved image is removed on the next save; an unsaved pick is discarded.
    setAvatarDraft(identity?.hasAvatar ? 'remove' : null);
  }

  async function saveIdentity(): Promise<void> {
    if (identityBusy) return;
    setIdentityBusy(true);
    setIdentityNotice(null);
    const patch: SenderIdentityUpdate = {
      displayName: identityDisplayName.trim(),
      signatureText: identitySignature,
    };
    if (avatarDraft === 'remove') {
      patch.avatar = null;
    } else if (avatarDraft !== null) {
      patch.avatar = {
        mimeType: avatarDraft.mimeType,
        contentBase64: avatarDraft.contentBase64,
      };
    }
    const result = await saveSenderIdentity(patch);
    setIdentityBusy(false);
    if (!result.ok) {
      setIdentityNotice({tone: 'error', text: result.message});
      return;
    }
    setIdentity(result.data);
    setIdentityDisplayName(result.data.displayName);
    setIdentitySignature(result.data.signatureText);
    setAvatarDraft(null);
    // The app shell listens for this to refresh the topbar avatar.
    notifyIdentityChanged();
    setIdentityNotice({
      tone: 'ok',
      text:
        !result.data.displayName && !result.data.signatureText && !result.data.hasAvatar
          ? 'Sender identity cleared. Outgoing mail is back to a plain From address with no footer.'
          : 'Sender identity saved. New outgoing mail uses it; drafts stay clean.',
    });
  }

  async function addAppPassword(): Promise<void> {
    if (appBusy) return;
    setAppBusy(true);
    setAppNotice(null);
    const protocols = Object.entries(appProtocols)
      .filter(([, enabled]) => enabled)
      .map(([name]) => name);
    const result = await createAppPassword({
      label: appLabel.trim().length > 0 ? appLabel.trim() : 'App password',
      ...(protocols.length > 0 ? {protocols} : {}),
    });
    setAppBusy(false);
    if (!result.ok) {
      setAppNotice({tone: 'error', text: result.message});
      return;
    }
    setAppCreated(result.data);
    const refreshed = await listAppPasswords();
    if (refreshed.ok) setAppPasswords(refreshed.data.items ?? []);
  }

  async function revokeAppPasswordById(id: string): Promise<void> {
    if (appRevoking) return;
    setAppRevoking(id);
    setAppNotice(null);
    const result = await revokeAppPassword(id);
    setAppRevoking(null);
    if (!result.ok) {
      setAppNotice({tone: 'error', text: result.message});
      return;
    }
    setAppPasswords(current => (current ? current.filter(item => item.id !== id) : current));
    setAppNotice({tone: 'ok', text: 'App password revoked.'});
  }

  async function addAgentToken(): Promise<void> {
    if (agentBusy) return;
    const scopes = AGENT_SCOPES.filter(scope => agentScopes[scope.key]).map(scope => scope.key);
    if (scopes.length === 0) {
      setAgentNotice({tone: 'error', text: 'Pick at least one scope.'});
      return;
    }
    setAgentBusy(true);
    setAgentNotice(null);
    const result = await createAgentToken({
      label: agentLabel.trim().length > 0 ? agentLabel.trim() : 'Agent token',
      scopes,
    });
    setAgentBusy(false);
    if (!result.ok) {
      setAgentNotice({tone: 'error', text: result.message});
      return;
    }
    setAgentCreated(result.created);
    const refreshed = await fetchAgentTokens();
    setAgentTokens(refreshed);
  }

  async function revokeAgentTokenById(id: string): Promise<void> {
    if (agentRevoking) return;
    setAgentRevoking(id);
    setAgentNotice(null);
    const result = await revokeAgentToken(id);
    setAgentRevoking(null);
    if (!result.ok) {
      setAgentNotice({tone: 'error', text: result.message});
      return;
    }
    setAgentTokens(current =>
      current
        ? current.map(item =>
            item.id === id
              ? {...item, active: false, revokedAt: item.revokedAt ?? Date.now()}
              : item,
          )
        : current,
    );
    setAgentNotice({tone: 'ok', text: 'Agent token revoked. Requests using it now get 401.'});
  }

  async function handleSignOut(): Promise<void> {
    if (signingOut) return;
    setSigningOut(true);
    if (onSignOut) {
      await onSignOut();
      return;
    }
    const result = await signOut();
    if (!result.ok) {
      setSigningOut(false);
      setLoadError(result.message);
      return;
    }
    window.location.assign('/');
  }

  const shortcuts: ReadonlyArray<{
    label: string;
    hint: string;
    path: string;
    icon: LucideIcon;
    adminOnly?: boolean;
  }> = [
    {
      label: 'Domains',
      hint: 'MX / SPF / DKIM / DMARC records and verification',
      path: '/admin/domains',
      icon: Globe,
      adminOnly: true,
    },
    {
      label: 'Mailboxes',
      hint: 'Create, disable or soft-delete addresses',
      path: '/admin',
      icon: Mailbox,
      adminOnly: true,
    },
    {
      label: 'Accounts',
      hint: 'Invites, password resets and account status',
      path: '/admin/accounts',
      icon: Users,
      adminOnly: true,
    },
    {
      label: 'Calendar',
      hint: 'Owner settings: booking timezone and public slug',
      path: '/calendar',
      icon: CalendarDays,
    },
    {
      label: 'Booking page',
      hint: 'What bookers see at /booking',
      path: '/booking',
      icon: CalendarClock,
    },
  ];

  return (
    <div className="admin">
      <div className="adminhead">
        <h1>Settings</h1>
        {me ? <span className="badge">{me.role}</span> : null}
        <div className="spacer" />
        <button className="btn secondary sm" onClick={() => void load()}>
          <RotateCw size={14} strokeWidth={1.7} aria-hidden />
          Refresh
        </button>
      </div>

      {loadError ? (
        <div style={{display: 'flex', alignItems: 'center', gap: 8, margin: '14px 26px 0'}}>
          <span className="badge warn" style={noticeBadgeStyle('error')}>
            error
          </span>
          <span style={{fontSize: 12, color: 'var(--ink2)'}}>{loadError}</span>
        </div>
      ) : null}

      <div style={PAGE}>
        {/* ------------------------------------------------------------- */}
        {/* Profile                                                        */}
        {/* ------------------------------------------------------------- */}
        <section style={SECTION}>
          <SectionHead title="Profile" note="Your account on this installation." />
          <div style={{display: 'flex', alignItems: 'center', gap: 14, padding: '14px 0 6px'}}>
            {profileAvatarUrl ? (
              <span
                className="avatar"
                style={{width: 44, height: 44, borderRadius: 14, overflow: 'hidden', padding: 0}}>
                <img
                  src={profileAvatarUrl}
                  alt=""
                  style={{width: '100%', height: '100%', objectFit: 'cover', display: 'block'}}
                />
              </span>
            ) : (
              <span className="avatar" style={{width: 44, height: 44, fontSize: 14, borderRadius: 14}}>
                {initials}
              </span>
            )}
            <div style={{minWidth: 0}}>
              <div style={{fontSize: 16, fontWeight: 750, letterSpacing: '-.02em', wordBreak: 'break-word'}}>
                {me?.email ?? 'Loading…'}
              </div>
              <div style={{fontSize: 12, color: 'var(--ink3)', marginTop: 2}}>
                {sessionAccount?.name ?? '—'}
                {sessionAccount?.roleType ? ` · ${sessionAccount.roleType} mailbox` : ''}
              </div>
            </div>
          </div>
          <FlatRow label="Email" value={me?.email ?? '—'} />
          <FlatRow label="Name" value={sessionAccount?.name ?? '—'} />
          <FlatRow label="Role" value={me?.role ?? '—'} />
          <FlatRow label="Mailbox type" value={sessionAccount?.roleType ?? '—'} />
          <FlatRow
            label="Messages"
            value={
              sessionAccount
                ? `${sessionAccount.counts.messages} messages · ${sessionAccount.counts.unread} unread`
                : '—'
            }
          />
          <FlatRow label="Created" value={fmtDay(sessionAccount?.createdAt ?? 0)} />
          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            Name and email are managed by an administrator: the API has no
            self-service profile-edit endpoint yet.
          </div>
        </section>

        {/* ------------------------------------------------------------- */}
        {/* Sender identity & signature                                    */}
        {/* ------------------------------------------------------------- */}
        <section id="sender-identity" data-section="sender-identity" style={SECTION}>
          <SectionHead
            title="Sender identity & signature"
            note="From name, footer and profile image for outgoing mail."
          />
          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            Applies to mail sent as{' '}
            <b style={{color: 'var(--ink2)'}}>{actingEmail || me?.email || '…'}</b>{' '}
            — the From header shows the display name, and the signature is appended as a text
            and HTML footer when the message is sent (drafts and the composer stay clean).
            {actingEmail && me?.email && actingEmail !== me.email
              ? ' You are editing the account selected in the mailbox switcher.'
              : ''}
          </div>

          <div style={{display: 'flex', flexDirection: 'column', gap: 14, marginTop: 14, maxWidth: 640}}>
            <label>
              <span style={LABEL}>Display name</span>
              <input
                id="mm-identity-display-name"
                style={{...FIELD, maxWidth: 360}}
                value={identityDisplayName}
                maxLength={DISPLAY_NAME_MAX}
                placeholder="Staticlabs"
                onChange={event => {
                  setIdentityDisplayName(event.target.value);
                  setIdentityNotice(null);
                }}
              />
              <div style={{...NOTE, marginTop: 5, lineHeight: 1.45}}>
                Shown in the From header as <code style={MONO}>Name &lt;address&gt;</code>; leave
                empty to send a plain address. {identityDisplayName.trim().length}/{DISPLAY_NAME_MAX}
              </div>
            </label>

            <label>
              <span style={LABEL}>Signature text</span>
              <textarea
                id="mm-identity-signature"
                style={TEXTAREA}
                rows={4}
                value={identitySignature}
                maxLength={SIGNATURE_MAX}
                placeholder={'Staticlabs\nhttps://staticlabs.ro'}
                onChange={event => {
                  setIdentitySignature(event.target.value);
                  setIdentityNotice(null);
                }}
              />
              <div style={{...NOTE, marginTop: 5, lineHeight: 1.45}}>
                Appended to outgoing mail as a footer; line breaks are kept. In HTML mail the
                profile image is shown automatically next to it.{' '}
                {identitySignature.length}/{SIGNATURE_MAX}
              </div>
            </label>

            <div>
              <span style={LABEL}>Profile image</span>
              <div style={{display: 'flex', alignItems: 'center', gap: 12}}>
                <span
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: 14,
                    overflow: 'hidden',
                    display: 'grid',
                    placeItems: 'center',
                    background: 'var(--muted)',
                    border: '1px solid var(--line)',
                    flex: 'none',
                  }}>
                  {avatarPreview ? (
                    <img
                      src={avatarPreview}
                      alt="Profile image preview"
                      style={{width: '100%', height: '100%', objectFit: 'cover', display: 'block'}}
                    />
                  ) : (
                    <span style={{fontSize: 10.5, color: 'var(--ink3)'}}>No image</span>
                  )}
                </span>
                <div style={{minWidth: 0}}>
                  <div style={{display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
                    <button
                      className="btn secondary sm"
                      type="button"
                      disabled={identityBusy}
                      onClick={() => avatarInputRef.current?.click()}>
                      <Upload size={13} strokeWidth={1.7} aria-hidden />
                      {avatarDraft !== null && avatarDraft !== 'remove'
                        ? 'Replace image'
                        : 'Upload image'}
                    </button>
                    {identity?.hasAvatar || avatarDraft !== null ? (
                      <button
                        className="btn ghost sm"
                        type="button"
                        disabled={identityBusy}
                        onClick={removeAvatar}>
                        <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                        Remove
                      </button>
                    ) : null}
                    <input
                      ref={avatarInputRef}
                      id="mm-identity-avatar-input"
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      aria-label="Profile image"
                      style={{display: 'none'}}
                      onChange={event => void pickAvatar(event)}
                    />
                  </div>
                  <div style={{...NOTE, marginTop: 5, lineHeight: 1.45}}>
                    PNG, JPEG or WebP, up to 512 KiB. Used as the topbar avatar and the logo in
                    HTML signatures (served publicly at{' '}
                    <code style={MONO}>/api/branding/avatar</code>).
                  </div>
                  {avatarDraft === 'remove' ? (
                    <div style={{...NOTE, marginTop: 4, color: 'var(--ink2)'}}>
                      Image removed — save to apply.
                    </div>
                  ) : avatarDraft !== null ? (
                    <div style={{...NOTE, marginTop: 4, color: 'var(--ink2)'}}>
                      Image selected — save to apply.
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>

          {identity && (identity.defaults.displayName || identity.defaults.signatureText) ? (
            <div style={{...NOTE, marginTop: 12, lineHeight: 1.5}}>
              Environment defaults:{' '}
              {identity.defaults.displayName ? (
                <>
                  From name{' '}
                  <b style={{color: 'var(--ink2)'}}>“{identity.defaults.displayName}”</b>
                </>
              ) : null}
              {identity.defaults.displayName && identity.defaults.signatureText ? ' · ' : null}
              {identity.defaults.signatureText ? (
                <>
                  signature{' '}
                  <b style={{color: 'var(--ink2)'}}>
                    “{signaturePreview(identity.defaults.signatureText)}”
                  </b>
                </>
              ) : null}
              . Saved values override them; clear a field and save to use no value for this
              account.
            </div>
          ) : null}

          <div style={{display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 14}}>
            <button
              className="btn primary sm"
              type="button"
              disabled={identityBusy}
              onClick={() => void saveIdentity()}>
              {identityBusy ? 'Saving…' : 'Save identity'}
            </button>
            {identityNotice ? (
              <span style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
                <span
                  className={noticeBadge(identityNotice.tone).className}
                  style={noticeBadgeStyle(identityNotice.tone)}>
                  {noticeBadge(identityNotice.tone).label}
                </span>
                <span style={{fontSize: 12, color: 'var(--ink2)'}}>{identityNotice.text}</span>
              </span>
            ) : (
              <span style={NOTE}>Changes apply to new outgoing mail only.</span>
            )}
          </div>
        </section>

        {/* ------------------------------------------------------------- */}
        {/* Change password                                                */}
        {/* ------------------------------------------------------------- */}
        <section style={SECTION}>
          <SectionHead title="Change password" note="At least 8 characters." />
          <form
            onSubmit={event => void submitPassword(event)}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              gap: 12,
              marginTop: 12,
            }}>
            <label>
              <span style={LABEL}>Current password</span>
              <input
                type="password"
                autoComplete="current-password"
                style={FIELD}
                value={currentPassword}
                onChange={event => {
                  setCurrentPassword(event.target.value);
                  setPasswordErrors(errors => ({...errors, current: undefined}));
                }}
              />
              {passwordErrors.current ? <div style={FIELD_ERROR}>{passwordErrors.current}</div> : null}
            </label>
            <label>
              <span style={LABEL}>New password</span>
              <input
                type="password"
                autoComplete="new-password"
                style={FIELD}
                value={nextPassword}
                onChange={event => {
                  setNextPassword(event.target.value);
                  setPasswordErrors(errors => ({...errors, next: undefined}));
                }}
              />
              {passwordErrors.next ? <div style={FIELD_ERROR}>{passwordErrors.next}</div> : null}
            </label>
            <label>
              <span style={LABEL}>Confirm new password</span>
              <input
                type="password"
                autoComplete="new-password"
                style={FIELD}
                value={confirmPassword}
                onChange={event => {
                  setConfirmPassword(event.target.value);
                  setPasswordErrors(errors => ({...errors, confirm: undefined}));
                }}
              />
              {passwordErrors.confirm ? <div style={FIELD_ERROR}>{passwordErrors.confirm}</div> : null}
            </label>
            <div style={{gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 10, marginTop: 2}}>
              <button className="btn primary sm" type="submit" disabled={passwordBusy}>
                {passwordBusy ? 'Updating…' : 'Update password'}
              </button>
              {passwordNotice ? (
                <span style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
                  <span
                    className={noticeBadge(passwordNotice.tone).className}
                    style={noticeBadgeStyle(passwordNotice.tone)}>
                    {noticeBadge(passwordNotice.tone).label}
                  </span>
                  <span style={{fontSize: 12, color: 'var(--ink2)'}}>{passwordNotice.text}</span>
                </span>
              ) : (
                <span style={NOTE}>Changing it signs out every other browser session.</span>
              )}
            </div>
          </form>
        </section>

        {/* ------------------------------------------------------------- */}
        {/* App passwords                                                  */}
        {/* ------------------------------------------------------------- */}
        <section style={SECTION}>
          <SectionHead
            title="App passwords"
            note="For Apple Mail / iPhone (IMAP + SMTP submission)."
            count={appPasswords?.length ?? 0}
          />

          <div style={{display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12}}>
            <input
              style={{...FIELD, width: 240}}
              value={appLabel}
              onChange={event => setAppLabel(event.target.value)}
              placeholder="Label (e.g. Apple Mail)"
            />
            {(['imap', 'smtp'] as const).map(protocol => (
              <label
                key={protocol}
                style={{display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--ink2)'}}>
                <input
                  type="checkbox"
                  checked={appProtocols[protocol]}
                  onChange={event =>
                    setAppProtocols(current => ({...current, [protocol]: event.target.checked}))
                  }
                />
                {protocol.toUpperCase()}
              </label>
            ))}
            <button className="btn primary sm" disabled={appBusy} onClick={() => void addAppPassword()}>
              {appBusy ? 'Creating…' : 'Create app password'}
            </button>
            {appNotice ? (
              <span style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
                <span
                  className={noticeBadge(appNotice.tone).className}
                  style={noticeBadgeStyle(appNotice.tone)}>
                  {noticeBadge(appNotice.tone).label}
                </span>
                <span style={{fontSize: 12, color: 'var(--ink2)'}}>{appNotice.text}</span>
              </span>
            ) : null}
          </div>

          {appCreated ? (
            <div
              style={{
                marginTop: 12,
                padding: '10px 12px',
                background: '#FFFBF0',
                borderRadius: 8,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
              }}>
              <span className="badge warn">shown once</span>
              <code style={{...MONO, fontSize: 13, fontWeight: 700, color: 'var(--ink)'}}>
                {appCreated.password}
              </code>
              <button
                className="btn secondary sm"
                onClick={() => void navigator.clipboard?.writeText(appCreated.password)}>
                <Copy size={13} strokeWidth={1.7} aria-hidden />
                Copy
              </button>
              <button className="btn ghost sm" onClick={() => setAppCreated(null)}>
                Done
              </button>
              <span style={{fontSize: 11, color: 'var(--ink3)', width: '100%'}}>
                Copy it now — the server stores only a hash. IMAP: this server, port 1143
                (993 with TLS) · SMTP: port 2587 · user: your email address.
              </span>
            </div>
          ) : null}

          <div className="mtable" style={{marginTop: 12}}>
            <div className="mhead" style={{gridTemplateColumns: '1.3fr .9fr .9fr .9fr 72px'}}>
              <span>Label</span>
              <span>Protocols</span>
              <span>Created</span>
              <span>Last used</span>
              <span />
            </div>
            {appPasswords === null ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                Loading app passwords…
              </div>
            ) : appPasswords.length === 0 ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                No app passwords yet. Create one for each mail client you connect.
              </div>
            ) : (
              appPasswords.map(item => (
                <div
                  key={item.id}
                  className="mrow2"
                  style={{gridTemplateColumns: '1.3fr .9fr .9fr .9fr 72px', cursor: 'default'}}>
                  <span className="nm2">{item.label}</span>
                  <span style={{fontSize: 11.5, color: 'var(--ink2)'}}>
                    {item.protocols.length > 0 ? item.protocols.join(', ') : 'imap, smtp'}
                  </span>
                  <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>{fmtDateTime(item.createdAt)}</span>
                  <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>{fmtDateTime(item.lastUsedAt)}</span>
                  <button
                    className="btn ghost sm"
                    disabled={appRevoking !== null}
                    onClick={() => void revokeAppPasswordById(item.id)}>
                    {appRevoking === item.id ? '…' : 'Revoke'}
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        {/* ------------------------------------------------------------- */}
        {/* Agent access (MCP / other HTTP agents)                         */}
        {/* ------------------------------------------------------------- */}
        <section style={SECTION}>
          <SectionHead
            title="Agent access"
            note="Bearer tokens for MCP servers and other agents."
            count={agentTokens?.filter(item => item.active).length ?? 0}
          />

          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            An agent sends <code style={MONO}>Authorization: Bearer mm_…</code> to{' '}
            <code style={MONO}>/api/agent</code> and gets folders, messages, threads, reply/send,
            flags/move and calendar reads within its scopes. Tokens are per account and revocable;
            the API is read-mostly and cannot touch aliases, domains or admin settings.
          </div>

          <div style={{display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12}}>
            <input
              style={{...FIELD, width: 240}}
              value={agentLabel}
              onChange={event => setAgentLabel(event.target.value)}
              placeholder="Label (e.g. Claude Desktop)"
            />
            {AGENT_SCOPES.map(scope => (
              <label
                key={scope.key}
                title={scope.hint}
                style={{display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--ink2)'}}>
                <input
                  type="checkbox"
                  checked={agentScopes[scope.key]}
                  onChange={event =>
                    setAgentScopes(current => ({...current, [scope.key]: event.target.checked}))
                  }
                />
                {scope.label}
              </label>
            ))}
            <button className="btn primary sm" disabled={agentBusy} onClick={() => void addAgentToken()}>
              {agentBusy ? 'Creating…' : 'Create token'}
            </button>
            {agentNotice ? (
              <span style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
                <span
                  className={noticeBadge(agentNotice.tone).className}
                  style={noticeBadgeStyle(agentNotice.tone)}>
                  {noticeBadge(agentNotice.tone).label}
                </span>
                <span style={{fontSize: 12, color: 'var(--ink2)'}}>{agentNotice.text}</span>
              </span>
            ) : null}
          </div>

          {agentCreated ? (
            <div
              style={{
                marginTop: 12,
                padding: '10px 12px',
                background: '#FFFBF0',
                borderRadius: 8,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
              }}>
              <span className="badge warn">shown once</span>
              <code style={{...MONO, fontSize: 13, fontWeight: 700, color: 'var(--ink)'}}>
                {agentCreated.token}
              </code>
              <button
                className="btn secondary sm"
                onClick={() => void navigator.clipboard?.writeText(agentCreated.token)}>
                <Copy size={13} strokeWidth={1.7} aria-hidden />
                Copy
              </button>
              <button className="btn ghost sm" onClick={() => setAgentCreated(null)}>
                Done
              </button>
              <span style={{fontSize: 11, color: 'var(--ink3)', width: '100%'}}>
                Copy it now — the server stores only a SHA-256 hash. Scopes:{' '}
                {agentCreated.scopes.join(', ') || '—'}. Send it as{' '}
                <code>Authorization: Bearer &lt;token&gt;</code>.
              </span>
            </div>
          ) : null}

          <div className="mtable" style={{marginTop: 12}}>
            <div className="mhead" style={{gridTemplateColumns: '1.2fr 1fr .9fr .9fr 82px'}}>
              <span>Label</span>
              <span>Scopes</span>
              <span>Created</span>
              <span>Last used</span>
              <span />
            </div>
            {agentTokens === null ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                Loading agent tokens…
              </div>
            ) : agentTokens.length === 0 ? (
              <div className="mrow2" style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                No agent tokens yet. Create one for each MCP server or agent you connect.
              </div>
            ) : (
              agentTokens.map(item => (
                <div
                  key={item.id}
                  className="mrow2"
                  style={{
                    gridTemplateColumns: '1.2fr 1fr .9fr .9fr 82px',
                    cursor: 'default',
                    opacity: item.active ? 1 : 0.55,
                  }}>
                  <span className="nm2">{item.label}</span>
                  <span style={{fontSize: 11.5, color: 'var(--ink2)'}}>
                    {item.scopes.length > 0 ? item.scopes.join(', ') : '—'}
                  </span>
                  <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>{fmtDateTime(item.createdAt)}</span>
                  <span style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                    {fmtDateTime(item.lastUsedAt)}
                  </span>
                  {item.active ? (
                    <button
                      className="btn ghost sm"
                      disabled={agentRevoking !== null}
                      onClick={() => void revokeAgentTokenById(item.id)}>
                      {agentRevoking === item.id ? '…' : 'Revoke'}
                    </button>
                  ) : (
                    <span className="badge warn">revoked</span>
                  )}
                </div>
              ))
            )}
          </div>
          <div style={{...NOTE, marginTop: 8}}>
            The secret is never listed again: only a SHA-256 hash is stored. Revoking a token
            invalidates it immediately; the row stays here for audit.
          </div>
        </section>

        {/* ------------------------------------------------------------- */}
        {/* Delivery + booking context                                     */}
        {/* ------------------------------------------------------------- */}
        <section style={SECTION}>
          <SectionHead title="Delivery & booking" note="Read-only summary; edit in Admin / Calendar." />
          <FlatRow label="Sending provider" value={send ? `${send.provider} · ${send.ready ? 'ready' : 'not ready'}` : '—'} />
          <FlatRow label="From address" value={send?.from || '—'} />
          <FlatRow label="Provider detail" value={send?.detail || '—'} />
          <FlatRow
            label="Booking slug"
            value={booking ? `/booking?slug=${booking.bookingSlug}` : '—'}
            mono={booking !== null}
          />
          <FlatRow label="Booking timezone" value={booking?.bookingTimezone ?? '—'} />
        </section>

        {/* ------------------------------------------------------------- */}
        {/* Shortcuts                                                      */}
        {/* ------------------------------------------------------------- */}
        <section style={SECTION}>
          <SectionHead title="Manage" note={isAdmin ? undefined : 'Admin shortcuts need owner/admin.'} />
          {shortcuts
            .filter(item => !item.adminOnly || isAdmin)
            .map(item => (
              <div
                key={item.path}
                role="button"
                tabIndex={0}
                style={TAPPABLE}
                onClick={() => navigate(item.path)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    navigate(item.path);
                  }
                }}>
                <span
                  className="ic"
                  style={{
                    width: 16,
                    height: 16,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--ink3)',
                    flex: 'none',
                  }}>
                  <item.icon size={15} strokeWidth={1.7} aria-hidden />
                </span>
                <span style={{minWidth: 0}}>
                  <span style={{display: 'block', fontSize: 13, fontWeight: 600}}>{item.label}</span>
                  <span style={{display: 'block', fontSize: 11, color: 'var(--ink3)', marginTop: 1}}>
                    {item.hint}
                  </span>
                </span>
                <span style={{marginLeft: 'auto', color: 'var(--ink3)', display: 'inline-flex'}}>
                  <ChevronRight size={15} strokeWidth={1.7} aria-hidden />
                </span>
              </div>
            ))}
        </section>

        {/* ------------------------------------------------------------- */}
        {/* Sign out                                                       */}
        {/* ------------------------------------------------------------- */}
        <section style={{...SECTION, marginBottom: 0}}>
          <SectionHead title="Session" note="Signing out clears this browser's session cookie." />
          <div style={{display: 'flex', alignItems: 'center', gap: 12, marginTop: 12}}>
            <button
              className="btn secondary sm"
              style={{color: 'var(--error)'}}
              disabled={signingOut}
              onClick={() => void handleSignOut()}>
              <LogOut size={14} strokeWidth={1.7} aria-hidden />
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
            <span style={NOTE}>You will be returned to the sign-in screen. App passwords stay valid.</span>
          </div>
        </section>
      </div>
    </div>
  );
}
