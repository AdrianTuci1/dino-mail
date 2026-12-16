/**
 * Auth calls for the same-origin API.
 *
 * `credentials: 'include'` is explicit even though the client is same-origin: it
 * documents that the session cookie is what keeps the app signed in.
 */

export interface Me {
  email: string;
  role: string;
}

/** The password step of a 2FA login: no session exists until verify succeeds. */
export interface LoginChallenge {
  twoFactorRequired: true;
  challenge: string;
}

/**
 * POST /api/auth/login answer. With 2FA off this is the classic account
 * payload; with 2FA on it is a short-lived challenge (no session cookie).
 */
export type LoginResponse =
  | (Me & {
      twoFactorRequired?: false;
      id?: string;
      mustChangePassword?: boolean;
    })
  | LoginChallenge;

/** POST /api/auth/2fa/verify answer: the same payload as a successful login. */
export interface VerifiedLogin {
  id?: string;
  email: string;
  role: string;
  mustChangePassword?: boolean;
}

export interface SetupStatus {
  needsSetup: boolean;
}

/** Machine error codes the server can return; Login.tsx localizes them. */
export type AuthErrorCode =
  | 'invalid_request'
  | 'invalid_email'
  | 'weak_password'
  | 'setup_complete'
  | 'email_taken'
  | 'invalid_credentials'
  | 'invalid_password'
  | 'invalid_code'
  | 'invalid_challenge'
  | 'account_disabled'
  | 'too_many_attempts'
  | 'unauthenticated'
  | 'network_error'
  | 'request_failed';

export type ApiResult<T> =
  | {ok: true; data: T}
  | {ok: false; status: number; error: AuthErrorCode; attemptsLeft?: number};

const ERROR_CODES = new Set<string>([
  'invalid_request',
  'invalid_email',
  'weak_password',
  'setup_complete',
  'email_taken',
  'invalid_credentials',
  'invalid_password',
  'invalid_code',
  'invalid_challenge',
  'account_disabled',
  'too_many_attempts',
  'unauthenticated',
  'network_error',
  'request_failed',
]);

function asErrorCode(value: unknown): AuthErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value)
    ? (value as AuthErrorCode)
    : 'request_failed';
}

async function request<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, {
      ...init,
      credentials: 'include',
      headers: init?.body ? {'content-type': 'application/json'} : undefined,
    });
    const body = (await response.json().catch(() => ({}))) as {
      error?: unknown;
    } & T;
    if (!response.ok) {
      const rawAttemptsLeft = (body as {attemptsLeft?: unknown}).attemptsLeft;
      const attemptsLeft = typeof rawAttemptsLeft === 'number' ? rawAttemptsLeft : undefined;
      return {
        ok: false,
        status: response.status,
        error: asErrorCode(body.error),
        ...(attemptsLeft !== undefined ? {attemptsLeft} : {}),
      };
    }
    return {ok: true, data: body as T};
  } catch {
    return {ok: false, status: 0, error: 'network_error'};
  }
}

/** The signed-in account, or a 401 result when the session is missing/expired. */
export function fetchMe(): Promise<ApiResult<Me>> {
  return request<Me>('/api/me');
}

/** Whether this installation still needs its first owner account. */
export function fetchSetupStatus(): Promise<ApiResult<SetupStatus>> {
  return request<SetupStatus>('/api/setup/status');
}

/** First-run setup: creates the owner and signs in. */
export function setupAccount(input: {email: string; password: string; name?: string}): Promise<ApiResult<Me>> {
  return request<Me>('/api/setup', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function login(input: {email: string; password: string}): Promise<ApiResult<LoginResponse>> {
  return request<LoginResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/**
 * Completes a 2FA login challenge with a TOTP or single-use recovery code.
 * Success creates the session and returns the same payload as a password login.
 */
export function verifyTwoFactor(
  challenge: string,
  code: string,
): Promise<ApiResult<VerifiedLogin>> {
  return request<VerifiedLogin>('/api/auth/2fa/verify', {
    method: 'POST',
    body: JSON.stringify({challenge, code}),
  });
}

export function logout(): Promise<ApiResult<{ok: boolean}>> {
  return request<{ok: boolean}>('/api/auth/logout', {method: 'POST'});
}
