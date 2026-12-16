import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {Hono, type MiddlewareHandler} from 'hono';
import {deleteCookie, getCookie, setCookie} from 'hono/cookie';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from '../env.js';
import {readEnv} from '../env.js';
import {
  can,
  isRole,
  ownerProtectionError,
  type Action,
  type AppVariables,
  type OwnerActionKind,
} from '../roles.js';
import {authDisabled, readSession} from '../auth/session.js';
import {isTwoFactorEnabled} from '../auth/two-factor.js';
import {
  addMessageTag,
  BATCH_ACTIONS,
  BATCH_MAX_IDS,
  batchMessageStates,
  countByFolder,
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
  isBatchAction,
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
  type MailDetail,
  type MailboxPermission,
  type RealFolderKey,
} from './api.js';
import {bumpMessageModseq, nextModseq} from './imap/condstore.js';
import {recordExpunge} from './imap/qresync.js';
import {db, defaultAccount} from './db.js';
import {
  getMailPrefs,
  isMailLayout,
  MAIL_LAYOUTS,
  saveMailPrefs,
} from './prefs.js';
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
export type RequestContext = Parameters<MiddlewareHandler<{Bindings: AppEnv; Variables: AppVariables}>>[0];

/** Remembers the account chosen with POST /api/mail/account. */
const ACCOUNT_COOKIE = 'morrow_account';
const ACCOUNT_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/** The acting account the routes hand to the store. */
type MailAccount = MailAccountRef;

/** Effective access to one mailbox: owner/admin and own accounts are `manage`. */
export type MailPermission = MailboxPermission;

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

export interface MailAccountContext {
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
export function folderPermissionOn(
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

/**
 * True when the session can write at least one folder of the acting account.
 *
 * `POST /api/mail/batch` answers read-only sessions with the shared
 * `read_only` 403 before resolving ids, instead of reporting every id as
 * ignored. A folder-scoped `read_write` grantee passes here; their per-message
 * checks below still scope the batch to the granted folder(s). A session
 * holding `read` on one folder and `read_write` on another also passes here and
 * gets the per-message `folder_read_only` 403 when a selected message lives in
 * the read-only folder.
 */
function hasAnyWriteAccess(context: MailAccountContext): boolean {
  if (hasFullControl(context, context.account.id)) return true;
  const grants = context.grants.get(context.account.id);
  if (!grants) return false;
  if (grants.account !== null && permissionAllows(grants.account, 'read_write')) return true;
  for (const permission of grants.folders.values()) {
    if (permissionAllows(permission, 'read_write')) return true;
  }
  return false;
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
export function mailAccess(c: RequestContext): MailAccountContext {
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
 * Acting-account context for other routers (attachments, send, drafts, app
 * passwords).
 *
 * Enforces the sharing permission of the resolved account: a read-only grantee
 * cannot mutate through another router. Thrown as an HTTPException so Hono's
 * error handler renders the same JSON a route would return. The returned
 * context also carries the folder grants, so callers can scope per message or
 * folder (`messageAccess` / `folderAccess`) beyond the account-level check.
 */
export function actingMailContext(c: RequestContext): MailAccountContext {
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
  return context;
}

/**
 * Acting account for other routers (attachments, send, drafts, app passwords).
 * Same sharing-permission check as `actingMailContext`, returning just the
 * account.
 */
export function actingAccount(c: Parameters<typeof accountForMail>[0]): MailAccount {
  return actingMailContext(c).account;
}

/**
 * Permission check for one API folder. A specific folder is visible when it is
 * granted on its own or through an account-wide grant; otherwise 403. Returns the
 * resolved `mailboxes.id` so callers can scope queries by mailbox.
 */
export type FolderAccess =
  | {ok: true; mailboxId: string | null; permission: MailPermission}
  | {ok: false; response: Response};

export function folderAccess(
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
export type MessageAccess =
  | {ok: true; mailboxId: string; permission: MailPermission}
  | {ok: false; response: Response};

export function messageAccess(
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

/**
 * Runs a synchronous store mutation in one SQLite transaction.
 *
 * Used by `POST /api/mail/batch`: `BEGIN IMMEDIATE` takes the write lock up
 * front, and because the callback is synchronous no other request can interleave
 * on this connection, so a batch is all-or-nothing (an exception rolls back
 * every flag/move applied so far).
 */
function runInTransaction<T>(work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Nothing left to roll back (e.g. the transaction already aborted).
    }
    throw error;
  }
}

/**
 * Moves one message to another folder and keeps IMAP CONDSTORE/QRESYNC in step.
 *
 * `moveToFolder` only rewrites `mailbox_id`/`uid`; an IMAP client tracking the
 * source mailbox would otherwise never learn that the message vanished and the
 * destination would not see a fresh mod-sequence for it. This mirrors IMAP
 * MOVE/COPY (see `imap.ts` `copyRows`/`handleMove`):
 *   - source mailbox: record the old UID as expunged with a fresh mod-seq, so
 *     `VANISHED (EARLIER)`/`CHANGEDSINCE` replay sees it and HIGHESTMODSEQ grows;
 *   - destination mailbox: give the moved message a fresh mod-seq.
 * Best-effort: a process without the IMAP side tables still moves the message.
 * Already-in-target is a no-op (no UID/mod-seq churn), matching the batch
 * idempotency contract.
 */
function moveMessageWithModseq(
  accountId: string,
  messageId: string,
  target: RealFolderKey,
): MailDetail | null {
  const before = batchMessageStates(accountId, [messageId])[0];
  if (!before) return null;
  if (before.folder === target) return getMessage(accountId, messageId);
  const moved =
    target === 'trash'
      ? deleteToTrash(accountId, messageId)
      : moveToFolder(accountId, messageId, target);
  if (!moved) return null;
  try {
    const destinationId = messageMailboxId(accountId, messageId);
    // Reserve the source expunge first, then assign the destination's fresh
    // mod-sequence (both write the shared side tables).
    recordExpunge(before.mailboxId, before.uid, nextModseq(before.mailboxId));
    if (destinationId) bumpMessageModseq(messageId, destinationId);
  } catch {
    // IMAP side tables absent (mail-only process): nothing to keep in sync.
  }
  return moved;
}

/** API shape of an account (the switcher's data). */
function toApiAccount(
  account: MailAccountSummary,
  permission: MailPermission,
): MailAccountSummary & {permission: MailPermission; twoFactorEnabled: boolean} {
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
    // Read-only signal for Admin → Accounts (badge + Reset 2FA eligibility); the
    // two-factor endpoints enforce their own guards and never trust this flag.
    twoFactorEnabled: isTwoFactorEnabled(account.id),
  };
}

/** Mail routes. Mounted only by the Node entry: they need node:sqlite. */
export const mailRoutes = new Hono<{Bindings: AppEnv; Variables: AppVariables}>();

// Sending config touches provider keys, so it needs admin; reading and sending
// need a mailbox role. Registered before the handlers on purpose.
mailRoutes.use('/api/mail/*', guard('mailboxes.read'));
mailRoutes.use('/api/send/status', guard('mailboxes.read'));
// Sending a test message belongs to the Admin → Sending surface: it exercises
// the install's outbound provider configuration, so it needs admin.access (not
// merely a mailbox read/write grant). The handler below still resolves the
// acting account and requires write access to it.
mailRoutes.use('/api/send/test', guard('admin.access'));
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
// Per-account mail view preferences (Settings → Mail)
//
// GET/PUT /api/settings/mail — the acting account's mail layout:
//   gmail  single full-width Gmail-like list; a conversation opens as a
//          full-width reader view with Back (default)
//   split  classic desktop list + reading pane (phones/tablets still use the
//          full-window master/detail reader)
// Stored per mailbox in `account_mail_prefs` (see mail/prefs.ts), so switching
// the acting account switches the layout, like themes/appearance. The response
// shape is fixed for the Settings → Mail view:
//   {layout: 'gmail' | 'split', defaults: {layout: 'gmail'}, updatedAt: number | null}
// ---------------------------------------------------------------------------

/** GET /api/settings/mail — acting account layout + defaults (session; read). */
mailRoutes.get('/api/settings/mail', guard('mailboxes.read'), c => {
  try {
    const context = mailAccess(c);
    return c.json(getMailPrefs(context.account.id));
  } catch (error) {
    console.error('[mail] settings read failed', error);
    return c.json(
      {error: 'mail_store_error', message: 'Could not read the mail layout preference.'},
      500,
    );
  }
});

/**
 * PUT /api/settings/mail — {layout: 'gmail' | 'split'}.
 *
 * Allowed for the account's own session, owner/admin, or a session holding
 * effective read_write/manage on the acting account (same rule as appearance:
 * folder-scoped write grants count, read-only grants answer the shared 403
 * `read_only`). Invalid JSON/body/layout answer 400; a no-op save still bumps
 * `updatedAt`.
 */
mailRoutes.put('/api/settings/mail', guard('mailboxes.read'), async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  if (!isMailLayout(body.layout)) {
    return c.json(
      {
        error: 'invalid_layout',
        message: `layout must be one of: ${MAIL_LAYOUTS.join(', ')}.`,
      },
      400,
    );
  }
  try {
    const context = mailAccess(c);
    if (!hasAnyWriteAccess(context)) return readOnlyResponse(c, context);
    return c.json(saveMailPrefs(context.account.id, body.layout));
  } catch (error) {
    console.error('[mail] settings save failed', error);
    return c.json(
      {error: 'mail_store_error', message: 'Could not save the mail layout preference.'},
      500,
    );
  }
});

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
 *                    &limit=100&offset=0
 *
 * Without `folder` it behaves like the old endpoint and returns the inbox.
 * A folder the session was not granted answers 403 (reason `folder_not_granted`)
 * instead of pretending to be empty. `tag` narrows the list to one plus-addressing
 * category (normalised like the address tag, so `?tag=News` == `?tag=news`).
 *
 * Pagination (additive): `limit` 1..200 (default 100 when omitted, so older
 * clients keep the original behaviour), `offset` >= 0 (default 0). The response
 * adds `{total, limit, offset, hasMore}` next to `{folder, items}`; `total` is
 * counted with the same folder/tag/permission scope as the page, and ordering
 * is `received_at DESC, id DESC` so pages never duplicate or skip a row. A
 * folder-only grantee's total only counts the folders they may read.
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
  const rawLimit = c.req.query('limit');
  let limit = 100;
  if (rawLimit !== undefined && rawLimit.length > 0) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      return c.json(
        {error: 'invalid_limit', message: 'limit must be an integer between 1 and 200.'},
        400,
      );
    }
    limit = parsed;
  }
  const rawOffset = c.req.query('offset');
  let offset = 0;
  if (rawOffset !== undefined && rawOffset.length > 0) {
    const parsed = Number(rawOffset);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return c.json(
        {error: 'invalid_offset', message: 'offset must be an integer greater than or equal to 0.'},
        400,
      );
    }
    offset = parsed;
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
    const items = listByFolder(context.account.id, folder, limit, allowed, tag, offset);
    const total = countByFolder(context.account.id, folder, allowed, tag);
    return c.json({
      folder,
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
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
  // A seen/flagged change is a FLAGS change for IMAP clients; record whether
  // the effective flag set actually changes so CONDSTORE only bumps when it
  // really did (same rule as IMAP STORE and the category routes).
  const before = getMessage(context.account.id, c.req.param('id'));
  const item = setFlags(context.account.id, c.req.param('id'), {
    ...(typeof seen === 'boolean' ? {seen} : {}),
    ...(typeof flagged === 'boolean' ? {flagged} : {}),
  });
  if (!item) return c.json({error: 'not_found'}, 404);
  const changed =
    before !== null &&
    ((typeof seen === 'boolean' && before.unread !== !seen) ||
      (typeof flagged === 'boolean' && before.flagged !== flagged));
  if (changed) bumpMailModseq(item.id, access.mailboxId);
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
  const item = moveMessageWithModseq(context.account.id, c.req.param('id'), folder);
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
  const item = moveMessageWithModseq(context.account.id, c.req.param('id'), 'trash');
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

/**
 * POST /api/mail/batch — apply one action to up to 200 messages at once.
 *
 * Body: `{action, ids, folder?}` where
 *   action  read | unread | star | unstar | move | delete | archive | spam | trash
 *   ids     1..200 message ids (duplicates collapse; unknown and cross-account
 *           ids are ignored, never applied)
 *   folder  destination for `move` (inbox, sent, drafts, archive, spam, trash)
 *
 * Permissions follow the single-message routes exactly:
 *   - flag actions need `read_write` on the folder each message lives in;
 *   - `move`/`archive`/`spam` need `read_write` on the source folder AND on the
 *     destination folder (a folder-only grantee cannot move into an ungranted
 *     folder);
 *   - `delete`/`trash` need `read_write` on the source folder only: Trash does
 *     not have to be granted (mirrors DELETE /api/mail/message/:id).
 * A message in a folder the session cannot see (e.g. a folder-scoped grantee's
 * other folders) is treated as not found and counted in `ignored`, so the batch
 * never reveals or touches mail outside the grant. A visible message in a
 * read-only folder fails the whole request with 403 `folder_read_only` before
 * any write happens, so a batch is never partially applied.
 *
 * `affected` = selected messages the action applied to (including ones already
 * in the desired state); `changed` = ones that actually changed (flag flipped or
 * folder moved). CONDSTORE: a flag change bumps the message's mod-sequence once,
 * only when the effective flag really changed; an idempotent repeat does not
 * bump. Moves/deletes mirror the single-message routes (fresh UID in the target
 * folder); the batch wraps its writes in one SQLite transaction.
 *
 * Response: `{ok, action, affected, changed, ignored, ignoredIds, folder?, account}`.
 */
mailRoutes.post('/api/mail/batch', async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'Expected a JSON body.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_body', message: 'Expected a JSON object.'}, 400);
  }
  const action = body.action;
  if (!isBatchAction(action)) {
    return c.json(
      {error: 'invalid_action', message: `action must be one of: ${BATCH_ACTIONS.join(', ')}.`},
      400,
    );
  }
  const rawIds = body.ids;
  if (!Array.isArray(rawIds)) {
    return c.json(
      {error: 'invalid_ids', message: `ids must be an array of 1-${BATCH_MAX_IDS} message ids.`},
      400,
    );
  }
  if (rawIds.length === 0 || rawIds.length > BATCH_MAX_IDS) {
    return c.json(
      {error: 'invalid_ids', message: `ids must contain 1-${BATCH_MAX_IDS} message ids.`},
      400,
    );
  }
  const ids: string[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawIds) {
    if (typeof raw !== 'string') {
      return c.json({error: 'invalid_ids', message: 'Every id must be a non-empty string.'}, 400);
    }
    const id = raw.trim();
    if (id.length === 0) {
      return c.json({error: 'invalid_ids', message: 'Every id must be a non-empty string.'}, 400);
    }
    if (!seenIds.has(id)) {
      seenIds.add(id);
      ids.push(id);
    }
  }

  // Destination folder for the moving actions; delete/trash always target Trash.
  let target: RealFolderKey | null = null;
  if (action === 'move') {
    const requested = normalizeFolder(body.folder);
    if (!requested || requested === 'starred') {
      return c.json(
        {
          error: 'invalid_folder',
          message: 'folder must be one of: inbox, sent, drafts, archive, spam, trash.',
        },
        400,
      );
    }
    target = requested;
  } else if (action === 'archive') {
    target = 'archive';
  } else if (action === 'spam') {
    target = 'spam';
  } else if (action === 'delete' || action === 'trash') {
    target = 'trash';
  }

  try {
    const context = mailAccess(c);
    // A read-only session gets the same 403 as single-message writes, before
    // any id is resolved. Folder-scoped grants are refined per message below.
    if (!hasAnyWriteAccess(context)) return readOnlyResponse(c, context);

    // Moving into a folder is a write on the destination; moving to Trash is
    // the one exception (delete only needs the source folder, like the single
    // DELETE route), so move/archive/spam validate the destination up front.
    const needsDestinationWrite = target !== null && action !== 'delete' && action !== 'trash';
    if (target !== null && needsDestinationWrite) {
      const destination = folderAccess(c, context, target, 'read_write');
      if (!destination.ok) return destination.response;
    }

    // Resolve every id and authorise it before writing anything: a forbidden
    // message rejects the batch as a whole instead of leaving a partial update.
    const states = batchMessageStates(context.account.id, ids);
    const stateById = new Map(states.map(state => [state.id, state]));
    const allowed: typeof states = [];
    const ignoredIds: string[] = [];
    for (const id of ids) {
      const state = stateById.get(id);
      if (!state) {
        ignoredIds.push(id);
        continue;
      }
      const permission = folderPermissionOn(context, state.mailboxId);
      if (permission === null) {
        // The message sits in a folder this grant does not cover: answer as
        // not found, exactly like GET /api/mail/message/:id does.
        ignoredIds.push(id);
        continue;
      }
      if (!permissionAllows(permission, 'read_write')) {
        return c.json(
          {
            error: 'forbidden',
            reason: 'folder_read_only',
            messageId: state.id,
            permission,
            required: 'read_write',
            account: context.account.email,
            message: `You have ${permission} access to this message's folder of ${context.account.email}; this action needs read_write.`,
          },
          403,
        );
      }
      allowed.push(state);
    }

    let changed = 0;
    if (action === 'read' || action === 'unread' || action === 'star' || action === 'unstar') {
      const flagUpdate: {seen?: boolean; flagged?: boolean} =
        action === 'read' || action === 'unread'
          ? {seen: action === 'read'}
          : {flagged: action === 'star'};
      runInTransaction(() => {
        for (const state of allowed) {
          const differs =
            typeof flagUpdate.seen === 'boolean'
              ? state.unread === flagUpdate.seen
              : state.flagged !== flagUpdate.flagged;
          if (!differs) continue;
          if (!setFlags(context.account.id, state.id, flagUpdate)) continue;
          changed += 1;
          bumpMailModseq(state.id, state.mailboxId);
        }
      });
    } else if (target !== null) {
      const moveTarget: RealFolderKey = target;
      runInTransaction(() => {
        for (const state of allowed) {
          // Already in the destination: leave it alone (idempotent, no UID churn).
          if (state.folder === moveTarget) continue;
          const moved = moveMessageWithModseq(context.account.id, state.id, moveTarget);
          if (moved) changed += 1;
        }
      });
    }

    return c.json({
      ok: true,
      action,
      affected: allowed.length,
      changed,
      ignored: ignoredIds.length,
      ignoredIds,
      ...(target !== null ? {folder: target} : {}),
      account: context.account.email,
    });
  } catch (error) {
    console.error('[mail] batch failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not apply the batch action.'}, 500);
  }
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

/**
 * GET /api/admin/mailboxes — real stores rows with message/unread counts.
 *
 * Admin-only: listing every mailbox of the installation is admin surface
 * (`docs/roles.md`: owner/admin yes, member own only, viewer no). Members get
 * their own/shared accounts from `GET /api/accounts` instead.
 */
mailRoutes.get('/api/admin/mailboxes', guard('admin.access'), c => {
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

/**
 * Owner-account protection for the mailbox disable/delete routes.
 *
 * A non-owner admin may not disable or delete the owner account
 * (`owner_protected`), and even the owner may not remove the last enabled
 * owner (`last_owner`). Unknown ids answer the usual 404 first.
 */
function ownerManageable(
  c: RequestContext,
  accountId: string,
  kind: OwnerActionKind,
): {ok: true; account: MailAccount} | {ok: false; response: Response} {
  const target = findMailAccount(accountId);
  if (!target) return {ok: false, response: c.json({error: 'not_found'}, 404)};
  const rejection = ownerProtectionError(
    readSession(c)?.role ?? null,
    {role: target.role, disabled: target.disabled ? 1 : 0},
    kind,
  );
  if (rejection) {
    return {
      ok: false,
      response: c.json(
        {error: rejection.error, message: rejection.message, account: target.email},
        rejection.status,
      ),
    };
  }
  return {ok: true, account: target};
}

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
  // Disabling is an account-lifecycle action; re-enabling an owner is only
  // allowed for an owner too, so non-owners get `manage` protection here.
  const allowed = ownerManageable(c, c.req.param('id'), body.disabled ? 'disable' : 'manage');
  if (!allowed.ok) return allowed.response;
  const item = setAdminMailboxDisabled(c.req.param('id'), body.disabled);
  if (!item) return c.json({error: 'not_found'}, 404);
  return c.json({ok: true, item});
});

/**
 * DELETE /api/admin/mailboxes/:id — soft delete (disabled=1, messages kept).
 * Same owner protection as disabling: the last enabled owner is never removed.
 */
mailRoutes.delete('/api/admin/mailboxes/:id', guard('mailboxes.write'), c => {
  const allowed = ownerManageable(c, c.req.param('id'), 'disable');
  if (!allowed.ok) return allowed.response;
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
    // Never echo the provider/SMTP error: it can carry internal hostnames,
    // credentials or upstream response bodies. Log it server-side and return a
    // generic, actionable message with the stable `send_failed` code.
    console.error('[mail] send failed', error);
    return c.json(
      {
        error: 'send_failed',
        detail: 'The message could not be sent. Check the sending configuration and try again.',
      },
      502,
    );
  }
});
