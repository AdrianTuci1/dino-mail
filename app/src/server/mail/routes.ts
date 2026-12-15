import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {Hono, type MiddlewareHandler} from 'hono';
import {deleteCookie, getCookie, setCookie} from 'hono/cookie';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from '../env.js';
import {readEnv} from '../env.js';
import {can, isRole, type Action, type AppVariables} from '../roles.js';
import {authDisabled, readSession} from '../auth/session.js';
import {
  addMessageTag,
  countsByFolder,
  createAdminMailbox,
  deleteAdminMailbox,
  deleteToTrash,
  emptyTrash,
  findMailAccount,
  findMailbox,
  findMailboxAccessGrant,
  folderOptions,
  getMessage,
  isMailboxPermission,
  isMailboxRoleType,
  listAdminMailboxes,
  listByFolder,
  listMailAccountSummaries,
  listMailboxAccess,
  listTags,
  mailboxAccessForUser,
  mailboxIdForFolder,
  messageMailboxId,
  moveToFolder,
  normalizeFolder,
  permissionAllows,
  removeMailboxAccess,
  removeMailboxAccessById,
  removeMessageTag,
  removeTag,
  resolveAccessFolder,
  searchMessages,
  setAdminMailboxDisabled,
  setFlags,
  setMailboxAccess,
  taggedMessageRefs,
  type FolderKey,
  type MailAccountRef,
  type MailAccountSummary,
  type MailboxPermission,
  type RealFolderKey,
} from './api.js';
import {bumpMessageModseq} from './imap/condstore.js';
import {defaultAccount} from './db.js';
import {createAlias, deleteAliasRow, listAliases} from './aliases.js';
import {bodyHtmlForMessage} from './html.js';
import {normalizeTag} from './routing.js';
import {sendMail, sendStatus, sendTestEmail} from './send/index.js';
import {
  normalizeProvider,
  publicSendConfig,
  saveSendConfig,
  type SendProvider,
} from './send/config-store.js';
import {toApiError} from './send/errors.js';
import {verifySending} from './send/verify.js';
import {syncDns} from './send/dns.js';

/** Session guard: mail APIs are per-account data, never public. */
function guard(action: Action): MiddlewareHandler<{Bindings: AppEnv; Variables: AppVariables}> {
  return async (c, next) => {
    const user = readSession(c);
    if (!user) return c.json({error: 'unauthenticated'}, 401);
    if (!isRole(user.role) || !can(user.role, action)) {
      return c.json({error: 'forbidden', action, role: user.role}, 403);
    }
    await next();
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Account context: which mailbox the request reads/writes
//
// The session cookie identifies the account that logged in. The *acting* account
// is that one, unless the user switched: the chosen account id is remembered in
// a second, signed cookie (`morrow_account`). The switch endpoint validates the
// target before signing it, and every read below re-checks that the cookie's
// account is real, enabled and visible to the session role, so a tampered or
// stale cookie can never widen access.
//
// AUTH_DISABLED=1 resolves a dev session (`accountId === 'dev'`); the acting
// account then falls back to the seeded `defaultAccount`, exactly like the mail
// store before multi-account, while still allowing dev switching across accounts.
// ---------------------------------------------------------------------------

/** A Hono request context typed like the mail routes. */
type RequestContext = Parameters<MiddlewareHandler<{Bindings: AppEnv; Variables: AppVariables}>>[0];

/** Remembers the account chosen with POST /api/mail/account. */
const ACCOUNT_COOKIE = 'morrow_account';
const ACCOUNT_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/** The acting account the routes hand to the store. */
type MailAccount = MailAccountRef;

/** Effective access to one mailbox: owner/admin and own accounts are `manage`. */
type MailPermission = MailboxPermission;

/**
 * Grants the session holds on one account. An account-wide grant
 * (`mailbox_id IS NULL`) covers every folder; folder grants cover exactly one
 * `mailboxes` row. A grante can hold both.
 */
interface AccountGrants {
  /** Permission of the account-wide grant, if there is one. */
  account: MailPermission | null;
  /** Per-folder permission keyed by `mailboxes.id`. */
  folders: Map<string, MailPermission>;
}

interface MailAccountContext {
  /** Account whose mail this request reads/writes. */
  account: MailAccount;
  /** Account behind the signed session (AUTH_DISABLED: the seeded account). */
  sessionAccount: MailAccount;
  /** True when the session role may list and switch every account (owner/admin). */
  canSwitch: boolean;
  /** Shared-mailbox grants held by the session account, keyed by account id. */
  grants: Map<string, AccountGrants>;
  /** Effective account-level permission on `account`. */
  permission: MailPermission;
  /** The account cookie named an unusable account: clear it on this response. */
  clearCookie: boolean;
}

/** True when the session has implicit full control of an account. */
function hasFullControl(
  context: Pick<MailAccountContext, 'canSwitch' | 'sessionAccount'>,
  accountId: string,
): boolean {
  return context.canSwitch || accountId === context.sessionAccount.id;
}

/** The stronger of two permissions; null loses to any grant. */
function strongest(
  current: MailPermission | null,
  candidate: MailPermission | null,
): MailPermission | null {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return permissionAllows(candidate, current) ? candidate : current;
}

/**
 * Effective *account-level* permission of the session on one account. Owner/admin
 * and the session's own account are always `manage`; otherwise an account-wide
 * grant is the account permission. A folder-only grantee gets `read` at the
 * account surface (switch, thread reads) and is scoped per folder below — this is
 * what keeps sending blocked for a folder `read_write` grant.
 */
function permissionOn(
  context: Pick<MailAccountContext, 'canSwitch' | 'sessionAccount' | 'grants'>,
  accountId: string,
): MailPermission {
  if (hasFullControl(context, accountId)) return 'manage';
  const grants = context.grants.get(accountId);
  if (!grants) return 'read';
  return grants.account ?? 'read';
}

/**
 * Permission the session has on one folder (`mailboxId`), or null when the folder
 * is not visible at all. Account-wide grants cover every folder; folder grants
 * add their permission on top of the account-wide one.
 */
function folderPermissionOn(
  context: MailAccountContext,
  mailboxId: string | null,
): MailPermission | null {
  const accountId = context.account.id;
  if (hasFullControl(context, accountId)) return 'manage';
  const grants = context.grants.get(accountId);
  if (!grants) return null;
  const folder = mailboxId === null ? null : (grants.folders.get(mailboxId) ?? null);
  return strongest(grants.account, folder);
}

/**
 * Folder ids of one account the session may read, or null when every folder is
 * visible (owner/admin, own account or an account-wide grant).
 */
function visibleFolderIdsFor(
  context: Pick<MailAccountContext, 'canSwitch' | 'sessionAccount' | 'grants'>,
  accountId: string,
): string[] | null {
  if (hasFullControl(context, accountId)) return null;
  const grants = context.grants.get(accountId);
  if (!grants) return [];
  if (grants.account !== null) return null;
  return [...grants.folders.keys()];
}

/** Folder ids of the acting account the session may read. */
function visibleFolderIds(context: MailAccountContext): string[] | null {
  return visibleFolderIdsFor(context, context.account.id);
}

/** Permission on the cross-folder Starred view: the strongest folder grant. */
function starredPermission(context: MailAccountContext): MailPermission | null {
  const accountId = context.account.id;
  if (hasFullControl(context, accountId)) return 'manage';
  const grants = context.grants.get(accountId);
  if (!grants) return null;
  let best: MailPermission | null = grants.account;
  for (const permission of grants.folders.values()) best = strongest(best, permission);
  return best;
}

let ephemeralAccountSecret: string | undefined;

/** HMAC key for the account cookie: SESSION_SECRET, else a per-process dev key. */
function accountCookieSecret(env: AppEnv | undefined): string {
  const configured = readEnv(env, 'SESSION_SECRET');
  if (configured) return configured;
  if (!ephemeralAccountSecret) {
    ephemeralAccountSecret = randomBytes(32).toString('hex');
  }
  return ephemeralAccountSecret;
}

function signAccountId(env: AppEnv | undefined, accountId: string): string {
  return createHmac('sha256', accountCookieSecret(env)).update(`account:${accountId}`).digest('base64url');
}

/** `accountId.signature`; account ids are UUIDs, so the last dot is the split. */
function openAccountCookie(env: AppEnv | undefined, value: string | undefined): string | null {
  if (!value) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const accountId = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  const expected = signAccountId(env, accountId);
  if (signature.length !== expected.length) return null;
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ? accountId : null;
  } catch {
    return null;
  }
}

function appIsHttps(env: AppEnv | undefined): boolean {
  const appUrl = readEnv(env, 'APP_URL');
  return typeof appUrl === 'string' && appUrl.startsWith('https://');
}

function setAccountCookie(c: RequestContext, accountId: string): void {
  setCookie(c, ACCOUNT_COOKIE, `${accountId}.${signAccountId(c.env as AppEnv | undefined, accountId)}`, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: ACCOUNT_COOKIE_MAX_AGE,
    secure: appIsHttps(c.env as AppEnv | undefined),
  });
}

function clearAccountCookie(c: RequestContext): void {
  deleteCookie(c, ACCOUNT_COOKIE, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: appIsHttps(c.env as AppEnv | undefined),
  });
}

/** The seeded account, used as the AUTH_DISABLED fallback and when a row vanished. */
function seededAccount(): MailAccount {
  const row = findMailAccount(defaultAccount.id);
  return (
    row ?? {
      id: defaultAccount.id,
      email: defaultAccount.email,
      name: defaultAccount.name,
      role: 'owner',
      roleType: 'personal',
      disabled: false,
    }
  );
}

/**
 * Resolves the session account, the switch cookie and the visibility/permission
 * rules. A member may act on its own account or on any account it was granted in
 * `mailbox_access` (see mail/api.ts); the cookie is re-validated here on every
 * request, so revoking a grant takes effect immediately.
 */
function mailContext(c: RequestContext): MailAccountContext {
  const user = readSession(c);
  const dev = authDisabled(c.env as AppEnv | undefined);
  const seeded = seededAccount();

  let sessionAccount: MailAccount;
  let canSwitch = false;
  if (!user) {
    // Behind the guard this cannot happen; keep the request usable anyway.
    sessionAccount = seeded;
    canSwitch = true;
  } else if (dev || user.accountId === 'dev') {
    // AUTH_DISABLED: the dev session speaks for the seeded account.
    sessionAccount = seeded;
    canSwitch = true;
  } else {
    sessionAccount =
      findMailAccount(user.accountId) ?? {
        id: user.accountId,
        email: user.email,
        name: null,
        role: user.role,
        roleType: 'personal',
        disabled: false,
      };
    canSwitch = isRole(user.role) && can(user.role, 'accounts.read');
  }

  // Members carry explicit sharing grants; owner/admin have implicit access to
  // every account, so their grant rows would be unreachable (and unnecessary).
  const grants = new Map<string, AccountGrants>();
  if (!canSwitch) {
    for (const grant of mailboxAccessForUser(sessionAccount.id)) {
      let entry = grants.get(grant.accountId);
      if (!entry) {
        entry = {account: null, folders: new Map()};
        grants.set(grant.accountId, entry);
      }
      if (grant.mailboxId === null) {
        entry.account = strongest(entry.account, grant.permission);
      } else {
        entry.folders.set(
          grant.mailboxId,
          strongest(entry.folders.get(grant.mailboxId) ?? null, grant.permission) ?? grant.permission,
        );
      }
    }
  }
  const contextBase = {canSwitch, sessionAccount, grants};

  let account = sessionAccount;
  let clearCookie = false;
  const cookieAccountId = openAccountCookie(c.env as AppEnv | undefined, getCookie(c, ACCOUNT_COOKIE));
  if (cookieAccountId && cookieAccountId !== account.id) {
    const candidate = findMailAccount(cookieAccountId);
    const usable =
      candidate !== null &&
      !candidate.disabled &&
      (canSwitch || candidate.id === sessionAccount.id || grants.has(candidate.id));
    if (candidate && usable) {
      account = candidate;
    } else {
      clearCookie = true;
    }
  }
  return {
    ...contextBase,
    account,
    permission: permissionOn(contextBase, account.id),
    clearCookie,
  };
}

/** Context with the unusable switch cookie already cleared. */
function mailAccess(c: RequestContext): MailAccountContext {
  const context = mailContext(c);
  if (context.clearCookie) clearAccountCookie(c);
  return context;
}

/** The acting account for this request, clearing an unusable switch cookie. */
function accountForMail(c: RequestContext): MailAccount {
  return mailAccess(c).account;
}

/** 403 body for a mutation that needs more than the granted `read`. */
function readOnlyResponse(c: RequestContext, context: MailAccountContext): Response {
  return c.json(
    {
      error: 'forbidden',
      reason: 'read_only',
      permission: context.permission,
      required: 'read_write',
      account: context.account.email,
      message: `You have read-only access to ${context.account.email}; this action needs read_write.`,
    },
    403,
  );
}

/**
 * Minimum permission a request needs from `actingAccount`. The permission model
 * is otherwise method-independent, so it is derived from the method for the
 * routers that only resolve the acting account (send, attachments, drafts):
 * reads need `read`, anything that mutates mail needs `read_write`. Managing app
 * passwords is equivalent to full IMAP/SMTP credentials, so it needs `manage`.
 */
function permissionRequiredByRequest(c: RequestContext): MailPermission {
  const path = c.req.path;
  if (path === '/api/app-passwords' || path.startsWith('/api/app-passwords/')) return 'manage';
  const method = c.req.method.toUpperCase();
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'read_write';
}

/**
 * Acting account for other routers (attachments, send, drafts, app passwords).
 *
 * Enforces the sharing permission of the resolved account: a read-only grantee
 * cannot mutate through another router. Thrown as an HTTPException so Hono's
 * error handler renders the same JSON a route would return.
 */
export function actingAccount(c: Parameters<typeof accountForMail>[0]): MailAccount {
  const context = mailAccess(c);
  const required = permissionRequiredByRequest(c);
  if (!permissionAllows(context.permission, required)) {
    throw new HTTPException(403, {
      res: new Response(
        JSON.stringify({
          error: 'forbidden',
          reason: 'insufficient_permission',
          permission: context.permission,
          required,
          account: context.account.email,
          message: `Your access to ${context.account.email} is ${context.permission}; this action needs ${required}.`,
        }),
        {status: 403, headers: {'content-type': 'application/json'}},
      ),
      message: 'Insufficient mailbox permission.',
    });
  }
  return context.account;
}

/**
 * Permission check for one API folder. A specific folder is visible when it is
 * granted on its own or through an account-wide grant; otherwise 403. Returns the
 * resolved `mailboxes.id` so callers can scope queries by mailbox.
 */
type FolderAccess =
  | {ok: true; mailboxId: string | null; permission: MailPermission}
  | {ok: false; response: Response};

function folderAccess(
  c: RequestContext,
  context: MailAccountContext,
  folder: RealFolderKey,
  required: MailPermission,
): FolderAccess {
  const mailboxId = mailboxIdForFolder(context.account.id, folder);
  const permission = folderPermissionOn(context, mailboxId);
  if (permission === null) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'forbidden',
          reason: 'folder_not_granted',
          folder,
          account: context.account.email,
          message: `The ${folder} folder of ${context.account.email} was not shared with you.`,
        },
        403,
      ),
    };
  }
  if (!permissionAllows(permission, required)) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'forbidden',
          reason: 'folder_read_only',
          folder,
          permission,
          required,
          account: context.account.email,
          message: `You have ${permission} access to the ${folder} folder of ${context.account.email}; this action needs ${required}.`,
        },
        403,
      ),
    };
  }
  return {ok: true, mailboxId, permission};
}

/**
 * Permission check for the folder a message currently lives in. A message in an
 * ungranted folder is reported as `not_found` on reads, so a folder grant never
 * reveals that other folders exist.
 */
type MessageAccess =
  | {ok: true; mailboxId: string; permission: MailPermission}
  | {ok: false; response: Response};

function messageAccess(
  c: RequestContext,
  context: MailAccountContext,
  messageId: string,
  required: MailPermission,
): MessageAccess {
  const mailboxId = messageMailboxId(context.account.id, messageId);
  if (!mailboxId) return {ok: false, response: c.json({error: 'not_found'}, 404)};
  const permission = folderPermissionOn(context, mailboxId);
  if (permission === null) {
    return {ok: false, response: c.json({error: 'not_found'}, 404)};
  }
  if (!permissionAllows(permission, required)) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'forbidden',
          reason: 'folder_read_only',
          permission,
          required,
          account: context.account.email,
          message: `You have ${permission} access to this message's folder of ${context.account.email}; this action needs ${required}.`,
        },
        403,
      ),
    };
  }
  return {ok: true, mailboxId, permission};
}

/**
 * Keeps CONDSTORE in sync when a category changes outside IMAP: a category is an
 * IMAP keyword, i.e. part of the message's FLAGS, so a client doing
 * `FETCH FLAGS (CHANGEDSINCE n)` must see the change. Best-effort: the mail API
 * also runs in processes/tests that never loaded the IMAP side tables.
 */
function bumpMailModseq(messageId: string, mailboxId: string | null): void {
  if (!mailboxId) return;
  try {
    bumpMessageModseq(messageId, mailboxId);
  } catch {
    // IMAP side tables absent (mail-only process): nothing to keep in sync.
  }
}

/** API shape of an account (the switcher's data). */
function toApiAccount(account: MailAccountSummary, permission: MailPermission): MailAccountSummary & {permission: MailPermission} {
  return {
    id: account.id,
    email: account.email,
    name: account.name ?? account.email,
    role: account.role,
    roleType: account.roleType,
    disabled: account.disabled,
    createdAt: account.createdAt,
    counts: account.counts,
    // Effective permission for this session: `manage` for owner/admin and the
    // session's own account, otherwise the granted sharing permission.
    permission,
  };
}

/** Mail routes. Mounted only by the Node entry: they need node:sqlite. */
export const mailRoutes = new Hono<{Bindings: AppEnv; Variables: AppVariables}>();

// Sending config touches provider keys, so it needs admin; reading and sending
// need a mailbox role. Registered before the handlers on purpose.
mailRoutes.use('/api/mail/*', guard('mailboxes.read'));
mailRoutes.use('/api/send/status', guard('mailboxes.read'));
mailRoutes.use('/api/send/test', guard('mailboxes.read'));
mailRoutes.use('/api/send/config', guard('admin.access'));
mailRoutes.use('/api/send/verify', guard('admin.access'));
mailRoutes.use('/api/send/dns', guard('admin.access'));

// ---------------------------------------------------------------------------
// Accounts: what the session may see, and which account mail acts on
// ---------------------------------------------------------------------------

/**
 * GET /api/accounts — accounts visible to this session, plus the acting one.
 *
 * Owner/admin see the whole installation; any other role sees its own account
 * plus every shared mailbox it was granted in `mailbox_access`, each carrying its
 * effective `permission`. The response drives the topbar switcher: `current` is
 * the account mail endpoints act on and `canSwitch` says whether another account
 * can be selected. Disabled accounts are listed for owner/admin but the switcher
 * cannot select them (POST /api/mail/account refuses; the cookie is validated on
 * every read).
 */
mailRoutes.get('/api/accounts', guard('mailboxes.read'), c => {
  try {
    const context = mailAccess(c);
    const all = listMailAccountSummaries();
    const visible = context.canSwitch
      ? all
      : all.filter(
          account => account.id === context.sessionAccount.id || context.grants.has(account.id),
        );
    return c.json({
      items: visible.map(account =>
        toApiAccount(summaryForSession(context, account), permissionOn(context, account.id)),
      ),
      current: context.account.id,
      currentPermission: context.permission,
      sessionAccount: context.sessionAccount.id,
      canSwitch: context.canSwitch || context.grants.size > 0,
    });
  } catch (error) {
    console.error('[mail] accounts failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read accounts.'}, 500);
  }
});

/**
 * POST /api/mail/account — {id} switches the acting account for this browser.
 *
 * The choice is stored in a signed, HttpOnly cookie (`morrow_account`) and is
 * re-validated against the session role/grants on every mail request. `{id: null}`
 * clears it and falls back to the account behind the session. Owner/admin may
 * switch to any account; a member may switch to its own account or to a mailbox
 * it was granted (`mailbox_access`).
 */
mailRoutes.post('/api/mail/account', guard('mailboxes.read'), async c => {
  const context = mailAccess(c);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }

  if (body.id === null) {
    clearAccountCookie(c);
    return c.json({
      ok: true,
      current: context.sessionAccount.id,
      item: toApiAccount(summaryForSession(context, context.sessionAccount), 'manage'),
    });
  }
  if (typeof body.id !== 'string' || body.id.trim().length === 0) {
    return c.json(
      {error: 'invalid_account', message: 'id must be an account id, or null to reset.'},
      400,
    );
  }
  const id = body.id.trim();
  const target = findMailAccount(id);
  if (!target) return c.json({error: 'not_found', message: 'No such account.'}, 404);
  if (target.disabled) {
    return c.json({error: 'account_disabled', message: 'That account is disabled.'}, 403);
  }
  const permitted =
    context.canSwitch || target.id === context.sessionAccount.id || context.grants.has(target.id);
  if (!permitted) {
    return c.json(
      {
        error: 'forbidden',
        message: 'This account was not shared with you.',
      },
      403,
    );
  }

  setAccountCookie(c, target.id);
  return c.json({
    ok: true,
    current: target.id,
    item: toApiAccount(summaryForSession(context, target), permissionOn(context, target.id)),
  });
});

/** Best-effort summary (with counts) for one account, for switch responses. */
function summaryOf(account: MailAccount): MailAccountSummary {
  const found = listMailAccountSummaries().find(item => item.id === account.id);
  return (
    found ?? {
      id: account.id,
      email: account.email,
      name: account.name,
      role: account.role,
      roleType: account.roleType,
      disabled: account.disabled,
      createdAt: 0,
      counts: {messages: 0, unread: 0},
    }
  );
}

/**
 * Account summary as this session may see it. A folder-scoped grantee only gets
 * the counts of the folders they were granted, not the whole mailbox's totals.
 */
function summaryForSession(
  context: Pick<MailAccountContext, 'canSwitch' | 'sessionAccount' | 'grants'>,
  account: MailAccount | MailAccountSummary,
): MailAccountSummary {
  const summary = 'counts' in account ? account : summaryOf(account);
  const allowed = visibleFolderIdsFor(context, summary.id);
  if (allowed === null) return summary;
  const counts = countsByFolder(summary.id, allowed);
  let messages = 0;
  let unread = 0;
  for (const item of counts.items) {
    messages += item.count;
    unread += item.unread;
  }
  return {...summary, counts: {messages, unread}};
}

// ---------------------------------------------------------------------------
// Folders, list, search
// ---------------------------------------------------------------------------

/**
 * GET /api/mail/folders — per-folder totals and unread counts + starred count.
 *
 * A member holding only folder grants sees exactly those folders (and their
 * counts). `restricted` tells the UI the view is scoped, and `permissions` maps
 * each visible folder to the session's effective permission on it, so write
 * actions can be hidden for `read`-only folders.
 */
mailRoutes.get('/api/mail/folders', c => {
  try {
    const context = mailAccess(c);
    const allowed = visibleFolderIds(context);
    const counts = countsByFolder(context.account.id, allowed);
    const permissions: Record<string, MailPermission> = {};
    for (const item of counts.items) {
      const mailboxId = mailboxIdForFolder(context.account.id, item.key);
      const permission = folderPermissionOn(context, mailboxId);
      if (permission !== null) permissions[item.key] = permission;
    }
    return c.json({...counts, restricted: allowed !== null, permissions});
  } catch (error) {
    console.error('[mail] folders failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read mail folders.'}, 500);
  }
});

/**
 * GET /api/mail/list?folder=inbox|sent|drafts|archive|spam|trash|starred&tag=news
 *
 * Without `folder` it behaves like the old endpoint and returns the inbox.
 * A folder the session was not granted answers 403 (reason `folder_not_granted`)
 * instead of pretending to be empty. `tag` narrows the list to one plus-addressing
 * category (normalised like the address tag, so `?tag=News` == `?tag=news`).
 */
mailRoutes.get('/api/mail/list', c => {
  const requested = c.req.query('folder') ?? 'inbox';
  const folder = normalizeFolder(requested);
  if (!folder) {
    return c.json(
      {
        error: 'invalid_folder',
        message: 'folder must be one of: inbox, sent, drafts, archive, spam, trash, starred.',
      },
      400,
    );
  }
  const rawTag = c.req.query('tag');
  let tag: string | null = null;
  if (typeof rawTag === 'string' && rawTag.trim().length > 0) {
    tag = normalizeTag(rawTag);
    if (tag === null) {
      return c.json(
        {
          error: 'invalid_tag',
          message: 'tag must contain at least one character in a-z, 0-9, dot, dash or underscore.',
        },
        400,
      );
    }
  }
  try {
    const context = mailAccess(c);
    const permission = folder === 'starred' ? starredPermission(context) : folderPermissionOn(context, mailboxIdForFolder(context.account.id, folder));
    if (permission === null) {
      return c.json(
        {
          error: 'forbidden',
          reason: 'folder_not_granted',
          folder,
          account: context.account.email,
          message: `The ${folder} folder of ${context.account.email} was not shared with you.`,
        },
        403,
      );
    }
    if (!permissionAllows(permission, 'read')) {
      return c.json({error: 'forbidden', reason: 'insufficient_permission', required: 'read'}, 403);
    }
    const allowed = folder === 'starred' ? visibleFolderIds(context) : null;
    return c.json({
      folder,
      items: listByFolder(context.account.id, folder, 100, allowed, tag),
    });
  } catch (error) {
    console.error('[mail] list failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read the mailbox.'}, 500);
  }
});

/**
 * GET /api/mail/tags — plus-addressing categories of the acting account.
 *
 * `{items: [{tag, count, unread}], total}`: only non-empty tags, sorted by count
 * desc then tag asc. `count` is the number of messages carrying the tag, `unread`
 * how many of those are unread, and `total` is the number of distinct tagged
 * messages. A folder-only grantee is scoped to the folders they can read instead
 * of getting a 403 (the UI hides the section when the Inbox is not granted).
 */
mailRoutes.get('/api/mail/tags', c => {
  try {
    const context = mailAccess(c);
    const allowed = visibleFolderIds(context);
    if (allowed !== null && allowed.length === 0) return c.json({items: [], total: 0});
    return c.json(listTags(context.account.id, allowed));
  } catch (error) {
    console.error('[mail] tags failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read mail categories.'}, 500);
  }
});

/**
 * DELETE /api/mail/tags/:tag — removes one category from every message of the
 * acting account (mail keeps existing, it just loses the tag). Needs write access
 * to the acting account; folder-only grantees get the usual read_only 403.
 * Idempotent: an unknown/empty tag answers `{ok: true, removed: 0}`.
 */
mailRoutes.delete('/api/mail/tags/:tag', c => {
  const context = mailAccess(c);
  if (!permissionAllows(context.permission, 'read_write')) return readOnlyResponse(c, context);
  const tag = normalizeTag(c.req.param('tag'));
  if (tag === null) {
    return c.json(
      {
        error: 'invalid_tag',
        message: 'tag must contain at least one character in a-z, 0-9, dot, dash or underscore.',
      },
      400,
    );
  }
  // Categories are IMAP keywords, so keep CONDSTORE in sync for every copy that
  // loses the tag: look the copies up before the rows are gone.
  const affected = taggedMessageRefs(context.account.id, tag);
  const removed = removeTag(context.account.id, tag);
  for (const ref of affected) bumpMailModseq(ref.id, ref.mailboxId);
  return c.json({ok: true, tag, removed, account: context.account.email});
});

/** GET /api/mail/search?q= — LIKE over sender, subject and body, scoped to visible folders. */
mailRoutes.get('/api/mail/search', c => {
  const query = (c.req.query('q') ?? '').trim();
  if (query.length === 0) return c.json({query: '', items: []});
  try {
    const context = mailAccess(c);
    const allowed = visibleFolderIds(context);
    if (allowed !== null && allowed.length === 0) return c.json({query, items: []});
    return c.json({query, items: searchMessages(context.account.id, query, 100, allowed)});
  } catch (error) {
    console.error('[mail] search failed', error);
    return c.json({error: 'mail_store_error', message: 'Search failed.'}, 500);
  }
});

/**
 * GET /api/mail/message/:id — full message including its text and HTML bodies.
 * A folder-only grantee can only read messages that live in a granted folder.
 * Legacy rows without a stored `body_html` get the HTML extracted from the raw
 * MIME on this read and cached back into the row (see mail/html.ts).
 */
mailRoutes.get('/api/mail/message/:id', async c => {
  try {
    const context = mailAccess(c);
    const access = messageAccess(c, context, c.req.param('id'), 'read');
    if (!access.ok) return access.response;
    const item = getMessage(context.account.id, c.req.param('id'));
    if (!item) return c.json({error: 'not_found'}, 404);
    const bodyHtml = item.bodyHtml ?? (await bodyHtmlForMessage(context.account.id, item.id));
    return c.json({...item, bodyHtml});
  } catch (error) {
    console.error('[mail] message failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read the message.'}, 500);
  }
});

/**
 * POST /api/mail/message/:id/flags — {seen?: boolean, flagged?: boolean}.
 * At least one flag is required; returns the updated message.
 */
mailRoutes.post('/api/mail/message/:id/flags', async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  const seen = body.seen;
  const flagged = body.flagged;
  if (seen === undefined && flagged === undefined) {
    return c.json({error: 'missing_flags', message: 'Send seen and/or flagged.'}, 400);
  }
  if (seen !== undefined && typeof seen !== 'boolean') {
    return c.json({error: 'invalid_flags', message: 'seen must be a boolean.'}, 400);
  }
  if (flagged !== undefined && typeof flagged !== 'boolean') {
    return c.json({error: 'invalid_flags', message: 'flagged must be a boolean.'}, 400);
  }
  const context = mailAccess(c);
  const access = messageAccess(c, context, c.req.param('id'), 'read_write');
  if (!access.ok) return access.response;
  const item = setFlags(context.account.id, c.req.param('id'), {
    ...(typeof seen === 'boolean' ? {seen} : {}),
    ...(typeof flagged === 'boolean' ? {flagged} : {}),
  });
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

// ---------------------------------------------------------------------------
// Manual categories (message_tags) of one message
//
// A category is the same `message_tags` row plus addressing writes (`you+news@`
// -> `news`), so these endpoints reuse `normalizeTag` and the existing category
// list. They are per stored copy (a thread can carry different categories on
// each message) and are exposed to IMAP clients as keywords.
// ---------------------------------------------------------------------------

/** 400 body shared by the two manual-category writes. */
function invalidTagResponse(c: RequestContext): Response {
  return c.json(
    {
      error: 'invalid_tag',
      message: 'tag must contain at least one character in a-z, 0-9, dot, dash or underscore.',
    },
    400,
  );
}

/**
 * POST /api/mail/messages/:id/tags — {tag}: adds one manual category to the
 * message. The tag is normalised exactly like a plus-address category
 * (trimmed, lowercased, `[a-z0-9._-]`, max 32 chars), so `{"tag":"News!"}` adds
 * `news`. Idempotent: a message that already carries the tag answers
 * `created: false` and is left untouched. Needs read_write on the message's
 * folder, so folder-scoped grants keep working like the other mail writes.
 * Answers `{ok, tag, created, item}` with the fresh message payload (tags[]).
 */
async function handleAddMessageTag(c: RequestContext): Promise<Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body) || typeof body.tag !== 'string') {
    return c.json({error: 'invalid_tag', message: 'Send {"tag": "<category>"}.'}, 400);
  }
  const tag = normalizeTag(body.tag);
  if (tag === null) return invalidTagResponse(c);
  const messageId = c.req.param('id');
  if (!messageId) return c.json({error: 'not_found'}, 404);
  const context = mailAccess(c);
  const access = messageAccess(c, context, messageId, 'read_write');
  if (!access.ok) return access.response;
  const result = addMessageTag(context.account.id, messageId, tag);
  if (!result.item) return c.json({error: 'not_found'}, 404);
  // A category is an IMAP keyword: bump CONDSTORE so CHANGEDSINCE clients notice.
  if (result.changed) bumpMailModseq(result.item.id, access.mailboxId);
  return c.json({ok: true, tag, created: result.changed, item: result.item});
}

/**
 * DELETE /api/mail/messages/:id/tags/:tag — removes one manual category from
 * the message (the mail itself stays). Idempotent: a message without the tag
 * answers `removed: false`. Answers `{ok, tag, removed, item}`.
 */
function handleRemoveMessageTag(c: RequestContext): Response {
  const tag = normalizeTag(c.req.param('tag'));
  if (tag === null) return invalidTagResponse(c);
  const messageId = c.req.param('id');
  if (!messageId) return c.json({error: 'not_found'}, 404);
  const context = mailAccess(c);
  const access = messageAccess(c, context, messageId, 'read_write');
  if (!access.ok) return access.response;
  const result = removeMessageTag(context.account.id, messageId, tag);
  if (!result.item) return c.json({error: 'not_found'}, 404);
  if (result.changed) bumpMailModseq(result.item.id, access.mailboxId);
  return c.json({ok: true, tag, removed: result.changed, item: result.item});
}

// The singular form matches the other per-message routes (`/message/:id/flags`);
// the plural form is kept as the documented public spelling.
mailRoutes.post('/api/mail/message/:id/tags', handleAddMessageTag);
mailRoutes.post('/api/mail/messages/:id/tags', handleAddMessageTag);
mailRoutes.delete('/api/mail/message/:id/tags/:tag', handleRemoveMessageTag);
mailRoutes.delete('/api/mail/messages/:id/tags/:tag', handleRemoveMessageTag);

/**
 * POST /api/mail/message/:id/move — {folder}; creates the folder if missing.
 *
 * Moving is a write on both ends: the source folder must be writable (per the
 * message's grant) and the destination folder must be one the session can write.
 */
mailRoutes.post('/api/mail/message/:id/move', async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body) || typeof body.folder !== 'string') {
    return c.json({error: 'invalid_folder', message: 'folder is required.'}, 400);
  }
  const folder = normalizeFolder(body.folder);
  if (!folder || folder === 'starred') {
    return c.json(
      {
        error: 'invalid_folder',
        message: 'folder must be one of: inbox, sent, drafts, archive, spam, trash.',
      },
      400,
    );
  }
  const context = mailAccess(c);
  const access = messageAccess(c, context, c.req.param('id'), 'read_write');
  if (!access.ok) return access.response;
  const target = folderAccess(c, context, folder, 'read_write');
  if (!target.ok) return target.response;
  const item = moveToFolder(context.account.id, c.req.param('id'), folder);
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

/**
 * DELETE /api/mail/message/:id — moves the message to Trash (never drops it).
 * Only the message's current folder has to be writable: deleting is a write on
 * the folder the grantee can see, even though Trash itself is not granted.
 */
mailRoutes.delete('/api/mail/message/:id', c => {
  const context = mailAccess(c);
  const access = messageAccess(c, context, c.req.param('id'), 'read_write');
  if (!access.ok) return access.response;
  const item = deleteToTrash(context.account.id, c.req.param('id'));
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

/**
 * DELETE /api/mail/trash — permanently deletes the acting account's Trash.
 *
 * This is the only hard delete in the store, so it is owner/admin only (the
 * `mailboxes.write` guard) and scoped to the currently selected account.
 */
mailRoutes.delete('/api/mail/trash', guard('mailboxes.write'), c => {
  const account = accountForMail(c);
  try {
    const deleted = emptyTrash(account.id);
    return c.json({ok: true, deleted, account: account.email});
  } catch (error) {
    console.error('[mail] empty trash failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not empty the Trash.'}, 500);
  }
});

// ---------------------------------------------------------------------------
// Admin: mailboxes (addresses of the installation, real store rows)
// ---------------------------------------------------------------------------

/** GET /api/admin/mailboxes — real stores rows with message/unread counts. */
mailRoutes.get('/api/admin/mailboxes', guard('mailboxes.read'), c => {
  try {
    const items = listAdminMailboxes();
    return c.json({items, total: items.length});
  } catch (error) {
    console.error('[mail] admin mailboxes failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read mailboxes.'}, 500);
  }
});

/** POST /api/admin/mailboxes — {localPart, name?, roleType: personal|shared}. */
mailRoutes.post('/api/admin/mailboxes', guard('mailboxes.write'), async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  if (body.roleType !== undefined && !isMailboxRoleType(body.roleType)) {
    return c.json(
      {error: 'invalid_role_type', message: 'roleType must be personal or shared.'},
      400,
    );
  }
  const result = createAdminMailbox({
    localPart: body.localPart,
    name: body.name,
    roleType: body.roleType,
    domain: body.domain,
  });
  if (!result.ok) {
    return c.json({error: result.error, message: result.message}, result.status);
  }
  return c.json({item: result.mailbox}, 201);
});

/** PATCH /api/admin/mailboxes/:id — {disabled: boolean}. */
mailRoutes.patch('/api/admin/mailboxes/:id', guard('mailboxes.write'), async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body) || typeof body.disabled !== 'boolean') {
    return c.json({error: 'invalid_body', message: 'disabled must be a boolean.'}, 400);
  }
  const item = setAdminMailboxDisabled(c.req.param('id'), body.disabled);
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

/** DELETE /api/admin/mailboxes/:id — soft delete (disabled=1, messages kept). */
mailRoutes.delete('/api/admin/mailboxes/:id', guard('mailboxes.write'), c => {
  const item = deleteAdminMailbox(c.req.param('id'));
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

// ---------------------------------------------------------------------------
// Admin: shared-mailbox access grants (ACL), per folder or account-wide
//
// A grant gives another app account one of read | read_write | manage on one
// folder (`mailbox_access.mailbox_id`) or on the whole account (`mailbox_id IS
// NULL`, the pre-per-folder behaviour). Owner/admin sessions (and a member's own
// account) always may manage grants; a member holding `manage` on a folder may
// manage only that folder's access list. The acting-account cookie is irrelevant
// here: the target is the :id in the path.
// ---------------------------------------------------------------------------

/** What the session may touch on one account's access list. */
type AccessAdminScope =
  | {kind: 'account'}
  /** Folder managers may only see/change grants of these folder ids. */
  | {kind: 'folders'; folderIds: Set<string>};

type AccessAdminResult =
  | {ok: true; account: MailAccount; scope: AccessAdminScope}
  | {ok: false; response: Response};

/** True when a folder id is inside the scope of a folder-level access manager. */
function scopeAllowsFolder(scope: AccessAdminScope, mailboxId: string | null): boolean {
  if (scope.kind === 'account') return true;
  return mailboxId !== null && scope.folderIds.has(mailboxId);
}

function forbiddenAccessResponse(
  c: RequestContext,
  target: MailAccount,
  permission: MailPermission | null,
): Response {
  return c.json(
    {
      error: 'forbidden',
      reason: 'insufficient_permission',
      permission,
      required: 'manage',
      account: target.email,
      message: `Managing access to ${target.email} needs the manage permission (account-wide, or on the folder you manage).`,
    },
    403,
  );
}

/** Resolves :id and checks that the session may manage (some of) its access list. */
function accessAdmin(c: RequestContext, accountId: string): AccessAdminResult {
  const context = mailAccess(c);
  const target = findMailAccount(accountId);
  if (!target) {
    return {ok: false, response: c.json({error: 'not_found', message: 'No such account.'}, 404)};
  }
  if (hasFullControl(context, target.id)) {
    return {ok: true, account: target, scope: {kind: 'account'}};
  }
  const grants = context.grants.get(target.id);
  const accountWide = grants?.account ?? null;
  if (accountWide !== null && permissionAllows(accountWide, 'manage')) {
    return {ok: true, account: target, scope: {kind: 'account'}};
  }
  const managed = new Set<string>();
  for (const [mailboxId, permission] of grants?.folders ?? []) {
    if (permissionAllows(permission, 'manage')) managed.add(mailboxId);
  }
  if (managed.size > 0) {
    return {ok: true, account: target, scope: {kind: 'folders', folderIds: managed}};
  }
  return {ok: false, response: forbiddenAccessResponse(c, target, permissionOn(context, target.id))};
}

/** Revokes one user's grant(s) according to a selector; shared by both DELETE routes. */
function revokeAccess(
  c: RequestContext,
  admin: {account: MailAccount; scope: AccessAdminScope},
  userId: string,
  selector: {all: true} | {mailboxId: string | null},
): Response {
  if ('all' in selector) {
    if (admin.scope.kind === 'account') {
      if (removeMailboxAccess(admin.account.id, userId) === 0) {
        return c.json({error: 'not_found', message: 'That account has no access grant.'}, 404);
      }
      return c.json({ok: true, revoked: userId, accountId: admin.account.id});
    }
    // Folder manager: remove only the grants inside the managed folders.
    const removable = listMailboxAccess(admin.account.id).filter(
      grant => grant.userId === userId && scopeAllowsFolder(admin.scope, grant.mailboxId),
    );
    if (removable.length === 0) {
      return c.json({error: 'not_found', message: 'That account has no access grant.'}, 404);
    }
    for (const grant of removable) removeMailboxAccessById(admin.account.id, grant.id);
    return c.json({ok: true, revoked: userId, removed: removable.length, accountId: admin.account.id});
  }
  if (!scopeAllowsFolder(admin.scope, selector.mailboxId)) {
    return forbiddenAccessResponse(c, admin.account, null);
  }
  if (removeMailboxAccess(admin.account.id, userId, selector.mailboxId) === 0) {
    return c.json({error: 'not_found', message: 'That account has no access grant.'}, 404);
  }
  return c.json({
    ok: true,
    revoked: userId,
    mailboxId: selector.mailboxId,
    accountId: admin.account.id,
  });
}

/**
 * GET /api/admin/accounts/:id/access — every grant on one mailbox, plus the
 * account's folders for the Admin folder selector. A folder-level manager sees
 * only grants/folders they manage.
 */
mailRoutes.get('/api/admin/accounts/:id/access', guard('mailboxes.read'), c => {
  const admin = accessAdmin(c, c.req.param('id'));
  if (!admin.ok) return admin.response;
  try {
    const items = listMailboxAccess(admin.account.id).filter(item =>
      scopeAllowsFolder(admin.scope, item.mailboxId),
    );
    // Account-wide managers also get canonical folders that do not exist yet, so
    // they can grant e.g. Sent before the first message is ever sent.
    const options = folderOptions(admin.account.id);
    const folders =
      admin.scope.kind === 'account'
        ? options
        : options.filter(folder => folder.id !== null && scopeAllowsFolder(admin.scope, folder.id));
    return c.json({
      accountId: admin.account.id,
      account: admin.account.email,
      items,
      folders,
      total: items.length,
      scope: admin.scope.kind,
    });
  } catch (error) {
    console.error('[mail] access list failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read access grants.'}, 500);
  }
});

/**
 * POST /api/admin/accounts/:id/access — grant or update {userId, permission,
 * folder?} where `folder` is a folder key (`inbox`, `sent`, `drafts`, ...), a
 * folder id, or omitted/`all` for a whole-account grant.
 *
 * Upsert per (user, folder): an existing grant gets its permission replaced
 * (200), a new one is created (201). Owner/admin accounts already have implicit
 * access, so granting them a row is rejected instead of storing a misleading
 * entry.
 */
mailRoutes.post('/api/admin/accounts/:id/access', guard('mailboxes.read'), async c => {
  const admin = accessAdmin(c, c.req.param('id'));
  if (!admin.ok) return admin.response;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  if (typeof body.userId !== 'string' || body.userId.trim().length === 0) {
    return c.json({error: 'invalid_user', message: 'userId is required.'}, 400);
  }
  if (!isMailboxPermission(body.permission)) {
    return c.json(
      {error: 'invalid_permission', message: 'permission must be one of: read, read_write, manage.'},
      400,
    );
  }
  const userId = body.userId.trim();
  if (userId === admin.account.id) {
    return c.json({error: 'invalid_user', message: 'A mailbox cannot be shared with itself.'}, 400);
  }
  const user = findMailAccount(userId);
  if (!user) return c.json({error: 'not_found', message: 'No such user account.'}, 404);
  if (user.role === 'owner' || user.role === 'admin') {
    return c.json(
      {
        error: 'implicit_access',
        message: 'Owner and admin accounts already have full access to every mailbox.',
      },
      400,
    );
  }

  const folder = resolveAccessFolder(admin.account.id, {
    folder: body.folder,
    mailboxId: body.mailboxId,
  });
  if (!folder.ok) {
    return c.json(
      {error: folder.error, message: folder.message},
      folder.error === 'folder_not_found' ? 404 : 400,
    );
  }
  if (!scopeAllowsFolder(admin.scope, folder.mailboxId)) {
    return forbiddenAccessResponse(c, admin.account, null);
  }

  const result = setMailboxAccess({
    accountId: admin.account.id,
    userId,
    permission: body.permission,
    mailboxId: folder.mailboxId,
  });
  if (!result.ok) {
    if (result.error === 'folder_not_found') {
      return c.json({error: 'not_found', message: 'No such folder.'}, 404);
    }
    return c.json({error: 'not_found', message: 'No such account.'}, 404);
  }
  return result.created
    ? c.json({ok: true, item: result.grant, created: true}, 201)
    : c.json({ok: true, item: result.grant, created: false}, 200);
});

/** DELETE /api/admin/accounts/:id/access/grant/:grantId — revoke exactly one grant. */
mailRoutes.delete('/api/admin/accounts/:id/access/grant/:grantId', guard('mailboxes.read'), c => {
  const admin = accessAdmin(c, c.req.param('id'));
  if (!admin.ok) return admin.response;
  const grant = findMailboxAccessGrant(admin.account.id, c.req.param('grantId'));
  if (!grant) return c.json({error: 'not_found', message: 'That grant does not exist.'}, 404);
  if (!scopeAllowsFolder(admin.scope, grant.mailboxId)) {
    return forbiddenAccessResponse(c, admin.account, null);
  }
  removeMailboxAccessById(admin.account.id, grant.id);
  return c.json({
    ok: true,
    revoked: grant.userId,
    grantId: grant.id,
    mailboxId: grant.mailboxId,
    accountId: admin.account.id,
  });
});

/**
 * DELETE /api/admin/accounts/:id/access/:userId — revoke one user's grant(s).
 *
 * Without a `mailboxId` query this keeps the account-wide behaviour: every grant
 * of that user on this account is removed (folder-level managers: only inside the
 * folders they manage). With `mailboxId` (empty = account-wide) it removes just
 * that one grant.
 */
mailRoutes.delete('/api/admin/accounts/:id/access/:userId', guard('mailboxes.read'), c => {
  const admin = accessAdmin(c, c.req.param('id'));
  if (!admin.ok) return admin.response;
  const userId = c.req.param('userId');
  const rawMailboxId = c.req.query('mailboxId');
  if (rawMailboxId === undefined) return revokeAccess(c, admin, userId, {all: true});
  if (rawMailboxId.length === 0) return revokeAccess(c, admin, userId, {mailboxId: null});
  const folder = findMailbox(admin.account.id, rawMailboxId);
  if (!folder) return c.json({error: 'not_found', message: 'That folder does not exist.'}, 404);
  return revokeAccess(c, admin, userId, {mailboxId: folder.id});
});

/**
 * DELETE /api/admin/accounts/:id/access — {userId, mailboxId?} in the query or
 * JSON body. Kept for clients of the first ACL API.
 */
mailRoutes.delete('/api/admin/accounts/:id/access', guard('mailboxes.read'), async c => {
  const admin = accessAdmin(c, c.req.param('id'));
  if (!admin.ok) return admin.response;

  let userId = c.req.query('userId')?.trim() ?? '';
  let rawMailboxId: string | undefined = c.req.query('mailboxId');
  if (userId.length === 0 || rawMailboxId === undefined) {
    try {
      const body: unknown = await c.req.json();
      if (isRecord(body)) {
        if (userId.length === 0 && typeof body.userId === 'string') userId = body.userId.trim();
        if (rawMailboxId === undefined) {
          if (typeof body.mailboxId === 'string') rawMailboxId = body.mailboxId;
          else if (body.mailboxId === null) rawMailboxId = '';
        }
      }
    } catch {
      // No JSON body: fall through to the validation error below.
    }
  }
  if (userId.length === 0) {
    return c.json(
      {error: 'invalid_user', message: 'userId is required (path, query or JSON body).'},
      400,
    );
  }
  if (rawMailboxId === undefined) return revokeAccess(c, admin, userId, {all: true});
  if (rawMailboxId.length === 0) return revokeAccess(c, admin, userId, {mailboxId: null});
  const folder = findMailbox(admin.account.id, rawMailboxId);
  if (!folder) return c.json({error: 'not_found', message: 'That folder does not exist.'}, 404);
  return revokeAccess(c, admin, userId, {mailboxId: folder.id});
});

// ---------------------------------------------------------------------------
// Admin: inbound aliases (address -> account/mailbox routing)
//
// Unlike the `aliases` of the first mail API below (URL aliases), these are
// inbound address rules: an exact address or a `*@domain` catch-all that points
// at an account, optionally pinned to one of its mailbox folders.
// ---------------------------------------------------------------------------

/** GET /api/aliases — every routing rule with its resolved target. */
mailRoutes.get('/api/aliases', guard('admin.access'), c => {
  try {
    const items = listAliases();
    return c.json({items, total: items.length});
  } catch (error) {
    console.error('[mail] aliases failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read aliases.'}, 500);
  }
});

/**
 * POST /api/aliases — {address, accountId?, mailboxId?, catchAll?}.
 *
 * `address` is a full email; a local part of `*` (or catchAll: true) creates the
 * domain's catch-all. A target is required: accountId (its Inbox) or a mailboxId.
 */
mailRoutes.post('/api/aliases', guard('mailboxes.write'), async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  const result = createAlias({
    address: body.address,
    accountId: body.accountId,
    mailboxId: body.mailboxId,
    catchAll: body.catchAll,
  });
  if (!result.ok) {
    return c.json({error: result.error, message: result.message}, result.status);
  }
  return c.json({item: result.alias}, 201);
});

/** DELETE /api/aliases/:id — removes one routing rule (messages stay). */
mailRoutes.delete('/api/aliases/:id', guard('mailboxes.write'), c => {
  const id = c.req.param('id');
  if (!deleteAliasRow(id)) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, deleted: id});
});

// ---------------------------------------------------------------------------
// Back-compat aliases from the first mail API
// ---------------------------------------------------------------------------

/** GET /api/mail/:id — kept for clients of the original API (folder-scoped). */
mailRoutes.get('/api/mail/:id', async c => {
  try {
    const context = mailAccess(c);
    const access = messageAccess(c, context, c.req.param('id'), 'read');
    if (!access.ok) return access.response;
    const item = getMessage(context.account.id, c.req.param('id'));
    if (!item) return c.json({error: 'not_found'}, 404);
    const bodyHtml = item.bodyHtml ?? (await bodyHtmlForMessage(context.account.id, item.id));
    return c.json({...item, bodyHtml});
  } catch (error) {
    console.error('[mail] message failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read the message.'}, 500);
  }
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

mailRoutes.get('/api/send/status', c => c.json(sendStatus()));

interface SendConfigBody {
  provider?: unknown;
  resend_api_key?: unknown;
  clear_resend_api_key?: unknown;
  smtp_url?: unknown;
  clear_smtp_url?: unknown;
  from_address?: unknown;
  domain?: unknown;
}

/** GET /api/send/config — effective settings; the Resend key only ever appears masked. */
mailRoutes.get('/api/send/config', c => c.json(publicSendConfig()));

/**
 * PUT /api/send/config — save provider settings.
 *
 * Omit `resend_api_key` / `smtp_url` to keep them, send `clear_*: true` to
 * delete them. Echoing the masked value back (which the GET returns) is
 * treated as "keep": the raw secret never travels to the browser.
 */
mailRoutes.put('/api/send/config', async c => {
  let body: unknown = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  const input: SendConfigBody = body;

  const patch: {
    provider?: SendProvider;
    resend_api_key?: string | null;
    smtp_url?: string | null;
    from_address?: string | null;
    domain?: string | null;
    verified_at?: number | null;
  } = {};
  let touchKey = false;

  if (input.provider !== undefined) {
    const provider = normalizeProvider(input.provider);
    if (!provider) {
      return c.json(
        {error: 'invalid_provider', message: 'provider must be one of: local, resend, smtp.'},
        400,
      );
    }
    patch.provider = provider;
  }

  if (input.clear_resend_api_key === true) {
    patch.resend_api_key = null;
    patch.verified_at = null;
    touchKey = true;
  } else if (typeof input.resend_api_key === 'string' && input.resend_api_key.trim().length > 0) {
    const value = input.resend_api_key.trim();
    // The browser only has the masked form; sending it back means "unchanged".
    const masked = /^\*{4}/.test(value) || value.includes('•');
    if (!masked) {
      if (value.length < 8) {
        return c.json(
          {error: 'invalid_api_key', message: 'That Resend API key looks too short.'},
          400,
        );
      }
      patch.resend_api_key = value;
      touchKey = true;
    }
  }

  if (input.clear_smtp_url === true) {
    patch.smtp_url = null;
  } else if (typeof input.smtp_url === 'string') {
    const value = input.smtp_url.trim();
    const masked = value.includes('****@') || value.includes('•');
    if (!masked) {
      if (value.length > 0 && !/^smtps?:\/\//i.test(value)) {
        return c.json(
          {error: 'invalid_smtp_url', message: 'smtp_url must start with smtp:// or smtps://.'},
          400,
        );
      }
      patch.smtp_url = value.length > 0 ? value : null;
    }
  }

  if (input.from_address !== undefined) {
    if (typeof input.from_address !== 'string') {
      return c.json({error: 'invalid_from_address', message: 'from_address must be a string.'}, 400);
    }
    const value = input.from_address.trim();
    if (value.length > 0 && !/^[^\s@]+@[^\s@]+$/.test(value)) {
      return c.json(
        {error: 'invalid_from_address', message: 'from_address must be an email address.'},
        400,
      );
    }
    patch.from_address = value.length > 0 ? value : null;
  }

  if (input.domain !== undefined) {
    if (typeof input.domain !== 'string') {
      return c.json({error: 'invalid_domain', message: 'domain must be a string.'}, 400);
    }
    const value = input.domain.trim().toLowerCase().replace(/\.$/, '');
    if (value.length > 0 && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(value)) {
      return c.json({error: 'invalid_domain', message: 'domain must look like example.com.'}, 400);
    }
    patch.domain = value.length > 0 ? value : null;
  }

  if (touchKey) patch.verified_at = null;

  const saved = saveSendConfig(patch);
  return c.json({
    ...publicSendConfig(),
    saved_at: saved.updated_at,
  });
});

/** POST /api/send/verify — Resend domain status; 400 when no API key is stored. */
mailRoutes.post('/api/send/verify', async c => {
  try {
    return c.json(await verifySending());
  } catch (error) {
    const {status, body} = toApiError(error);
    return c.json(body, status as 400);
  }
});

/** POST /api/send/test — send a test message with the current provider. */
mailRoutes.post('/api/send/test', async c => {
  // Sending anything needs write access on the acting mailbox, even a test.
  const access = mailAccess(c);
  if (!permissionAllows(access.permission, 'read_write')) return readOnlyResponse(c, access);
  let body: {to?: unknown} = {};
  try {
    const raw: unknown = await c.req.json();
    if (isRecord(raw)) body = raw as {to?: unknown};
  } catch {
    // An empty body is fine: the test goes to the account address.
  }
  try {
    const result = await sendTestEmail(typeof body.to === 'string' ? body.to : undefined);
    return c.json(result);
  } catch (error) {
    const {status, body: errorBody} = toApiError(error);
    return c.json(errorBody, status as 400);
  }
});

/** POST /api/send/dns — create the Resend DNS records (Cloudflare) or list them. */
mailRoutes.post('/api/send/dns', async c => {
  try {
    return c.json(await syncDns());
  } catch (error) {
    const {status, body} = toApiError(error);
    return c.json(body, status as 400);
  }
});

mailRoutes.post('/api/mail/send', async c => {
  const access = mailAccess(c);
  if (!permissionAllows(access.permission, 'read_write')) return readOnlyResponse(c, access);
  let body: {to?: unknown; subject?: unknown; text?: unknown; html?: unknown} = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json'}, 400);
  }
  if (typeof body.to !== 'string' || typeof body.subject !== 'string' || typeof body.text !== 'string') {
    return c.json({error: 'to, subject and text are required'}, 400);
  }
  try {
    const result = await sendMail(
      {
        to: body.to,
        subject: body.subject,
        text: body.text,
        html: typeof body.html === 'string' ? body.html : undefined,
      },
      // The Sent copy and the From address belong to the acting mailbox, so a
      // shared-mailbox grantee sends as that address, not as the seeded account.
      {accountId: access.account.id, fromAddress: access.account.email},
    );
    return c.json(result);
  } catch (error) {
    return c.json({error: 'send_failed', detail: String(error)}, 502);
  }
});
