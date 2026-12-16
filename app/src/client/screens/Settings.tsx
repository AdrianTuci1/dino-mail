import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  Bot,
  CalendarClock,
  CalendarDays,
  Check,
  ChevronRight,
  Copy,
  Download,
  Globe,
  HardDriveDownload,
  KeyRound,
  KeySquare,
  LockKeyhole,
  LogOut,
  Mail as MailIcon,
  Mailbox,
  Palette,
  PenLine,
  RotateCw,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserRound,
  Users,
  type LucideIcon,
} from 'lucide-react';
import * as QRCode from 'qrcode';
import {navigate} from '../router';
import '../settings-extra.css';
import {
  BACKGROUND_ACCEPT,
  BACKGROUND_MAX_BYTES,
  fetchAppearance,
  notifyAppearanceChanged,
  rememberAppearance,
  saveAppearance,
  visualFromAppearance,
  type Appearance,
  type AppearancePatch,
  type AppearanceVisual,
  type BackgroundMimeType,
} from '../appearance-api';
import {
  BACKUP_EXPORT_URL,
  backupArchiveUrl,
  changeAccountPassword,
  createAppPassword,
  disableTwoFactor,
  enableTwoFactor,
  fetchAccountList,
  fetchCalendarSettings,
  fetchSendStatus,
  fetchSessionAccount,
  fetchSenderIdentity,
  fetchTwoFactorStatus,
  getBackupStatus,
  listAppPasswords,
  notifyIdentityChanged,
  regenerateRecoveryCodes,
  revokeAppPassword,
  runBackupNow,
  saveSenderIdentity,
  setupTwoFactor,
  signOut,
  type AccountSummary,
  type AppPasswordSummary,
  type BackupArchive,
  type BackupRequest,
  type BackupStatus,
  type CalendarSettings,
  type CreatedAppPassword,
  type SenderIdentity,
  type SenderIdentityUpdate,
  type SendStatus,
  type SessionAccount,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from '../settings-api';

/**
 * Account settings: a set of focusable views reached from one sub-navigation
 * and deep-linked as `/settings?view=<id>` (Profile, Mail, Appearance,
 * Signature, Password, App passwords, Agent tokens, Advanced).
 *
 * The active view comes from the URL and is kept in sync through
 * history.pushState / replaceState + popstate, so reload, browser Back/Forward
 * and direct links all land on the same view without touching the app shell
 * (which treats `/settings` and `/settings/*` as the settings screen).
 *
 * Everything here uses the shared theme tokens (via inline styles plus
 * `settings-extra.css`), so light/dark/sand/ocean/midnight and the optional
 * workspace background stay readable.
 */

type SettingsViewId =
  | 'profile'
  | 'mail'
  | 'appearance'
  | 'signature'
  | 'password'
  | 'two-factor'
  | 'app-passwords'
  | 'agent-tokens'
  | 'advanced'
  | 'backup';

type MailLayout = 'gmail' | 'split';

/** GET/PUT /api/settings/mail: the per-mailbox mail layout preference. */
interface MailLayoutSettings {
  layout: MailLayout;
  defaults: {layout: MailLayout};
  updatedAt: number | null;
}

interface SettingsViewDef {
  id: SettingsViewId;
  label: string;
  icon: LucideIcon;
  /** Title shown in the view's section head. */
  title: string;
  /** Short one-line note shown next to the title. */
  note: string;
  /**
   * Owner-only view: hidden from the nav for admin/member/viewer (the server
   * also refuses the backing API with 403). A deep link shows an in-app notice.
   */
  ownerOnly?: boolean;
}

const SETTINGS_VIEWS: ReadonlyArray<SettingsViewDef> = [
  {
    id: 'profile',
    label: 'Profile',
    icon: UserRound,
    title: 'Profile',
    note: 'Your account on this installation.',
  },
  {
    id: 'mail',
    label: 'Mail',
    icon: MailIcon,
    title: 'Mail layout',
    note: 'How messages are shown for this mailbox.',
  },
  {
    id: 'appearance',
    label: 'Appearance',
    icon: Palette,
    title: 'Appearance',
    note: 'Theme and background for this mailbox.',
  },
  {
    id: 'signature',
    label: 'Signature',
    icon: PenLine,
    title: 'Sender identity & signature',
    note: 'From name, footer and profile image for outgoing mail.',
  },
  {
    id: 'password',
    label: 'Password',
    icon: LockKeyhole,
    title: 'Change password',
    note: 'At least 8 characters.',
  },
  {
    id: 'two-factor',
    label: 'Two-factor',
    icon: ShieldCheck,
    title: 'Two-factor authentication',
    note: 'TOTP codes + single-use recovery codes for sign-in.',
  },
  {
    id: 'app-passwords',
    label: 'App passwords',
    icon: KeySquare,
    title: 'App passwords',
    note: 'For Apple Mail / iPhone (IMAP + SMTP submission).',
  },
  {
    id: 'agent-tokens',
    label: 'Agent tokens',
    icon: Bot,
    title: 'Agent access',
    note: 'Bearer tokens for MCP servers and other agents.',
  },
  {
    id: 'advanced',
    label: 'Advanced',
    icon: SlidersHorizontal,
    title: 'Delivery, booking & shortcuts',
    note: 'Read-only summary; edit in Admin / Calendar.',
  },
  {
    id: 'backup',
    label: 'Backup',
    icon: HardDriveDownload,
    title: 'Backup & restore',
    note: 'Automatic encrypted host backups, archives and export.',
    ownerOnly: true,
  },
];

const SETTINGS_VIEW_IDS = new Set<string>(SETTINGS_VIEWS.map(view => view.id));

/** Friendly aliases accepted in `?view=` (old/hand-written links). */
const SETTINGS_VIEW_ALIASES: Record<string, SettingsViewId> = {
  account: 'profile',
  identity: 'signature',
  'sender-identity': 'signature',
  sender: 'signature',
  apps: 'app-passwords',
  'app-password': 'app-passwords',
  agents: 'agent-tokens',
  agent: 'agent-tokens',
  'agent-access': 'agent-tokens',
  tokens: 'agent-tokens',
  security: 'password',
  'change-password': 'password',
  password: 'password',
  '2fa': 'two-factor',
  totp: 'two-factor',
  mfa: 'two-factor',
  twofactor: 'two-factor',
  'two-factor-authentication': 'two-factor',
  admin: 'advanced',
  delivery: 'advanced',
  shortcuts: 'advanced',
  backups: 'backup',
  export: 'backup',
  restore: 'backup',
  archives: 'backup',
};

/** Legacy `#section` hashes (the pre-views page used `#appearance`, `#sender-identity`). */
const SETTINGS_HASH_VIEWS: Record<string, SettingsViewId> = {
  profile: 'profile',
  mail: 'mail',
  appearance: 'appearance',
  signature: 'signature',
  'sender-identity': 'signature',
  identity: 'signature',
  password: 'password',
  'change-password': 'password',
  'two-factor': 'two-factor',
  '2fa': 'two-factor',
  totp: 'two-factor',
  mfa: 'two-factor',
  'app-passwords': 'app-passwords',
  'agent-access': 'agent-tokens',
  'agent-tokens': 'agent-tokens',
  advanced: 'advanced',
  backup: 'backup',
  backups: 'backup',
  export: 'backup',
  restore: 'backup',
};

const MAIL_LAYOUT_OPTIONS: ReadonlyArray<{
  id: MailLayout;
  name: string;
  description: string;
  tag: string;
}> = [
  {
    id: 'gmail',
    name: 'Gmail style — single column',
    description:
      'Full-width list; opening a message shows it full-width with Back. Nothing sits next to the list.',
    tag: 'recommended · default',
  },
  {
    id: 'split',
    name: 'Split — list + reading pane',
    description:
      'Classic two columns: the message list on the left and the open message in a reading pane on the right.',
    tag: 'classic',
  },
];

function mailLayoutName(layout: MailLayout): string {
  return MAIL_LAYOUT_OPTIONS.find(option => option.id === layout)?.name ?? layout;
}

/** Normalises `?view=` (case-insensitive) and aliases; `null` when unknown. */
function normalizeSettingsView(raw: string | null | undefined): SettingsViewId | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (SETTINGS_VIEW_IDS.has(key)) return key as SettingsViewId;
  return SETTINGS_VIEW_ALIASES[key] ?? null;
}

/** Active view for the current URL: `?view=` first, then legacy `#hash`, else profile. */
function resolveSettingsViewFromLocation(): SettingsViewId {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = normalizeSettingsView(params.get('view'));
  if (fromQuery) return fromQuery;
  const hash = window.location.hash.replace(/^#/, '').toLowerCase();
  return SETTINGS_HASH_VIEWS[hash] ?? 'profile';
}

function settingsViewHref(view: SettingsViewId): string {
  return `/settings?view=${view}`;
}

function normalizeMailLayoutSettings(value: unknown): MailLayoutSettings | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const layout = record.layout === 'split' ? 'split' : record.layout === 'gmail' ? 'gmail' : null;
  if (!layout) return null;
  const defaultsRecord =
    record.defaults && typeof record.defaults === 'object'
      ? (record.defaults as Record<string, unknown>)
      : null;
  const defaultsLayout: MailLayout = defaultsRecord?.layout === 'split' ? 'split' : 'gmail';
  return {
    layout,
    defaults: {layout: defaultsLayout},
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : null,
  };
}

/**
 * Settings-local mail-layout calls. GET failures are treated as "unknown"
 * (the view falls back to the default and only surfaces an error on Save) so
 * the page keeps working against a server without the endpoint yet.
 */
async function fetchMailLayoutSettings(): Promise<
  {ok: true; data: MailLayoutSettings} | {ok: false; message: string}
> {
  try {
    const response = await fetch('/api/settings/mail');
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {message?: string} | null;
      return {
        ok: false,
        message:
          body?.message ??
          (response.status === 404
            ? 'Mail layout settings are not available on this server yet.'
            : 'Could not load the mail layout.'),
      };
    }
    const data = normalizeMailLayoutSettings(await response.json().catch(() => null));
    if (!data) return {ok: false, message: 'Unexpected response while loading the mail layout.'};
    return {ok: true, data};
  } catch {
    return {ok: false, message: 'Could not reach the server.'};
  }
}

async function saveMailLayoutSettings(
  layout: MailLayout,
): Promise<{ok: true; data: MailLayoutSettings} | {ok: false; message: string}> {
  try {
    const response = await fetch('/api/settings/mail', {
      method: 'PUT',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({layout}),
    });
    const body = (await response.json().catch(() => null)) as
      | (Partial<MailLayoutSettings> & {error?: string; message?: string})
      | null;
    if (!response.ok) {
      return {
        ok: false,
        message:
          body?.message ??
          (response.status === 404
            ? 'Mail layout settings are not available on this server yet.'
            : 'Could not save the mail layout.'),
      };
    }
    const data = normalizeMailLayoutSettings(body);
    if (!data) return {ok: false, message: 'Unexpected response while saving the mail layout.'};
    return {ok: true, data};
  } catch {
    return {ok: false, message: 'Could not reach the server.'};
  }
}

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
// Settings → Backup helpers (mirror server/storage/backup-view-routes.ts).
// ---------------------------------------------------------------------------

/** Status polling cadence and ceiling while an on-demand backup is in flight. */
const BACKUP_POLL_INTERVAL_MS = 3000;
const BACKUP_POLL_TIMEOUT_MS = 75000;

/** `1234567` → `1.2 MB`; compact enough for the archive table. */
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[index] ?? 'B'}`;
}

/** Relative age from the API's `ageSeconds` (`5 min ago`, `3 h ago`, `1 d ago`). */
function fmtAge(ageSeconds: number): string {
  if (!Number.isFinite(ageSeconds) || ageSeconds < 0) return '—';
  const seconds = Math.floor(ageSeconds);
  if (seconds < 60) return seconds <= 5 ? 'just now' : `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

function fmtArchiveDateTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : '—';
}

/** Copy for the in-flight/last on-demand request (`data-backup-request`). */
function backupRequestInfo(request: BackupRequest): {tone: Notice['tone']; text: string} {
  const at = request.at ? fmtArchiveDateTime(request.at) : '';
  switch (request.state) {
    case 'pending':
      return {
        tone: 'warn',
        text: 'Backup requested — waiting for the host trigger to pick it up (it runs every minute).',
      };
    case 'running':
      return {
        tone: 'warn',
        text: `The host is running the backup now${at ? ` (started ${at})` : ''}…`,
      };
    case 'done':
      return {
        tone: 'ok',
        text: `Last on-demand backup completed${request.file ? `: ${request.file}` : ''}${
          at ? ` · ${at}` : ''
        }.`,
      };
    case 'error':
      return {
        tone: 'error',
        text: `Last on-demand backup failed: ${request.error ?? 'the host trigger reported an error'}${
          at ? ` · ${at}` : ''
        }.`,
      };
    default:
      return {tone: 'ok', text: ''};
  }
}

/** Archive list summary: `3 archives · 12.3 MB` (+ truncation note when > 20). */
function backupArchiveSummary(status: BackupStatus): string {
  const label = `${status.count} archive${status.count === 1 ? '' : 's'} · ${fmtBytes(status.totalBytes)}`;
  if (status.count > status.archives.length) {
    return `${label} · showing the newest ${status.archives.length}`;
  }
  return label;
}

/** Latest archive one-liner: name · relative age · size (or `None yet`). */
function backupLatestSummary(archive: BackupArchive | null): string {
  if (!archive) return 'None yet';
  return `${archive.name} · ${fmtAge(archive.ageSeconds)} · ${fmtBytes(archive.size)}`;
}

// ---------------------------------------------------------------------------
// Sender identity & signature helpers (limits mirror server/branding/store.ts).
// ---------------------------------------------------------------------------

const DISPLAY_NAME_MAX = 120;
const SIGNATURE_MAX = 4000;
const AVATAR_MAX_BYTES = 512 * 1024;
const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type AvatarMime = (typeof AVATAR_TYPES)[number];
const BACKGROUND_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

/** A picked (not yet saved) profile image: base64 + a data-URL preview. */
interface AvatarDraft {
  mimeType: AvatarMime;
  contentBase64: string;
  previewUrl: string;
}

/**
 * A picked (not yet saved) workspace background. Mirrors `AvatarDraft`; the
 * client-side checks here are a fast fail — the server re-validates the bytes
 * (magic numbers) and the 2 MiB cap.
 */
interface BackgroundDraft {
  mimeType: BackgroundMimeType;
  contentBase64: string;
  previewUrl: string;
  filename: string;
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
  return tone === 'error' ? {background: 'var(--err-bg)', color: 'var(--error)'} : undefined;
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
 * its own auth state instead of a reload. The appearance callbacks let the
 * shell (which renders `.app` and the background layer) show live previews and
 * commit saved values without a reload.
 */
export function SettingsScreen({
  onSignOut,
  onAppearanceCommitted,
  onAppearancePreview,
}: {
  onSignOut?: () => void | Promise<void>;
  /** Commit a visual as the shell's saved appearance. */
  onAppearanceCommitted?: (visual: AppearanceVisual) => void;
  /** Live preview of an unsaved draft; `null` reverts to the saved visual. */
  onAppearancePreview?: (visual: AppearanceVisual | null) => void;
} = {}) {
  // Active view comes from `/settings?view=<id>` so reload, Back/Forward and
  // direct links open the same page. All data below is still loaded once for
  // the whole screen; switching views is instant and never refetches.
  const [activeView, setActiveView] = useState<SettingsViewId>(() =>
    resolveSettingsViewFromLocation(),
  );
  const rootRef = useRef<HTMLDivElement | null>(null);

  const [me, setMe] = useState<SessionAccount | null>(null);
  const [accounts, setAccounts] = useState<{items: AccountSummary[]; sessionAccount: string; current: string; currentPermission: string} | null>(null);
  const [booking, setBooking] = useState<CalendarSettings | null>(null);
  const [send, setSend] = useState<SendStatus | null>(null);
  const [appPasswords, setAppPasswords] = useState<AppPasswordSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Mail layout preference (Gmail single column vs split reading pane).
  const [mailLayout, setMailLayout] = useState<MailLayoutSettings>({
    layout: 'gmail',
    defaults: {layout: 'gmail'},
    updatedAt: null,
  });
  const [mailLayoutAvailable, setMailLayoutAvailable] = useState(true);
  const [mailLayoutDraft, setMailLayoutDraft] = useState<MailLayout>('gmail');
  const [mailLayoutSaving, setMailLayoutSaving] = useState(false);
  const [mailLayoutNotice, setMailLayoutNotice] = useState<Notice | null>(null);

  // Sender identity & signature (display name, footer text, profile image).
  const [identity, setIdentity] = useState<SenderIdentity | null>(null);
  const [identityDisplayName, setIdentityDisplayName] = useState('');
  const [identitySignature, setIdentitySignature] = useState('');
  const [avatarDraft, setAvatarDraft] = useState<AvatarDraft | 'remove' | null>(null);
  const [identityBusy, setIdentityBusy] = useState(false);
  const [identityNotice, setIdentityNotice] = useState<Notice | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  // Appearance: per-account theme + optional workspace background. The theme
  // cards and background/opacity controls preview live (handed to the shell,
  // which renders `.app`) and are only persisted for this mailbox on Save.
  const [appearance, setAppearance] = useState<Appearance | null>(null);
  const [themeDraft, setThemeDraft] = useState('light');
  const [opacityDraft, setOpacityDraft] = useState(0.35);
  const [bgDraft, setBgDraft] = useState<BackgroundDraft | 'remove' | null>(null);
  const [appearanceBusy, setAppearanceBusy] = useState(false);
  const [appearanceNotice, setAppearanceNotice] = useState<Notice | null>(null);
  const bgInputRef = useRef<HTMLInputElement | null>(null);

  // Change password form.
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordErrors, setPasswordErrors] = useState<PasswordErrors>({});
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState<Notice | null>(null);

  // Two-factor authentication (TOTP + recovery codes).
  const [twoFactorStatus, setTwoFactorStatus] = useState<TwoFactorStatus | null>(null);
  const [twoFactorLoadError, setTwoFactorLoadError] = useState<string | null>(null);
  const [twoFactorPassword, setTwoFactorPassword] = useState('');
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [twoFactorSetup, setTwoFactorSetup] = useState<TwoFactorSetup | null>(null);
  const [twoFactorQr, setTwoFactorQr] = useState<string | null>(null);
  const [twoFactorQrError, setTwoFactorQrError] = useState(false);
  /** Plaintext recovery codes currently on screen: from setup or a regeneration. */
  const [twoFactorCodes, setTwoFactorCodes] = useState<{
    kind: 'setup' | 'regenerated';
    codes: string[];
  } | null>(null);
  const [twoFactorErrors, setTwoFactorErrors] = useState<{password?: string; code?: string}>({});
  const [twoFactorBusy, setTwoFactorBusy] = useState<
    null | 'setup' | 'enable' | 'disable' | 'regenerate'
  >(null);
  const [twoFactorNotice, setTwoFactorNotice] = useState<Notice | null>(null);
  const [twoFactorCopied, setTwoFactorCopied] = useState<'secret' | 'codes' | null>(null);

  // Settings → Backup (owner-only): host archives + on-demand trigger state.
  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null);
  const [backupLoadError, setBackupLoadError] = useState<string | null>(null);
  const [backupLoading, setBackupLoading] = useState(false);
  const [backupRequesting, setBackupRequesting] = useState(false);
  const [backupPolling, setBackupPolling] = useState(false);
  const [backupNotice, setBackupNotice] = useState<Notice | null>(null);
  /** Latest poll/timer handle; one poll at a time, cancelled on leave/unmount. */
  const backupPollRef = useRef<{
    cancelled: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    token: number;
  } | null>(null);
  const backupPollSeqRef = useRef(0);
  /** `{latest, count}` before the request so a new archive proves completion. */
  const backupBaselineRef = useRef<{latest: string | null; count: number} | null>(null);
  /** True while an owner is actually looking at the Backup view. */
  const backupViewActiveRef = useRef(false);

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
    const [session, list, calendarSettings, sendStatus, passwords, tokens, senderIdentity, appearanceState, mailPrefs, twoFactor] = await Promise.all([
      fetchSessionAccount(),
      fetchAccountList(),
      fetchCalendarSettings(),
      fetchSendStatus(),
      listAppPasswords(),
      fetchAgentTokens(),
      fetchSenderIdentity(),
      fetchAppearance(),
      fetchMailLayoutSettings(),
      fetchTwoFactorStatus(),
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
    if (appearanceState.ok) {
      setAppearance(appearanceState.data);
      setThemeDraft(appearanceState.data.theme);
      setOpacityDraft(appearanceState.data.backgroundOpacity);
      setBgDraft(null);
      setAppearanceNotice(null);
      rememberAppearance(appearanceState.data);
      // The shell normally committed this already; committing again keeps
      // Settings in sync if the shell's own fetch is still in flight.
      onAppearanceCommitted?.(visualFromAppearance(appearanceState.data));
    } else {
      setAppearanceNotice({tone: 'error', text: appearanceState.message});
      if (!appearance) {
        setAppearance({
          accountId: '',
          theme: 'light',
          themes: [],
          backgroundUrl: null,
          hasBackground: false,
          backgroundOpacity: 0.35,
          defaults: {theme: 'light', backgroundOpacity: 0.35},
          updatedAt: null,
        });
      }
    }
    if (mailPrefs.ok) {
      setMailLayout(mailPrefs.data);
      setMailLayoutDraft(mailPrefs.data.layout);
      setMailLayoutNotice(null);
      setMailLayoutAvailable(true);
    } else {
      // The endpoint may not exist on an older server yet: fall back to the
      // Gmail default silently and only surface an error if the user saves.
      setMailLayout({
        layout: 'gmail',
        defaults: {layout: 'gmail'},
        updatedAt: null,
      });
      setMailLayoutDraft('gmail');
      setMailLayoutAvailable(false);
    }
    if (twoFactor.ok) {
      setTwoFactorStatus(twoFactor.data);
      setTwoFactorLoadError(null);
    } else {
      // The endpoint may not exist on an older server yet: keep the view usable
      // (status unknown) and show the failure inline in the section.
      setTwoFactorLoadError(twoFactor.message);
    }
    // `appearance` is only read to keep an existing state on a failed refresh;
    // excluding it keeps `load` stable for the mount effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onAppearanceCommitted]);

  useEffect(() => {
    void load();
  }, [load]);

  // -------------------------------------------------------------------------
  // Settings → Backup: status loading + on-demand polling (owner-only)
  // -------------------------------------------------------------------------

  /** Cancels an in-flight poll and clears its baseline. Safe after unmount. */
  const stopBackupPolling = useCallback(() => {
    const current = backupPollRef.current;
    backupPollRef.current = null;
    backupPollSeqRef.current += 1;
    backupBaselineRef.current = null;
    if (current) {
      current.cancelled = true;
      if (current.timer !== null) clearTimeout(current.timer);
    }
    setBackupPolling(false);
  }, []);

  /**
   * Polls `GET /api/admin/backup/status` every ~3 s until the host reports the
   * request done/error, a new archive appears, or ~75 s pass. The host trigger
   * runs from cron every minute; the app only waits on `status.json` and never
   * writes it. `baseline` is the archive state before the request, so a new
   * archive proves completion even if `request.json` and `status.json` race.
   */
  const startBackupPolling = useCallback((baseline: {latest: string | null; count: number}) => {
    const previous = backupPollRef.current;
    if (previous) {
      previous.cancelled = true;
      if (previous.timer !== null) clearTimeout(previous.timer);
    }
    const token = backupPollSeqRef.current + 1;
    backupPollSeqRef.current = token;
    backupBaselineRef.current = baseline;
    const state: {cancelled: boolean; timer: ReturnType<typeof setTimeout> | null; token: number} = {
      cancelled: false,
      timer: null,
      token,
    };
    backupPollRef.current = state;
    setBackupPolling(true);
    const startedAt = Date.now();
    const isCurrent = (): boolean => !state.cancelled && backupPollSeqRef.current === token;

    const finish = (notice: Notice | null): void => {
      if (!isCurrent()) return;
      state.cancelled = true;
      if (state.timer !== null) clearTimeout(state.timer);
      backupPollRef.current = null;
      backupPollSeqRef.current += 1;
      backupBaselineRef.current = null;
      setBackupPolling(false);
      if (notice) setBackupNotice(notice);
    };

    const tick = async (): Promise<void> => {
      if (!isCurrent()) return;
      const result = await getBackupStatus();
      if (!isCurrent()) return;
      if (!result.ok) {
        finish({
          tone: 'error',
          text: `Could not refresh the backup status: ${result.message}`,
        });
        return;
      }
      const data = result.data;
      setBackupStatus(data);
      setBackupLoadError(null);
      const request = data.request;
      const latestName = data.latest?.name ?? null;
      const newArchive = latestName !== baseline.latest || data.count > baseline.count;
      if (request.state === 'done') {
        const file = request.file ?? latestName;
        const archive =
          data.archives.find(item => item.name === file) ?? (newArchive ? data.latest : null);
        finish({
          tone: 'ok',
          text: file
            ? `Backup completed: ${file}${
                archive ? ` (${fmtBytes(archive.size)})` : ''
              }. It is listed under Archives below.`
            : 'Backup completed. The new archive is listed under Archives below.',
        });
        return;
      }
      if (request.state === 'error') {
        finish({
          tone: 'error',
          text: `Backup failed: ${request.error ?? 'the host trigger reported an error.'}`,
        });
        return;
      }
      if (newArchive) {
        finish({
          tone: 'ok',
          text: latestName
            ? `Backup completed: ${latestName}. It is listed under Archives below.`
            : 'Backup completed. The new archive is listed under Archives below.',
        });
        return;
      }
      if (Date.now() - startedAt >= BACKUP_POLL_TIMEOUT_MS) {
        finish({
          tone: 'warn',
          text: 'The backup is still running on the host (the trigger runs every minute). Refresh in a moment to see the result.',
        });
        return;
      }
      state.timer = setTimeout(() => void tick(), BACKUP_POLL_INTERVAL_MS);
    };

    state.timer = setTimeout(() => void tick(), BACKUP_POLL_INTERVAL_MS);
  }, []);

  /** Loads the owner-only backup snapshot; `autoPoll` resumes waiting on a pending/running request. */
  const loadBackupStatus = useCallback(
    async (options?: {autoPoll?: boolean}): Promise<void> => {
      setBackupLoading(true);
      try {
        const result = await getBackupStatus();
        // The user may have left the view while the request was in flight:
        // never start (or keep) polling for a view that is no longer open.
        if (!backupViewActiveRef.current) return;
        if (!result.ok) {
          setBackupLoadError(result.message);
          return;
        }
        setBackupLoadError(null);
        setBackupStatus(result.data);
        const request = result.data.request;
        if (
          options?.autoPoll &&
          (request.state === 'pending' || request.state === 'running') &&
          backupPollRef.current === null
        ) {
          const baseline = backupBaselineRef.current ?? {
            latest: result.data.latest?.name ?? null,
            count: result.data.count,
          };
          startBackupPolling(baseline);
        }
      } finally {
        setBackupLoading(false);
      }
    },
    [startBackupPolling],
  );

  // Keep the active view in sync with the URL: popstate covers browser
  // Back/Forward (and programmatic popstate from the shell router); hashchange
  // covers legacy `#appearance` / `#sender-identity` links. Alias or unknown
  // `?view=` values are canonicalised in place with replaceState.
  useEffect(() => {
    const syncFromLocation = (): void => {
      const next = resolveSettingsViewFromLocation();
      setActiveView(next);
      const params = new URLSearchParams(window.location.search);
      const raw = params.get('view');
      const hashKey = window.location.hash.replace(/^#/, '').toLowerCase();
      const hashView = SETTINGS_HASH_VIEWS[hashKey];
      if (raw === null && hashView) {
        window.history.replaceState({settingsView: next}, '', settingsViewHref(next));
      } else if (raw !== null && raw !== next) {
        window.history.replaceState({settingsView: next}, '', settingsViewHref(next));
      }
    };
    syncFromLocation();
    window.addEventListener('popstate', syncFromLocation);
    window.addEventListener('hashchange', syncFromLocation);
    return () => {
      window.removeEventListener('popstate', syncFromLocation);
      window.removeEventListener('hashchange', syncFromLocation);
    };
  }, []);

  // Each view starts at the top of the settings pane.
  useEffect(() => {
    if (rootRef.current) rootRef.current.scrollTop = 0;
  }, [activeView]);

  // Build the QR image from the pending otpauth URI. A failure leaves the
  // manual secret + otpauth link visible, so setup never depends on the canvas.
  useEffect(() => {
    if (!twoFactorSetup) {
      setTwoFactorQr(null);
      setTwoFactorQrError(false);
      return;
    }
    let cancelled = false;
    setTwoFactorQr(null);
    setTwoFactorQrError(false);
    QRCode.toDataURL(twoFactorSetup.otpauthUri, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 220,
    })
      .then(url => {
        if (!cancelled) setTwoFactorQr(url);
      })
      .catch(() => {
        if (!cancelled) {
          setTwoFactorQr(null);
          setTwoFactorQrError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [twoFactorSetup]);

  // Plaintext recovery codes, the pending secret and the password field belong
  // to the Two-factor view only: clear them when navigating away.
  useEffect(() => {
    if (activeView === 'two-factor') return;
    setTwoFactorPassword('');
    setTwoFactorCode('');
    setTwoFactorSetup(null);
    setTwoFactorQr(null);
    setTwoFactorCodes(null);
    setTwoFactorErrors({});
    setTwoFactorNotice(null);
    setTwoFactorCopied(null);
  }, [activeView]);

  const sessionAccount = accounts?.sessionAccount
    ? accounts.items.find(item => item.id === accounts.sessionAccount) ?? null
    : null;
  // Admin shortcuts point at /admin*, which the shell gates on the app role
  // (owner/admin) — not on mailbox permission ("manage" on your own mailbox is
  // true for every member). Keep the two gates in sync: a member must not be
  // offered shortcuts that /admin would refuse. The server stays the boundary.
  const isAdmin = me?.role === 'owner' || me?.role === 'admin';
  // Settings → Backup is owner-only (the server enforces backup.manage): the
  // nav chip and the Profile card are hidden for admin/member/viewer and a
  // deep link renders an in-app notice instead of the controls.
  const isOwner = me?.role === 'owner';
  const visibleViews = SETTINGS_VIEWS.filter(view => !view.ownerOnly || isOwner);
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

  // -------------------------------------------------------------------------
  // Settings → Backup: load when an owner opens the view, poll while queued
  // -------------------------------------------------------------------------

  const backupInFlight =
    backupRequesting ||
    backupPolling ||
    backupStatus?.request.state === 'pending' ||
    backupStatus?.request.state === 'running';

  // Only the owner ever calls the backup API; non-owners get the notice.
  useEffect(() => {
    if (!isOwner || activeView !== 'backup') return;
    void loadBackupStatus({autoPoll: true});
  }, [isOwner, activeView, loadBackupStatus]);

  // Stop polling when leaving the Backup view (or losing owner role) and clear
  // Backup-only notices; returning reloads the status and resumes polling when
  // a request is still pending/running.
  useEffect(() => {
    const active = isOwner && activeView === 'backup';
    backupViewActiveRef.current = active;
    if (active) return;
    stopBackupPolling();
    setBackupNotice(null);
  }, [isOwner, activeView, stopBackupPolling]);

  // Unmount (leaving Settings entirely): never keep a poll timer alive.
  useEffect(() => stopBackupPolling, [stopBackupPolling]);

  /**
   * Queue an on-demand backup (`POST /api/admin/backup/run`, 202) and poll for
   * the host trigger's result. The button is disabled while a request is
   * pending/running; the archive list refreshes when it completes.
   */
  async function requestBackupNow(): Promise<void> {
    if (backupInFlight) return;
    const baseline = {
      latest: backupStatus?.latest?.name ?? null,
      count: backupStatus?.count ?? 0,
    };
    setBackupRequesting(true);
    setBackupNotice(null);
    const result = await runBackupNow();
    setBackupRequesting(false);
    // If the view was left while the POST was in flight, the request is
    // already queued; returning to Backup reloads the status and resumes polling.
    if (!backupViewActiveRef.current) return;
    if (!result.ok) {
      setBackupNotice({tone: 'error', text: result.message});
      // 409/429 means the host is already working on (or just finished) a
      // request: re-read the real state and resume polling if it is in flight.
      if (result.status === 409 || result.status === 429) {
        void loadBackupStatus({autoPoll: true});
      }
      return;
    }
    // Show the queued request immediately, then poll until the host reports
    // done/error or the new archive appears.
    setBackupStatus(current =>
      current
        ? {
            ...current,
            request: {
              state: 'pending',
              id: result.data.id,
              at: new Date().toISOString(),
            },
          }
        : current,
    );
    setBackupNotice({
      tone: 'ok',
      text: 'Backup requested — it starts within a minute. Keep this page open or refresh to see the result.',
    });
    backupBaselineRef.current = baseline;
    startBackupPolling(baseline);
  }

  // -------------------------------------------------------------------------
  // Appearance (per-mailbox theme + optional background image)
  // -------------------------------------------------------------------------

  const themes = appearance?.themes ?? [];
  const backgroundPreviewUrl: string | null =
    bgDraft === 'remove'
      ? null
      : bgDraft !== null
        ? bgDraft.previewUrl
        : (appearance?.backgroundUrl ?? null);
  const backgroundStaged = bgDraft !== null && bgDraft !== 'remove';
  const backgroundRemoved = bgDraft === 'remove';

  // Unsaved appearance drafts only live while the Appearance view is open.
  // Leaving the view (for another Settings view or another screen) resets the
  // drafts to the saved appearance so the next visit starts clean and the
  // preview never leaks into other views.
  useEffect(() => {
    if (activeView === 'appearance') return;
    setThemeDraft(appearance?.theme ?? 'light');
    setOpacityDraft(appearance?.backgroundOpacity ?? 0.35);
    setBgDraft(null);
  }, [activeView, appearance]);

  // Notices from the Appearance view (errors, "saved", "save to apply") belong
  // to that view only; drop them when navigating away.
  const previousViewRef = useRef<SettingsViewId>(activeView);
  useEffect(() => {
    const previous = previousViewRef.current;
    previousViewRef.current = activeView;
    if (previous === 'appearance' && activeView !== 'appearance') {
      setAppearanceNotice(null);
    }
  }, [activeView]);

  // Live preview: hand the draft to the shell the moment it differs from the
  // saved appearance (no Save needed to see a theme or background). Save below
  // persists it for this mailbox; leaving the Appearance view without saving
  // (or unmounting Settings) restores the saved visual.
  useEffect(() => {
    if (!appearance || activeView !== 'appearance') {
      onAppearancePreview?.(null);
      return;
    }
    const dirty =
      bgDraft !== null ||
      themeDraft !== appearance.theme ||
      opacityDraft !== appearance.backgroundOpacity;
    if (!dirty) {
      onAppearancePreview?.(null);
      return;
    }
    onAppearancePreview?.({
      theme: themeDraft,
      backgroundUrl:
        bgDraft === 'remove'
          ? null
          : bgDraft !== null
            ? bgDraft.previewUrl
            : appearance.backgroundUrl,
      hasBackground:
        bgDraft === 'remove' ? false : bgDraft !== null ? true : appearance.hasBackground,
      backgroundOpacity: opacityDraft,
    });
  }, [appearance, themeDraft, opacityDraft, bgDraft, onAppearancePreview, activeView]);

  // Leaving Settings entirely with an unsaved preview restores the saved
  // appearance; the shell owns the committed state, so a preview never leaks to
  // other screens.
  useEffect(() => {
    return () => {
      onAppearancePreview?.(null);
    };
  }, [onAppearancePreview]);

  function selectTheme(themeId: string): void {
    setThemeDraft(themeId);
    setAppearanceNotice(null);
  }

  /** Arrow keys move the radio selection (and focus) like a native radiogroup. */
  function onThemeKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, currentId: string): void {
    if (themes.length === 0) return;
    const navKeys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'];
    if (!navKeys.includes(event.key)) return;
    event.preventDefault();
    const currentIndex = Math.max(
      0,
      themes.findIndex(theme => theme.id === currentId),
    );
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % themes.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + themes.length) % themes.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = themes.length - 1;
    }
    const next = themes[nextIndex];
    if (!next) return;
    selectTheme(next.id);
    window.requestAnimationFrame(() => {
      document.getElementById(`mm-theme-${next.id}`)?.focus();
    });
  }

  async function pickBackground(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.target;
    const file = input.files?.[0] ?? null;
    // Reset so picking the same file again still fires change.
    input.value = '';
    if (!file) return;
    setAppearanceNotice(null);
    const mime = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
    if (!(BACKGROUND_TYPES as readonly string[]).includes(mime)) {
      setAppearanceNotice({tone: 'error', text: 'Upload a PNG, JPEG or WebP image.'});
      return;
    }
    if (file.size === 0) {
      setAppearanceNotice({tone: 'error', text: 'That file is empty.'});
      return;
    }
    if (file.size > BACKGROUND_MAX_BYTES) {
      setAppearanceNotice({tone: 'error', text: 'Background images can be up to 2 MiB.'});
      return;
    }
    try {
      const contentBase64 = await readFileAsBase64(file);
      if (contentBase64.length === 0) throw new Error('empty');
      setBgDraft({
        mimeType: mime as BackgroundMimeType,
        contentBase64,
        previewUrl: `data:${mime};base64,${contentBase64}`,
        filename: file.name,
      });
    } catch {
      setAppearanceNotice({tone: 'error', text: 'Could not read that image. Try another file.'});
    }
  }

  function removeBackground(): void {
    if (appearanceBusy) return;
    setAppearanceNotice(null);
    // A saved background is removed on the next Save; an unsaved pick is
    // discarded immediately (no saved background to stage a removal for).
    setBgDraft(appearance?.hasBackground ? 'remove' : null);
  }

  async function saveAppearanceSettings(): Promise<void> {
    if (appearanceBusy || themes.length === 0) return;
    setAppearanceBusy(true);
    setAppearanceNotice(null);
    const patch: AppearancePatch = {theme: themeDraft, backgroundOpacity: opacityDraft};
    if (bgDraft === 'remove') {
      patch.background = null;
    } else if (bgDraft !== null) {
      patch.background = {mimeType: bgDraft.mimeType, contentBase64: bgDraft.contentBase64};
    }
    const result = await saveAppearance(patch);
    setAppearanceBusy(false);
    if (!result.ok) {
      setAppearanceNotice({tone: 'error', text: result.message});
      return;
    }
    setAppearance(result.data);
    setThemeDraft(result.data.theme);
    setOpacityDraft(result.data.backgroundOpacity);
    setBgDraft(null);
    rememberAppearance(result.data);
    onAppearanceCommitted?.(visualFromAppearance(result.data));
    // The shell refetches + re-applies and the topbar/sidebar stay in sync.
    notifyAppearanceChanged();
    const themeName =
      result.data.themes.find(theme => theme.id === result.data.theme)?.name ??
      result.data.theme;
    setAppearanceNotice({
      tone: 'ok',
      text: `Appearance saved: ${themeName}${
        result.data.hasBackground ? ' with a background image' : ''
      } for ${actingEmail || 'this mailbox'}. Switching accounts switches the appearance.`,
    });
  }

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
  // Two-factor authentication (TOTP + recovery codes)
  // -------------------------------------------------------------------------

  async function refreshTwoFactorStatus(): Promise<void> {
    const result = await fetchTwoFactorStatus();
    if (result.ok) {
      setTwoFactorStatus(result.data);
      setTwoFactorLoadError(null);
    } else {
      setTwoFactorLoadError(result.message);
    }
  }

  async function copyTwoFactorText(text: string, what: 'secret' | 'codes'): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setTwoFactorCopied(what);
      window.setTimeout(() => {
        setTwoFactorCopied(current => (current === what ? null : current));
      }, 2000);
    } catch {
      setTwoFactorNotice({
        tone: 'warn',
        text: 'Could not copy automatically. Select the text and copy it manually.',
      });
    }
  }

  function downloadRecoveryCodes(codes: string[]): void {
    try {
      const lines = [
        'DinoMail recovery codes',
        me?.email ? `Account: ${me.email}` : null,
        '',
        ...codes,
        '',
        'Each code works once. Store them somewhere safe; they are not shown again.',
        '',
      ].filter((line): line is string => line !== null);
      const url = URL.createObjectURL(new Blob([lines.join('\n')], {type: 'text/plain;charset=utf-8'}));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'dinomail-recovery-codes.txt';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setTwoFactorNotice({
        tone: 'warn',
        text: 'Could not prepare the download. Use Copy codes instead.',
      });
    }
  }

  function handleTwoFactorError(
    error: string,
    message: string,
    options?: {password?: boolean; code?: string},
  ): void {
    if (error === 'invalid_password') {
      setTwoFactorErrors({password: 'The current password is incorrect.'});
      return;
    }
    if (error === 'invalid_code') {
      setTwoFactorErrors({
        code:
          options?.code ??
          'That code is not valid. Check your authenticator app or use an unused recovery code.',
      });
      return;
    }
    if (error === 'already_enabled' || error === 'not_enabled' || error === 'setup_required') {
      setTwoFactorNotice({tone: 'warn', text: message});
      // The on-screen pending setup is stale (e.g. enabled in another tab, or
      // already cleared): drop the secret/codes and re-read the real status.
      setTwoFactorSetup(null);
      setTwoFactorCodes(null);
      setTwoFactorQr(null);
      void refreshTwoFactorStatus();
      return;
    }
    setTwoFactorNotice({tone: 'error', text: message});
  }

  /** Step 1: prove the current password and get a pending secret + codes. */
  async function startTwoFactorSetup(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (twoFactorBusy) return;
    setTwoFactorNotice(null);
    if (twoFactorPassword.length === 0) {
      setTwoFactorErrors({password: 'Enter your current password.'});
      return;
    }
    setTwoFactorErrors({});
    setTwoFactorBusy('setup');
    const result = await setupTwoFactor(twoFactorPassword);
    setTwoFactorBusy(null);
    if (!result.ok) {
      handleTwoFactorError(result.error, result.message);
      return;
    }
    // Nothing is armed yet: the secret/codes are pending until a valid code is
    // entered in step 3. Re-running setup replaces the previous pending pair.
    setTwoFactorSetup(result.data);
    setTwoFactorCodes({kind: 'setup', codes: result.data.recoveryCodes});
    setTwoFactorCode('');
    setTwoFactorQr(null);
    setTwoFactorQrError(false);
    setTwoFactorPassword('');
    setTwoFactorCopied(null);
    void refreshTwoFactorStatus();
  }

  /** Step 3: confirm the pending secret with a TOTP code from the app. */
  async function confirmTwoFactor(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (twoFactorBusy || !twoFactorSetup) return;
    setTwoFactorNotice(null);
    const code = twoFactorCode.trim();
    if (code.length === 0) {
      setTwoFactorErrors({code: 'Enter the 6-digit code from your authenticator app.'});
      return;
    }
    setTwoFactorErrors({});
    setTwoFactorBusy('enable');
    const result = await enableTwoFactor(code);
    setTwoFactorBusy(null);
    if (!result.ok) {
      handleTwoFactorError(result.error, result.message, {
        code: 'That code is not valid. Check your authenticator app and try again.',
      });
      return;
    }
    setTwoFactorSetup(null);
    setTwoFactorCodes(null);
    setTwoFactorQr(null);
    setTwoFactorCode('');
    setTwoFactorPassword('');
    await refreshTwoFactorStatus();
    setTwoFactorNotice({
      tone: 'ok',
      text: 'Two-factor authentication is enabled. Recovery codes are not shown again — generate a new set here with your password and a code if you lose them.',
    });
  }

  /** Abandons the on-screen setup; nothing was armed (a pending row is overwritten next time). */
  function cancelTwoFactorSetup(): void {
    if (twoFactorBusy) return;
    setTwoFactorSetup(null);
    setTwoFactorCodes(null);
    setTwoFactorQr(null);
    setTwoFactorCode('');
    setTwoFactorPassword('');
    setTwoFactorErrors({});
    setTwoFactorNotice({
      tone: 'warn',
      text: 'Setup cancelled. Nothing is armed; start again to get a fresh secret and recovery codes.',
    });
    void refreshTwoFactorStatus();
  }

  /** Enabled account: password + TOTP/recovery code removes the enrolment. */
  async function submitDisableTwoFactor(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (twoFactorBusy) return;
    setTwoFactorNotice(null);
    const errors: {password?: string; code?: string} = {};
    if (twoFactorPassword.length === 0) errors.password = 'Enter your current password.';
    if (twoFactorCode.trim().length === 0) {
      errors.code = 'Enter a current authenticator code or an unused recovery code.';
    }
    if (Object.keys(errors).length > 0) {
      setTwoFactorErrors(errors);
      return;
    }
    setTwoFactorErrors({});
    setTwoFactorBusy('disable');
    const result = await disableTwoFactor(twoFactorPassword, twoFactorCode.trim());
    setTwoFactorBusy(null);
    if (!result.ok) {
      handleTwoFactorError(result.error, result.message);
      if (result.error === 'not_enabled') {
        setTwoFactorPassword('');
        setTwoFactorCode('');
        setTwoFactorSetup(null);
        setTwoFactorCodes(null);
        setTwoFactorQr(null);
      }
      return;
    }
    setTwoFactorPassword('');
    setTwoFactorCode('');
    setTwoFactorSetup(null);
    setTwoFactorCodes(null);
    setTwoFactorQr(null);
    setTwoFactorCopied(null);
    await refreshTwoFactorStatus();
    setTwoFactorNotice({
      tone: 'ok',
      text: 'Two-factor authentication is disabled. Every other browser session was signed out; this browser stays signed in. Your password and app passwords are unchanged.',
    });
  }

  /** Enabled account: replace the 10 recovery codes (password + code). */
  async function submitRegenerateRecoveryCodes(): Promise<void> {
    if (twoFactorBusy) return;
    setTwoFactorNotice(null);
    const errors: {password?: string; code?: string} = {};
    if (twoFactorPassword.length === 0) errors.password = 'Enter your current password.';
    if (twoFactorCode.trim().length === 0) {
      errors.code = 'Enter a current authenticator code or an unused recovery code.';
    }
    if (Object.keys(errors).length > 0) {
      setTwoFactorErrors(errors);
      return;
    }
    setTwoFactorErrors({});
    setTwoFactorBusy('regenerate');
    const result = await regenerateRecoveryCodes(twoFactorPassword, twoFactorCode.trim());
    setTwoFactorBusy(null);
    if (!result.ok) {
      handleTwoFactorError(result.error, result.message);
      return;
    }
    setTwoFactorCodes({kind: 'regenerated', codes: result.data.recoveryCodes});
    setTwoFactorPassword('');
    setTwoFactorCode('');
    setTwoFactorCopied(null);
    await refreshTwoFactorStatus();
    setTwoFactorNotice({
      tone: 'ok',
      text: 'New recovery codes generated. The previous codes no longer work; save the new ones now.',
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

  /**
   * Plaintext recovery-code block shared by the setup flow and a regeneration:
   * copy/download are the only ways to keep the codes, since only salted hashes
   * are stored server-side.
   */
  function renderRecoveryCodes(kind: 'setup' | 'regenerated') {
    const codes = twoFactorCodes?.codes ?? [];
    return (
      <div
        className="settings-2fa-step"
        data-two-factor-codes-panel
        data-two-factor-codes-kind={kind}>
        <h3>{kind === 'setup' ? '2. Save your recovery codes' : 'New recovery codes'}</h3>
        <p>
          Each code works <b>once</b> and is the way back in if you lose your authenticator.
          They are shown only now — the server keeps just salted hashes. Copy or download them
          before continuing.
        </p>
        <div
          className="settings-recovery-codes"
          data-two-factor-codes
          data-two-factor-codes-kind={kind}>
          {codes.map(code => (
            <code key={code} className="settings-recovery-code">
              {code}
            </code>
          ))}
        </div>
        <div className="settings-actions-row">
          <button
            type="button"
            className="btn secondary sm"
            data-two-factor-copy-codes
            disabled={codes.length === 0}
            onClick={() => void copyTwoFactorText(codes.join('\n'), 'codes')}>
            {twoFactorCopied === 'codes' ? (
              <Check size={14} strokeWidth={1.7} aria-hidden />
            ) : (
              <Copy size={14} strokeWidth={1.7} aria-hidden />
            )}
            {twoFactorCopied === 'codes' ? 'Copied' : 'Copy codes'}
          </button>
          <button
            type="button"
            className="btn secondary sm"
            data-two-factor-download-codes
            disabled={codes.length === 0}
            onClick={() => downloadRecoveryCodes(codes)}>
            <Download size={14} strokeWidth={1.7} aria-hidden />
            Download .txt
          </button>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // View navigation (URL query param + history) and mail layout preference
  // -------------------------------------------------------------------------

  const activeViewDef =
    SETTINGS_VIEWS.find(view => view.id === activeView) ?? SETTINGS_VIEWS[0]!;

  /** Switch view and reflect it in the URL so reload/Back/Forward/deep links work. */
  function openView(nextId: SettingsViewId, options?: {replace?: boolean}): void {
    const url = settingsViewHref(nextId);
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (current !== url) {
      if (options?.replace) window.history.replaceState({settingsView: nextId}, '', url);
      else window.history.pushState({settingsView: nextId}, '', url);
    }
    setActiveView(nextId);
  }

  /** Plain left-click on a view link navigates in-app; modified clicks open a new tab. */
  function onViewLinkClick(event: ReactMouseEvent<HTMLAnchorElement>, id: SettingsViewId): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    openView(id);
  }

  function onTabClick(event: ReactMouseEvent<HTMLAnchorElement>, id: SettingsViewId): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    if (id === activeView) {
      // Canonicalise `/settings` (default Profile) to `?view=profile`.
      openView(id, {replace: true});
      return;
    }
    openView(id);
  }

  /** Arrow keys move between tabs like a native tablist (roving tabindex). */
  function onTabKeyDown(
    event: ReactKeyboardEvent<HTMLAnchorElement>,
    currentId: SettingsViewId,
  ): void {
    const navKeys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'];
    if (!navKeys.includes(event.key)) return;
    event.preventDefault();
    // Keyboard nav cycles the tabs a role can see (Backup is owner-only).
    const count = visibleViews.length;
    const currentIndex = Math.max(
      0,
      visibleViews.findIndex(view => view.id === currentId),
    );
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % count;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + count) % count;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = count - 1;
    }
    const next = visibleViews[nextIndex];
    if (!next) return;
    openView(next.id);
    window.requestAnimationFrame(() => {
      document.getElementById(`settings-tab-${next.id}`)?.focus();
    });
  }

  function selectMailLayout(layout: MailLayout): void {
    setMailLayoutDraft(layout);
    setMailLayoutNotice(null);
  }

  async function saveMailLayoutPreference(): Promise<void> {
    if (mailLayoutSaving) return;
    setMailLayoutSaving(true);
    setMailLayoutNotice(null);
    const result = await saveMailLayoutSettings(mailLayoutDraft);
    setMailLayoutSaving(false);
    if (!result.ok) {
      setMailLayoutNotice({tone: 'error', text: result.message});
      return;
    }
    setMailLayout(result.data);
    setMailLayoutDraft(result.data.layout);
    setMailLayoutAvailable(true);
    setMailLayoutNotice({
      tone: 'ok',
      text: `Mail layout saved: ${mailLayoutName(result.data.layout)} for ${
        actingEmail || 'this mailbox'
      }. Switching accounts switches the layout.`,
    });
    // Let a mounted Mail screen apply the new layout immediately; it also
    // refetches on mount/account switch, so this is an optimisation.
    try {
      window.dispatchEvent(
        new CustomEvent('dino-mail:mail-prefs-changed', {
          detail: {layout: result.data.layout},
        }),
      );
    } catch {
      // Keep Save successful even if a custom event cannot be dispatched.
    }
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

  const backupRequestState = backupStatus?.request.state ?? 'idle';
  const backupRequestView =
    backupStatus && backupRequestState !== 'idle' ? backupRequestInfo(backupStatus.request) : null;
  const backupRequestBadge: {className: string; label: string; style?: CSSProperties} =
    backupRequestState === 'done'
      ? {className: 'badge ok', label: 'done'}
      : backupRequestState === 'error'
        ? {className: 'badge warn', label: 'error', style: noticeBadgeStyle('error')}
        : backupRequestState === 'running'
          ? {className: 'badge warn', label: 'running'}
          : {className: 'badge info', label: 'queued'};

  return (
    <div
      className="admin settings-screen"
      data-settings-view={activeView}
      ref={rootRef}>
      <div className="adminhead settings-head">
        <h1>Settings</h1>
        {me ? <span className="badge">{me.role}</span> : null}
        <div className="spacer" />
        <button
          className="btn secondary sm"
          type="button"
          data-settings-refresh
          onClick={() => {
            void load();
            // Header Refresh also re-reads the owner-only backup snapshot and
            // resumes polling if an on-demand request is still in flight.
            if (isOwner && activeView === 'backup') void loadBackupStatus({autoPoll: true});
          }}>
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

      {/*
        One row of view chips under the header. It stays pinned while a view
        scrolls (scroll-margin on .settings-view keeps anchored sections clear
        of it) and scrolls horizontally on narrow screens instead of wrapping
        into several lines or pushing the page sideways.
      */}
      <div className="settings-nav" data-settings-nav>
        <nav
          className="settings-tabs"
          role="tablist"
          aria-label="Settings views"
          data-settings-tabs>
          {visibleViews.map(view => {
            const Icon = view.icon;
            const active = view.id === activeView;
            return (
              <a
                key={view.id}
                id={`settings-tab-${view.id}`}
                href={settingsViewHref(view.id)}
                role="tab"
                aria-selected={active}
                aria-controls={`settings-panel-${view.id}`}
                tabIndex={active ? 0 : -1}
                data-settings-tab={view.id}
                className={`settings-tab${active ? ' on' : ''}`}
                onClick={event => onTabClick(event, view.id)}
                onKeyDown={event => onTabKeyDown(event, view.id)}>
                <Icon size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>{view.label}</span>
              </a>
            );
          })}
        </nav>
      </div>

      <div className="settings-body">
        <div className="settings-crumb" data-settings-crumb>
          <span>Settings</span>
          <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
          {' '}
          <span className="settings-crumb-current" aria-current="page">
            {activeViewDef.label}
          </span>
        </div>

        <div
          className="settings-panel"
          id={`settings-panel-${activeView}`}
          role="tabpanel"
          aria-labelledby={
            visibleViews.some(view => view.id === activeView)
              ? `settings-tab-${activeView}`
              : undefined
          }
          aria-label={
            visibleViews.some(view => view.id === activeView) ? undefined : activeViewDef.title
          }
          data-settings-panel={activeView}>
        {activeView === 'profile' ? (
        <section
          id="profile"
          data-section="profile"
          className="settings-view"
          style={SECTION}>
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

          {/* Navigation aid: the most common destinations as cards, with
              Change password highlighted so it is easy to find. */}
          <div className="settings-links-head">
            <h3>Jump to</h3>
            <span>Change your password, signature, theme or mail layout.</span>
          </div>
          <div className="settings-links" data-settings-links>
            <a
              className="settings-linkcard"
              data-settings-link="mail"
              href={settingsViewHref('mail')}
              onClick={event => onViewLinkClick(event, 'mail')}>
              <span className="settings-linkcard-icon" aria-hidden="true">
                <MailIcon size={16} strokeWidth={1.7} />
              </span>
              <span className="settings-linkcard-body">
                <span className="settings-linkcard-title">Mail layout</span>
                <span className="settings-linkcard-desc">
                  Gmail-style single column or split list + reading pane.
                </span>
              </span>
              <ChevronRight
                size={15}
                strokeWidth={1.7}
                aria-hidden="true"
                className="settings-linkcard-arrow"
              />
            </a>
            <a
              className="settings-linkcard"
              data-settings-link="appearance"
              href={settingsViewHref('appearance')}
              onClick={event => onViewLinkClick(event, 'appearance')}>
              <span className="settings-linkcard-icon" aria-hidden="true">
                <Palette size={16} strokeWidth={1.7} />
              </span>
              <span className="settings-linkcard-body">
                <span className="settings-linkcard-title">Appearance</span>
                <span className="settings-linkcard-desc">
                  Theme, background image and opacity for this mailbox.
                </span>
              </span>
              <ChevronRight
                size={15}
                strokeWidth={1.7}
                aria-hidden="true"
                className="settings-linkcard-arrow"
              />
            </a>
            <a
              className="settings-linkcard"
              data-settings-link="signature"
              href={settingsViewHref('signature')}
              onClick={event => onViewLinkClick(event, 'signature')}>
              <span className="settings-linkcard-icon" aria-hidden="true">
                <PenLine size={16} strokeWidth={1.7} />
              </span>
              <span className="settings-linkcard-body">
                <span className="settings-linkcard-title">Sender identity</span>
                <span className="settings-linkcard-desc">
                  From name, signature/footer text and profile image.
                </span>
              </span>
              <ChevronRight
                size={15}
                strokeWidth={1.7}
                aria-hidden="true"
                className="settings-linkcard-arrow"
              />
            </a>
            <a
              className="settings-linkcard highlight"
              data-settings-link="password"
              href={settingsViewHref('password')}
              onClick={event => onViewLinkClick(event, 'password')}>
              <span className="settings-linkcard-icon" aria-hidden="true">
                <LockKeyhole size={16} strokeWidth={1.7} />
              </span>
              <span className="settings-linkcard-body">
                <span className="settings-linkcard-title">
                  Change password
                  <span className="badge info">security</span>
                </span>
                <span className="settings-linkcard-desc">
                  Update your password; every other browser session is signed out.
                </span>
              </span>
              <ChevronRight
                size={15}
                strokeWidth={1.7}
                aria-hidden="true"
                className="settings-linkcard-arrow"
              />
            </a>
            <a
              className="settings-linkcard"
              data-settings-link="two-factor"
              href={settingsViewHref('two-factor')}
              onClick={event => onViewLinkClick(event, 'two-factor')}>
              <span className="settings-linkcard-icon" aria-hidden="true">
                <ShieldCheck size={16} strokeWidth={1.7} />
              </span>
              <span className="settings-linkcard-body">
                <span className="settings-linkcard-title">
                  Two-factor authentication
                  <span className="badge info">security</span>
                </span>
                <span className="settings-linkcard-desc">
                  A 6-digit authenticator code at sign-in, plus single-use recovery codes.
                </span>
              </span>
              <ChevronRight
                size={15}
                strokeWidth={1.7}
                aria-hidden="true"
                className="settings-linkcard-arrow"
              />
            </a>
            {isOwner ? (
              <a
                className="settings-linkcard"
                data-settings-link="backup"
                href={settingsViewHref('backup')}
                onClick={event => onViewLinkClick(event, 'backup')}>
                <span className="settings-linkcard-icon" aria-hidden="true">
                  <HardDriveDownload size={16} strokeWidth={1.7} />
                </span>
                <span className="settings-linkcard-body">
                  <span className="settings-linkcard-title">
                    Backup
                    <span className="badge info">owner</span>
                  </span>
                  <span className="settings-linkcard-desc">
                    Automatic encrypted host backups, archives and NDJSON export.
                  </span>
                </span>
                <ChevronRight
                  size={15}
                  strokeWidth={1.7}
                  aria-hidden="true"
                  className="settings-linkcard-arrow"
                />
              </a>
            ) : null}
          </div>
          <div className="settings-more" data-settings-more>
            <span className="settings-more-label">More</span>
            <a
              href={settingsViewHref('app-passwords')}
              data-settings-link="app-passwords"
              onClick={event => onViewLinkClick(event, 'app-passwords')}>
              App passwords
            </a>
            <a
              href={settingsViewHref('agent-tokens')}
              data-settings-link="agent-tokens"
              onClick={event => onViewLinkClick(event, 'agent-tokens')}>
              Agent tokens
            </a>
            <a
              href={settingsViewHref('advanced')}
              data-settings-link="advanced"
              onClick={event => onViewLinkClick(event, 'advanced')}>
              Delivery &amp; booking · shortcuts
            </a>
          </div>
        </section>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Mail layout (Gmail single column vs split reading pane)        */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'mail' ? (
        <section id="mail" data-section="mail" className="settings-view" style={SECTION}>
          <SectionHead title="Mail layout" note="How messages are shown for this mailbox." />
          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            Saved per mailbox: you are editing{' '}
            <b style={{color: 'var(--ink2)'}}>{actingEmail || me?.email || '…'}</b>. Switching
            accounts in the topbar switches the layout with it.
          </div>
          <div className="settings-saved-line" data-mail-layout-current>
            <b>Saved for this mailbox:</b>{' '}
            <span>{mailLayoutName(mailLayout.layout)}</span>
            {mailLayout.updatedAt
              ? ` · updated ${fmtDateTime(mailLayout.updatedAt)}`
              : ' · default'}
          </div>
          {!mailLayoutAvailable ? (
            <div className="settings-inline-hint" data-mail-layout-fallback>
              The server did not return a saved mail layout, so the default (Gmail style —
              single column) is shown. Saving will try to store your choice for this mailbox.
            </div>
          ) : null}

          <div
            className="mail-layouts"
            role="radiogroup"
            aria-label="Mail layout"
            data-mail-layouts>
            {MAIL_LAYOUT_OPTIONS.map(option => {
              const selected = mailLayoutDraft === option.id;
              const saved = mailLayout.layout === option.id;
              return (
                <button
                  key={option.id}
                  id={`mm-mail-layout-${option.id}`}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-mail-layout={option.id}
                  data-mail-layout-saved={saved ? 'true' : 'false'}
                  className={`mail-layout-card${selected ? ' on' : ''}`}
                  onClick={() => selectMailLayout(option.id)}>
                  <span
                    className={`layout-swatch layout-swatch-${option.id}`}
                    aria-hidden="true">
                    <span className="layout-swatch-list">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span className="layout-swatch-reader" />
                  </span>
                  <span className="mail-layout-body">
                    <span className="mail-layout-name">
                      {option.name}
                      <span className="theme-card-tag">{option.tag}</span>
                      {saved ? (
                        <span className="badge ok" data-mail-layout-saved-badge>
                          saved
                        </span>
                      ) : null}
                    </span>
                    <span className="mail-layout-desc">{option.description}</span>
                  </span>
                  <span className="theme-card-check" aria-hidden="true">
                    <Check size={11} strokeWidth={2.4} />
                  </span>
                </button>
              );
            })}
          </div>

          <div className="settings-actions-row">
            <button
              className="btn primary sm"
              type="button"
              id="mm-mail-layout-save"
              data-mail-layout-save
              disabled={mailLayoutSaving}
              onClick={() => void saveMailLayoutPreference()}>
              {mailLayoutSaving ? 'Saving…' : 'Save layout'}
            </button>
            {mailLayoutNotice ? (
              <span
                data-mail-layout-notice
                style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
                <span
                  className={noticeBadge(mailLayoutNotice.tone).className}
                  style={noticeBadgeStyle(mailLayoutNotice.tone)}>
                  {noticeBadge(mailLayoutNotice.tone).label}
                </span>
                <span style={{fontSize: 12, color: 'var(--ink2)'}}>
                  {mailLayoutNotice.text}
                </span>
              </span>
            ) : (
              <span style={NOTE}>
                Nothing changes until you press Save; Mail picks it up the next time it opens.
              </span>
            )}
          </div>
          <div className="settings-inline-hint">
            <b>Gmail style</b> is the recommended default: one full-width list, and opening a
            message shows it full-width with Back. <b>Split</b> keeps the classic list + reading
            pane on wide screens; on phones both layouts open a message full-width.
          </div>
        </section>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Appearance (per-mailbox theme + optional background)           */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'appearance' ? (
        <section
          id="appearance"
          data-section="appearance"
          className="settings-view"
          style={SECTION}>
          <SectionHead title="Appearance" note="Theme and background for this mailbox." />
          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            Saved per mailbox: you are editing{' '}
            <b style={{color: 'var(--ink2)'}}>{actingEmail || me?.email || '…'}</b>. Switching
            accounts in the topbar switches the theme and background with it; the login page
            always starts in the light theme.
          </div>

          {appearance === null ? (
            <div style={{...NOTE, marginTop: 14}}>Loading appearance…</div>
          ) : (
            <>
              <div style={{...LABEL, marginTop: 16}}>Theme</div>
              <div
                className="appearance-themes"
                role="radiogroup"
                aria-label="Theme"
                data-appearance-themes>
                {themes.map(theme => {
                  const selected = themeDraft === theme.id;
                  const swatch = theme.swatches;
                  return (
                    <button
                      key={theme.id}
                      id={`mm-theme-${theme.id}`}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-theme-id={theme.id}
                      className={`theme-card${selected ? ' on' : ''}`}
                      onClick={() => selectTheme(theme.id)}
                      onKeyDown={event => onThemeKeyDown(event, theme.id)}>
                      <span
                        className="theme-swatch"
                        style={{background: swatch.bg}}
                        aria-hidden="true">
                        <span className="theme-swatch-top" style={{background: swatch.surface}}>
                          <span
                            className="theme-swatch-dot"
                            style={{background: swatch.accent}}
                          />
                        </span>
                        <span className="theme-swatch-side" style={{background: swatch.surface}} />
                        <span
                          className="theme-swatch-card"
                          style={{background: swatch.surface}}
                        />
                      </span>
                      <span className="theme-card-body">
                        <span className="theme-card-name">
                          {theme.name}
                          {theme.isDark ? <span className="theme-card-tag">dark</span> : null}
                        </span>
                        <span className="theme-card-desc">{theme.description}</span>
                      </span>
                      <span className="theme-card-check" aria-hidden="true">
                        <Check size={11} strokeWidth={2.4} />
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="appearance-tip">
                <span>
                  Pick a theme to preview it instantly on this page. Nothing changes for other
                  mailboxes: each account stores its own theme and background.
                </span>
              </div>

              <div style={{...LABEL, marginTop: 20}}>Background image</div>
              <div className="appearance-bg">
                <div
                  className="bg-preview"
                  id="mm-appearance-bg-preview"
                  data-bg-preview
                  aria-label="Background preview">
                  {backgroundPreviewUrl ? (
                    <>
                      <img src={backgroundPreviewUrl} alt="Background preview" />
                      <span className="bg-preview-badge">
                        {backgroundStaged ? 'unsaved' : 'current'}
                      </span>
                    </>
                  ) : (
                    <span className="bg-preview-empty">
                      {backgroundRemoved
                        ? 'Background removed — save to apply.'
                        : 'No background image. The workspace uses the plain theme.'}
                    </span>
                  )}
                </div>
                <div className="bg-controls">
                  <div className="bg-buttons">
                    <button
                      type="button"
                      id="mm-appearance-bg-upload"
                      className="btn secondary sm"
                      disabled={appearanceBusy}
                      onClick={() => bgInputRef.current?.click()}>
                      <Upload size={13} strokeWidth={1.7} aria-hidden />
                      {backgroundPreviewUrl ? 'Replace image' : 'Upload image'}
                    </button>
                    {backgroundRemoved ? (
                      <button
                        type="button"
                        id="mm-appearance-bg-undo"
                        className="btn ghost sm"
                        disabled={appearanceBusy}
                        onClick={() => {
                          setBgDraft(null);
                          setAppearanceNotice(null);
                        }}>
                        Undo remove
                      </button>
                    ) : backgroundStaged || appearance.hasBackground ? (
                      <button
                        type="button"
                        id="mm-appearance-bg-remove"
                        className="btn ghost sm"
                        disabled={appearanceBusy}
                        onClick={removeBackground}>
                        <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                        Remove
                      </button>
                    ) : null}
                    <input
                      ref={bgInputRef}
                      id="mm-appearance-bg-input"
                      type="file"
                      accept={BACKGROUND_ACCEPT}
                      aria-label="Background image"
                      style={{display: 'none'}}
                      onChange={event => void pickBackground(event)}
                    />
                  </div>
                  <div style={{...NOTE, lineHeight: 1.45}}>
                    PNG, JPEG or WebP, up to 2 MiB. Shown behind the workspace panels (mail,
                    calendar, admin, settings) for this mailbox only.
                    {backgroundStaged
                      ? ' Image selected — save to apply.'
                      : backgroundRemoved
                        ? ' Background removed — save to apply.'
                        : ''}
                  </div>
                  <div>
                    <label
                      htmlFor="mm-appearance-opacity"
                      style={{...LABEL, marginBottom: 4}}>
                      Background opacity
                    </label>
                    <div className="range-row">
                      <input
                        id="mm-appearance-opacity"
                        data-appearance-opacity
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        value={Math.round(opacityDraft * 100)}
                        aria-label="Background opacity"
                        disabled={appearanceBusy}
                        onChange={event => {
                          setOpacityDraft(Number(event.target.value) / 100);
                          setAppearanceNotice(null);
                        }}
                      />
                      <output className="range-val" htmlFor="mm-appearance-opacity">
                        {Math.round(opacityDraft * 100)}%
                      </output>
                    </div>
                    <div style={{...NOTE, marginTop: 4, lineHeight: 1.45}}>
                      0% hides the image, 100% shows it at full strength behind the translucent
                      panels. Default 35%; panel tints keep text readable at every setting.
                    </div>
                  </div>
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  marginTop: 16,
                }}>
                <button
                  className="btn primary sm"
                  type="button"
                  id="mm-appearance-save"
                  data-appearance-save
                  disabled={appearanceBusy || themes.length === 0}
                  onClick={() => void saveAppearanceSettings()}>
                  {appearanceBusy ? 'Saving…' : 'Save appearance'}
                </button>
                {appearanceNotice ? (
                  <span
                    data-appearance-notice
                    style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
                    <span
                      className={noticeBadge(appearanceNotice.tone).className}
                      style={noticeBadgeStyle(appearanceNotice.tone)}>
                      {noticeBadge(appearanceNotice.tone).label}
                    </span>
                    <span style={{fontSize: 12, color: 'var(--ink2)'}}>
                      {appearanceNotice.text}
                    </span>
                  </span>
                ) : (
                  <span style={NOTE}>Changes preview instantly; Save stores them for this mailbox.</span>
                )}
              </div>
            </>
          )}
        </section>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Sender identity & signature                                    */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'signature' ? (
        <section
          id="sender-identity"
          data-section="signature"
          className="settings-view"
          style={SECTION}>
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
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Password: change password + session sign out                   */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'password' ? (
        <>
        <section
          id="change-password"
          data-section="password"
          className="settings-view"
          style={SECTION}>
          <SectionHead title="Change password" note="At least 8 characters." />
          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            Pick a password of at least 8 characters that you do not use anywhere else.
            Updating it signs out every other browser session; this browser stays signed in.
          </div>
          <form
            className="settings-pw-grid"
            data-password-form
            onSubmit={event => void submitPassword(event)}
            noValidate>
            <label>
              <span style={LABEL}>Current password</span>
              <input
                id="mm-password-current"
                type="password"
                autoComplete="current-password"
                style={FIELD}
                value={currentPassword}
                onChange={event => {
                  setCurrentPassword(event.target.value);
                  setPasswordErrors(errors => ({...errors, current: undefined}));
                }}
              />
              {passwordErrors.current ? (
                <div style={FIELD_ERROR} data-password-error="current">
                  {passwordErrors.current}
                </div>
              ) : null}
            </label>
            <label>
              <span style={LABEL}>New password</span>
              <input
                id="mm-password-new"
                type="password"
                autoComplete="new-password"
                style={FIELD}
                value={nextPassword}
                onChange={event => {
                  setNextPassword(event.target.value);
                  setPasswordErrors(errors => ({...errors, next: undefined}));
                }}
              />
              {passwordErrors.next ? (
                <div style={FIELD_ERROR} data-password-error="next">
                  {passwordErrors.next}
                </div>
              ) : null}
            </label>
            <label>
              <span style={LABEL}>Confirm new password</span>
              <input
                id="mm-password-confirm"
                type="password"
                autoComplete="new-password"
                style={FIELD}
                value={confirmPassword}
                onChange={event => {
                  setConfirmPassword(event.target.value);
                  setPasswordErrors(errors => ({...errors, confirm: undefined}));
                }}
              />
              {passwordErrors.confirm ? (
                <div style={FIELD_ERROR} data-password-error="confirm">
                  {passwordErrors.confirm}
                </div>
              ) : null}
            </label>
            <div
              className="settings-form-actions"
              style={{gridColumn: '1 / -1'}}>
              <button
                className="btn primary sm"
                type="submit"
                id="mm-password-submit"
                data-password-submit
                disabled={passwordBusy}>
                {passwordBusy ? 'Updating…' : 'Update password'}
              </button>
              {passwordNotice ? (
                <span
                  data-password-notice
                  style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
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
          <div className="settings-inline-hint">
            Forgot your current password? An owner or admin can send you a one-time reset link
            from <b>Admin → Accounts → Reset</b>; the link replaces the password, signs you in,
            and revokes all app passwords and agent tokens for this account. Changing or resetting
            the password also signs out every other browser session.
          </div>
        </section>

        <section
          id="session"
          data-section="session"
          className="settings-view settings-session"
          style={{...SECTION, marginBottom: 0}}>
          <SectionHead
            title="Session"
            note="Signing out clears this browser's session cookie." />
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              marginTop: 12,
              flexWrap: 'wrap',
            }}>
            <button
              className="btn secondary sm"
              type="button"
              data-sign-out
              style={{color: 'var(--error)'}}
              disabled={signingOut}
              onClick={() => void handleSignOut()}>
              <LogOut size={14} strokeWidth={1.7} aria-hidden />
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
            <span style={NOTE}>
              You will be returned to the sign-in screen. Signing out only ends this browser
              session; app passwords and agent tokens stay active until revoked. A password change
              keeps this browser signed in and revokes all app passwords and agent tokens for this
              account.
            </span>
          </div>
        </section>
        </>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Two-factor authentication (TOTP + recovery codes)              */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'two-factor' ? (
        <section
          id="two-factor"
          data-section="two-factor"
          data-two-factor-section
          className="settings-view"
          style={SECTION}>
          <SectionHead
            title="Two-factor authentication"
            note="TOTP codes + single-use recovery codes for sign-in."
          />
          <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
            Add a second step to sign-in: a 6-digit code from an authenticator app (Google
            Authenticator, 1Password, Apple Passwords…) or one of ten single-use recovery codes.
            <b style={{color: 'var(--ink2)'}}> App passwords for IMAP/SMTP are not covered by 2FA</b>{' '}
            — they are a separate credential; revoke them below if a device is lost.
          </div>

          {twoFactorLoadError ? (
            <div className="settings-inline-hint" data-two-factor-load-error>
              Could not load the two-factor status: {twoFactorLoadError}{' '}
              <button
                className="btn secondary sm"
                type="button"
                data-two-factor-retry
                onClick={() => void refreshTwoFactorStatus()}>
                Retry
              </button>
            </div>
          ) : null}
          {twoFactorStatus === null && !twoFactorLoadError ? (
            <div className="settings-inline-hint" data-two-factor-loading>
              Loading two-factor status…
            </div>
          ) : null}

          {twoFactorStatus ? (
            <div
              className="settings-saved-line"
              data-two-factor-status={
                twoFactorStatus.enabled ? 'enabled' : twoFactorStatus.pending ? 'pending' : 'disabled'
              }
              data-two-factor-enabled={twoFactorStatus.enabled ? 'true' : 'false'}
              data-two-factor-recovery-count={twoFactorStatus.recoveryCodesRemaining}>
              <b>Status:</b>{' '}
              <span
                className={`badge ${
                  twoFactorStatus.enabled ? 'ok' : twoFactorStatus.pending ? 'warn' : ''
                }`}
                data-two-factor-state>
                {twoFactorStatus.enabled
                  ? 'enabled'
                  : twoFactorStatus.pending
                    ? 'setup not finished'
                    : 'disabled'}
              </span>
              {twoFactorStatus.enabled ? (
                <>
                  {' '}
                  · {twoFactorStatus.recoveryCodesRemaining} recovery{' '}
                  {twoFactorStatus.recoveryCodesRemaining === 1 ? 'code' : 'codes'} left
                  {twoFactorStatus.confirmedAt
                    ? ` · enabled ${fmtDateTime(twoFactorStatus.confirmedAt)}`
                    : ''}
                </>
              ) : twoFactorStatus.pending ? (
                <> · a setup was started but not confirmed — nothing is armed yet</>
              ) : (
                <> · sign-in currently uses only your password</>
              )}
            </div>
          ) : null}

          {twoFactorNotice ? (
            <div
              className="settings-inline-hint"
              data-two-factor-notice
              data-tone={twoFactorNotice.tone}
              role={twoFactorNotice.tone === 'error' ? 'alert' : 'status'}>
              <span
                className={noticeBadge(twoFactorNotice.tone).className}
                style={noticeBadgeStyle(twoFactorNotice.tone)}>
                {noticeBadge(twoFactorNotice.tone).label}
              </span>{' '}
              <span style={{color: 'var(--ink2)'}}>{twoFactorNotice.text}</span>
            </div>
          ) : null}

          {/* ---- Enabled: disable + regenerate recovery codes ------------- */}
          {twoFactorStatus === null ? null : twoFactorStatus.enabled ? (
            <>
              <form
                className="settings-2fa-form"
                data-two-factor-disable-form
                onSubmit={event => void submitDisableTwoFactor(event)}
                noValidate>
                <label>
                  <span style={LABEL}>Current password</span>
                  <input
                    id="mm-2fa-password"
                    data-two-factor-password
                    type="password"
                    autoComplete="current-password"
                    style={FIELD}
                    value={twoFactorPassword}
                    onChange={event => {
                      setTwoFactorPassword(event.target.value);
                      setTwoFactorErrors(errors => ({...errors, password: undefined}));
                    }}
                  />
                  {twoFactorErrors.password ? (
                    <div style={FIELD_ERROR} data-two-factor-error="password">
                      {twoFactorErrors.password}
                    </div>
                  ) : null}
                </label>
                <label>
                  <span style={LABEL}>Authenticator code or recovery code</span>
                  <input
                    id="mm-2fa-code"
                    data-two-factor-code
                    type="text"
                    inputMode="text"
                    autoComplete="one-time-code"
                    placeholder="123456 sau XXXXX-XXXXX"
                    style={FIELD}
                    value={twoFactorCode}
                    onChange={event => {
                      setTwoFactorCode(event.target.value);
                      setTwoFactorErrors(errors => ({...errors, code: undefined}));
                    }}
                  />
                  {twoFactorErrors.code ? (
                    <div style={FIELD_ERROR} data-two-factor-error="code">
                      {twoFactorErrors.code}
                    </div>
                  ) : null}
                </label>
                <div className="settings-form-actions" style={{gridColumn: '1 / -1'}}>
                  <button
                    className="btn primary sm"
                    type="submit"
                    id="mm-2fa-disable"
                    data-two-factor-disable
                    disabled={twoFactorBusy !== null}>
                    <ShieldOff size={14} strokeWidth={1.7} aria-hidden />
                    {twoFactorBusy === 'disable' ? 'Disabling…' : 'Disable 2FA'}
                  </button>
                  <button
                    className="btn secondary sm"
                    type="button"
                    id="mm-2fa-regenerate"
                    data-two-factor-regenerate
                    disabled={twoFactorBusy !== null}
                    onClick={() => void submitRegenerateRecoveryCodes()}>
                    <RotateCw size={14} strokeWidth={1.7} aria-hidden />
                    {twoFactorBusy === 'regenerate'
                      ? 'Generating…'
                      : 'Generate new recovery codes'}
                  </button>
                  <span style={NOTE}>
                    {twoFactorStatus.recoveryCodesRemaining <= 2
                      ? 'Running low on recovery codes — generate a new set.'
                      : 'Generating new codes invalidates the old set immediately.'}
                  </span>
                </div>
              </form>
              <div className="settings-inline-hint">
                Disabling signs out every other browser session; this browser stays signed in with
                a fresh session. Your password and app passwords stay as they are. Lost your
                device? An owner or admin can use <b>Admin → Accounts → Reset 2FA</b>, and you can
                still sign in with an unused recovery code.
              </div>
              {twoFactorCodes?.kind === 'regenerated' ? renderRecoveryCodes('regenerated') : null}
            </>
          ) : (
            <>
              {/* ---- Disabled (or pending): start setup ------------------- */}
              {twoFactorStatus?.pending && !twoFactorSetup ? (
                <div className="settings-inline-hint" data-two-factor-pending-hint>
                  A setup was started earlier but never confirmed. Starting again replaces the
                  pending secret and recovery codes with a fresh pair; nothing is armed until you
                  enter a valid code.
                </div>
              ) : null}

              {!twoFactorSetup ? (
                <form
                  className="settings-2fa-form"
                  data-two-factor-setup-form
                  onSubmit={event => void startTwoFactorSetup(event)}
                  noValidate>
                  <label>
                    <span style={LABEL}>Current password</span>
                    <input
                      id="mm-2fa-setup-password"
                      data-two-factor-password
                      type="password"
                      autoComplete="current-password"
                      style={FIELD}
                      value={twoFactorPassword}
                      onChange={event => {
                        setTwoFactorPassword(event.target.value);
                        setTwoFactorErrors(errors => ({...errors, password: undefined}));
                      }}
                    />
                    {twoFactorErrors.password ? (
                      <div style={FIELD_ERROR} data-two-factor-error="password">
                        {twoFactorErrors.password}
                      </div>
                    ) : null}
                  </label>
                  <div className="settings-form-actions">
                    <button
                      className="btn primary sm"
                      type="submit"
                      id="mm-2fa-setup"
                      data-two-factor-setup
                      disabled={twoFactorBusy !== null}>
                      <ShieldCheck size={14} strokeWidth={1.7} aria-hidden />
                      {twoFactorBusy === 'setup' ? 'Preparing…' : 'Set up 2FA'}
                    </button>
                    <span style={NOTE}>
                      Your current password is required (owner/admin included); nothing is armed
                      until you confirm a code.
                    </span>
                  </div>
                </form>
              ) : (
                <div className="settings-2fa-setup" data-two-factor-setup-panel>
                  <div className="settings-2fa-step">
                    <h3>1. Scan the QR code</h3>
                    <p>
                      Use an authenticator app, or enter the setup key manually. The code is valid
                      for 30 seconds and the server tolerates one step of clock skew.
                    </p>
                    <div className="settings-2fa-qr-row">
                      {twoFactorQr ? (
                        <img
                          className="settings-2fa-qr"
                          data-two-factor-qr
                          src={twoFactorQr}
                          width={200}
                          height={200}
                          alt="QR code for DinoMail two-factor setup"
                        />
                      ) : (
                        <div
                          className="settings-2fa-qr settings-2fa-qr-pending"
                          data-two-factor-qr-fallback>
                          {twoFactorQrError
                            ? 'Could not draw the QR code here — use the setup key or the otpauth link below.'
                            : 'Generating QR code…'}
                        </div>
                      )}
                      <div className="settings-2fa-manual">
                        <span style={LABEL}>Setup key (manual entry)</span>
                        <div className="settings-2fa-secret">
                          <code data-two-factor-secret>{twoFactorSetup.secret}</code>
                          <button
                            type="button"
                            className="btn ghost sm"
                            data-two-factor-copy-secret
                            onClick={() =>
                              void copyTwoFactorText(twoFactorSetup.secret, 'secret')
                            }>
                            {twoFactorCopied === 'secret' ? (
                              <Check size={13} strokeWidth={1.7} aria-hidden />
                            ) : (
                              <Copy size={13} strokeWidth={1.7} aria-hidden />
                            )}
                            {twoFactorCopied === 'secret' ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <a
                          className="settings-2fa-uri"
                          data-two-factor-uri
                          href={twoFactorSetup.otpauthUri}>
                          Open in authenticator app (otpauth link)
                        </a>
                        <span style={NOTE}>
                          DinoMail · 6 digits · 30 seconds · SHA-1
                        </span>
                      </div>
                    </div>
                  </div>

                  {renderRecoveryCodes('setup')}

                  <form
                    className="settings-2fa-step"
                    data-two-factor-enable-form
                    onSubmit={event => void confirmTwoFactor(event)}
                    noValidate>
                    <h3>3. Confirm with a code</h3>
                    <p>
                      Enter the current 6-digit code from the app to arm the enrolment. Until this
                      succeeds, sign-in still uses only your password. Codes are single-use: if a
                      login right after enabling is rejected, wait for the next 30-second code.
                    </p>
                    <label>
                      <span style={LABEL}>6-digit code from the app</span>
                      <input
                        id="mm-2fa-enable-code"
                        data-two-factor-enable-code
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        placeholder="123456"
                        maxLength={6}
                        style={FIELD}
                        value={twoFactorCode}
                        onChange={event => {
                          setTwoFactorCode(event.target.value);
                          setTwoFactorErrors(errors => ({...errors, code: undefined}));
                        }}
                      />
                      {twoFactorErrors.code ? (
                        <div style={FIELD_ERROR} data-two-factor-error="code">
                          {twoFactorErrors.code}
                        </div>
                      ) : null}
                    </label>
                    <div className="settings-form-actions">
                      <button
                        className="btn primary sm"
                        type="submit"
                        id="mm-2fa-enable"
                        data-two-factor-enable
                        disabled={twoFactorBusy !== null}>
                        <ShieldCheck size={14} strokeWidth={1.7} aria-hidden />
                        {twoFactorBusy === 'enable' ? 'Enabling…' : 'Enable 2FA'}
                      </button>
                      <button
                        className="btn ghost sm"
                        type="button"
                        data-two-factor-cancel
                        disabled={twoFactorBusy !== null}
                        onClick={cancelTwoFactorSetup}>
                        Cancel setup
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </>
          )}
        </section>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* App passwords                                                  */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'app-passwords' ? (
        <section
          id="app-passwords"
          data-section="app-passwords"
          className="settings-view"
          style={SECTION}>
          <SectionHead
            title="App passwords"
            note="For Apple Mail / iPhone (IMAP + SMTP submission)."
            count={appPasswords?.length ?? 0}
          />

          <div style={{display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12}}>
            <input
              id="mm-app-label"
              data-app-label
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
            <button
              className="btn primary sm"
              type="button"
              id="mm-app-create"
              data-app-create
              disabled={appBusy}
              onClick={() => void addAppPassword()}>
              {appBusy ? 'Creating…' : 'Create app password'}
            </button>
            {appNotice ? (
              <span
                data-app-notice
                style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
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
              className="settings-created"
              data-app-created
              style={{
                marginTop: 12,
                padding: '10px 12px',
                background: 'var(--warn-bg)',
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
                type="button"
                onClick={() => void navigator.clipboard?.writeText(appCreated.password)}>
                <Copy size={13} strokeWidth={1.7} aria-hidden />
                Copy
              </button>
              <button
                className="btn ghost sm"
                type="button"
                data-app-created-done
                onClick={() => setAppCreated(null)}>
                Done
              </button>
              <span style={{fontSize: 11, color: 'var(--ink3)', width: '100%'}}>
                Copy it now — the server stores only a hash. IMAP: this server, port 1143
                (993 with TLS) · SMTP: port 2587 · user: your email address.
              </span>
            </div>
          ) : null}

          <div className="mtable settings-table" data-app-table style={{marginTop: 12}}>
            <div className="mhead" style={{gridTemplateColumns: '1.3fr .9fr .9fr .9fr 72px'}}>
              <span>Label</span>
              <span>Protocols</span>
              <span>Created</span>
              <span>Last used</span>
              <span />
            </div>
            {appPasswords === null ? (
              <div
                className="mrow2 settings-empty-row"
                style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                Loading app passwords…
              </div>
            ) : appPasswords.length === 0 ? (
              <div
                className="mrow2 settings-empty-row"
                style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                No app passwords yet. Create one for each mail client you connect.
              </div>
            ) : (
              appPasswords.map(item => (
                <div
                  key={item.id}
                  className="mrow2 settings-data-row"
                  data-app-password-row={item.id}
                  style={{gridTemplateColumns: '1.3fr .9fr .9fr .9fr 72px', cursor: 'default'}}>
                  <span className="nm2 settings-cell-label">{item.label}</span>
                  <span
                    className="settings-cell-meta"
                    data-label="Protocols"
                    style={{fontSize: 11.5, color: 'var(--ink2)'}}>
                    {item.protocols.length > 0 ? item.protocols.join(', ') : 'imap, smtp'}
                  </span>
                  <span
                    className="settings-cell-meta"
                    data-label="Created"
                    style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                    {fmtDateTime(item.createdAt)}
                  </span>
                  <span
                    className="settings-cell-meta"
                    data-label="Last used"
                    style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                    {fmtDateTime(item.lastUsedAt)}
                  </span>
                  <button
                    className="btn ghost sm settings-cell-action"
                    type="button"
                    data-app-revoke={item.id}
                    disabled={appRevoking !== null}
                    onClick={() => void revokeAppPasswordById(item.id)}>
                    {appRevoking === item.id ? '…' : 'Revoke'}
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Agent access (MCP / other HTTP agents)                         */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'agent-tokens' ? (
        <section
          id="agent-tokens"
          data-section="agent-tokens"
          className="settings-view"
          style={SECTION}>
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
              id="mm-agent-label"
              data-agent-label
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
            <button
              className="btn primary sm"
              type="button"
              id="mm-agent-create"
              data-agent-create
              disabled={agentBusy}
              onClick={() => void addAgentToken()}>
              {agentBusy ? 'Creating…' : 'Create token'}
            </button>
            {agentNotice ? (
              <span
                data-agent-notice
                style={{display: 'inline-flex', alignItems: 'center', gap: 7}}>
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
              className="settings-created"
              data-agent-created
              style={{
                marginTop: 12,
                padding: '10px 12px',
                background: 'var(--warn-bg)',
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
                type="button"
                onClick={() => void navigator.clipboard?.writeText(agentCreated.token)}>
                <Copy size={13} strokeWidth={1.7} aria-hidden />
                Copy
              </button>
              <button
                className="btn ghost sm"
                type="button"
                data-agent-created-done
                onClick={() => setAgentCreated(null)}>
                Done
              </button>
              <span style={{fontSize: 11, color: 'var(--ink3)', width: '100%'}}>
                Copy it now — the server stores only a SHA-256 hash. Scopes:{' '}
                {agentCreated.scopes.join(', ') || '—'}. Send it as{' '}
                <code>Authorization: Bearer &lt;token&gt;</code>.
              </span>
            </div>
          ) : null}

          <div className="mtable settings-table" data-agent-table style={{marginTop: 12}}>
            <div className="mhead" style={{gridTemplateColumns: '1.2fr 1fr .9fr .9fr 82px'}}>
              <span>Label</span>
              <span>Scopes</span>
              <span>Created</span>
              <span>Last used</span>
              <span />
            </div>
            {agentTokens === null ? (
              <div
                className="mrow2 settings-empty-row"
                style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                Loading agent tokens…
              </div>
            ) : agentTokens.length === 0 ? (
              <div
                className="mrow2 settings-empty-row"
                style={{gridTemplateColumns: '1fr', cursor: 'default', color: 'var(--ink3)'}}>
                No agent tokens yet. Create one for each MCP server or agent you connect.
              </div>
            ) : (
              agentTokens.map(item => (
                <div
                  key={item.id}
                  className="mrow2 settings-data-row"
                  data-agent-token-row={item.id}
                  style={{
                    gridTemplateColumns: '1.2fr 1fr .9fr .9fr 82px',
                    cursor: 'default',
                    opacity: item.active ? 1 : 0.55,
                  }}>
                  <span className="nm2 settings-cell-label">{item.label}</span>
                  <span
                    className="settings-cell-meta"
                    data-label="Scopes"
                    style={{fontSize: 11.5, color: 'var(--ink2)'}}>
                    {item.scopes.length > 0 ? item.scopes.join(', ') : '—'}
                  </span>
                  <span
                    className="settings-cell-meta"
                    data-label="Created"
                    style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                    {fmtDateTime(item.createdAt)}
                  </span>
                  <span
                    className="settings-cell-meta"
                    data-label="Last used"
                    style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                    {fmtDateTime(item.lastUsedAt)}
                  </span>
                  {item.active ? (
                    <button
                      className="btn ghost sm settings-cell-action"
                      type="button"
                      data-agent-revoke={item.id}
                      disabled={agentRevoking !== null}
                      onClick={() => void revokeAgentTokenById(item.id)}>
                      {agentRevoking === item.id ? '…' : 'Revoke'}
                    </button>
                  ) : (
                    <span className="badge warn settings-cell-action">revoked</span>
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
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Advanced: delivery/booking summary + workspace shortcuts       */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'advanced' ? (
        <section
          id="advanced"
          data-section="advanced"
          className="settings-view"
          style={SECTION}>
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
          <div className="settings-subhead">
            <SectionHead title="Manage" note={isAdmin ? undefined : 'Admin shortcuts need owner/admin.'} />
          </div>
          {shortcuts
            .filter(item => !item.adminOnly || isAdmin)
            .map(item => (
              <div
                key={item.path}
                role="button"
                tabIndex={0}
                data-settings-shortcut={item.path}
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
          <div className="settings-inline-hint">
            Looking for the sign-out button or password change? They live in{' '}
            <a
              href={settingsViewHref('password')}
              data-settings-link="password"
              onClick={event => onViewLinkClick(event, 'password')}>
              Password
            </a>
            .
          </div>
        </section>
        ) : null}

        {/* ------------------------------------------------------------- */}
        {/* Backup (owner-only): host archives, on-demand run + export     */}
        {/* ------------------------------------------------------------- */}
        {activeView === 'backup' ? (
          me === null ? (
            <section
              id="backup"
              data-section="backup"
              data-backup-view
              className="settings-view"
              style={SECTION}>
              <SectionHead
                title="Backup"
                note="Automatic encrypted host backups, archives and export."
              />
              <div className="settings-inline-hint" data-backup-loading>
                {loadError ? `Could not verify your role: ${loadError}` : 'Loading backup status…'}
              </div>
            </section>
          ) : !isOwner ? (
            <section
              id="backup"
              data-section="backup"
              data-backup-view
              data-backup-forbidden
              className="settings-view"
              style={SECTION}>
              <SectionHead title="Backup" note="Owner-only controls." />
              <div className="settings-backup-forbidden" data-backup-owner-only>
                <span className="badge warn">owner only</span>{' '}
                <b style={{color: 'var(--ink)'}}>
                  Only the installation owner can view or manage backups.
                </b>{' '}
                A full-install backup or export contains every account, session and credential, so
                it is reserved for the owner role (your role is <b>{me.role}</b>). Ask an owner if
                you need an export.
              </div>
            </section>
          ) : (
            <section
              id="backup"
              data-section="backup"
              data-backup-view
              data-backup-available={
                backupStatus ? (backupStatus.available ? 'true' : 'false') : undefined
              }
              data-backup-runtime={backupStatus?.runtime}
              data-backup-trigger-available={
                backupStatus ? (backupStatus.triggerAvailable ? 'true' : 'false') : undefined
              }
              className="settings-view"
              style={SECTION}>
              <SectionHead
                title="Backup"
                note="Automatic encrypted host backups, archives and export."
              />
              <div style={{...NOTE, marginTop: 8, lineHeight: 1.5}}>
                DinoMail runs an encrypted backup on the host every{' '}
                <b style={{color: 'var(--ink2)'}}>{backupStatus?.schedule ?? 'day'}</b>. The app
                lists those archives, lets you download them, and can ask the host to take one now.
                The encryption key never leaves the host.
              </div>

              {backupLoadError ? (
                <div className="settings-inline-hint" data-backup-load-error role="alert">
                  Could not load the backup status: {backupLoadError}{' '}
                  <button
                    className="btn secondary sm"
                    type="button"
                    data-backup-retry
                    disabled={backupLoading}
                    onClick={() => void loadBackupStatus({autoPoll: true})}>
                    Retry
                  </button>
                </div>
              ) : null}

              {backupStatus && backupStatus.warnings.length > 0 ? (
                <div className="settings-backup-warnings" data-backup-warnings>
                  {backupStatus.warnings.map(warning => (
                    <div key={warning} className="settings-backup-warning" data-backup-warning>
                      <span className="badge warn">attention</span>
                      <span>{warning}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              {backupNotice ? (
                <div
                  className="settings-inline-hint"
                  data-backup-notice
                  data-tone={backupNotice.tone}
                  role={backupNotice.tone === 'error' ? 'alert' : 'status'}>
                  <span
                    className={noticeBadge(backupNotice.tone).className}
                    style={noticeBadgeStyle(backupNotice.tone)}>
                    {noticeBadge(backupNotice.tone).label}
                  </span>{' '}
                  <span style={{color: 'var(--ink2)'}}>{backupNotice.text}</span>
                </div>
              ) : null}

              {!backupStatus ? (
                <div className="settings-inline-hint" data-backup-loading>
                  {backupLoading ? 'Loading backup status…' : 'No backup status loaded yet.'}
                </div>
              ) : (
                <>
                  {/* ---- Automatic encrypted backups -------------------- */}
                  <div className="settings-backup-card" data-backup-auto>
                    <div className="settings-backup-card-head">
                      <h3>Automatic encrypted backups</h3>
                      <span
                        className={`badge ${backupStatus.available ? 'ok' : 'warn'}`}
                        data-backup-state>
                        {backupStatus.available ? 'available' : 'unavailable'}
                      </span>
                      <div style={{flex: 1}} />
                      <button
                        className="btn secondary sm"
                        type="button"
                        data-backup-refresh
                        disabled={backupLoading}
                        onClick={() => void loadBackupStatus({autoPoll: true})}>
                        <RotateCw size={13} strokeWidth={1.7} aria-hidden />
                        {backupLoading ? 'Refreshing…' : 'Refresh'}
                      </button>
                    </div>

                    {backupStatus.available ? (
                      <>
                        <FlatRow
                          label="Schedule"
                          value={`${backupStatus.schedule}${
                            backupStatus.keep > 0 ? ` · keep ${backupStatus.keep} archives` : ''
                          }`}
                        />
                        <FlatRow
                          label="Latest backup"
                          value={backupLatestSummary(backupStatus.latest)}
                        />
                        <FlatRow label="Archives" value={backupArchiveSummary(backupStatus)} />
                        {backupStatus.dir ? (
                          <FlatRow label="Backup directory" value={backupStatus.dir} mono />
                        ) : null}
                      </>
                    ) : (
                      <div className="settings-backup-empty" data-backup-empty="unavailable">
                        <span className="settings-backup-empty-icon" aria-hidden="true">
                          <HardDriveDownload size={20} strokeWidth={1.6} />
                        </span>
                        <div>
                          <b>
                            {backupStatus.runtime === 'workers'
                              ? 'Automatic host backups are not available on Cloudflare Workers.'
                              : 'Automatic host backups are not available: the backup directory is not mounted or not readable.'}
                          </b>
                          <p>
                            {backupStatus.runtime === 'workers'
                              ? 'This deployment has no mounted host backup directory. Use the portable NDJSON export below to take a full-install copy off the server.'
                              : `No encrypted archives can be listed from ${
                                  backupStatus.dir ?? 'BACKUP_DIR'
                                }. Check the BACKUP_DIR mount in the container; the portable NDJSON export below still works.`}
                          </p>
                        </div>
                      </div>
                    )}

                    {backupStatus.runtime === 'node' ? (
                      <>
                        {!backupStatus.available ? (
                          <FlatRow label="Schedule" value={backupStatus.schedule} />
                        ) : null}
                        <FlatRow label="Encryption key" value={backupStatus.keyPath} mono />
                        <div className="settings-backup-escrow" data-backup-escrow>
                          <span className="badge warn">escrow</span>{' '}
                          Keep the key at <code style={MONO}>{backupStatus.keyPath}</code> offline
                          (password manager or printed escrow) and keep encrypted archives offsite.
                          The key is <b>not</b> stored in the archive and cannot be recovered from
                          it — without the key, a <code>.tar.gz.enc</code> file cannot be restored.
                          The app only displays the path; it never reads or exposes the key.
                        </div>
                      </>
                    ) : null}

                    <div className="settings-actions-row">
                      {backupStatus.triggerAvailable ? (
                        <button
                          className="btn primary sm"
                          type="button"
                          id="mm-backup-run"
                          data-backup-run
                          disabled={backupInFlight}
                          onClick={() => void requestBackupNow()}>
                          <HardDriveDownload size={14} strokeWidth={1.7} aria-hidden />
                          {backupInFlight ? 'Backup in progress…' : 'Create backup now'}
                        </button>
                      ) : (
                        <span className="badge warn" data-backup-trigger-unavailable>
                          on-demand unavailable
                        </span>
                      )}
                      <span style={NOTE}>
                        {backupStatus.triggerAvailable
                          ? 'Queues the host backup script; it starts within a minute. The page polls for the result.'
                          : 'On-demand backups need the writable trigger control directory (BACKUP_CONTROL_DIR). It is not mounted or not writable on this server.'}
                      </span>
                    </div>

                    {backupRequestView ? (
                      <div
                        className="settings-inline-hint settings-backup-request"
                        data-backup-request
                        data-backup-request-state={backupRequestState}
                        data-tone={backupRequestView.tone}
                        role={backupRequestView.tone === 'error' ? 'alert' : 'status'}>
                        <span
                          className={backupRequestBadge.className}
                          style={backupRequestBadge.style}>
                          {backupRequestBadge.label}
                        </span>{' '}
                        <span style={{color: 'var(--ink2)'}}>{backupRequestView.text}</span>
                      </div>
                    ) : null}
                  </div>

                  {/* ---- Archives --------------------------------------- */}
                  <div className="settings-backup-card" data-backup-archives-card>
                    <div className="settings-backup-card-head">
                      <h3>Archives</h3>
                      <span className="count">{backupStatus.count}</span>
                      <div style={{flex: 1}} />
                      <span style={NOTE}>Encrypted host snapshots, newest first</span>
                    </div>
                    {backupStatus.available && backupStatus.archives.length > 0 ? (
                      <>
                        <div
                          className="mtable settings-table"
                          data-backup-archives
                          style={{marginTop: 12}}>
                          <div
                            className="mhead"
                            style={{gridTemplateColumns: 'minmax(0, 2.2fr) 1.1fr .7fr 96px'}}>
                            <span>Archive</span>
                            <span>Created</span>
                            <span>Size</span>
                            <span />
                          </div>
                          {backupStatus.archives.map(archive => (
                            <div
                              key={archive.name}
                              className="mrow2 settings-data-row"
                              data-backup-archive={archive.name}
                              style={{
                                gridTemplateColumns: 'minmax(0, 2.2fr) 1.1fr .7fr 96px',
                                cursor: 'default',
                              }}>
                              <span
                                className="nm2 settings-cell-label settings-backup-archive-name"
                                data-backup-archive-name
                                title={archive.name}>
                                {archive.name}
                              </span>
                              <span
                                className="settings-cell-meta"
                                data-label="Created"
                                style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                                {fmtArchiveDateTime(archive.createdAt)} · {fmtAge(archive.ageSeconds)}
                              </span>
                              <span
                                className="settings-cell-meta"
                                data-label="Size"
                                data-backup-archive-size={archive.size}
                                style={{fontSize: 11.5, color: 'var(--ink3)'}}>
                                {fmtBytes(archive.size)}
                              </span>
                              <a
                                className="btn secondary sm settings-cell-action settings-backup-download"
                                data-backup-download={archive.name}
                                href={backupArchiveUrl(archive.name)}
                                download={archive.name}
                                aria-label={`Download ${archive.name}`}>
                                <Download size={13} strokeWidth={1.7} aria-hidden />
                                Download
                              </a>
                            </div>
                          ))}
                        </div>
                        {backupStatus.count > backupStatus.archives.length ? (
                          <div className="settings-inline-hint" data-backup-archives-note>
                            Showing the newest {backupStatus.archives.length} of {backupStatus.count}{' '}
                            archives ({fmtBytes(backupStatus.totalBytes)} total). The host keeps the
                            newest {backupStatus.keep} and rotates older ones.
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div
                        className="settings-backup-empty"
                        data-backup-empty="archives"
                        style={{marginTop: 12}}>
                        <span className="settings-backup-empty-icon" aria-hidden="true">
                          <HardDriveDownload size={20} strokeWidth={1.6} />
                        </span>
                        <div>
                          <b>
                            {backupStatus.available
                              ? 'No encrypted archives yet.'
                              : 'Archives are not available on this deployment.'}
                          </b>
                          <p>
                            {backupStatus.available
                              ? `Automatic backups run ${
                                  backupStatus.schedule
                                } and are kept in ${backupStatus.dir ?? 'BACKUP_DIR'}.${
                                  backupStatus.triggerAvailable
                                    ? ' Use “Create backup now” to request one immediately.'
                                    : ''
                                }`
                              : 'The host backup directory is not mounted here; use the portable NDJSON export below.'}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* ---- Portable export (NDJSON) ----------------------- */}
                  <div className="settings-backup-card" data-backup-export-card>
                    <div className="settings-backup-card-head">
                      <h3>Portable export (NDJSON)</h3>
                      <div style={{flex: 1}} />
                      <span style={NOTE}>Works on Node and Workers</span>
                    </div>
                    <div className="settings-inline-hint" style={{maxWidth: 'none', marginTop: 10}}>
                      A full-install export of every table and attachment as newline-delimited JSON
                      (gzipped when the browser accepts it). It includes accounts, sessions and
                      credentials, so it is owner-only; it is streamed on demand and nothing is
                      stored on the server. This is the backup path that also works on Cloudflare
                      Workers.
                    </div>
                    <div className="settings-actions-row">
                      <a
                        className="btn secondary sm"
                        href={BACKUP_EXPORT_URL}
                        data-backup-export
                        download>
                        <Download size={14} strokeWidth={1.7} aria-hidden />
                        Download NDJSON export
                      </a>
                      <span style={NOTE}>
                        Restore/import: <code style={MONO}>POST /api/admin/restore</code> or{' '}
                        <code style={MONO}>node scripts/restore.mjs</code>.
                      </span>
                    </div>
                    <div className="settings-inline-hint" data-backup-restore-hint>
                      <b>How restore works:</b> restoring is an operator action, so there is no
                      destructive restore button here. On the host, decrypt an encrypted{' '}
                      <code style={MONO}>.tar.gz.enc</code> archive with the escrowed key and run{' '}
                      <code style={MONO}>node scripts/restore.mjs --file &lt;archive&gt; --yes</code>
                      ; for an NDJSON export use{' '}
                      <code style={MONO}>
                        POST /api/admin/restore?mode=merge|replace&amp;dryRun=1
                      </code>{' '}
                      or the same script. Details:{' '}
                      <a
                        data-backup-docs
                        href="https://github.com/AdrianTuci1/dino-mail/blob/main/docs/storage.md"
                        target="_blank"
                        rel="noreferrer">
                        docs/storage.md
                      </a>
                      .
                    </div>
                  </div>
                </>
              )}
            </section>
          )
        ) : null}
        </div>
      </div>
    </div>
  );
}
