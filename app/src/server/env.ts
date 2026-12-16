/**
 * Typed environment access for both runtimes.
 *
 * Workers bind vars/secrets to the request's `env`; Node reads `process.env`.
 * One helper reads either, so route code never branches on the runtime.
 */

/** Static-assets binding (Workers only, declared in wrangler.jsonc). */
export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

/** Bindings the app reads on either runtime. */
export interface AppEnv {
  /** Public origin of this app. */
  APP_URL?: string;
  /** Optional store for app-side state (roles, bookings, audit). Never mail. */
  DATABASE_URL?: string;
  /** Settings → Backup: directory holding encrypted host archives (Node only). */
  BACKUP_DIR?: string;
  /** Settings → Backup: display-only path of the encryption key escrow (never read). */
  BACKUP_KEY_PATH?: string;
  /** Settings → Backup: on-demand trigger protocol dir, mounted rw (Node only). */
  BACKUP_CONTROL_DIR?: string;
  /** Settings → Backup: human-readable schedule label shown in the UI. */
  BACKUP_SCHEDULE?: string;
  /** Settings → Backup: how many archives the host retention keeps (display only). */
  BACKUP_ARCHIVES_KEEP?: string;
  /** Session cookie signing key. */
  SESSION_SECRET?: string;
  /** Node only: port for @hono/node-server. */
  PORT?: string;
  /** Workers only: static assets. */
  ASSETS?: AssetFetcher;
}

/** Env keys readable as strings. */
export type EnvKey = Exclude<keyof AppEnv, 'ASSETS'>;

/** Reads `process.env` without referencing the global, so Workers type-checks. */
function runtimeEnv(key: string): string | undefined {
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}})
    .process;
  return proc?.env?.[key];
}

/** Reads a variable from bindings first, then the Node process environment. */
export function readEnv(env: AppEnv | undefined, key: EnvKey): string | undefined {
  const bound = env?.[key];
  if (typeof bound === 'string' && bound.length > 0) return bound;
  const fromProcess = runtimeEnv(key);
  return fromProcess && fromProcess.length > 0 ? fromProcess : undefined;
}

/** Reads a variable or throws. Use only for values the route cannot run without. */
export function requireEnv(env: AppEnv | undefined, key: EnvKey): string {
  const value = readEnv(env, key);
  if (!value) throw new Error(`${key} is not configured`);
  return value;
}

/** Which runtime the request is being served from. */
export function runtimeName(env: AppEnv | undefined): 'workers' | 'node' {
  return env?.ASSETS ? 'workers' : 'node';
}
