/**
 * Self-service app passwords: the signed-in account manages its own credentials
 * for IMAP/SMTP clients (Apple Mail, Thunderbird). The plaintext is shown once.
 *
 * Viewer accounts are read-only (docs/roles.md: no "send as"), and an app
 * password is a full IMAP + SMTP submission credential, so creating one is
 * refused for a viewer session or a viewer target account. Listing and revoking
 * existing credentials stay available so a viewer can clean up old ones.
 */

import {Hono} from 'hono';
import type {AppEnv} from '../env.js';
import type {AppVariables} from '../roles.js';
import {readSession} from './session.js';
import {actingAccount} from '../mail/routes.js';
import {
  createAppPassword,
  listAppPasswords,
  revokeAllAppPasswords,
  revokeAppPassword,
} from './app-passwords.js';

export const appPasswordRoutes = new Hono<{Bindings: AppEnv; Variables: AppVariables}>();

appPasswordRoutes.use('/api/app-passwords', async (c, next) => {
  if (!readSession(c)) return c.json({error: 'unauthenticated'}, 401);
  await next();
});
appPasswordRoutes.use('/api/app-passwords/*', async (c, next) => {
  if (!readSession(c)) return c.json({error: 'unauthenticated'}, 401);
  await next();
});

appPasswordRoutes.get('/api/app-passwords', c => {
  return c.json({items: listAppPasswords(actingAccount(c).email)});
});

appPasswordRoutes.post('/api/app-passwords', async c => {
  const session = readSession(c);
  const user = actingAccount(c);
  if (session?.role === 'viewer' || user.role === 'viewer') {
    return c.json(
      {
        error: 'forbidden',
        reason: 'viewer_read_only',
        message: 'Viewer accounts cannot create app passwords. Ask an owner or admin.',
      },
      403,
    );
  }
  let body: {label?: unknown} = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  const label = typeof body.label === 'string' ? body.label : 'App password';
  const created = await createAppPassword(user.email, label);
  if (!created) return c.json({error: 'account_not_found'}, 404);
  return c.json(created, 201);
});

appPasswordRoutes.delete('/api/app-passwords/:id', c => {
  const ok = revokeAppPassword(actingAccount(c).email, c.req.param('id'));
  return ok ? c.json({ok: true}) : c.json({error: 'not_found'}, 404);
});

appPasswordRoutes.delete('/api/app-passwords', c => {
  return c.json({ok: true, revoked: revokeAllAppPasswords(actingAccount(c).email)});
});
