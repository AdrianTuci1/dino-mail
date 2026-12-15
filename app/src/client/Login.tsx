/**
 * Login / first-run setup / forced password change screen.
 *
 * Modes:
 *   - setup   first run: create the owner account (no session yet)
 *   - login   email + password
 *   - change  an administrator handed out a temporary password; the app is not
 *             entered until the account chooses a new one (login response
 *             `mustChangePassword: true`, /api/me then 403s)
 *
 * Two URL-driven modes also live here, because both end in "set a password" and
 * both arrive as a link the admin shares:
 *   - ?invite=<token>  accept a one-time invite (POST /api/auth/accept-invite)
 *   - ?reset=<token>   redeem a one-time reset (POST /api/auth/reset-password)
 *
 * Same visual language as the rest of the app: flat surfaces, no cards, one
 * column, the design tokens from styles.css. Copy is Romanian; API error codes
 * are translated here, never displayed raw.
 */

import {useState, type FormEvent} from 'react';
import {
  login,
  setupAccount,
  type AuthErrorCode,
  type Me,
} from './auth-api';
import {BrandMark} from './BrandMark';

/** Login screen states. 'change' is entered after a temporary-password login. */
export type LoginMode = 'login' | 'setup' | 'change';

/** URL-driven states: the token comes from ?invite= or ?reset=. */
type LinkKind = 'invite' | 'reset';
type ScreenMode = LoginMode | LinkKind;

/**
 * Error codes Login.tsx can show. The base set comes from auth-api; invite/reset
 * and forced-change add the codes the account routes return.
 */
type LoginErrorCode =
  | AuthErrorCode
  | 'invalid_token'
  | 'account_not_found'
  | 'forbidden'
  | 'old_password_required'
  | 'password_change_required';

const ERROR_COPY: Record<LoginErrorCode, string> = {
  invalid_request: 'Cererea nu este validă. Verifică datele și încearcă din nou.',
  invalid_email: 'Adresa de email nu este validă.',
  weak_password: 'Parola trebuie să aibă cel puțin 8 caractere.',
  setup_complete: 'Dino-Mail este deja configurat. Autentifică-te cu contul existent.',
  email_taken: 'Există deja un cont cu această adresă de email.',
  invalid_credentials: 'Email sau parolă greșită.',
  account_disabled: 'Contul este dezactivat.',
  too_many_attempts: 'Prea multe încercări eșuate. Încearcă din nou peste un minut.',
  unauthenticated: 'Sesiunea a expirat. Autentifică-te din nou.',
  network_error: 'Nu am putut contacta serverul. Verifică conexiunea și încearcă din nou.',
  request_failed: 'Ceva nu a funcționat. Încearcă din nou.',
  invalid_token:
    'Linkul este invalid sau a expirat. Cere unul nou administratorului.',
  account_not_found: 'Contul nu mai există.',
  forbidden: 'Nu ai permisiunea să faci această acțiune.',
  old_password_required: 'Introdu parola actuală pentru a seta una nouă.',
  password_change_required:
    'Trebuie să îți schimbi parola înainte de a continua.',
};

const KNOWN_ERROR_CODES = new Set<string>(Object.keys(ERROR_COPY));

/** What login/accept-invite/reset-password/change-password answer with. */
interface LoginPayload {
  id?: string;
  email: string;
  role: string;
  mustChangePassword?: boolean;
}

type ApiResult<T> =
  | {ok: true; data: T}
  | {ok: false; status: number; error: LoginErrorCode};

/**
 * POST helper for the account endpoints. `auth-api.ts` only covers setup/login;
 * invite/reset/change live here so this file stays the single owner of the
 * account-password UI.
 */
async function postJson<T>(path: string, body: unknown): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as {
      error?: unknown;
    } & Record<string, unknown>;
    if (!response.ok) {
      const known = typeof data.error === 'string' && KNOWN_ERROR_CODES.has(data.error);
      return {
        ok: false,
        status: response.status,
        error: known ? (data.error as LoginErrorCode) : 'request_failed',
      };
    }
    return {ok: true, data: data as T};
  } catch {
    return {ok: false, status: 0, error: 'network_error'};
  }
}

interface PasswordLink {
  kind: LinkKind;
  token: string;
}

/** Reads ?invite= or ?reset= from the URL (the links the admin shares). */
function readPasswordLink(): PasswordLink | null {
  const params = new URLSearchParams(window.location.search);
  const invite = params.get('invite');
  if (invite) return {kind: 'invite', token: invite};
  const reset = params.get('reset');
  if (reset) return {kind: 'reset', token: reset};
  return null;
}

/** Drops the token from the address bar once it has been used. */
function clearPasswordLinkFromUrl(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('invite');
  url.searchParams.delete('reset');
  window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Fallback for the forced-change step when the account id is not in memory (a
 * reload lands here through the login screen, which always returns it; this keeps
 * the step working if it ever arrives without one).
 */
async function fetchForcedChangeId(): Promise<string | null> {
  try {
    const response = await fetch('/api/me', {credentials: 'include'});
    if (response.ok) return null;
    const data = (await response.json().catch(() => ({}))) as {accountId?: unknown};
    return typeof data.accountId === 'string' ? data.accountId : null;
  } catch {
    return null;
  }
}

const inputStyle = {
  height: 40,
  width: '100%',
  padding: '0 12px',
  border: '1px solid var(--line)',
  borderRadius: 9,
  background: 'var(--surface)',
  color: 'var(--ink)',
  fontSize: 13.5,
  outline: 'none',
} as const;

function Field(props: {
  label: string;
  type: 'email' | 'password' | 'text';
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  placeholder?: string;
  autoFocus?: boolean;
  minLength?: number;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <label style={{display: 'flex', flexDirection: 'column', gap: 6}}>
      <span style={{fontSize: 11.5, color: 'var(--ink2)', fontWeight: 600}}>{props.label}</span>
      <input
        type={props.type}
        value={props.value}
        onChange={event => props.onChange(event.target.value)}
        autoComplete={props.autoComplete}
        placeholder={props.placeholder}
        autoFocus={props.autoFocus}
        minLength={props.minLength}
        required
        style={{...inputStyle, borderColor: focused ? 'var(--ink)' : 'var(--line)'}}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      />
    </label>
  );
}

export function LoginScreen(props: {
  mode: LoginMode;
  onAuthed: (me: Me) => void;
  onModeChange?: (mode: LoginMode) => void;
}) {
  // A shared invite/reset link overrides the prop mode until it is redeemed.
  const [link, setLink] = useState<PasswordLink | null>(() => readPasswordLink());
  // Internal switch for the forced change step: works even when the parent does
  // not feed onModeChange back (App.tsx does).
  const [forcedMode, setForcedMode] = useState<LoginMode | null>(null);
  const mode: ScreenMode = link ? link.kind : (forcedMode ?? props.mode);

  const isSetup = mode === 'setup';
  const isChange = mode === 'change';
  const isLink = mode === 'invite' || mode === 'reset';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [failure, setFailure] = useState<{message: string; code: LoginErrorCode | null} | null>(null);
  const [busy, setBusy] = useState(false);
  const [changeContext, setChangeContext] = useState<{
    accountId: string | null;
    email: string;
    role: string;
  } | null>(null);

  function showError(code: LoginErrorCode) {
    setFailure({message: ERROR_COPY[code], code});
  }

  function showMessage(message: string) {
    setFailure({message, code: null});
  }

  /** Leaves a dead invite/reset link and returns to the normal login screen. */
  function goToLogin() {
    setLink(null);
    setForcedMode(null);
    setFailure(null);
    clearPasswordLinkFromUrl();
    props.onModeChange?.('login');
  }

  /** Shared client-side checks for the "choose a new password" forms. */
  function validateNewPassword(): boolean {
    if (newPassword.length < 8) {
      showMessage('Parola nouă trebuie să aibă cel puțin 8 caractere.');
      return false;
    }
    if (newPassword !== confirmPassword) {
      showMessage('Parolele noi nu coincid.');
      return false;
    }
    return true;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);

    try {
      if (isSetup) {
        const result = await setupAccount({email, password, name: name.trim() || undefined});
        if (result.ok) {
          props.onAuthed(result.data);
          return;
        }
        showError(result.error);
        // A completed setup means this screen was stale: point at login.
        if (result.error === 'setup_complete') props.onModeChange?.('login');
        return;
      }

      if (isChange) {
        if (!validateNewPassword()) return;
        const accountId = changeContext?.accountId ?? (await fetchForcedChangeId());
        if (!accountId) {
          showError('request_failed');
          return;
        }
        const result = await postJson<LoginPayload>(
          `/api/admin/accounts/${encodeURIComponent(accountId)}/password`,
          {oldPassword: password, newPassword},
        );
        if (result.ok) {
          props.onAuthed({
            email: changeContext?.email ?? result.data.email,
            role: changeContext?.role ?? result.data.role,
          });
          return;
        }
        showError(result.error);
        return;
      }

      if (isLink) {
        const current = link;
        if (!current) {
          showError('request_failed');
          return;
        }
        if (!validateNewPassword()) return;
        const path =
          current.kind === 'invite'
            ? '/api/auth/accept-invite'
            : '/api/auth/reset-password';
        const result = await postJson<LoginPayload>(path, {
          token: current.token,
          password: newPassword,
        });
        if (result.ok) {
          setLink(null);
          clearPasswordLinkFromUrl();
          props.onAuthed({email: result.data.email, role: result.data.role});
          return;
        }
        showError(result.error);
        return;
      }

      // mode === 'login'
      const result = await login({email, password});
      if (!result.ok) {
        showError(result.error);
        return;
      }
      const data = result.data as Me & {
        id?: string;
        mustChangePassword?: boolean;
      };
      if (data.mustChangePassword) {
        // The session exists so the password can be changed; the app stays out
        // of reach (/api/me answers 403) until the new password is set.
        setChangeContext({
          accountId: data.id ?? null,
          email: data.email,
          role: data.role,
        });
        setNewPassword('');
        setConfirmPassword('');
        setForcedMode('change');
        props.onModeChange?.('change');
        return;
      }
      props.onAuthed(result.data);
    } finally {
      setBusy(false);
    }
  }

  const title = isSetup
    ? 'Configurează Dino-Mail'
    : isChange
      ? 'Schimbă parola'
      : mode === 'invite'
        ? 'Setează parola'
        : mode === 'reset'
          ? 'Resetează parola'
          : 'Autentificare';

  const description = isSetup
    ? 'Primul cont devine owner. Mailul, calendarul și adminul rulează local, fără server extern.'
    : isChange
      ? 'Ai primit o parolă temporară. Alege o parolă nouă pentru a continua.'
      : mode === 'invite'
        ? 'Linkul de invitație este valabil 24 de ore. Alege parola contului.'
        : mode === 'reset'
          ? 'Linkul de resetare este valabil 24 de ore. Alege o parolă nouă.'
          : 'Intră în contul local. Sesiunea ține 30 de zile.';

  const submitLabel = isSetup
    ? 'Creează contul owner'
    : isChange
      ? 'Salvează parola nouă'
      : mode === 'invite'
        ? 'Activează contul'
        : mode === 'reset'
          ? 'Setează parola nouă'
          : 'Autentifică-te';

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        background: 'var(--surface)',
        padding: 24,
        overflow: 'auto',
      }}>
      <form
        onSubmit={onSubmit}
        style={{width: '100%', maxWidth: 340, display: 'flex', flexDirection: 'column', gap: 14}}>
        <div className="brand" style={{marginBottom: 10}}>
          <BrandMark size={26} />
          <span>Dino-Mail</span>
        </div>

        <div>
          <h1 style={{fontSize: 26, fontWeight: 800, letterSpacing: '-.035em', margin: 0, lineHeight: 1.1}}>
            {title}
          </h1>
          <p style={{fontSize: 12.5, color: 'var(--ink2)', margin: '8px 0 0', lineHeight: 1.6}}>
            {description}
          </p>
        </div>

        {isSetup && (
          <Field
            label="Nume"
            type="text"
            value={name}
            onChange={setName}
            autoComplete="name"
            placeholder="Opțional"
          />
        )}

        {(isSetup || mode === 'login') && (
          <>
            <Field
              label="Email"
              type="email"
              value={email}
              onChange={setEmail}
              autoComplete="username"
              autoFocus
            />
            <Field
              label="Parolă"
              type="password"
              value={password}
              onChange={setPassword}
              autoComplete={isSetup ? 'new-password' : 'current-password'}
              minLength={isSetup ? 8 : undefined}
            />
          </>
        )}

        {isChange && (
          <>
            {changeContext && (
              <div style={{fontSize: 11.5, color: 'var(--ink2)'}}>
                Cont: {changeContext.email}
              </div>
            )}
            <Field
              label="Parola actuală"
              type="password"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
            />
            <Field
              label="Parolă nouă"
              type="password"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
              autoFocus
              minLength={8}
            />
            <Field
              label="Confirmă parola nouă"
              type="password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              minLength={8}
            />
          </>
        )}

        {isLink && (
          <>
            <Field
              label="Parolă nouă"
              type="password"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
              autoFocus
              minLength={8}
            />
            <Field
              label="Confirmă parola nouă"
              type="password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              minLength={8}
            />
          </>
        )}

        {failure && (
          <div role="alert" style={{fontSize: 12.5, color: 'var(--error)', lineHeight: 1.5}}>
            {failure.message}
          </div>
        )}

        <button
          type="submit"
          className="btn primary"
          disabled={busy}
          style={{height: 40, justifyContent: 'center', marginTop: 2}}>
          {busy ? 'Se procesează…' : submitLabel}
        </button>

        {isLink && failure?.code === 'invalid_token' && (
          <button
            type="button"
            className="btn ghost"
            onClick={goToLogin}
            style={{height: 36, justifyContent: 'center'}}>
            Continuă la autentificare
          </button>
        )}

        <div style={{fontSize: 11, color: 'var(--ink3)', textAlign: 'center', lineHeight: 1.6}}>
          {isSetup
            ? 'Parola este stocată local cu scrypt. O poți reseta din baza de date.'
            : isChange
              ? 'Sesiunea rămâne activă după schimbare. Parola este stocată local cu scrypt.'
              : isLink
                ? 'Link valabil 24 de ore, o singură utilizare. Parola este stocată local cu scrypt.'
                : 'Cookie HttpOnly, SameSite=Lax. Fără cont? Cere un link de invitație administratorului.'}
        </div>
      </form>
    </div>
  );
}
