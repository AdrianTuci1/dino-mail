/**
 * Settings / Accounts-admin API calls.
 *
 * Own module so `screens/Settings.tsx` and `screens/AccountsAdmin.tsx` never have
 * to grow `client/api.ts` (shared with the mail/admin screens). Same shape as the
 * older helpers: same-origin fetch, cookies included implicitly, and a discriminated
 * `ApiResult` so every call site has to look at the failure case.
 *
 * Endpoints read while writing this module (see server/auth/account-routes.ts,
 * server/auth/app-password-routes.ts, server/mail/routes.ts):
 *   GET    /api/me
 *   GET    /api/accounts
 *   POST   /api/admin/accounts/:id/password        {newPassword, oldPassword?}
 *   POST   /api/admin/accounts/:id/invite
 *   POST   /api/admin/accounts/:id/password-reset
 *   GET    /api/app-passwords
 *   POST   /api/app-passwords                      {label, protocols?}
 *   DELETE /api/app-passwords/:id
 *   GET    /api/auth/2fa/status
 *   POST   /api/auth/2fa/setup                     {password}
 *   POST   /api/auth/2fa/enable                    {code}
 *   POST   /api/auth/2fa/disable                   {password, code}
 *   POST   /api/auth/2fa/recovery-codes            {password, code}
 *   POST   /api/admin/accounts/:id/2fa/reset
 *   PATCH  /api/admin/mailboxes/:id                {disabled}
 *   GET    /api/calendar/settings
 *   GET    /api/send/status
 *   GET    /api/settings/identity
 *   PUT    /api/settings/identity
 *   GET    /api/admin/backup/status
 *   POST   /api/admin/backup/run
 *   GET    /api/admin/backup/archives/:name            (download, owner-only)
 *   GET    /api/admin/backup                           (NDJSON export, owner-only)
 *   POST   /api/auth/logout
 */

/** Sharing level of one mailbox; copied structurally from the API, never enforced here. */
export type MailboxPermission = 'read' | 'read_write' | 'manage';

/** One row of GET /api/accounts (the same item the topbar switcher uses). */
export interface AccountSummary {
  id: string;
  email: string;
  /** Display name; the server falls back to the email, so it is never null here. */
  name: string;
  /** App role: owner/admin/member/viewer. */
  role: string;
  roleType: 'personal' | 'shared';
  disabled: boolean;
  createdAt: number;
  counts: {messages: number; unread: number};
  /** Effective permission of this session on the account (manage = full). */
  permission: MailboxPermission;
  /** True when the account has a confirmed TOTP enrolment (Admin → Accounts). */
  twoFactorEnabled?: boolean;
}

export interface AccountsList {
  items: AccountSummary[];
  /** Account mail endpoints act on (the switch cookie, or the session). */
  current: string;
  currentPermission: MailboxPermission;
  /** Account behind the signed session cookie: the one the profile belongs to. */
  sessionAccount: string;
  canSwitch: boolean;
}

/** GET /api/me: who is signed in. */
export interface SessionAccount {
  id?: string;
  email: string;
  role: string;
}

/** Fields the password endpoint accepts. Self-service always sends oldPassword. */
export interface PasswordChangeInput {
  newPassword: string;
  oldPassword?: string;
}

/** One-time invite / reset link the admin has to share manually. */
export interface AccountLink {
  id?: string;
  email?: string;
  /** Only for debugging; links are meant to be opened through inviteUrl/resetUrl. */
  token?: string;
  /** ISO timestamp, 24h TTL. */
  expiresAt?: string;
  inviteUrl?: string;
  resetUrl?: string;
  /** True only when an external provider actually accepted the message. */
  emailSent?: boolean;
  /** Provider that accepted it (`resend` / `smtp`), null when nothing was sent. */
  emailProvider?: 'resend' | 'smtp' | null;
  hasPassword?: boolean;
}

/** GET /api/app-passwords item. The plaintext is never part of the list. */
export interface AppPasswordSummary {
  id: string;
  label: string;
  protocols: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

/** POST /api/app-passwords answer: `password` is shown exactly here, once. */
export interface CreatedAppPassword extends AppPasswordSummary {
  password: string;
}

export interface CreateAppPasswordInput {
  label: string;
  protocols?: string[];
}

/** GET /api/auth/2fa/status: the session account's own 2FA state. */
export interface TwoFactorStatus {
  enabled: boolean;
  /** A setup was started but not confirmed yet. */
  pending: boolean;
  recoveryCodesRemaining: number;
  confirmedAt: number | null;
}

/** POST /api/auth/2fa/setup: the secret + recovery codes are shown exactly once. */
export interface TwoFactorSetup {
  secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
}

/** POST /api/admin/accounts/:id/2fa/reset: audit-friendly result. */
export interface TwoFactorResetResult {
  ok: true;
  id?: string;
  email?: string;
  hadTwoFactor?: boolean;
  wasEnabled?: boolean;
  sessionsRevoked?: number;
}

/** Admin mailbox row: accounts and mailboxes are the same rows in this store. */
export interface AdminMailboxSummary {
  id: string;
  address: string;
  name: string;
  role: string;
  roleType: 'personal' | 'shared';
  disabled: boolean;
  createdAt: number;
  counts: {messages: number; unread: number};
}

/** GET /api/calendar/settings: the owner's booking page configuration. */
export interface CalendarSettings {
  accountId: string;
  bookingTimezone: string;
  bookingSlug: string;
  updatedAt: string;
}

/** GET /api/send/status: how outbound mail is configured (read-only here). */
export interface SendStatus {
  provider: 'resend' | 'smtp' | 'local';
  configured: boolean;
  ready: boolean;
  from: string;
  domain: string;
  detail: string;
  verified: boolean;
}

/** PUT /api/settings/identity avatar payload (base64, no data: prefix needed). */
export interface SenderAvatarInput {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  contentBase64: string;
}

/** Sparse update accepted by PUT /api/settings/identity. */
export interface SenderIdentityUpdate {
  displayName?: string;
  signatureText?: string;
  /** `null` removes the stored profile image. */
  avatar?: SenderAvatarInput | null;
}

/**
 * GET/PUT /api/settings/identity: the acting account's sender identity.
 *
 * `displayName`/`signatureText` are already the effective values (stored row
 * overrides the env defaults shown in `defaults`); `avatarUrl` is the versioned
 * public URL (`?v=updatedAt`) or null when no image is uploaded.
 */
export interface SenderIdentity {
  displayName: string;
  signatureText: string;
  avatarUrl: string | null;
  hasAvatar: boolean;
  defaults: {displayName: string; signatureText: string};
  updatedAt: number | null;
}

/**
 * Window event fired after the sender identity is saved, so the app shell can
 * refresh the topbar avatar without a reload (same-origin, same tab).
 */
export const IDENTITY_CHANGED_EVENT = 'dino-mail:identity-changed';

export function notifyIdentityChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(IDENTITY_CHANGED_EVENT));
}

// ---------------------------------------------------------------------------
// Settings → Backup (owner-only). Mirrors server/storage/backup-view-routes.ts.
// ---------------------------------------------------------------------------

/** One encrypted host archive (`morrow-backup-<UTC>.tar.gz.enc`). */
export interface BackupArchive {
  name: string;
  /** Exact file size in bytes. */
  size: number;
  /** ISO timestamp derived from the UTC stamp in the archive name. */
  createdAt: string;
  ageSeconds: number;
}

export type BackupRequestState = 'idle' | 'pending' | 'running' | 'done' | 'error';

/** In-flight / last on-demand request, read from the host trigger's status.json. */
export interface BackupRequest {
  state: BackupRequestState;
  id?: string;
  /** Archive name (never a path) for a finished request. */
  file?: string | null;
  error?: string | null;
  /** requestedAt (pending), startedAt (running) or finishedAt (done/error). */
  at?: string | null;
}

/** GET /api/admin/backup/status: host backups, archives and trigger state. */
export interface BackupStatus {
  /** Backup dir exists and is readable (always false on Workers). */
  available: boolean;
  runtime: 'node' | 'workers';
  /** Backup dir path, or null on Workers. */
  dir: string | null;
  /** Display-only escrow path of the encryption key (contents are never read). */
  keyPath: string;
  schedule: string;
  /** Host retention count (display only). */
  keep: number;
  /** The on-demand trigger control dir exists and is writable. */
  triggerAvailable: boolean;
  latest: BackupArchive | null;
  /** Newest archives (at most 20), newest first. */
  archives: BackupArchive[];
  /** Total matching archives on disk (may exceed `archives.length`). */
  count: number;
  totalBytes: number;
  request: BackupRequest;
  warnings: string[];
}

/** POST /api/admin/backup/run: 202 Accepted. */
export interface BackupRunResult {
  queued: true;
  id: string;
  message: string;
}

/** Download URL for one encrypted host archive (owner-only, same-origin). */
export function backupArchiveUrl(name: string): string {
  return `/api/admin/backup/archives/${encodeURIComponent(name)}`;
}

/** URL of the portable full-install NDJSON export (owner-only, Node and Workers). */
export const BACKUP_EXPORT_URL = '/api/admin/backup';

/** GET /api/admin/backup/status — owner-only; 403 for admin/member/viewer. */
export function getBackupStatus(): Promise<ApiResult<BackupStatus>> {
  return request<BackupStatus>('/api/admin/backup/status');
}

/**
 * POST /api/admin/backup/run — queue an on-demand host backup (202).
 *
 * The app writes the request file; the host cron starts it within a minute and
 * reports through status.json, which the Backup view polls via `getBackupStatus`.
 * 429 carries Retry-After info in the message; 503 means the trigger dir is
 * not mounted/writable (or this is Workers); 409 means one is already queued.
 */
export function runBackupNow(): Promise<ApiResult<BackupRunResult>> {
  return request<BackupRunResult>('/api/admin/backup/run', {
    method: 'POST',
    ...jsonBody({}),
  });
}

/** A failed call, with the machine code the server returned (or a fetch fallback). */
export interface ApiFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
}

export type ApiResult<T> = {ok: true; data: T} | ApiFailure;

const FRIENDLY_MESSAGE: Record<string, string> = {
  unauthenticated: 'Your session expired. Reload the page and sign in again.',
  forbidden: 'Your role does not allow this action.',
  account_not_found: 'That account no longer exists.',
  weak_password: 'New password must be between 8 and 1024 characters.',
  old_password_required: 'Enter your current password.',
  invalid_credentials: 'The current password is incorrect.',
  invalid_password: 'The current password is incorrect.',
  invalid_code: 'That code is not valid. Check your authenticator app and try again.',
  invalid_challenge: 'The sign-in attempt expired. Sign in again.',
  too_many_attempts: 'Too many attempts. Wait a minute and try again.',
  already_enabled: 'Two-factor authentication is already enabled.',
  not_enabled: 'Two-factor authentication is not enabled.',
  setup_required: 'Start two-factor setup first.',
  self_reset_forbidden:
    'Use Settings → Two-factor authentication to disable 2FA on your own account.',
  owner_protected: 'Only an owner may change, invite, reset, disable or delete the owner account.',
  invalid_token: 'The link is invalid or has expired.',
  not_found: 'That item no longer exists.',
  network_error: 'Could not reach the server.',
  invalid_request: 'The server rejected the request.',
  invalid_email: 'Enter a valid email address.',
  invalid_display_name: 'Display names can be up to 120 characters, on one line.',
  invalid_signature: 'Signatures can be up to 4000 characters.',
  invalid_avatar: 'Upload a PNG, JPEG or WebP image.',
  avatar_too_large: 'Profile images can be up to 512 KiB.',
  backup_trigger_unavailable: 'On-demand backups are unavailable on this server.',
  backup_unavailable: 'Backup archives are unavailable on this server.',
  backup_already_pending: 'A backup request is already waiting for the host trigger.',
  rate_limited: 'A backup was requested recently. Try again in a moment.',
};

function messageFor(status: number, code: string, serverMessage: unknown): string {
  if (typeof serverMessage === 'string' && serverMessage.length > 0) return serverMessage;
  const friendly = FRIENDLY_MESSAGE[code];
  if (friendly) return friendly;
  return `Request failed with HTTP ${status}.`;
}

/**
 * One JSON request. The body is parsed once: 2xx yields `data`, everything else a
 * typed failure. Network errors never throw, so screens only branch on `ok`.
 */
async function request<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, init);
    const parsed: unknown = await response.json().catch(() => null);
    if (response.ok) {
      // Some endpoints answer 204/empty; callers that need a body pass a type.
      return {ok: true, data: (parsed ?? ({} as T)) as T};
    }
    const body = (parsed ?? {}) as {error?: unknown; message?: unknown};
    const code = typeof body.error === 'string' ? body.error : `http_${response.status}`;
    return {
      ok: false,
      status: response.status,
      error: code,
      message: messageFor(response.status, code, body.message),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      message: FRIENDLY_MESSAGE.network_error ?? 'Could not reach the server.',
    };
  }
}

function jsonBody(value: unknown): RequestInit {
  return {
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(value),
  };
}

/** GET /api/me — used for the profile card's email/role. */
export function fetchSessionAccount(): Promise<ApiResult<SessionAccount>> {
  return request<SessionAccount>('/api/me');
}

/** GET /api/accounts — every account this session may see, with counts. */
export function fetchAccountList(): Promise<ApiResult<AccountsList>> {
  return request<AccountsList>('/api/accounts');
}

/**
 * POST /api/admin/accounts/:id/password.
 *
 * For self-service the server requires `oldPassword`; owner/admin can set any
 * account's password directly (that is what the Accounts screen uses).
 */
export function changeAccountPassword(
  accountId: string,
  input: PasswordChangeInput,
): Promise<ApiResult<{ok: true}>> {
  return request<{ok: true}>(`/api/admin/accounts/${encodeURIComponent(accountId)}/password`, {
    method: 'POST',
    ...jsonBody(input),
  });
}

/** POST /api/admin/accounts/:id/invite — one-time 24h link to set the password. */
export function createInvite(accountId: string): Promise<ApiResult<AccountLink>> {
  return request<AccountLink>(`/api/admin/accounts/${encodeURIComponent(accountId)}/invite`, {
    method: 'POST',
    ...jsonBody({}),
  });
}

/** POST /api/admin/accounts/:id/password-reset — one-time 24h reset link. */
export function createPasswordReset(accountId: string): Promise<ApiResult<AccountLink>> {
  return request<AccountLink>(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/password-reset`,
    {method: 'POST', ...jsonBody({})},
  );
}

/** POST /api/admin/accounts/:id/2fa/reset — owner/admin recovery for a lost device. */
export function resetAccountTwoFactor(
  accountId: string,
): Promise<ApiResult<TwoFactorResetResult>> {
  return request<TwoFactorResetResult>(
    `/api/admin/accounts/${encodeURIComponent(accountId)}/2fa/reset`,
    {method: 'POST', ...jsonBody({})},
  );
}

/** GET /api/auth/2fa/status — the session account's two-factor state. */
export function fetchTwoFactorStatus(): Promise<ApiResult<TwoFactorStatus>> {
  return request<TwoFactorStatus>('/api/auth/2fa/status');
}

/** POST /api/auth/2fa/setup — starts a pending enrolment (current password required). */
export function setupTwoFactor(password: string): Promise<ApiResult<TwoFactorSetup>> {
  return request<TwoFactorSetup>('/api/auth/2fa/setup', {
    method: 'POST',
    ...jsonBody({password}),
  });
}

/** POST /api/auth/2fa/enable — confirms the pending secret with a TOTP code. */
export function enableTwoFactor(code: string): Promise<ApiResult<{ok: true}>> {
  return request<{ok: true}>('/api/auth/2fa/enable', {
    method: 'POST',
    ...jsonBody({code}),
  });
}

/** POST /api/auth/2fa/disable — password + current TOTP or unused recovery code. */
export function disableTwoFactor(
  password: string,
  code: string,
): Promise<ApiResult<{ok: true}>> {
  return request<{ok: true}>('/api/auth/2fa/disable', {
    method: 'POST',
    ...jsonBody({password, code}),
  });
}

/** POST /api/auth/2fa/recovery-codes — replace the 10 codes (password + code). */
export function regenerateRecoveryCodes(
  password: string,
  code: string,
): Promise<ApiResult<{ok: true; recoveryCodes: string[]}>> {
  return request<{ok: true; recoveryCodes: string[]}>('/api/auth/2fa/recovery-codes', {
    method: 'POST',
    ...jsonBody({password, code}),
  });
}

/** GET /api/app-passwords — the session account's mail-client credentials. */
export function listAppPasswords(): Promise<ApiResult<{items: AppPasswordSummary[]}>> {
  return request<{items: AppPasswordSummary[]}>('/api/app-passwords');
}

/** POST /api/app-passwords — the answer carries the plaintext exactly once. */
export function createAppPassword(
  input: CreateAppPasswordInput,
): Promise<ApiResult<CreatedAppPassword>> {
  return request<CreatedAppPassword>('/api/app-passwords', {
    method: 'POST',
    ...jsonBody(input),
  });
}

/** DELETE /api/app-passwords/:id — revokes one credential immediately. */
export function revokeAppPassword(id: string): Promise<ApiResult<{ok: boolean; revoked?: number}>> {
  return request<{ok: boolean; revoked?: number}>(
    `/api/app-passwords/${encodeURIComponent(id)}`,
    {method: 'DELETE'},
  );
}

/**
 * PATCH /api/admin/mailboxes/:id — enable/disable an account.
 *
 * Accounts and mailboxes are the same store row, so this is the only disable
 * endpoint that exists; it needs mailboxes.write (owner/admin).
 */
export function setAccountDisabled(
  accountId: string,
  disabled: boolean,
): Promise<ApiResult<{ok: true; item: AdminMailboxSummary}>> {
  return request<{ok: true; item: AdminMailboxSummary}>(
    `/api/admin/mailboxes/${encodeURIComponent(accountId)}`,
    {method: 'PATCH', ...jsonBody({disabled})},
  );
}

/** GET /api/calendar/settings — booking timezone + public slug (read-only here). */
export function fetchCalendarSettings(): Promise<ApiResult<CalendarSettings>> {
  return request<CalendarSettings>('/api/calendar/settings');
}

/** GET /api/send/status — provider/from/detail for the delivery summary. */
export function fetchSendStatus(): Promise<ApiResult<SendStatus>> {
  return request<SendStatus>('/api/send/status');
}

/** GET /api/settings/identity — the acting account's sender identity. */
export function fetchSenderIdentity(): Promise<ApiResult<SenderIdentity>> {
  return request<SenderIdentity>('/api/settings/identity');
}

/** PUT /api/settings/identity — save display name, signature and/or avatar. */
export function saveSenderIdentity(
  input: SenderIdentityUpdate,
): Promise<ApiResult<SenderIdentity>> {
  return request<SenderIdentity>('/api/settings/identity', {
    method: 'PUT',
    ...jsonBody(input),
  });
}

/** POST /api/auth/logout — deletes the session row and clears the cookie. */
export function signOut(): Promise<ApiResult<{ok: boolean}>> {
  return request<{ok: boolean}>('/api/auth/logout', {method: 'POST'});
}
