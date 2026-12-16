/**
 * Session endpoints that manage agent tokens (Settings → "Agent access").
 *
 * These are cookie-authenticated, not bearer-authenticated: a browser session
 * mints and revokes the tokens it will later use from an agent. The owner is the
 * signed-in account; an owner/admin may target the account they switched to (the
 * same `morrow_account` cookie the mail API honours), while a member can only
 * manage their own account's tokens.
 *
 *   GET    /api/agent-tokens       list (never the secret; revoked rows included)
 *   POST   /api/agent-tokens       create -> {..., token} where token is shown once
 *   DELETE /api/agent-tokens/:id   revoke (sets revoked_at)
 *   DELETE /api/agent-tokens       revoke every active token of the account
 *
 * `POST` accepts every scope in `AGENT_SCOPES` (`read`, `send`, `calendar`,
 * `calendar.write`, `delete`). An omitted `scopes` field yields the v1 triple
 * (`read`, `send`, `calendar`), never the destructive v2 scopes. Settings.tsx
 * (client, out of scope here) still renders only the v1 checkboxes, so a
 * `calendar.write` / `delete` token has to be minted through this endpoint until
 * the UI owner adds those checkboxes.
 *
 * Viewer accounts are read-only (docs/roles.md: no "send as", no mailbox
 * writes). They may mint a token only with the read-only scopes `read` and
 * `calendar`; asking for `send`, `calendar.write` or `delete` (including the
 * omitted-scopes default triple, which contains `send`) is a `403
 * viewer_read_only`, so a viewer cannot get a bearer token that sends mail or
 * mutates mail/calendar while the web UI refuses the same actions.
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from '../env.js';
import {findAccountById} from '../auth/accounts.js';
import {readSession} from '../auth/session.js';
import {actingAccount} from '../mail/routes.js';
import {can, isRole, type AppVariables} from '../roles.js';
import {
  AGENT_SCOPES,
  createAgentToken,
  listAgentTokens,
  normalizeScopes,
  revokeAgentToken,
  revokeAllAgentTokens,
  type AgentTokenAccount,
} from './tokens.js';

type TokenRoutesEnv = {Bindings: AppEnv; Variables: AppVariables};

export const agentTokenRoutes = new Hono<TokenRoutesEnv>();

/**
 * Scopes a `viewer` account may mint: mail reads + calendar reads only. `send`
 * covers reply/send/flags/move/trash, `calendar.write` covers event writes and
 * `delete` covers permanent deletion, so none of them is viewable as read-only.
 */
const VIEWER_AGENT_SCOPES: readonly string[] = ['read', 'calendar'];

/** The account whose tokens this request manages. */
type OwnerResult = {ok: true; account: AgentTokenAccount} | {ok: false; response: Response};

function owner(c: Context<TokenRoutesEnv>): OwnerResult {
  const user = readSession(c);
  if (!user) {
    return {
      ok: false,
      response: c.json(
        {error: 'unauthenticated', message: 'Sign in to manage agent tokens.'},
        401,
      ),
    };
  }

  // Owner/admin may manage the account they switched to; a member only its own.
  if (isRole(user.role) && can(user.role, 'accounts.read')) {
    try {
      const account = actingAccount(c);
      return {ok: true, account: {id: account.id, email: account.email, name: account.name}};
    } catch (error) {
      if (error instanceof HTTPException) return {ok: false, response: error.getResponse()};
      throw error;
    }
  }

  const own = findAccountById(user.accountId);
  if (!own) {
    return {
      ok: false,
      response: c.json({error: 'account_not_found', message: 'Your account no longer exists.'}, 404),
    };
  }
  return {ok: true, account: {id: own.id, email: own.email, name: own.name}};
}

agentTokenRoutes.get('/api/agent-tokens', c => {
  const resolved = owner(c);
  if (!resolved.ok) return resolved.response;
  return c.json({items: listAgentTokens(resolved.account.id)});
});

agentTokenRoutes.post('/api/agent-tokens', async c => {
  const resolved = owner(c);
  if (!resolved.ok) return resolved.response;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await c.req.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = {};
  }

  const label = typeof body.label === 'string' ? body.label : 'Agent token';
  const scopes = normalizeScopes(body.scopes);
  if (scopes === null) {
    return c.json(
      {
        error: 'invalid_scopes',
        message: `scopes must be a non-empty array of: ${AGENT_SCOPES.join(', ')}.`,
        validScopes: [...AGENT_SCOPES],
      },
      400,
    );
  }

  // A viewer account is read-only (docs/roles.md): it can only mint a token
  // that cannot send, mutate or delete. Check the target account's role, not
  // the session role, so an owner/admin acting on a viewer mailbox is bound by
  // the same rule.
  const targetRole = findAccountById(resolved.account.id)?.role ?? null;
  if (targetRole === 'viewer') {
    const disallowed = scopes.filter(scope => !VIEWER_AGENT_SCOPES.includes(scope));
    if (disallowed.length > 0) {
      return c.json(
        {
          error: 'forbidden',
          reason: 'viewer_read_only',
          message:
            `Viewer accounts can only create read-only agent tokens (${VIEWER_AGENT_SCOPES.join(', ')}). ` +
            `Disallowed scope(s): ${disallowed.join(', ')}.`,
          allowedScopes: [...VIEWER_AGENT_SCOPES],
        },
        403,
      );
    }
  }

  const created = createAgentToken(resolved.account.id, label, scopes);
  return c.json(created, 201);
});

agentTokenRoutes.delete('/api/agent-tokens/:id', c => {
  const resolved = owner(c);
  if (!resolved.ok) return resolved.response;
  const revokedAt = revokeAgentToken(resolved.account.id, c.req.param('id'));
  if (revokedAt === null) {
    return c.json({error: 'not_found', message: 'No such agent token for this account.'}, 404);
  }
  return c.json({ok: true, id: c.req.param('id'), revokedAt});
});

agentTokenRoutes.delete('/api/agent-tokens', c => {
  const resolved = owner(c);
  if (!resolved.ok) return resolved.response;
  return c.json({ok: true, revoked: revokeAllAgentTokens(resolved.account.id)});
});
