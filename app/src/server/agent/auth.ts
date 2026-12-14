/**
 * Bearer-token authentication for the agent API.
 *
 * The agent API is deliberately cookie-free: an MCP server only ever sends
 * `Authorization: Bearer mm_…`. This middleware resolves that token to its owner
 * account (see tokens.ts), checks the account is still enabled, attaches the
 * token's scopes to the request, and answers the one consistent error JSON:
 *
 *   { "error": "<code>", "message": "<human explanation>" }
 *
 * 401 for a missing/malformed/invalid/revoked token or a disabled owner;
 * 403 when the token is valid but lacks the scope the route needs.
 *
 * `/api/agent/*` is additionally rate limited per token immediately after this
 * guard (`rate-limit.ts`, `429` + `Retry-After`); the token-management endpoints
 * (`/api/agent-tokens`) are session routes on another router and are not counted.
 */

import type {Context, MiddlewareHandler} from 'hono';
import type {AppEnv} from '../env.js';
import type {AppVariables} from '../roles.js';
import {hasScope, resolveAgentToken, type AgentScope} from './tokens.js';

/** The authenticated token + account, attached by `requireAgent`. */
export interface AgentContext {
  tokenId: string;
  accountId: string;
  email: string;
  name: string | null;
  scopes: AgentScope[];
}

/** Request-scoped variables the agent routes can read. */
export interface AgentVariables {
  agent: AgentContext;
}

export type AgentEnv = {Bindings: AppEnv; Variables: AppVariables & AgentVariables};

/** Matches the only accepted header shape; the token itself is validated below. */
const BEARER = /^Bearer\s+(\S+)\s*$/i;

function unauthorized(
  c: Context<AgentEnv>,
  code: string,
  message: string,
): Response {
  return c.json({error: code, message}, 401);
}

/**
 * Resolves `Authorization: Bearer mm_…` and stops the request when it is not
 * usable. No cookie is ever consulted here: an agent token works even when no
 * browser session exists, and a browser session alone never opens this API.
 */
export const requireAgent: MiddlewareHandler<AgentEnv> = async (c, next) => {
  const header = c.req.header('authorization');
  if (!header) {
    return unauthorized(
      c,
      'unauthorized',
      'Missing Authorization header. Send: Authorization: Bearer mm_…',
    );
  }
  const match = BEARER.exec(header.trim());
  const presented = match?.[1];
  if (!presented) {
    return unauthorized(c, 'invalid_token', 'The Authorization header must be: Bearer mm_…');
  }

  const resolution = resolveAgentToken(presented);
  if (!resolution.ok) {
    if (resolution.reason === 'revoked') {
      return unauthorized(c, 'revoked_token', 'This agent token was revoked.');
    }
    if (resolution.reason === 'disabled') {
      return unauthorized(c, 'account_disabled', 'The account behind this agent token is disabled.');
    }
    return unauthorized(c, 'invalid_token', 'This agent token is not valid.');
  }

  const {auth} = resolution;
  c.set('agent', {
    tokenId: auth.tokenId,
    accountId: auth.account.id,
    email: auth.account.email,
    name: auth.account.name,
    scopes: auth.scopes,
  });
  await next();
};

/**
 * Guards one route with a required scope. Must run after `requireAgent`.
 * `send` covers outbound mail and the flag/move/trash writes; `read` covers every
 * mail read; `calendar` covers calendar reads; `calendar.write` covers calendar
 * event writes; `delete` is the only scope that allows a permanent delete.
 */
export function requireScope(required: AgentScope): MiddlewareHandler<AgentEnv> {
  return async (c, next) => {
    const agent = c.get('agent');
    if (!agent) {
      return unauthorized(c, 'unauthorized', 'Missing Authorization header.');
    }
    if (!hasScope(agent.scopes, required)) {
      return insufficientScopeResponse(c, required);
    }
    await next();
  };
}

/**
 * The shared 403 body of a valid token that lacks a scope. Exported so a route
 * that chooses its scope at runtime (`DELETE /messages/:id` needs `delete` only
 * for `?permanent=1`, `send` otherwise) answers exactly like `requireScope`.
 */
export function insufficientScopeResponse(c: Context<AgentEnv>, required: AgentScope): Response {
  const agent = c.get('agent');
  return c.json(
    {
      error: 'insufficient_scope',
      message: `This agent token does not have the "${required}" scope.`,
      required,
      scopes: agent?.scopes ?? [],
    },
    403,
  );
}
