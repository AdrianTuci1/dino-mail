import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {MailScreen} from './screens/Mail';
import {ComposeDialog} from './ComposeDialog';
import {CalendarScreen} from './screens/Calendar';
import {BookingScreen} from './screens/Booking';
import {AdminScreen} from './screens/Admin';
import {DomainsScreen} from './screens/Domains';
import {FormsScreen} from './screens/Forms';
import {SettingsScreen} from './screens/Settings';
import {AccountsAdminScreen} from './screens/AccountsAdmin';
import {navigate, screenFromPath, usePathname, type Screen} from './router';
import {
  ACCOUNT_SWITCHED_EVENT,
  ACCOUNTS_CHANGED_EVENT,
  fetchAccounts,
  fetchFolders,
  fetchMailTags,
  folderIsVisible,
  selectMailAccount,
  sendMail,
  type ApiAccounts,
  type ApiFolders,
  type ApiMailTags,
} from './api';
import type {ComposePrefill} from './mail-extra';
import type {ComposeDraftPrefill} from './compose-api';
import {LoginScreen, type LoginMode} from './Login';
import {BrandMark} from './BrandMark';
import {AccountAvatar} from './AccountAvatar';
import {fetchMe, fetchSetupStatus, logout, type Me} from './auth-api';
import {fetchSenderIdentity, IDENTITY_CHANGED_EVENT} from './settings-api';
import {
  APPEARANCE_CHANGED_EVENT,
  APPEARANCE_DEFAULT,
  appearanceStyle,
  clearAppearanceCache,
  fetchAppearance,
  hasVisibleBackground,
  readCachedAppearance,
  rememberAppearance,
  themeIdOf,
  visualFromAppearance,
  type AppearanceVisual,
} from './appearance-api';
import {
  Archive,
  ArrowLeft,
  Calendar,
  CalendarClock,
  CalendarDays,
  Check,
  ChevronDown,
  ClipboardList,
  Command,
  FileText,
  Globe,
  Inbox,
  LogOut,
  Mail,
  Mailbox,
  Menu,
  Search,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SquarePen,
  Star,
  Tag,
  Trash2,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';

// Per-account appearance (theme + optional background) is rendered on `.app`
// (`data-theme`, `data-has-bg`, `--app-bg-*`) and themed by styles.css. Seed
// the state from the cached visual of the last acting account *before* the
// first render so reloading in dark mode paints the saved theme immediately;
// the workspace replaces it with the server's answer once the acting account is
// known (see refreshAppearance / the accounts effect).
const INITIAL_APPEARANCE: AppearanceVisual = readCachedAppearance() ?? APPEARANCE_DEFAULT;

/** Sidebar folders; counts come from GET /api/mail/folders, never hardcoded. */
const MAIL_NAV: ReadonlyArray<{key: string; label: string; icon: LucideIcon}> = [
  {key: 'inbox', label: 'Inbox', icon: Inbox},
  {key: 'starred', label: 'Starred', icon: Star},
  {key: 'sent', label: 'Sent', icon: Send},
  {key: 'drafts', label: 'Drafts', icon: FileText},
  {key: 'archive', label: 'Archive', icon: Archive},
  {key: 'spam', label: 'Spam', icon: ShieldAlert},
  {key: 'trash', label: 'Trash', icon: Trash2},
];

/** Admin sections. Every entry has a real screen behind it — no dead rows. */
const ADMIN_NAV: ReadonlyArray<{label: string; path: string; icon: LucideIcon}> = [
  {label: 'Domains', path: '/admin/domains', icon: Globe},
  {label: 'Mailboxes', path: '/admin', icon: Mailbox},
  {label: 'Forms', path: '/admin/forms', icon: ClipboardList},
  {label: 'Accounts', path: '/admin/accounts', icon: Users},
];

/** Calendar sidebar: the month view and the public booking page. */
const CALENDAR_NAV: ReadonlyArray<{label: string; path: string; icon: LucideIcon}> = [
  {label: 'My calendar', path: '/calendar', icon: CalendarDays},
  {label: 'Booking page', path: '/booking', icon: CalendarClock},
];

const WORKSPACE: ReadonlyArray<{label: string; path: string; icon: LucideIcon}> = [
  {label: 'Mail', path: '/mail', icon: Mail},
  {label: 'Calendar', path: '/calendar', icon: Calendar},
  {label: 'Booking', path: '/booking', icon: CalendarClock},
  {label: 'Admin', path: '/admin', icon: ShieldCheck},
];

/** Client-side mirror of the server matrix, for hiding UI only (never security). */
function canUseAdmin(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Routes rendered by the shell on top of router.ts's four base screens: account
 * settings and the admin accounts list. The mapping lives next to the nav state
 * so router.ts stays a plain four-URL router.
 */
type ShellScreen = Screen | 'settings' | 'accountsAdmin';

function shellScreenFromPath(path: string): ShellScreen {
  if (path === '/settings' || path.startsWith('/settings/')) return 'settings';
  if (path.startsWith('/admin/accounts')) return 'accountsAdmin';
  return screenFromPath(path);
}

/** One executable row of the command palette, built from real app state. */
interface PaletteAction {
  id: string;
  group: 'Actions' | 'Mail' | 'Categories' | 'Go to' | 'Mailboxes' | 'Account';
  label: string;
  /** Decorative row icon. */
  icon: LucideIcon;
  /** Right-aligned hint: folder count, role, route… */
  hint?: string;
  /** Extra words the filter matches beyond label/hint (e.g. "sign out"). */
  keywords?: string;
  run: () => void;
}

/** Zustand before the first /api/me answer: nothing is rendered yet. */
type AuthState =
  | {status: 'checking'}
  | {status: 'anonymous'; mode: LoginMode}
  | {status: 'authenticated'; me: Me};

/**
 * Auth gate: ask /api/me once. A 401 means the session is missing or expired, so
 * show login — or first-run setup when the install has no owner password yet.
 * AUTH_DISABLED=1 needs no special case here: the server answers /api/me with an
 * owner, which lands in the authenticated branch.
 */
export function App() {
  const [auth, setAuth] = useState<AuthState>({status: 'checking'});
  // Committed appearance (from the server / cache) + an optional unsaved live
  // preview coming from Settings → Appearance. The effective visual drives the
  // `.app` root (`data-theme`, `data-has-bg`, `--app-bg-*`).
  const [appearance, setAppearance] = useState<AppearanceVisual>(INITIAL_APPEARANCE);
  const [previewAppearance, setPreviewAppearance] = useState<AppearanceVisual | null>(null);
  const effectiveAppearance = previewAppearance ?? appearance;
  /** Applies a visual as the committed appearance and cancels any preview. */
  const commitAppearance = useCallback((visual: AppearanceVisual) => {
    setAppearance(visual);
    setPreviewAppearance(null);
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function checkSession() {
      // A shared invite/reset link always wins over an existing session: the
      // recipient may already be signed in in this browser (an admin opening
      // the reset link for their own account), and the link must still be
      // redeemable instead of dropping them into the mailbox. LoginScreen reads
      // ?invite= / ?reset= itself; after redeeming it clears the query.
      const params = new URLSearchParams(window.location.search);
      if (params.get('reset') || params.get('invite')) {
        // Login/setup always uses the light default, never a cached mailbox theme.
        commitAppearance(APPEARANCE_DEFAULT);
        setAuth({status: 'anonymous', mode: 'login'});
        return;
      }
      const me = await fetchMe();
      if (cancelled) return;
      if (me.ok) {
        setAuth({status: 'authenticated', me: me.data});
        return;
      }

      // Anonymous (401 / forced password change): the login screen is part of
      // the logged-out surface, so it always uses the light default.
      commitAppearance(APPEARANCE_DEFAULT);
      clearAppearanceCache();

      let mode: LoginMode = 'login';
      if (me.status === 401) {
        const setup = await fetchSetupStatus();
        if (cancelled) return;
        if (setup.ok && setup.data.needsSetup) mode = 'setup';
      }
      setAuth({status: 'anonymous', mode});
    }

    void checkSession();
    return () => {
      cancelled = true;
    };
  }, [commitAppearance]);

  if (auth.status === 'checking') {
    // The loading splash uses the cached theme (no `.app` data yet) so a dark
    // reload never flashes light; it keeps the plain theme surface (no image).
    return (
      <div
        className="app"
        data-theme={themeIdOf(effectiveAppearance)}
        style={{display: 'grid', placeItems: 'center'}}>
        <div className="brand">
          <BrandMark size={26} />
          <span>DinoMail</span>
        </div>
      </div>
    );
  }

  if (auth.status === 'anonymous') {
    return (
      <LoginScreen
        mode={auth.mode}
        onModeChange={mode => setAuth({status: 'anonymous', mode})}
        onAuthed={me => {
          // The login page keeps the light default; read the acting account's
          // saved appearance before entering the workspace so dark/extra
          // themes apply on the very first workspace frame (no light flash).
          void (async () => {
            const result = await fetchAppearance();
            if (result.ok) {
              rememberAppearance(result.data);
              commitAppearance(visualFromAppearance(result.data));
            }
            setAuth({status: 'authenticated', me});
          })();
        }}
      />
    );
  }

  return (
    <Workspace
      me={auth.me}
      appearance={effectiveAppearance}
      onAppearanceCommitted={commitAppearance}
      onAppearancePreview={setPreviewAppearance}
      onLogout={async () => {
        await logout();
        // The next visitor on this browser must not inherit this account's
        // theme/background; login always starts from the light default.
        commitAppearance(APPEARANCE_DEFAULT);
        clearAppearanceCache();
        const setup = await fetchSetupStatus();
        const mode: LoginMode = setup.ok && setup.data.needsSetup ? 'setup' : 'login';
        setAuth({status: 'anonymous', mode});
      }}
    />
  );
}

/** Badge number for a sidebar folder: inbox shows unread, the rest show totals. */
function folderBadge(folders: ApiFolders | null, key: string): number {
  if (!folders) return 0;
  if (key === 'starred') return folders.starred;
  const found = folders.items.find(item => item.key === key);
  if (!found) return 0;
  return key === 'inbox' ? found.unread : found.count;
}

function Workspace({
  me,
  appearance,
  onAppearanceCommitted,
  onAppearancePreview,
  onLogout,
}: {
  me: Me;
  appearance: AppearanceVisual;
  onAppearanceCommitted: (visual: AppearanceVisual) => void;
  onAppearancePreview: (visual: AppearanceVisual | null) => void;
  onLogout: () => Promise<void>;
}) {
  const path = usePathname();
  const screen = shellScreenFromPath(path);
  const [folder, setFolder] = useState('inbox');
  /** Active plus-addressing category (tag); null shows the plain folder. */
  const [category, setCategory] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [folders, setFolders] = useState<ApiFolders | null>(null);
  const [mailTags, setMailTags] = useState<ApiMailTags | null>(null);
  const [compose, setCompose] = useState(false);
  const [composeTitle, setComposeTitle] = useState('New message');
  const [mailVersion, setMailVersion] = useState(0);
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  /** Draft row being edited; null for a brand-new message. */
  const [draftId, setDraftId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  /** Mobile/tablet: the sidebar is an off-canvas drawer toggled by the topbar hamburger. */
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // Command palette (⌘K / Ctrl+K): real actions, filtered locally.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);
  const paletteInputRef = useRef<HTMLInputElement | null>(null);
  // Real accounts from GET /api/accounts: the topbar switcher and the acting
  // account (signed `morrow_account` cookie) the mail screens read.
  const [accounts, setAccounts] = useState<ApiAccounts | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // Sender identity profile image for the topbar avatar (falls back to initials).
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  /** Cache-busting value for the mailbox avatars shown in the switcher/menu. */
  const [avatarBust, setAvatarBust] = useState(() => Date.now());

  const adminAllowed = canUseAdmin(me.role) || accounts?.currentPermission === 'manage';
  const initials = me.email.trim().slice(0, 2).toUpperCase() || '··';
  const currentAccount = accounts?.items.find(item => item.id === accounts.current) ?? null;
  const topbarEmail = currentAccount?.email ?? me.email;
  const workspace = useMemo(
    () => (adminAllowed ? WORKSPACE : WORKSPACE.filter(item => item.path !== '/admin')),
    [adminAllowed],
  );
  /** Folders this session may see: a folder-scoped grant gets a shorter list. */
  const visibleMailNav = useMemo(
    () =>
      MAIL_NAV.filter(item => {
        if (!folders?.restricted) return true;
        if (item.key === 'starred') return false;
        return folders.items.some(entry => entry.key === item.key);
      }),
    [folders],
  );
  /**
   * Categories are an Inbox view (plus-addressing tags), so a folder-scoped
   * grantee sees them only when the grant actually covers the Inbox. Waiting for
   * the folder list avoids flashing the section for a grant that excludes it.
   * The whole section hides when there are no tags.
   */
  const categories = useMemo(
    () => (folders !== null && folderIsVisible(folders, 'inbox') && mailTags ? mailTags.items : []),
    [folders, mailTags],
  );

  // Real sidebar counts. Refetched after every mail action (MailScreen pokes
  // `refreshFolders`) and after a send, so the badges never go stale.
  const refreshFolders = useCallback(async () => {
    const data = await fetchFolders();
    if (data) setFolders(data);
  }, []);

  /** Plus-addressing categories for the sidebar and the palette. */
  const refreshTags = useCallback(async () => {
    const data = await fetchMailTags();
    if (data) setMailTags(data);
  }, []);

  // Account list + per-account counts. Refetched after mail actions too, so the
  // switcher's counts never tell a stale story.
  const refreshAccounts = useCallback(async () => {
    const data = await fetchAccounts();
    if (data) setAccounts(data);
  }, []);

  useEffect(() => {
    void refreshAccounts();
    // `path` is included so a switch performed from Admin → Accounts (which
    // navigates to /mail) always re-reads the acting account for the topbar.
  }, [refreshAccounts, mailVersion, path]);

  /** Refresh the topbar avatar from the acting account's identity. */
  const refreshAvatar = useCallback(async () => {
    const result = await fetchSenderIdentity();
    setAvatarUrl(result.ok ? result.data.avatarUrl : null);
  }, []);

  useEffect(() => {
    // Refetched when the acting account changes and after Settings saves.
    void refreshAvatar();
  }, [refreshAvatar, accounts?.current]);

  /**
   * Re-read the acting account's appearance (theme + background) from the
   * server and commit it to the `.app` root. The server is the source of truth;
   * the localStorage cache only seeds the first render and account-switch preview.
   */
  const refreshAppearance = useCallback(async () => {
    const result = await fetchAppearance();
    if (!result.ok) return;
    rememberAppearance(result.data);
    onAppearanceCommitted(visualFromAppearance(result.data));
  }, [onAppearanceCommitted]);

  useEffect(() => {
    // Until /api/accounts answers, the cached visual seeded at boot is the best
    // we can show. Once the acting account is known, commit *that* account's
    // cached visual immediately (so the previous account's theme or background
    // never lingers), then replace it with the server's answer.
    if (!accounts) return;
    onAppearanceCommitted(readCachedAppearance(accounts.current) ?? APPEARANCE_DEFAULT);
    void refreshAppearance();
  }, [accounts?.current, refreshAppearance, onAppearanceCommitted]);

  useEffect(() => {
    function onIdentityChanged(): void {
      setAvatarBust(Date.now());
      void refreshAvatar();
    }
    window.addEventListener(IDENTITY_CHANGED_EVENT, onIdentityChanged);
    return () => window.removeEventListener(IDENTITY_CHANGED_EVENT, onIdentityChanged);
  }, [refreshAvatar]);

  useEffect(() => {
    // Settings → Appearance saved (same tab): re-read and apply without a reload.
    function onAppearanceChanged(): void {
      void refreshAppearance();
    }
    window.addEventListener(APPEARANCE_CHANGED_EVENT, onAppearanceChanged);
    return () => window.removeEventListener(APPEARANCE_CHANGED_EVENT, onAppearanceChanged);
  }, [refreshAppearance]);

  useEffect(() => {
    if (screen !== 'mail') return;
    void refreshFolders();
    void refreshTags();
  }, [screen, mailVersion, refreshFolders, refreshTags]);

  /** Switches the acting account (server sets the signed cookie) and reloads mail. */
  async function handleSwitchAccount(id: string): Promise<void> {
    if (switching) return;
    setSwitcherOpen(false);
    setDrawerOpen(false);
    if (id === accounts?.current) return;
    setSwitching(true);
    setSwitchError(null);
    const result = await selectMailAccount(id);
    setSwitching(false);
    if (!result.ok) {
      setSwitchError(result.message);
      setSwitcherOpen(true);
      return;
    }
    // Appearance is per account: paint the target mailbox's cached theme /
    // background right away (or the light default), then the accounts effect
    // fetches the authoritative state for the new acting account.
    onAppearanceCommitted(readCachedAppearance(result.data.current) ?? APPEARANCE_DEFAULT);
    setAccounts(current =>
      current ? {...current, current: result.data.current} : current,
    );
    setAvatarBust(Date.now());
    setFolder('inbox');
    setCategory(null);
    // Categories belong to the acting account: never show the old one's tags.
    setMailTags(null);
    if (screen !== 'mail') navigate('/mail');
    setMailVersion(value => value + 1);
    void refreshFolders();
    void refreshTags();
    void refreshAccounts();
  }

  // Stable identity: MailScreen uses this in an effect dependency list.
  // Refreshes the sidebar badges, the category unread dots and the switcher's
  // per-account counts.
  const notifyFoldersChanged = useCallback(() => {
    void refreshFolders();
    void refreshTags();
    void refreshAccounts();
  }, [refreshFolders, refreshTags, refreshAccounts]);

  // Admin → Accounts "Switch" changes the acting account through the same
  // endpoint as the topbar switcher, then navigates to /mail. Mirror the
  // topbar's state reset here so the inbox, categories and counts match the
  // newly selected mailbox immediately.
  useEffect(() => {
    function onAccountSwitched(): void {
      setFolder('inbox');
      setCategory(null);
      setMailTags(null);
      setMailVersion(value => value + 1);
      void refreshFolders();
      void refreshTags();
      void refreshAccounts();
    }
    window.addEventListener(ACCOUNT_SWITCHED_EVENT, onAccountSwitched);
    return () => window.removeEventListener(ACCOUNT_SWITCHED_EVENT, onAccountSwitched);
  }, [refreshAccounts, refreshFolders, refreshTags]);

  // Admin → Mailboxes / Accounts mutations (create, disable, delete) change the
  // account list the topbar switcher renders. Re-read it immediately instead of
  // waiting for the next mail action.
  useEffect(() => {
    function onAccountsChanged(): void {
      void refreshAccounts();
    }
    window.addEventListener(ACCOUNTS_CHANGED_EVENT, onAccountsChanged);
    return () => window.removeEventListener(ACCOUNTS_CHANGED_EVENT, onAccountsChanged);
  }, [refreshAccounts]);

  // The mobile drawer closes whenever navigation actually happens: a folder or
  // category choice, a route change, or opening the composer/palette.
  useEffect(() => {
    setDrawerOpen(false);
  }, [path, folder, category, screen]);

  /** Opens the palette fresh (empty query, first row selected). */
  function openPalette(): void {
    setPaletteQuery('');
    setPaletteIndex(0);
    setPaletteOpen(true);
    setDrawerOpen(false);
    // The palette is a modal surface: no point keeping a dropdown under it.
    setMenuOpen(false);
    setSwitcherOpen(false);
  }

  // Every palette row is a real action over current state: folders visible to
  // this session, the account switcher's mailboxes, and the role-gated routes.
  // Folders and mailboxes are therefore never listed when the backend says no.
  const paletteActions: PaletteAction[] = [
    {
      id: 'compose',
      group: 'Actions',
      label: 'Compose new message',
      icon: SquarePen,
      keywords: 'write new mail draft',
      run: () => openCompose(),
    },
  ];
  for (const item of visibleMailNav) {
    const badge = folderBadge(folders, item.key);
    paletteActions.push({
      id: `folder-${item.key}`,
      group: 'Mail',
      label: `Open ${item.label}`,
      icon: item.icon,
      hint: badge > 0 ? String(badge) : undefined,
      keywords: 'folder go mail',
      run: () => openFolder(item.key),
    });
  }
  // Categories come from the same GET /api/mail/tags list as the sidebar, so a
  // row can never point at a tag the server no longer reports.
  for (const item of categories) {
    paletteActions.push({
      id: `category-${item.tag}`,
      group: 'Categories',
      label: `Open category ${item.tag}`,
      icon: Tag,
      hint: item.count > 0 ? String(item.count) : undefined,
      keywords: `category categories label tag plus addressing ${item.tag}${
        item.unread > 0 ? ` ${item.unread} unread` : ''
      }`,
      run: () => openCategory(item.tag),
    });
  }
  paletteActions.push(
    {
      id: 'go-mail',
      group: 'Go to',
      label: 'Mail',
      icon: Mail,
      hint: '/mail',
      keywords: 'inbox home',
      run: () => navigate('/mail'),
    },
    {
      id: 'go-calendar',
      group: 'Go to',
      label: 'Calendar',
      icon: Calendar,
      hint: '/calendar',
      keywords: 'events month',
      run: () => navigate('/calendar'),
    },
    {
      id: 'go-booking',
      group: 'Go to',
      label: 'Booking page',
      icon: CalendarClock,
      hint: '/booking',
      keywords: 'public slots schedule',
      run: () => navigate('/booking'),
    },
    {
      id: 'go-settings',
      group: 'Go to',
      label: 'Account settings',
      icon: Settings,
      hint: '/settings',
      keywords: 'profile password app passwords preferences',
      run: () => navigate('/settings'),
    },
  );
  if (adminAllowed) {
    paletteActions.push(
      {
        id: 'go-admin',
        group: 'Go to',
        label: 'Admin',
        icon: ShieldCheck,
        hint: '/admin',
        keywords: 'admin mailboxes domains forms',
        run: () => navigate('/admin'),
      },
      {
        id: 'go-admin-forms',
        group: 'Go to',
        label: 'Admin · Forms',
        icon: ClipboardList,
        hint: '/admin/forms',
        keywords: 'forms submissions contact endpoint embed reply',
        run: () => navigate('/admin/forms'),
      },
      {
        id: 'go-admin-accounts',
        group: 'Go to',
        label: 'Admin · Accounts',
        icon: Users,
        hint: '/admin/accounts',
        keywords: 'users invites reset password accounts',
        run: () => navigate('/admin/accounts'),
      },
    );
  }
  if (accounts?.canSwitch) {
    for (const account of accounts.items) {
      if (account.id === accounts.current) continue;
      paletteActions.push({
        id: `switch-${account.id}`,
        group: 'Mailboxes',
        label: `Switch to ${account.email}`,
        icon: Mailbox,
        hint: account.role,
        keywords: 'mailbox account acting',
        run: () => void handleSwitchAccount(account.id),
      });
    }
  }
  paletteActions.push({
    id: 'logout',
    group: 'Account',
    label: 'Log out',
    icon: LogOut,
    keywords: 'sign out exit',
    run: () => void handleLogout(),
  });

  const paletteFilter = paletteQuery.trim().toLowerCase();
  const filteredPaletteActions =
    paletteFilter.length === 0
      ? paletteActions
      : paletteActions.filter(action =>
          `${action.group} ${action.label} ${action.hint ?? ''} ${action.keywords ?? ''}`
            .toLowerCase()
            .includes(paletteFilter),
        );
  // The filter can shrink the list under the selected index; clamp defensively.
  const paletteActiveIndex = Math.min(
    paletteIndex,
    Math.max(0, filteredPaletteActions.length - 1),
  );

  /** Closes the palette and runs one row. */
  function runPaletteAction(action: PaletteAction | undefined): void {
    if (!action) return;
    setPaletteOpen(false);
    setPaletteQuery('');
    setPaletteIndex(0);
    action.run();
  }

  /** Palette-local keys: the input keeps focus while arrows move the selection. */
  function onPaletteKey(event: ReactKeyboardEvent<HTMLInputElement>): void {
    const count = filteredPaletteActions.length;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (count > 0) setPaletteIndex((paletteActiveIndex + 1) % count);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (count > 0) setPaletteIndex((paletteActiveIndex - 1 + count) % count);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      runPaletteAction(filteredPaletteActions[paletteActiveIndex]);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setPaletteOpen(false);
    }
  }

  // Focus the palette input as soon as it opens.
  useEffect(() => {
    if (!paletteOpen) return;
    const timer = window.setTimeout(() => paletteInputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [paletteOpen]);

  // Keep the selected row in view while arrows move through a long list.
  useEffect(() => {
    if (!paletteOpen) return;
    document
      .getElementById(`palette-item-${paletteActiveIndex}`)
      ?.scrollIntoView({block: 'nearest'});
  }, [paletteOpen, paletteActiveIndex]);

  // Unknown paths and "/" go to the inbox; hidden screens fall back too.
  useEffect(() => {
    if (path === '/' || path === '') navigate('/mail');
    if (!adminAllowed && path.startsWith('/admin')) navigate('/mail');
  }, [path, adminAllowed]);

  // Close the account menu / mailbox switcher on any click outside it.
  useEffect(() => {
    if (!menuOpen && !switcherOpen) return;
    const close = () => {
      setMenuOpen(false);
      setSwitcherOpen(false);
    };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menuOpen, switcherOpen]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // ⌘K / Ctrl+K is a shell-level shortcut: it must work everywhere, and it
      // works even while a text field has focus.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (paletteOpen) {
          setPaletteOpen(false);
        } else {
          openPalette();
        }
        return;
      }
      // Escape always closes the palette, even if focus left the input.
      if (event.key === 'Escape' && paletteOpen) {
        setPaletteOpen(false);
        return;
      }
      // While the palette is open its input owns arrows/Enter/Escape.
      if (paletteOpen) return;
      // Escape closes the mobile navigation drawer, even while a field has focus.
      if (event.key === 'Escape' && drawerOpen) {
        event.preventDefault();
        setDrawerOpen(false);
        return;
      }
      // Single-key shortcuts (m/c/b/a, /) do not fire underneath the open drawer.
      if (drawerOpen) return;
      // A centered admin modal owns the keyboard while open: its own Escape
      // handler closes it, and single-key navigation (m/c/b/a, /) must not
      // navigate away underneath it.
      if (document.querySelector('.overlay.centered.on')) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (event.key === 'm') navigate('/mail');
      if (event.key === 'c') navigate('/calendar');
      if (event.key === 'b') navigate('/booking');
      if (event.key === 'a' && adminAllowed) navigate('/admin');
      if (event.key === '/') {
        event.preventDefault();
        document.getElementById('mm-search')?.focus();
      }
      if (event.key === 'Escape') {
        setCompose(false);
        setMenuOpen(false);
        setSwitcherOpen(false);
        setDrawerOpen(false);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [adminAllowed, paletteOpen, drawerOpen]);

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    setMenuOpen(false);
    await onLogout();
  }

  // In the admin section, highlight the sub-page that is actually open.
  const adminTab = path.startsWith('/admin/accounts')
    ? 'Accounts'
    : path.startsWith('/admin/domains')
      ? 'Domains'
      : path.startsWith('/admin/forms')
        ? 'Forms'
        : 'Mailboxes';

  /**
   * Opens the composer. Reply/Forward from the reader hand over a prefill
   * {to, subject, body}; without one the composer starts blank. The quoted
   * original is already plain text in `body` ("> " lines), so the send flow
   * below does not need a separate HTML variant.
   */
  function openCompose(prefill?: ComposePrefill): void {
    setDrawerOpen(false);
    setComposeTitle(prefill?.title ?? 'New message');
    setTo(prefill?.to ?? '');
    setCc('');
    setBcc('');
    setSubject(prefill?.subject ?? '');
    setBody(prefill?.body ?? '');
    setDraftId(null);
    setCompose(true);
  }

  /**
   * Opens a saved draft from the Drafts folder. The composer gets every field
   * plus the row id, so autosave updates that draft and a send deletes it.
   */
  function openComposeDraft(prefill: ComposeDraftPrefill): void {
    setDrawerOpen(false);
    setComposeTitle(prefill.title ?? 'Draft');
    setTo(prefill.to);
    setCc(prefill.cc);
    setBcc(prefill.bcc);
    setSubject(prefill.subject);
    setBody(prefill.body);
    setDraftId(prefill.draftId);
    setCompose(true);
  }

  /** Plain folder view: a folder click always drops any category filter. */
  function openFolder(key: string): void {
    setDrawerOpen(false);
    setCategory(null);
    setFolder(key);
    if (screen !== 'mail') navigate('/mail');
  }

  /**
   * Opens one plus-addressing category: the Inbox narrowed to that tag. Tags
   * are an Inbox feature, so the folder always returns to Inbox.
   */
  function openCategory(tag: string): void {
    setDrawerOpen(false);
    setCategory(tag);
    setFolder('inbox');
    if (screen !== 'mail') navigate('/mail');
  }

  /** Clears the category filter (chip ×); the folder stays where it is. */
  function clearCategory(): void {
    setCategory(null);
  }

  // Palette rows with a group header whenever the group changes. Built from the
  // same filtered list the keyboard handler walks, so indexes stay in sync.
  const paletteRows: ReactNode[] = [];
  let lastPaletteGroup = '';
  filteredPaletteActions.forEach((action, index) => {
    if (action.group !== lastPaletteGroup) {
      paletteRows.push(
        <div className="pal-sect" role="presentation" key={`group-${action.group}`}>
          {action.group}
        </div>,
      );
      lastPaletteGroup = action.group;
    }
    paletteRows.push(
      <button
        key={action.id}
        id={`palette-item-${index}`}
        type="button"
        role="option"
        aria-selected={index === paletteActiveIndex}
        className={`pal-item${index === paletteActiveIndex ? ' on' : ''}`}
        onMouseEnter={() => setPaletteIndex(index)}
        onClick={() => runPaletteAction(action)}>
        <span className="pal-ic">
          <action.icon size={15} strokeWidth={1.7} aria-hidden />
        </span>
        <span className="pal-label">{action.label}</span>
        {action.hint ? <span className="pal-hint">{action.hint}</span> : null}
      </button>,
    );
  });

  // The `.app` root carries the per-account theme/background (see styles.css):
  // the theme tokens are scoped to `.app[data-theme]`, and `.app-bg` is the
  // fixed image + scrim layer rendered only while a background is active.
  const backgroundActive = hasVisibleBackground(appearance);
  return (
    <div
      className="app"
      data-theme={themeIdOf(appearance)}
      data-has-bg={backgroundActive ? 'true' : undefined}
      style={appearanceStyle(appearance) as CSSProperties}>
      {backgroundActive ? <div className="app-bg" aria-hidden="true" /> : null}
      {screen !== 'booking' && (
        <header className={`topbar${screen === 'mail' ? ' has-search' : ''}`}>
          <button
            type="button"
            className="menubtn"
            title="Open navigation"
            aria-label="Open navigation"
            aria-controls="app-sidebar"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}>
            <Menu size={18} strokeWidth={1.8} aria-hidden />
          </button>
          <button className="brand" onClick={() => navigate('/mail')} title="DinoMail">
            <BrandMark size={26} />
            <span>DinoMail</span>
          </button>
          <div className="mb-wrap">
            <button
              className="mb-switch"
              title={accounts ? `Mailbox: ${topbarEmail} (switch account)` : 'Mailbox'}
              aria-haspopup="listbox"
              aria-expanded={switcherOpen}
              disabled={switching}
              onClick={event => {
                event.stopPropagation();
                setMenuOpen(false);
                setSwitchError(null);
                setSwitcherOpen(open => {
                  // Open with a fresh list: an account may have been added or
                  // disabled from Admin (or another tab) since the last read.
                  if (!open) {
                    setAvatarBust(Date.now());
                    void refreshAccounts();
                  }
                  return !open;
                });
              }}>
                <AccountAvatar
                  email={topbarEmail}
                  name={currentAccount?.name}
                  size={20}
                  className="avatar mb-avatar"
                  cacheBust={avatarBust}
                />
                <b>{topbarEmail}</b>
                {currentAccount && currentAccount.counts.unread > 0 ? (
                  <span className="mb-unread">{currentAccount.counts.unread} unread</span>
                ) : null}
              <span className="mb-chevron">
                {switching ? (
                  '…'
                ) : (
                  <ChevronDown size={14} strokeWidth={1.7} aria-hidden />
                )}
              </span>
            </button>
            {switcherOpen && accounts ? (
              <div
                role="listbox"
                className="mb-menu"
                onClick={event => event.stopPropagation()}
                aria-label="Mailboxes">
                <div
                  style={{
                    fontSize: 10,
                    letterSpacing: '.12em',
                    textTransform: 'uppercase',
                    color: 'var(--ink3)',
                    fontWeight: 700,
                    padding: '6px 8px',
                  }}>
                  Mailboxes
                </div>
                {accounts.items.length === 0 ? (
                  <div style={{padding: '6px 8px', fontSize: 12, color: 'var(--ink3)'}}>
                    No mailboxes yet. Create one in Admin.
                  </div>
                ) : null}
                {accounts.items.map(account => {
                  const active = account.id === accounts.current;
                  const selectable =
                    !account.disabled && (accounts.canSwitch || account.id === accounts.sessionAccount);
                  return (
                    <button
                      key={account.id}
                      role="option"
                      aria-selected={active}
                      disabled={!selectable || switching}
                      onClick={() => void handleSwitchAccount(account.id)}
                      style={{
                        display: 'flex',
                        width: '100%',
                        alignItems: 'center',
                        gap: 9,
                        padding: '8px',
                        borderRadius: 8,
                        textAlign: 'left',
                        background: active ? 'var(--active)' : 'transparent',
                        opacity: selectable ? 1 : 0.45,
                        cursor: selectable ? 'pointer' : 'default',
                      }}>
                      <AccountAvatar
                        email={account.email}
                        name={account.name}
                        size={26}
                        className="avatar"
                        cacheBust={avatarBust}
                      />
                      <span style={{minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2}}>
                        <span
                          style={{
                            fontSize: 12.5,
                            fontWeight: active ? 700 : 600,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}>
                          {account.email}
                        </span>
                        <span style={{fontSize: 10.5, color: 'var(--ink3)'}}>
                          {account.role}
                          {account.disabled ? ' · disabled' : ''} · {account.counts.messages}{' '}
                          messages
                          {account.counts.unread > 0 ? ` · ${account.counts.unread} unread` : ''}
                        </span>
                      </span>
                      {active ? (
                        <Check
                          size={14}
                          strokeWidth={1.7}
                          aria-hidden
                          style={{flex: 'none'}}
                        />
                      ) : null}
                    </button>
                  );
                })}
                {accounts.items.length === 1 ? (
                  adminAllowed ? (
                    <button
                      type="button"
                      data-hint="single-mailbox"
                      title="Open Admin → Mailboxes"
                      onClick={() => {
                        setSwitcherOpen(false);
                        navigate('/admin');
                      }}
                      style={{
                        display: 'block',
                        width: '100%',
                        textAlign: 'left',
                        marginTop: 4,
                        padding: '7px 8px',
                        borderRadius: 8,
                        border: '1px solid var(--line2)',
                        background: 'var(--table-head-bg)',
                        fontSize: 10.5,
                        color: 'var(--ink2)',
                        lineHeight: 1.45,
                        cursor: 'pointer',
                      }}>
                      Only one mailbox — add another in Admin → Mailboxes
                    </button>
                  ) : (
                    <div
                      data-hint="single-mailbox"
                      style={{
                        marginTop: 4,
                        padding: '7px 8px',
                        borderRadius: 8,
                        border: '1px solid var(--line2)',
                        background: 'var(--table-head-bg)',
                        fontSize: 10.5,
                        color: 'var(--ink2)',
                        lineHeight: 1.45,
                      }}>
                      Only one mailbox — add another in Admin → Mailboxes
                    </div>
                  )
                ) : null}
                {!accounts.canSwitch ? (
                  <div style={{padding: '4px 8px', fontSize: 10.5, color: 'var(--ink3)'}}>
                    Your role only sees its own mailbox.
                  </div>
                ) : null}
                {switchError ? (
                  <div style={{padding: '4px 8px', fontSize: 10.5, color: 'var(--error)'}}>
                    {switchError}
                  </div>
                ) : null}
                <div style={{height: 1, background: 'var(--line2)', margin: '6px 0'}} />
                <div style={{padding: '2px 8px 6px', fontSize: 10.5, color: 'var(--ink3)'}}>
                  Signed in as {me.email} · {me.role}
                </div>
              </div>
            ) : null}
          </div>
          {/* Search exists only where it can actually search: the mail list. */}
          {screen === 'mail' ? (
            <div className="search">
              <Search size={15} strokeWidth={1.7} aria-hidden />
              <input
                id="mm-search"
                value={query}
                onChange={event => {
                  setQuery(event.target.value);
                }}
                placeholder="Search mail"
                aria-label="Search mail"
              />
              <span className="kbd">/</span>
            </div>
          ) : null}
          <div className="spacer" />
          <button
            className="btn ghost sm cmd-btn"
            title="Command palette (⌘K)"
            aria-haspopup="dialog"
            aria-expanded={paletteOpen}
            onClick={() => openPalette()}>
            <Command size={14} strokeWidth={1.7} aria-hidden />
            K
          </button>

          <div style={{position: 'relative'}}>
            <button
              className="avatar"
              title={me.email}
              aria-label={`Cont: ${me.email}`}
              aria-expanded={menuOpen}
              style={
                avatarUrl
                  ? {padding: 0, overflow: 'hidden', background: 'var(--muted)'}
                  : undefined
              }
              onClick={event => {
                event.stopPropagation();
                setSwitcherOpen(false);
                setMenuOpen(open => !open);
              }}>
              {avatarUrl ? (
                <img
                  src={avatarUrl}
                  alt=""
                  style={{width: '100%', height: '100%', objectFit: 'cover', display: 'block'}}
                />
              ) : (
                initials
              )}
            </button>
            {menuOpen && (
              <div
                onClick={event => event.stopPropagation()}
                style={{
                  position: 'absolute',
                  right: 0,
                  top: 34,
                  width: 224,
                  zIndex: 30,
                  background: 'var(--surface)',
                  border: '1px solid var(--line)',
                  borderRadius: 12,
                  boxShadow: 'var(--shadow-menu)',
                  padding: 8,
                }}>
                <div style={{padding: '6px 8px 8px', display: 'flex', alignItems: 'center', gap: 9}}>
                  <AccountAvatar
                    email={topbarEmail}
                    name={currentAccount?.name}
                    size={30}
                    radius={9}
                    className="avatar"
                    cacheBust={avatarBust}
                  />
                  <div style={{minWidth: 0}}>
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 650,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}>
                      {topbarEmail}
                    </div>
                    <div style={{fontSize: 11, color: 'var(--ink3)', marginTop: 2}}>Role: {me.role}</div>
                  </div>
                </div>
                <div style={{height: 1, background: 'var(--line2)', margin: '0 0 6px'}} />
                <button
                  className="btn ghost sm"
                  onClick={() => {
                    setMenuOpen(false);
                    navigate('/settings');
                  }}
                  style={{width: '100%', justifyContent: 'flex-start', marginBottom: 2}}>
                  <Settings size={14} strokeWidth={1.7} aria-hidden />
                  Account settings
                </button>
                <button
                  className="btn ghost sm"
                  disabled={loggingOut}
                  onClick={() => void handleLogout()}
                  style={{width: '100%', justifyContent: 'flex-start'}}>
                  <LogOut size={14} strokeWidth={1.7} aria-hidden />
                  {loggingOut ? 'Logging out…' : 'Log out'}
                </button>
              </div>
            )}
          </div>
        </header>
      )}

      {screen === 'booking' ? (
        <BookingScreen onBack={() => navigate('/mail')} />
      ) : (
        <div className="body">
          {drawerOpen ? (
            <div
              className="side-backdrop on"
              role="presentation"
              aria-hidden="true"
              onClick={() => setDrawerOpen(false)}
            />
          ) : null}
          <aside
            className={`side${drawerOpen ? ' open' : ''}`}
            id="app-sidebar"
            aria-label="Navigation"
            onClick={event => {
              // Any nav choice closes the mobile drawer, including a click on the
              // already-active folder (where no state/path change would fire).
              if ((event.target as HTMLElement).closest('.nav, .compose')) setDrawerOpen(false);
            }}>
            <div className="drawer-head">
              <span className="drawer-title">
                <BrandMark size={22} />
                <span>DinoMail</span>
              </span>
              <button
                type="button"
                className="iconbtn"
                aria-label="Close navigation"
                title="Close navigation"
                onClick={() => setDrawerOpen(false)}>
                <X size={16} strokeWidth={1.8} aria-hidden />
              </button>
            </div>
            {screen === 'mail' && (
              <button className="compose" onClick={() => openCompose()}>
                <SquarePen size={15} strokeWidth={1.7} aria-hidden />
                Compose
              </button>
            )}
            {screen !== 'mail' && (
              <div className="nav" onClick={() => navigate('/mail')}>
                <span className="ic">
                  <ArrowLeft size={15} strokeWidth={1.7} aria-hidden />
                </span>
                Back to mail
              </div>
            )}
            <div className="nav drawer-only" onClick={() => openPalette()}>
              <span className="ic">
                <Command size={15} strokeWidth={1.7} aria-hidden />
              </span>
              Command palette
            </div>

            {screen === 'mail' && (
              <>
                {visibleMailNav.map(item => {
                  const badge = folderBadge(folders, item.key);
                  // A category is an Inbox view of its own: do not light up Inbox too.
                  const active = folder === item.key && !(item.key === 'inbox' && category !== null);
                  return (
                    <div
                      key={item.key}
                      className={`nav${active ? ' on' : ''}`}
                      onClick={() => openFolder(item.key)}>
                      <span className="ic">
                        <item.icon size={15} strokeWidth={1.7} aria-hidden />
                      </span>
                      {item.label}
                      {badge > 0 ? <span className="cnt">{badge}</span> : null}
                    </div>
                  );
                })}
              </>
            )}

            {/* Plus-addressing categories: hidden while the account has no tags
                or a folder-scoped grant leaves the Inbox out. */}
            {screen === 'mail' && categories.length > 0 && (
              <>
                <div className="sect">Categories</div>
                {category !== null ? (
                  <div
                    className="nav"
                    title="Clear the category filter and show the whole Inbox"
                    onClick={() => openFolder('inbox')}>
                    <span className="ic">
                      <Mail size={15} strokeWidth={1.7} aria-hidden />
                    </span>
                    All mail
                  </div>
                ) : null}
                {categories.map(item => {
                  const active = category === item.tag;
                  return (
                    <div
                      key={item.tag}
                      className={`nav${active ? ' on' : ''}`}
                      title={`${item.count} tagged message${item.count === 1 ? '' : 's'}${
                        item.unread > 0 ? ` · ${item.unread} unread` : ''
                      }`}
                      onClick={() => openCategory(item.tag)}>
                      <span className="ic">
                        <Tag size={15} strokeWidth={1.7} aria-hidden />
                      </span>
                      <span className="cat-label">{item.tag}</span>
                      {item.count > 0 ? <span className="cnt">{item.count}</span> : null}
                      {item.unread > 0 ? (
                        <span className="cat-dot" aria-label={`${item.unread} unread`} />
                      ) : null}
                    </div>
                  );
                })}
              </>
            )}

            {screen !== 'mail' && (
              <>
                <div className="sect">
                  {screen === 'admin' || screen === 'accountsAdmin'
                    ? 'Admin'
                    : screen === 'settings'
                      ? 'Settings'
                      : 'Calendar'}
                </div>
                {screen === 'admin' || screen === 'accountsAdmin' ? (
                  ADMIN_NAV.map(item => (
                    <div
                      key={item.label}
                      className={`nav${adminTab === item.label ? ' on' : ''}`}
                      onClick={() => navigate(item.path)}>
                      <span className="ic">
                        <item.icon size={15} strokeWidth={1.7} aria-hidden />
                      </span>
                      {item.label}
                    </div>
                  ))
                ) : screen === 'settings' ? (
                  <div className="nav on">
                    <span className="ic">
                      <Settings size={15} strokeWidth={1.7} aria-hidden />
                    </span>
                    Account settings
                  </div>
                ) : (
                  CALENDAR_NAV.map(item => (
                    <div
                      key={item.path}
                      className={`nav${path === item.path ? ' on' : ''}`}
                      onClick={() => navigate(item.path)}>
                      <span className="ic">
                        <item.icon size={15} strokeWidth={1.7} aria-hidden />
                      </span>
                      {item.label}
                    </div>
                  ))
                )}
              </>
            )}

            <div className="sect">Workspace</div>
            {workspace.map(item => {
              // /admin is active for every admin sub-page (Accounts included).
              const active =
                item.path === '/mail'
                  ? screen === 'mail'
                  : path === item.path || path.startsWith(`${item.path}/`);
              return (
                <div
                  key={item.path}
                  className={`nav${active ? ' on' : ''}`}
                  onClick={() => navigate(item.path)}>
                  <span className="ic">
                    <item.icon size={15} strokeWidth={1.7} aria-hidden />
                  </span>
                  {item.label}
                </div>
              );
            })}
          </aside>

          {screen === 'mail' && (
            <MailScreen
              folder={folder}
              query={query}
              category={category}
              version={mailVersion}
              accountId={accounts?.current ?? null}
              accountEmail={currentAccount?.email ?? me.email}
              onFoldersChanged={notifyFoldersChanged}
              onClearCategory={clearCategory}
              onCompose={openCompose}
              onOpenDraft={openComposeDraft}
            />
          )}
          {screen === 'calendar' && <CalendarScreen />}
          {screen === 'admin' &&
            (path.startsWith('/admin/domains') ? (
              <DomainsScreen />
            ) : path.startsWith('/admin/forms') ? (
              <FormsScreen />
            ) : (
              <AdminScreen />
            ))}
          {screen === 'settings' && (
            <SettingsScreen
              onSignOut={onLogout}
              onAppearanceCommitted={onAppearanceCommitted}
              onAppearancePreview={onAppearancePreview}
            />
          )}
          {screen === 'accountsAdmin' && <AccountsAdminScreen />}
        </div>
      )}

      <ComposeDialog
        open={compose}
        title={composeTitle}
        to={to}
        cc={cc}
        bcc={bcc}
        subject={subject}
        body={body}
        draftId={draftId ?? undefined}
        onClose={() => {
          setCompose(false);
          setDraftId(null);
        }}
        onSent={() => setMailVersion(v => v + 1)}
        onDraftsChanged={() => {
          // A draft was saved/updated/deleted: refresh the list and its badge.
          setMailVersion(v => v + 1);
          notifyFoldersChanged();
        }}
      />

      {/* Command palette: ⌘K / Ctrl+K, or the topbar button. */}
      {paletteOpen ? (
        <div
          className="palette-overlay"
          role="presentation"
          onMouseDown={() => setPaletteOpen(false)}>
          <div
            className="palette"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onMouseDown={event => event.stopPropagation()}>
            <div className="pal-inputrow">
              <span className="pal-key">
                <Command size={13} strokeWidth={1.7} aria-hidden />
              </span>
              <input
                ref={paletteInputRef}
                value={paletteQuery}
                onChange={event => {
                  setPaletteQuery(event.target.value);
                  setPaletteIndex(0);
                }}
                onKeyDown={onPaletteKey}
                placeholder="Type a command or search…"
                aria-label="Command palette search"
                autoComplete="off"
                spellCheck={false}
              />
              <span className="kbd">esc</span>
            </div>
            <div className="pal-list" role="listbox" aria-label="Commands">
              {paletteRows.length === 0 ? (
                <div className="pal-empty">No matching commands.</div>
              ) : (
                paletteRows
              )}
            </div>
            <div className="pal-foot">
              <span>↑↓ navigate</span>
              <span>↵ run</span>
              <span>esc close</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
