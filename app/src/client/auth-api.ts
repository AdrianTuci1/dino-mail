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
  | 'account_disabled'
  | 'too_many_attempts'
  | 'unauthenticated'
  | 'network_error'
  | 'request_failed';

export type ApiResult<T> =
  | {ok: true; data: T}
  | {ok: false; status: number; error: AuthErrorCode};

const ERROR_CODES = new Set<string>([
  'invalid_request',
  'invalid_email',
  'weak_password',
  'setup_complete',
  'email_taken',
  'invalid_credentials',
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
      return {ok: false, status: response.status, error: asErrorCode(body.error)};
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

export function login(input: {email: string; password: string}): Promise<ApiResult<Me>> {
  return request<Me>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function logout(): Promise<ApiResult<{ok: boolean}>> {
  return request<{ok: boolean}>('/api/auth/logout', {method: 'POST'});
}
