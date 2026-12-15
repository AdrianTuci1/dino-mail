/**
 * CORS for the public form endpoint only (`/api/forms/:token`).
 *
 * There is no global CORS middleware: the rest of the API is same-origin only
 * (see `app.ts`). A form lists its `allowed_origins` (comma/newline list of
 * `scheme://host[:port]`, or `*`). A request with an `Origin` header:
 *
 *   - matching an allowed origin -> `Access-Control-Allow-Origin: <origin>`
 *     plus `Vary: Origin` (echoed even when the list contains `*`), so the
 *     browser can read the JSON response;
 *   - not matching -> `allowed: false`; the route answers 403 with no CORS
 *     headers, so the browser blocks the response and no submission happens.
 *
 * Requests without an `Origin` header (curl, server-to-server, same-origin
 * non-CORS callers) are not blocked: CORS is a browser guard, not auth.
 */

import {normalizeOrigin, splitOriginList} from './validation.js';

export interface FormCorsResult {
  /** False only for a present, disallowed browser Origin. */
  allowed: boolean;
  /** Matched/echoed origin, or null when no Origin header was sent. */
  origin: string | null;
  /** CORS response headers to add (empty when no Origin header). */
  headers: Record<string, string>;
}

/** Origin header value for `/api/forms/*` responses: echoed origin + `Vary: Origin`. */
export function formCorsHeaders(allowedOrigins: string, requestOrigin: string | undefined): FormCorsResult {
  const list = splitOriginList(allowedOrigins)
    .map(entry => normalizeOrigin(entry))
    .filter((entry): entry is string => entry !== null);

  if (!requestOrigin || requestOrigin.trim().length === 0) {
    return {allowed: true, origin: null, headers: {}};
  }

  const wildcard = list.includes('*');
  const normalized = normalizeOrigin(requestOrigin);
  const matched = wildcard || (normalized !== null && list.includes(normalized));
  if (!matched) {
    return {allowed: false, origin: null, headers: {}};
  }

  // Echo the (normalized) request origin rather than `*`, so credentials-free
  // calls work identically for a wildcard list and an explicit allow-list.
  const origin = normalized ?? requestOrigin.trim();
  return {
    allowed: true,
    origin,
    headers: {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
    },
  };
}

/** Preflight response headers for an allowed origin. */
export function formPreflightHeaders(requestOrigin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': requestOrigin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Allow: 'POST, OPTIONS',
  };
}
