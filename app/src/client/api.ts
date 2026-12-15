// ---------------------------------------------------------------------------
// Mail: folders, list, detail, flags, move, delete, search
// ---------------------------------------------------------------------------

export type MailFolderKey = 'inbox' | 'sent' | 'drafts' | 'archive' | 'spam' | 'trash';

export interface ApiMail {
  id: string;
  threadId: string;
  sender: string;
  email: string;
  subject: string;
  preview: string;
  time: string;
  receivedAt: number;
  unread: boolean;
  flagged: boolean;
  folder: MailFolderKey;
  /**
   * Plus-addressing categories of the message (`you+news@host` -> `news`).
   * Always an array: the client normalizes older/partial responses to `[]`.
   */
  tags: string[];
}

/** One category bucket of GET /api/mail/tags. */
export interface ApiMailTag {
  tag: string;
  /** Messages carrying the tag in the scoped view. */
  count: number;
  unread: number;
}

/** Categories for the acting account, plus the number of tagged messages. */
export interface ApiMailTags {
  items: ApiMailTag[];
  /** Messages carrying at least one tag (0 for an empty scope). */
  total: number;
}

/** Drops malformed tag entries so every code path can trust `tags: string[]`. */
function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const tag = entry.trim().toLowerCase();
    if (tag.length > 0) seen.add(tag);
  }
  return [...seen];
}

/**
 * Normalises a category typed in the reader exactly like the server does (see
 * `normalizeTag` in server/mail/routing.ts): trimmed, lowercased, restricted to
 * `[a-z0-9._-]` and capped at 32 chars. Returns null when nothing usable is left,
 * so the UI can show the same error the API would.
 */
export function normalizeMailTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 32);
  return tag.length > 0 ? tag : null;
}

/** One list/detail row with a guaranteed `tags` array. */
function withTags<T extends {tags?: unknown}>(item: T): T & {tags: string[]} {
  return {...item, tags: normalizeTags(item.tags)};
}

export interface ApiMailDetail extends ApiMail {
  to: string[];
  body: string;
}

export interface ApiFolderCount {
  key: MailFolderKey;
  role: string;
  name: string;
  count: number;
  unread: number;
}

export interface ApiFolders {
  items: ApiFolderCount[];
  starred: number;
  /**
   * True when the session only sees folders it was granted individually (as
   * opposed to the whole shared account), so the UI can explain the narrow view.
   */
  restricted?: boolean;
  /** Effective permission per visible folder (write actions hidden for `read`). */
  permissions?: Partial<Record<MailFolderKey, MailboxPermission>>;
}

/** Per-folder totals and unread counts (sidebar badges). */
export async function fetchFolders(): Promise<ApiFolders | null> {
  try {
    const response = await fetch('/api/mail/folders');
    if (!response.ok) return null;
    return (await response.json()) as ApiFolders;
  } catch {
    return null;
  }
}

/** Effective permission on one folder from a folders response (conservative default). */
export function folderPermissionFrom(folders: ApiFolders | null, key: string | null | undefined): MailboxPermission {
  if (!key) return 'read';
  return folders?.permissions?.[key as MailFolderKey] ?? 'read';
}

/** True when the folder list contains the folder (unknown list = assume visible). */
export function folderIsVisible(folders: ApiFolders | null, key: string): boolean {
  if (!folders || folders.restricted !== true) return true;
  if (key === 'starred') return folders.starred > 0 || folders.items.length > 0;
  return folders.items.some(item => item.key === key);
}

/** List URL for a folder, optionally narrowed to one plus-addressing category. */
export function mailListUrl(folder: string, tag?: string | null): string {
  const params = new URLSearchParams({folder});
  const trimmed = tag?.trim() ?? '';
  if (trimmed.length > 0) params.set('tag', trimmed);
  return `/api/mail/list?${params.toString()}`;
}

/** Reads `items` defensively and guarantees `tags` on every row. */
function normalizeMailItems(value: unknown): ApiMail[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is ApiMail => typeof item === 'object' && item !== null)
    .map(item => withTags(item));
}

/** Messages of one folder (or the cross-folder "starred" view), optionally by tag. */
export async function fetchMessages(folder: string, tag?: string | null): Promise<ApiMail[] | null> {
  try {
    const response = await fetch(mailListUrl(folder, tag));
    if (!response.ok) return null;
    const data = (await response.json()) as {items?: unknown};
    return data.items === undefined ? null : normalizeMailItems(data.items);
  } catch {
    return null;
  }
}

/** Folder list result that keeps the HTTP status so the UI can explain 403s. */
export type ApiFolderMessagesResult =
  | {ok: true; folder: string; items: ApiMail[]}
  | {ok: false; status: number; error: string; message: string};

/** Messages of one folder, keeping the failure status (folder grants answer 403). */
export async function fetchFolderMessages(
  folder: string,
  tag?: string | null,
): Promise<ApiFolderMessagesResult> {
  try {
    const response = await fetch(mailListUrl(folder, tag));
    const data = (await response.json().catch(() => null)) as
      | {folder?: string; items?: unknown; error?: string; message?: string}
      | null;
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: data?.error ?? `http_${response.status}`,
        message: data?.message ?? `Could not load this folder (HTTP ${response.status}).`,
      };
    }
    return {ok: true, folder: data?.folder ?? folder, items: normalizeMailItems(data?.items)};
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      message: 'Could not reach the mail store. Check that the server is running.',
    };
  }
}

/** Kept for the original inbox-only call sites. */
export async function fetchInbox(): Promise<ApiMail[] | null> {
  return fetchMessages('inbox');
}

/** One message with its body. */
export async function fetchMessage(id: string): Promise<ApiMailDetail | null> {
  try {
    const response = await fetch(`/api/mail/message/${encodeURIComponent(id)}`);
    if (!response.ok) return null;
    return withTags((await response.json()) as ApiMailDetail);
  } catch {
    return null;
  }
}

/** Server-side LIKE search over sender, subject and body. */
export async function searchMail(query: string): Promise<ApiMail[] | null> {
  try {
    const response = await fetch(`/api/mail/search?q=${encodeURIComponent(query)}`);
    if (!response.ok) return null;
    const data = (await response.json()) as {items?: unknown};
    return data.items === undefined ? null : normalizeMailItems(data.items);
  } catch {
    return null;
  }
}

/**
 * Plus-addressing categories of the acting account (`GET /api/mail/tags`).
 *
 * Returns null when the endpoint is unavailable (older server, network error),
 * so callers can keep the last good list instead of flashing an empty section.
 * Malformed rows are dropped rather than crashing the sidebar.
 */
export async function fetchMailTags(): Promise<ApiMailTags | null> {
  try {
    const response = await fetch('/api/mail/tags');
    if (!response.ok) return null;
    const data = (await response.json()) as {items?: unknown; total?: unknown};
    const items: ApiMailTag[] = [];
    if (Array.isArray(data.items)) {
      for (const entry of data.items) {
        if (typeof entry !== 'object' || entry === null) continue;
        const row = entry as {tag?: unknown; count?: unknown; unread?: unknown};
        const tag = typeof row.tag === 'string' ? row.tag.trim().toLowerCase() : '';
        if (tag.length === 0) continue;
        const count = Number(row.count);
        const unread = Number(row.unread);
        items.push({
          tag,
          count: Number.isFinite(count) && count > 0 ? count : 0,
          unread: Number.isFinite(unread) && unread > 0 ? unread : 0,
        });
      }
    }
    const total = Number(data.total);
    const summed = items.reduce((sum, item) => sum + item.count, 0);
    return {
      items,
      total: Number.isFinite(total) && total >= 0 ? total : summed,
    };
  } catch {
    return null;
  }
}

export async function setMessageFlags(
  id: string,
  flags: {seen?: boolean; flagged?: boolean},
): Promise<ApiResult<{ok: true; item: ApiMailDetail}>> {
  return jsonRequest<{ok: true; item: ApiMailDetail}>(`/api/mail/message/${encodeURIComponent(id)}/flags`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(flags),
  });
}

/** Fresh message payload after a manual category write (its `tags[]` changed). */
export interface ApiMessageTagUpdated {
  ok: true;
  /** Normalised category that was added/removed. */
  tag: string;
  /** True when this call created the tag on the message. */
  created: boolean;
  item: ApiMailDetail;
}

/** POST /api/mail/messages/:id/tags — adds one manual category to a message. */
export async function addMessageTag(id: string, tag: string): Promise<ApiResult<ApiMessageTagUpdated>> {
  return jsonRequest<ApiMessageTagUpdated>(
    `/api/mail/messages/${encodeURIComponent(id)}/tags`,
    {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({tag}),
    },
  );
}

/** Result of DELETE /api/mail/messages/:id/tags/:tag. */
export interface ApiMessageTagRemoved {
  ok: true;
  tag: string;
  /** True when the message carried the tag and it was dropped by this call. */
  removed: boolean;
  item: ApiMailDetail;
}

/** DELETE /api/mail/messages/:id/tags/:tag — removes one manual category. */
export async function removeMessageTag(
  id: string,
  tag: string,
): Promise<ApiResult<ApiMessageTagRemoved>> {
  return jsonRequest<ApiMessageTagRemoved>(
    `/api/mail/messages/${encodeURIComponent(id)}/tags/${encodeURIComponent(tag)}`,
    {method: 'DELETE'},
  );
}

export async function moveMessage(
  id: string,
  folder: MailFolderKey,
): Promise<ApiResult<{ok: true; item: ApiMailDetail}>> {
  return jsonRequest<{ok: true; item: ApiMailDetail}>(`/api/mail/message/${encodeURIComponent(id)}/move`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({folder}),
  });
}

export async function deleteMessage(id: string): Promise<ApiResult<{ok: true; item: ApiMailDetail}>> {
  return jsonRequest<{ok: true; item: ApiMailDetail}>(`/api/mail/message/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/** Deletes every message in the acting account's Trash (owner/admin only). */
export async function emptyTrash(): Promise<ApiResult<{ok: true; deleted: number}>> {
  return jsonRequest<{ok: true; deleted: number}>('/api/mail/trash', {method: 'DELETE'});
}

// ---------------------------------------------------------------------------
// Accounts: who the session is, and which account the mail UI browses
// ---------------------------------------------------------------------------

/** Sharing level of a mailbox grant, weakest to strongest. */
export type MailboxPermission = 'read' | 'read_write' | 'manage';

export interface ApiAccount {
  id: string;
  email: string;
  name: string;
  /** App role of the account: owner/admin/member/viewer. */
  role: string;
  roleType: 'personal' | 'shared';
  disabled: boolean;
  createdAt: number;
  counts: {messages: number; unread: number};
  /** Effective permission of this session on the account (manage = full). */
  permission: MailboxPermission;
}

export interface ApiAccounts {
  items: ApiAccount[];
  /** Account mail endpoints currently act on (the switch cookie, or the session). */
  current: string;
  /** Effective permission of this session on `current`. */
  currentPermission: MailboxPermission;
  /** Account behind the signed session cookie. */
  sessionAccount: string;
  /** Whether the switcher may select another account (owner/admin or shared). */
  canSwitch: boolean;
}

/**
 * Window event fired after a screen other than the topbar switcher changes the
 * acting account (Admin → Accounts "Switch"). The shell resets the folder/tag
 * view and refreshes accounts + counts, exactly like the topbar switcher does.
 */
export const ACCOUNT_SWITCHED_EVENT = 'dino-mail:account-switched';

/**
 * Window event fired after a mailbox/account mutation that changes the set of
 * rows the topbar switcher shows (create, disable, delete, rename). The shell
 * re-reads GET /api/accounts so the switcher and its single-account hint never
 * stay stale after an admin action.
 */
export const ACCOUNTS_CHANGED_EVENT = 'dino-mail:accounts-changed';

/** Tells the shell to refresh the topbar switcher's account list + counts. */
export function notifyAccountsChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(ACCOUNTS_CHANGED_EVENT));
}

/** GET /api/domains fields the quicklinks need (never a token). */
export interface DomainQuicklinkInfo {
  cloudflare_configured: boolean;
  /** Installation-wide account id from CLOUDFLARE_ACCOUNT_ID, or null. */
  cloudflare_account_id: string | null;
  /** Installation-wide zone id from CLOUDFLARE_ZONE_ID, or null. */
  cloudflare_zone_id: string | null;
}

/**
 * Reads only the Cloudflare ids from GET /api/domains so the Admin quicklinks can
 * deep-link the exact zone DNS page. Returns null when the call fails (e.g. the
 * role cannot read domains) — callers fall back to the generic dashboard link.
 */
export async function fetchDomainQuicklinks(): Promise<DomainQuicklinkInfo | null> {
  try {
    const response = await fetch('/api/domains');
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<DomainQuicklinkInfo>;
    return {
      cloudflare_configured: body.cloudflare_configured === true,
      cloudflare_account_id:
        typeof body.cloudflare_account_id === 'string' ? body.cloudflare_account_id : null,
      cloudflare_zone_id:
        typeof body.cloudflare_zone_id === 'string' ? body.cloudflare_zone_id : null,
    };
  } catch {
    return null;
  }
}

/** Accounts visible to this session (owner/admin: all, member: own + shared). */
export async function fetchAccounts(): Promise<ApiAccounts | null> {
  try {
    const response = await fetch('/api/accounts');
    if (!response.ok) return null;
    return (await response.json()) as ApiAccounts;
  } catch {
    return null;
  }
}

/**
 * Switches the acting account for this browser (signed HttpOnly cookie) or
 * resets to the session account with `null`.
 */
export async function selectMailAccount(
  id: string | null,
): Promise<ApiResult<{ok: true; current: string; item: ApiAccount}>> {
  return jsonRequest<{ok: true; current: string; item: ApiAccount}>('/api/mail/account', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id}),
  });
}

// ---------------------------------------------------------------------------
// Admin: shared-mailbox access grants (ACL)
// ---------------------------------------------------------------------------

export interface ApiAccountAccess {
  id: string;
  accountId: string;
  userId: string;
  /** Folder the grant covers; null = the whole account. */
  mailboxId: string | null;
  /** Canonical folder key (`inbox`, `sent`, ...) or custom role; null = account-wide. */
  folder: string | null;
  /** Display name of the folder; null = account-wide. */
  folderName: string | null;
  /** Email/name/role of the granted account. */
  email: string;
  name: string | null;
  role: string;
  permission: MailboxPermission;
  createdAt: number;
}

/** One folder of the shared account (the Admin folder selector's options). */
export interface ApiAccountFolder {
  /** Folder row id, or null for a canonical folder never used yet. */
  id: string | null;
  role: string;
  name: string;
  /** Canonical folder key when the role maps to one, else the raw role. */
  key: string;
}

export interface ApiAccountAccessList {
  items: ApiAccountAccess[];
  folders: ApiAccountFolder[];
  /** `account` = every folder manageable; `folders` = only the manager's folders. */
  scope: 'account' | 'folders';
}

/** Every grant on one mailbox plus its folders (owner/admin or the mailbox's manager). */
export async function fetchAccountAccess(accountId: string): Promise<ApiAccountAccessList | null> {
  try {
    const response = await fetch(
      `/api/admin/accounts/${encodeURIComponent(accountId)}/access`,
    );
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<ApiAccountAccessList> & {items?: ApiAccountAccess[]};
    return {items: data.items ?? [], folders: data.folders ?? [], scope: data.scope ?? 'account'};
  } catch {
    return null;
  }
}

/**
 * Grants (201) or updates (200) one user's permission on one folder of a mailbox.
 * `mailboxId` null/omitted grants on the whole account (the original behaviour);
 * otherwise the grant only covers that folder. Pass `folderKey` instead of an id
 * for a canonical folder that does not exist yet (the server creates it).
 */
export async function grantAccountAccess(
  accountId: string,
  userId: string,
  permission: MailboxPermission,
  mailboxId?: string | null,
  folderKey?: string,
): Promise<ApiResult<{ok: true; item: ApiAccountAccess; created: boolean}>> {
  return jsonRequest<{ok: true; item: ApiAccountAccess; created: boolean}>(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/access`,
    {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        userId,
        permission,
        ...(mailboxId ? {mailboxId} : {}),
        ...(folderKey ? {folder: folderKey} : {}),
      }),
    },
  );
}

/** Revokes one grant by its row id (the reliable way once folders are involved). */
export async function revokeAccessGrant(
  accountId: string,
  grantId: string,
): Promise<ApiResult<{ok: true; revoked: string; grantId: string; mailboxId: string | null}>> {
  return jsonRequest<{ok: true; revoked: string; grantId: string; mailboxId: string | null}>(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/access/grant/${encodeURIComponent(grantId)}`,
    {method: 'DELETE'},
  );
}

/**
 * Revokes one user's permission on a mailbox (all their grants when `mailboxId`
 * is omitted, the account-wide one for null, or one folder grant for an id).
 */
export async function revokeAccountAccess(
  accountId: string,
  userId: string,
  mailboxId?: string | null,
): Promise<ApiResult<{ok: true; revoked: string; accountId: string}>> {
  const query =
    mailboxId === undefined ? '' : `?mailboxId=${encodeURIComponent(mailboxId ?? '')}`;
  return jsonRequest<{ok: true; revoked: string; accountId: string}>(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/access/${encodeURIComponent(userId)}${query}`,
    {method: 'DELETE'},
  );
}

// ---------------------------------------------------------------------------
// Admin: mailboxes (addresses backed by the store)
// ---------------------------------------------------------------------------

export type MailboxRoleType = 'personal' | 'shared';

export interface ApiMailbox {
  id: string;
  address: string;
  localPart: string;
  name: string;
  roleType: MailboxRoleType;
  role: string;
  disabled: boolean;
  createdAt: number;
  counts: {messages: number; unread: number};
}

export async function fetchMailboxes(): Promise<ApiMailbox[] | null> {
  try {
    const response = await fetch('/api/admin/mailboxes');
    if (!response.ok) return null;
    const data = (await response.json()) as {items?: ApiMailbox[]};
    return data.items ?? null;
  } catch {
    return null;
  }
}

export async function createMailbox(input: {
  localPart: string;
  name?: string;
  roleType: MailboxRoleType;
  /** Optional added domain; omitted = the primary (seeded) domain. */
  domain?: string;
}): Promise<ApiResult<{item: ApiMailbox}>> {
  return jsonRequest<{item: ApiMailbox}>('/api/admin/mailboxes', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(input),
  });
}

export async function setMailboxDisabled(
  id: string,
  disabled: boolean,
): Promise<ApiResult<{ok: true; item: ApiMailbox}>> {
  return jsonRequest<{ok: true; item: ApiMailbox}>(`/api/admin/mailboxes/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({disabled}),
  });
}

export async function deleteMailbox(id: string): Promise<ApiResult<{ok: true; item: ApiMailbox}>> {
  return jsonRequest<{ok: true; item: ApiMailbox}>(`/api/admin/mailboxes/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// ---------------------------------------------------------------------------
// Admin: inbound aliases (address -> account/mailbox routing)
// ---------------------------------------------------------------------------

export interface ApiAlias {
  id: string;
  /** Full inbound address, lowercased; catch-alls are `*@domain`. */
  address: string;
  catchAll: boolean;
  accountId: string;
  accountEmail: string;
  /** Folder pinned for delivery; null means the account's Inbox. */
  mailboxId: string | null;
  mailboxName: string | null;
  createdAt: number;
}

export async function fetchAliases(): Promise<ApiAlias[] | null> {
  try {
    const response = await fetch('/api/aliases');
    if (!response.ok) return null;
    const data = (await response.json()) as {items?: ApiAlias[]};
    return data.items ?? null;
  } catch {
    return null;
  }
}

export async function createAlias(input: {
  address: string;
  accountId: string;
  mailboxId?: string;
  catchAll?: boolean;
}): Promise<ApiResult<{item: ApiAlias}>> {
  return jsonRequest<{item: ApiAlias}>('/api/aliases', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(input),
  });
}

export async function deleteAlias(id: string): Promise<ApiResult<{ok: true; deleted: string}>> {
  return jsonRequest<{ok: true; deleted: string}>(`/api/aliases/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export type SendProvider = 'resend' | 'smtp' | 'local';

export interface SendStatus {
  provider: SendProvider;
  /** True only when an external provider has credentials; `local` is never "configured". */
  configured: boolean;
  /** True when the selected provider can accept a message (local always can). */
  ready: boolean;
  from: string;
  domain: string;
  detail: string;
  provider_source: 'db' | 'env' | 'default';
  key: {masked: string; last4: string | null} | null;
  key_source: 'db' | 'env' | null;
  smtp_url: string;
  smtp_url_source: 'db' | 'env' | null;
  verified: boolean;
  verified_at: number | null;
}

export async function getSendStatus(): Promise<SendStatus | null> {
  try {
    const response = await fetch('/api/send/status');
    return response.ok ? ((await response.json()) as SendStatus) : null;
  } catch {
    return null;
  }
}

/** Settings as returned by GET /api/send/config — the key is already masked. */
export interface SendConfig {
  provider: SendProvider;
  provider_source: 'db' | 'env' | 'default';
  resend_api_key: string;
  resend_api_key_set: boolean;
  key_last4: string | null;
  key_source: 'db' | 'env' | null;
  smtp_url: string;
  smtp_url_set: boolean;
  smtp_url_source: 'db' | 'env' | null;
  from_address: string;
  from_source: 'db' | 'env' | 'account';
  domain: string;
  domain_source: 'db' | 'from' | 'default';
  verified: boolean;
  verified_at: number | null;
  updated_at: number | null;
}

export interface SendConfigPatch {
  provider?: SendProvider;
  /** Leave empty to keep the stored key; never send the masked value. */
  resend_api_key?: string;
  clear_resend_api_key?: boolean;
  smtp_url?: string;
  clear_smtp_url?: boolean;
  from_address?: string;
  domain?: string;
}

export interface SendApiFailure {
  ok: false;
  error: string;
  message: string;
}

export type ApiResult<T> = {ok: true; data: T} | SendApiFailure;

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(url, init);
    const parsed: unknown = await response.json().catch(() => null);
    if (response.ok) return {ok: true, data: parsed as T};
    const body = (parsed ?? {}) as {error?: unknown; message?: unknown};
    return {
      ok: false,
      error: typeof body.error === 'string' ? body.error : `http_${response.status}`,
      message:
        typeof body.message === 'string'
          ? body.message
          : `Request failed with HTTP ${response.status}.`,
    };
  } catch {
    return {ok: false, error: 'network_error', message: 'Could not reach the server.'};
  }
}

export function getSendConfig(): Promise<ApiResult<SendConfig>> {
  return jsonRequest<SendConfig>('/api/send/config');
}

export async function putSendConfig(patch: SendConfigPatch): Promise<ApiResult<SendConfig>> {
  return jsonRequest<SendConfig>('/api/send/config', {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(patch),
  });
}

export interface VerifyRecord {
  purpose: string;
  type: string;
  name: string;
  value: string;
  status: string;
}

export interface VerifyDomain {
  id: string;
  name: string;
  status: string;
  verified: boolean;
  records: VerifyRecord[];
}

export interface VerifySummary {
  provider: 'resend';
  domain: string;
  verified: boolean;
  domains: VerifyDomain[];
  checked_at: number;
  message: string;
}

export async function verifySend(): Promise<ApiResult<VerifySummary>> {
  return jsonRequest<VerifySummary>('/api/send/verify', {method: 'POST'});
}

export interface DnsRecord {
  purpose: string;
  type: string;
  name: string;
  value: string;
  ttl: number;
  priority?: number;
  status?: string;
}

export interface DnsConflict {
  record: DnsRecord;
  existing: Array<{id: string; content: string}>;
  message: string;
}

export interface DnsSetupResult {
  mode: 'manual' | 'cloudflare';
  cloudflare_configured: boolean;
  domain: string;
  records: DnsRecord[];
  created: DnsRecord[];
  skipped: DnsRecord[];
  conflicts: DnsConflict[];
  warning?: string;
  detail: string;
  instructions: string[];
}

export async function createSendDns(): Promise<ApiResult<DnsSetupResult>> {
  return jsonRequest<DnsSetupResult>('/api/send/dns', {method: 'POST'});
}

export interface TestSendResult {
  ok: true;
  provider: SendProvider;
  id: string;
  to: string;
  from: string;
  messageId?: string;
}

export async function sendTestEmail(to?: string): Promise<ApiResult<TestSendResult>> {
  return jsonRequest<TestSendResult>('/api/send/test', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(to && to.length > 0 ? {to} : {}),
  });
}

export async function sendMail(input: {to: string; subject: string; text: string}): Promise<boolean> {
  try {
    const response = await fetch('/api/mail/send', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(input),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export interface AppPassword {
  id: string;
  label: string;
  protocols: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

export interface CreatedAppPassword extends AppPassword {
  password: string;
}

export async function getAppPasswords(): Promise<AppPassword[]> {
  try {
    const response = await fetch('/api/app-passwords');
    if (!response.ok) return [];
    const data = (await response.json()) as {items?: AppPassword[]};
    return data.items ?? [];
  } catch {
    return [];
  }
}

export async function createAppPassword(label: string): Promise<CreatedAppPassword | null> {
  try {
    const response = await fetch('/api/app-passwords', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({label}),
    });
    return response.ok ? ((await response.json()) as CreatedAppPassword) : null;
  } catch {
    return null;
  }
}

export async function revokeAppPassword(id: string): Promise<boolean> {
  try {
    return (await fetch(`/api/app-passwords/${id}`, {method: 'DELETE'})).ok;
  } catch {
    return false;
  }
}

export interface AccountLinkResult {
  id: string;
  email: string;
  /** Debug-only token; the UI uses inviteUrl / resetUrl. */
  token?: string;
  /** ISO timestamp (24h TTL). */
  expiresAt?: string;
  inviteUrl?: string;
  resetUrl?: string;
  /** True only when the configured outbound provider accepted the email. */
  emailSent?: boolean;
  /** Provider that accepted it (`resend` / `smtp`), null when nothing was sent. */
  emailProvider?: 'resend' | 'smtp' | null;
  hasPassword?: boolean;
}

function postAccountLink(path: string): Promise<ApiResult<AccountLinkResult>> {
  return jsonRequest<AccountLinkResult>(path, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: '{}',
  });
}

/** POST /api/admin/accounts/:id/invite — create + optionally email a one-time invite link. */
export function inviteAccount(accountId: string): Promise<ApiResult<AccountLinkResult>> {
  return postAccountLink(`/api/admin/accounts/${encodeURIComponent(accountId)}/invite`);
}

/** POST /api/admin/accounts/:id/password-reset — create + optionally email a reset link. */
export function resetAccountPassword(accountId: string): Promise<ApiResult<AccountLinkResult>> {
  return postAccountLink(`/api/admin/accounts/${encodeURIComponent(accountId)}/password-reset`);
}
