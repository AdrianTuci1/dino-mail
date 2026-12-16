/**
 * The Hono app: same instance for Node (self-contained) and, later, Workers.
 *
 * Mail lives in our own SQLite store (server/mail/*). There is no external mail
 * server and no JMAP proxy anymore. Auth also reads the store, so the whole API
 * currently needs the Node runtime; the Worker shell serves the client only.
 */

import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from './env.js';
import {runtimeName} from './env.js';
import {agentRoutes} from './agent/routes.js';
import {agentTokenRoutes} from './agent/token-routes.js';
import {findAccountById} from './auth/accounts.js';
import {readSession} from './auth/session.js';
import {authRoutes} from './auth/routes.js';
import {accountRoutes} from './auth/account-routes.js';
import {twoFactorRoutes} from './auth/two-factor-routes.js';
import {appPasswordRoutes} from './auth/app-password-routes.js';
import {brandingRoutes} from './branding/routes.js';
import {appearanceRoutes} from './appearance/routes.js';
import {bookingRoutes} from './calendar/booking.js';
import {calendarRoutes} from './calendar/routes.js';
import type {AppVariables} from './roles.js';
import {domainsRoutes} from './domains/routes.js';
import {extraRoutes} from './mail/extra-routes.js';
import {sendRoutes} from './mail/send-routes.js';
import {formsAdminRoutes} from './forms/admin-routes.js';
import {formsPublicRoutes} from './forms/public-routes.js';
import {backupRoutes} from './storage/backup-routes.js';
import {backupViewRoutes} from './storage/backup-view-routes.js';
import {restoreRoutes} from './storage/restore-routes.js';
import {
  bodyLimit,
  csrfProtection,
  isHttpsRequest,
  secureResponse,
  securityHeaders,
} from './security-middleware.js';

/** Env type every route in this file is typed against. */
type AppHonoEnv = {Bindings: AppEnv; Variables: AppVariables};

export const app = new Hono<AppHonoEnv>();

// Security middleware runs first, for EVERY request: the API routes below, the
// mail routes and static/SPA middleware the Node entry adds later, the 404
// handler and errors. See server/security-middleware.ts for the header policy,
// the CSRF rules and the body limits.
app.use('*', securityHeaders);
app.use('*', csrfProtection);
app.use('*', bodyLimit);

// Unhandled errors never leak internals; HTTPException keeps its own response
// (e.g. the shared 403 bodies thrown by `actingAccount`). The security headers
// middleware still wraps the response because onError returns normally to it.
app.onError((error, c) => {
  if (error instanceof HTTPException) {
    return secureResponse(error.getResponse(), isHttpsRequest(c));
  }
  console.error('[app] unhandled error', error);
  return secureResponse(
    new Response(
      JSON.stringify({error: 'internal_error', message: 'An internal error occurred.'}),
      {
        status: 500,
        headers: {'content-type': 'application/json; charset=utf-8'},
      },
    ),
    isHttpsRequest(c),
  );
});

app.get('/api/health', c =>
  c.json({ok: true, service: 'DinoMail', runtime: runtimeName(c.env)}),
);

/**
 * The signed-in account. 401 is the client's cue to render the login screen.
 *
 * `first_login = 1` means an administrator set a temporary password: the login
 * itself succeeds (the session is needed to change the password) but the app
 * must not be entered until a new password is chosen. 403 with
 * `password_change_required` makes a refreshed tab fall back to the login screen,
 * where the forced change step runs, instead of entering the workspace.
 */
app.get('/api/me', c => {
  const user = readSession(c);
  if (!user) {
    return c.json({error: 'unauthenticated'}, 401);
  }
  const account = findAccountById(user.accountId);
  if (account?.first_login === 1) {
    return c.json(
      {
        error: 'password_change_required',
        accountId: account.id,
        email: account.email,
        role: user.role,
      },
      403,
    );
  }
  return c.json({
    id: account?.id ?? user.accountId,
    email: user.email,
    role: user.role,
    mustChangePassword: false,
  });
});

// Setup + login + logout. Mounted before the admin guard: login is necessarily
// unauthenticated, and everything it touches is rate-limited in auth/routes.ts.
app.route('/api', authRoutes);

// Two-factor authentication: enrolment/disable/regenerate (cookie session),
// the second login step (/api/auth/2fa/verify, rate-limited, challenge-based)
// and the admin/owner Reset 2FA recovery endpoint. Backed by the lazily created
// account_totp / totp_challenges tables; see auth/two-factor-routes.ts and
// docs/security.md.
app.route('/', twoFactorRoutes);

// Password lifecycle: admin/self password set, invite + reset links, and their
// public redemption endpoints (/api/auth/accept-invite, /api/auth/reset-password).
// Self-service means this router does its own session/role check per route.
app.route('/', accountRoutes);

// Read-only reader extras: attachments (parsed on demand from stored raw MIME)
// and whole-thread views. Session-guarded inside the router like mail/routes.ts,
// which is mounted from the Node entry (it needs node:sqlite).
app.route('/api', extraRoutes);

// Compose with attachments: POST /api/mail/send-with-attachments. Session-guarded
// inside the router (mailboxes.read) with the same matrix as the mail routes.
app.route('/', sendRoutes);

// Full-install export for backups: GET /api/admin/backup streams NDJSON (gzip
// when the client accepts it). Owner/admin only; see storage/backup-routes.ts
// and docs/storage.md for the format and scripts/backup.mjs for the VPS copy.
app.route('/', backupRoutes);

// Settings → Backup (owner-only): the host's encrypted daily archives
// (GET /api/admin/backup/status + /archives/:name) and on-demand requests
// (POST /api/admin/backup/run) via the shared control directory. Node/VPS only:
// Workers answers `available:false` / 503 without touching the filesystem. See
// storage/backup-view-routes.ts and docs/settings.md "Backup".
app.route('/', backupViewRoutes);

// Restore/import of those backups: POST /api/admin/restore streams the NDJSON
// (gzip accepted) into storage/restore.ts. Owner/admin only; `?mode=merge`
// (default, idempotent) or `?mode=replace`, `?dryRun=1` validates without
// writing. See storage/restore-routes.ts and docs/storage.md.
app.route('/', restoreRoutes);

// Calendar CRUD and the ICS feed. Session-guarded inside the router
// (mailboxes.read / mailboxes.write) because the store is Node-only.
app.route('/api/calendar', calendarRoutes);

// Public booking API: no session by design; the slug comes from BOOKING_SLUG.
// Writes land in the default account's calendar, so the owner sees the booking.
app.route('/api/book', bookingRoutes);

// Public form submissions: POST/OPTIONS /api/forms/:token, no session. This is
// the ONLY CORS surface in the app (per-form allowed_origins, set inside the
// router); the rest of the API stays same-origin. See server/forms/ and
// docs/forms.md.
app.route('/', formsPublicRoutes);

// Forms admin (Admin → Forms): session + admin.access, acting account scoped.
// Forms, submissions and replies (email from the acting account).
app.route('/', formsAdminRoutes);

// Domain onboarding (MX/SPF/DKIM/DMARC, Cloudflare apply, verify).
app.route('/', domainsRoutes);

// Self-service credentials for IMAP/SMTP clients (Apple Mail).
app.route('/', appPasswordRoutes);

// Sender identity & signature (Settings): GET/PUT /api/settings/identity, plus
// the public, session-less GET /api/branding/avatar that email signatures point
// their <img> at. Backed by the lazily created account_identity table; applied
// to every outbound message by mail/send/identity.ts. See docs/send.md.
app.route('/', brandingRoutes);

// Per-account appearance (Settings → Appearance): GET/PUT
// /api/settings/appearance and the session-protected background bytes at
// /api/settings/appearance/background. Backed by the lazily created
// account_appearance table; themes/background follow the acting account (the
// topbar mailbox switcher). See docs/appearance.md.
app.route('/', appearanceRoutes);

// Agent access: per-account bearer tokens (mm_…) for MCP servers and other HTTP
// agents. Mounted under /api/agent, cookie-free by design: the token resolves to
// its owner account and carries scopes (read / send / calendar). The token
// management routes next to it are session-guarded (Settings → Agent access).
app.route('/api/agent', agentRoutes);
app.route('/', agentTokenRoutes);

app.notFound(c => c.json({error: 'not_found'}, 404));

// CORS is intentionally absent globally: the client is served from this same
// origin, so no cross-origin browser call is allowed or needed. The one
// exception is the public form endpoint (/api/forms/:token), whose router sets
// per-form Access-Control-Allow-Origin headers only for its allowed origins.

export default app;
