/**
 * Cloudflare Workers entry point.
 *
 * Architecture: one Worker + one Durable Object.
 *
 * - `MailStore` is a single Durable Object (id `store`) that owns the app's
 *   SQLite database through its private storage (`ctx.storage.sql`). It runs
 *   the *shared* Hono app from `app.ts` inside its `fetch` handler, so the same
 *   routes the Node server mounts are served here too, with the existing store
 *   code (`mail/db.ts`, auth, calendar, ...) unchanged: `wrangler.jsonc` aliases
 *   `node:sqlite` to `worker/sqlite.ts`, an adapter over Durable Object SQL.
 * - The Worker itself is the edge: it forwards `/api/*` (and the internal mail
 *   ingest hook) to the Durable Object and serves the built SPA from the
 *   `ASSETS` binding for everything else.
 * - The `email()` handler is Cloudflare Email Routing: it hands the raw RFC 822
 *   message to the Durable Object, which files it through the same routing and
 *   ingest code the Node SMTP listener uses.
 *
 * What cannot run here: raw TCP listeners (inbound SMTP, IMAP, SMTP submission),
 * the `smtp` send provider (nodemailer) and file-path DKIM keys. Inbound mail
 * arrives through Cloudflare Email Routing instead of an SMTP listener. See
 * docs/workers.md for the full matrix.
 */

import {bindSqlStorage, type SqlStorageLike} from './worker/sqlite.js';
import {requestIsHttps, secureResponse} from './security-middleware.js';

/** Static-assets binding declared in wrangler.jsonc. */
interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectIdLike {
  toString(): string;
}

interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

interface DurableObjectStorageLike {
  sql: SqlStorageLike;
}

interface DurableObjectStateLike {
  readonly storage: DurableObjectStorageLike;
  waitUntil?(promise: Promise<unknown>): void;
}

interface ExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/** Bindings this Worker reads (wrangler.jsonc vars/secrets + assets + DO). */
interface WorkerEnv {
  /** Built SPA (`assets` in wrangler.jsonc). */
  ASSETS?: AssetsBinding;
  /** The single MailStore Durable Object. */
  MAIL_STORE?: DurableObjectNamespaceLike;
  /** Shared secret authenticating Email Routing → Durable Object ingest calls. */
  INGEST_SECRET?: string;
  /**
   * Optional R2 bucket for `ATTACHMENTS_STORE=r2` (`[[r2_buckets]]` binding
   * named ATTACHMENTS in wrangler.jsonc). The Durable Object receives its
   * constructor env unchanged and hands it to the shared app, where
   * `getAttachmentStore()` picks it up; no Worker-side code touches it.
   */
  ATTACHMENTS?: unknown;
  /** Everything else (SESSION_SECRET, SEND_PROVIDER, MAIL_FROM, ...) is read by env.ts. */
  [key: string]: unknown;
}

/** A Cloudflare Email Routing message (the fields this Worker uses). */
interface ForwardableEmailLike {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  setReject?(reason: string): void;
}

/** The single store instance for the whole installation. */
const STORE_NAME = 'store';

/** Internal path the Worker uses to hand mail to the Durable Object. */
const INGEST_PATH = '/__internal/ingest';

/** Header carrying the internal ingest secret (both sides ship in one Worker). */
const INGEST_SECRET_HEADER = 'x-dino-mail-ingest';

/** The shared Hono app type (imported lazily inside the Durable Object). */
type SharedApp = (typeof import('./app.js'))['app'];

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, {status});
}

function mailStoreStub(env: WorkerEnv): DurableObjectStubLike | null {
  const namespace = env.MAIL_STORE;
  if (!namespace) return null;
  return namespace.get(namespace.idFromName(STORE_NAME));
}

/** Reads a string binding, falling back to the (Workers-populated) process env. */
function readString(env: WorkerEnv, key: string): string | undefined {
  const bound = env[key];
  if (typeof bound === 'string' && bound.length > 0) return bound;
  const processEnv = (
    globalThis as {process?: {env?: Record<string, string | undefined>}}
  ).process?.env;
  const value = processEnv?.[key];
  return value && value.length > 0 ? value : undefined;
}

/** Local/placeholder origins that should be replaced by the live request origin. */
function isPlaceholderAppUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '::1' ||
      url.hostname === 'example.com' ||
      url.hostname.endsWith('.example.com')
    );
  } catch {
    return true;
  }
}

/**
 * Effective public origin for a Worker request.
 *
 * `wrangler.jsonc` ships `APP_URL=http://localhost:8787` for local `wrangler
 * dev`, and Deploy-to-Cloudflare creates a brand-new `*.workers.dev` hostname.
 * Rather than making the first deploy fail (non-Secure cookies, wrong reset
 * links, CSRF origin mismatch), derive the origin from the request when
 * APP_URL is unset or still a localhost/example placeholder. Set APP_URL to a
 * canonical custom domain when one is attached.
 */
function effectiveAppUrl(env: WorkerEnv, request: Request): string | undefined {
  const configured = readString(env, 'APP_URL');
  if (configured && !isPlaceholderAppUrl(configured)) return configured;
  try {
    const url = new URL(request.url);
    if (url.protocol === 'https:' || isPlaceholderAppUrl(url.origin)) return url.origin;
  } catch {
    // fall through
  }
  return configured;
}

/** Internal header carrying the derived origin from the Worker to the DO. */
const APP_URL_HEADER = 'x-dino-mail-app-url';

/** Length-independent comparison for the internal shared secret. */
function secretsMatch(given: string, expected: string): boolean {
  if (given.length !== expected.length || expected.length === 0) return false;
  let diff = 0;
  for (let index = 0; index < given.length; index += 1) {
    diff |= given.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return diff === 0;
}

/**
 * The shared app, imported once per isolate.
 *
 * The store opens the database *at import time* (`mail/db.ts`), so the SQL
 * adapter must be pointed at the Durable Object's storage before the import:
 * that is why the app is loaded lazily instead of at the top of this module.
 *
 * The promise lives at module scope, not on the object, because a Durable
 * Object instance can be evicted and re-created while the isolate (and its
 * module registry) stays alive. Re-running `app.route(...)` on the cached Hono
 * app would throw "matcher is already built".
 */
let sharedApp: Promise<SharedApp> | null = null;

function bootSharedApp(): Promise<SharedApp> {
  if (!sharedApp) {
    sharedApp = (async () => {
      const {app} = await import('./app.js');
      const {mailRoutes} = await import('./mail/routes.js');
      // The Node entry mounts the mail router itself because it owns the
      // SQLite process; here the Durable Object is that process.
      app.route('/', mailRoutes);
      return app;
    })();
  }
  return sharedApp;
}

/**
 * The app's database lives here.
 *
 * A Durable Object is the only Workers primitive with synchronous, persistent
 * SQLite that code can run against, so the shared Hono app is instantiated
 * inside this object. Only one instance (`idFromName('store')`) is used, which
 * is also what the `node:sqlite` adapter assumes.
 */
export class MailStore {
  readonly #ctx: DurableObjectStateLike;
  readonly #env: WorkerEnv;

  constructor(ctx: DurableObjectStateLike, env: WorkerEnv) {
    this.#ctx = ctx;
    this.#env = env;
  }

  /**
   * Binds the SQL adapter to this object's storage and makes sure the shared app
   * is imported. Re-binding on every boot is deliberate: a re-created Durable
   * Object instance exposes a new SQL storage handle over the same database.
   */
  #boot(): Promise<SharedApp> {
    bindSqlStorage(this.#ctx.storage.sql);
    return bootSharedApp();
  }

  async fetch(request: Request): Promise<Response> {
    const {pathname} = new URL(request.url);
    if (pathname === INGEST_PATH) return this.#ingest(request);

    const app = await this.#boot();
    // Bindings come from the Durable Object's constructor (`this.#env`): the
    // runtime does not pass env to the object's fetch handler. The execution
    // context forwards waitUntil to the object's own `ctx` so Hono middleware
    // that schedules background work keeps working.
    const executionCtx: ExecutionContextLike = {
      waitUntil: (promise: Promise<unknown>) => this.#ctx.waitUntil?.(promise),
      passThroughOnException: () => {},
    };
    const derivedAppUrl = request.headers.get(APP_URL_HEADER)?.trim();
    // Strip the private header before the shared app sees the request.
    const cleanRequest = derivedAppUrl
      ? (() => {
          const headers = new Headers(request.headers);
          headers.delete(APP_URL_HEADER);
          return new Request(request, {headers});
        })()
      : request;
    return app.fetch(cleanRequest, this.#appEnv(derivedAppUrl), executionCtx as never);
  }

  /**
   * Bindings to hand the shared app.
   *
   * The assets fetcher is not exposed inside a Durable Object, but `env.ts`'s
   * `runtimeName()` uses `ASSETS` as the "this is Workers" marker. Add it so
   * `/api/health` reports the runtime truthfully instead of saying "node".
   */
  #appEnv(appUrlOverride?: string): WorkerEnv {
    const base: WorkerEnv = this.#env.ASSETS
      ? this.#env
      : {
          ...this.#env,
          ASSETS: {
            fetch: async () => new Response('Not found', {status: 404}),
          },
        };
    if (
      appUrlOverride &&
      /^https?:\/\/[^/\s]+/i.test(appUrlOverride) &&
      appUrlOverride !== base.APP_URL
    ) {
      return {...base, APP_URL: appUrlOverride};
    }
    return base;
  }

  /**
   * Internal mail ingest: raw RFC 822 bytes + envelope recipients in the URL.
   *
   * Used by the Worker's `email()` handler (Cloudflare Email Routing), and by
   * the local test suite with the same shared secret. Files the message through
   * the existing routing rules (alias → account → catch-all) and MIME ingest
   * path, so a Workers deployment behaves exactly like the Node SMTP listener.
   */
  async #ingest(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return json({error: 'method_not_allowed'}, 405);
    }

    const expected = readString(this.#env, 'INGEST_SECRET');
    if (!expected) {
      return json(
        {
          error: 'ingest_not_configured',
          detail: 'Set the INGEST_SECRET secret (wrangler secret put INGEST_SECRET).',
        },
        503,
      );
    }
    const given = request.headers.get(INGEST_SECRET_HEADER) ?? '';
    if (!secretsMatch(given, expected)) {
      return json({error: 'unauthorized'}, 401);
    }

    await this.#boot();

    const recipients = new URL(request.url).searchParams
      .getAll('to')
      .map(address => address.trim())
      .filter(address => address.length > 0);
    if (recipients.length === 0) {
      return json({error: 'missing_recipients', detail: 'Pass ?to=<address> at least once.'}, 400);
    }

    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length === 0) {
      return json({error: 'empty_message'}, 400);
    }

    // Imported after boot so the store adapter is bound before db.ts runs.
    const {resolveRecipient, resolveRecipients} = await import('./mail/routing.js');
    const {ingestForTargets} = await import('./mail/ingest.js');
    const {authDisabled} = await import('./auth/session.js');

    const rejected: string[] = [];
    for (const address of recipients) {
      if (!resolveRecipient(address)) rejected.push(address);
    }
    // Same helper as the Node SMTP path: one target per account+mailbox with
    // the union of plus-address tags (you+news@ -> tag "news").
    const targets = resolveRecipients(recipients).map(target => ({
      accountId: target.accountId,
      mailboxId: target.mailboxId,
      tags: target.tags,
    }));

    if (targets.length === 0 && !authDisabled(this.#appEnv() as never)) {
      return json(
        {
          error: 'no_route',
          detail: 'No alias, account address or catch-all matched the envelope recipients.',
          rejected,
        },
        422,
      );
    }

    const stored = await ingestForTargets(raw, recipients, targets, this.#appEnv());
    return json({stored, rejected});
  }
}

/**
 * The Worker: edge proxy for the API plus the SPA/assets and Email Routing.
 */
const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const {pathname} = new URL(request.url);
    const appUrl = effectiveAppUrl(env, request);
    // Static assets and the SPA do not pass through the Hono app, so the
    // Worker applies the same security headers here (API responses to the
    // Durable Object already got them from the shared middleware).
    const secure = (response: Response): Response =>
      secureResponse(response, requestIsHttps(request.url, request.headers, appUrl));

    // The API and the internal ingest hook are served by the Durable Object.
    if (pathname.startsWith('/api/') || pathname === INGEST_PATH) {
      const stub = mailStoreStub(env);
      if (!stub) {
        return secure(
          json(
            {
              error: 'mail_store_unavailable',
              detail: 'The MAIL_STORE Durable Object binding is missing from wrangler.jsonc.',
            },
            503,
          ),
        );
      }
      // Forward the derived origin (e.g. https://dino-mail.<sub>.workers.dev)
      // so cookies are Secure and links use the real host even when APP_URL is
      // left at the localhost default. Strip any client-supplied value.
      const headers = new Headers(request.headers);
      if (appUrl) headers.set(APP_URL_HEADER, appUrl);
      else headers.delete(APP_URL_HEADER);
      return stub.fetch(new Request(request, {headers}));
    }
    // Only the exact ingest hook exists under /__internal/; never serve the SPA
    // or an asset for the rest of that namespace.
    if (pathname.startsWith('/__internal/')) {
      return secure(json({error: 'not_found'}, 404));
    }

    if (!env.ASSETS) return secure(new Response('Not found', {status: 404}));
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return secure(asset);
    // SPA fallback: client-side routes (/mail, /calendar, ...) get index.html;
    // /api/* never reaches this line. The assets layer redirects /index.html to
    // "/", so serve the SPA through the root path instead of the file path.
    return secure(await env.ASSETS.fetch(new Request(new URL('/', request.url), request)));
  },

  /**
   * Cloudflare Email Routing: hand the raw message to the store and reject it if
   * no mailbox matched. Throwing would make Email Routing retry; a permanent
   * mismatch calls `setReject` so the sender gets a bounce.
   */
  async email(message: ForwardableEmailLike, env: WorkerEnv): Promise<void> {
    const secret = readString(env, 'INGEST_SECRET');
    if (!secret) {
      message.setReject?.('Mail ingest is not configured (INGEST_SECRET is not set).');
      return;
    }
    const stub = mailStoreStub(env);
    if (!stub) {
      message.setReject?.('Mail store is not configured (MAIL_STORE binding is missing).');
      return;
    }

    const internal = new URL(`https://mail-store.internal${INGEST_PATH}`);
    internal.searchParams.set('to', message.to);

    const response = await stub.fetch(
      new Request(internal, {
        method: 'POST',
        headers: {[INGEST_SECRET_HEADER]: secret, 'content-type': 'message/rfc822'},
        body: await new Response(message.raw).arrayBuffer(),
      }),
    );

    if (response.ok) return;

    const body = (await response.json().catch(() => null)) as
      | {detail?: string; rejected?: string[]}
      | null;
    const reason =
      body?.detail ?? `The mail store rejected the message (HTTP ${response.status}).`;
    console.warn(`[email] rejected ${message.to} from ${message.from}: ${reason}`);
    message.setReject?.(reason);
  },
};

export default worker;
