/**
 * Public form API: `OPTIONS` + `POST /api/forms/:token` (no session).
 *
 * Mounted at `/api/forms` by the shared Hono app; the CORS headers below are
 * the ONLY CORS in the product (the rest of the API is same-origin). The token
 * in the URL is the credential: a random 32-char token by default, or a custom
 * slug such as `contact` chosen by the operator.
 *
 * Request pipeline (POST):
 *   1. token -> active form, else 404 (unknown and inactive look identical)
 *   2. Origin must match `allowed_origins` (`*` allows any), else 403, no CORS
 *      headers; matched origins are echoed in Access-Control-Allow-Origin
 *   3. Content-Type must be application/json or application/x-www-form-urlencoded
 *   4. body <= 64 KB; flat fields only; <= 50 fields; values <= 5000 chars
 *   5. honeypot `_gotcha` non-empty -> pretend success, nothing stored or sent
 *   6. rate limit per form + IP (5/min, 20/hour) -> 429 + Retry-After
 *   7. visitor email required (configured `email_field`, `email` fallback)
 *   8. store when `store_submissions=1`; ALWAYS send the notification via
 *      `sendMail` (branding From + footer, Reply-To = visitor) unless honeypot
 *   9. response: JSON content-type OR `Accept: application/json` -> always 200
 *      JSON `{ok:true, submissionId?}` (redirect never wins over JSON). Only a
 *      browser form post (urlencoded + non-JSON Accept) gets a 303 to
 *      `success_redirect`. Honeypot mirrors the success response.
 *
 * See docs/forms.md for the contract, embed snippet and gaps.
 */

import {Hono} from 'hono';
import type {AppEnv} from '../env.js';
import type {AppVariables} from '../roles.js';
import {clientIp} from '../auth/session.js';
import {sendMail} from '../mail/send/index.js';
import {formCorsHeaders, formPreflightHeaders} from './cors.js';
import {
  buildNotificationHtml,
  buildNotificationText,
  notificationSubject,
  type FieldEntry,
} from './format.js';
import {notificationFormHeaders} from './inbox-tag.js';
import {checkFormRateLimit} from './rate-limit.js';
import type {FormRow} from './schema.js';
import {
  createSubmission,
  findFormAccount,
  getFormRowByToken,
} from './store.js';
import {
  acceptsJson,
  extractVisitor,
  MAX_BODY_BYTES,
  normalizeFormFields,
  normalizeJsonFields,
  requestKind,
  type RequestKind,
} from './validation.js';

type PublicEnv = {Bindings: AppEnv; Variables: AppVariables};

export const formsPublicRoutes = new Hono<PublicEnv>();

// ---------------------------------------------------------------------------
// Small response helpers
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json; charset=utf-8', ...headers},
  });
}

/** Adds `Vary: Origin` to every public response (correct caching for CORS). */
function cached(headers: Record<string, string> = {}): Record<string, string> {
  return {Vary: 'Origin', ...headers};
}

function baseCorsHeaders(form: FormRow, requestOrigin: string | undefined): {
  allowed: boolean;
  headers: Record<string, string>;
} {
  const cors = formCorsHeaders(form.allowed_origins, requestOrigin);
  const headers: Record<string, string> = {Vary: 'Origin', ...cors.headers};
  return {allowed: cors.allowed, headers};
}

function notFoundResponse(): Response {
  return jsonResponse(
    {error: 'not_found', message: 'No active form with that token.'},
    404,
    cached(),
  );
}

function originNotAllowedResponse(): Response {
  return jsonResponse(
    {
      error: 'origin_not_allowed',
      message: 'This origin is not allowed to submit this form.',
    },
    403,
    cached(),
  );
}

// ---------------------------------------------------------------------------
// Body reading (64 KB cap, streamed so an oversized body is not buffered whole)
// ---------------------------------------------------------------------------

async function readBodyText(request: Request): Promise<{ok: true; text: string} | {ok: false}> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) return {ok: false};
  }
  if (!request.body) return {ok: true, text: ''};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      try {
        await reader.cancel();
      } catch {
        // stream already closed
      }
      return {ok: false};
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {ok: true, text: new TextDecoder('utf-8', {fatal: false}).decode(merged)};
}

// ---------------------------------------------------------------------------
// Payload parsing
// ---------------------------------------------------------------------------

type ParsedPayload =
  | {ok: true; fields: FieldEntry[]; honeypot: boolean}
  | {ok: false; error: string; message: string; field?: string};

function parsePayload(kind: RequestKind, text: string): ParsedPayload {
  if (kind === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {ok: false, error: 'invalid_json', message: 'The request body must be valid JSON.'};
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'invalid_body',
        message: 'The JSON body must be an object of flat fields, e.g. {"email":"a@b.com","message":"Hi"}.',
      };
    }
    const normalized = normalizeJsonFields(parsed as Record<string, unknown>);
    if (!normalized.ok) return normalized;
    return {ok: true, fields: normalized.value.fields, honeypot: normalized.value.honeypot};
  }
  const params = new URLSearchParams(text);
  const normalized = normalizeFormFields(params);
  if (!normalized.ok) return normalized;
  return {ok: true, fields: normalized.value.fields, honeypot: normalized.value.honeypot};
}

// ---------------------------------------------------------------------------
// Response mode: JSON wins over success_redirect
// ---------------------------------------------------------------------------

/**
 * True when a successful submission should 303 to `success_redirect`:
 * urlencoded form post, a redirect is configured, and the client does not
 * prefer JSON (`Accept: application/json`). JSON bodies and JSON-preferring
 * clients always get 200 JSON instead.
 */
function wantsRedirect(form: FormRow, kind: RequestKind, accept: string | undefined): boolean {
  if (!form.success_redirect) return false;
  if (kind === 'json') return false;
  if (acceptsJson(accept)) return false;
  return true;
}

function successResponse(
  form: FormRow,
  kind: RequestKind,
  accept: string | undefined,
  headers: Record<string, string>,
  body: {ok: true; submissionId?: string},
): Response {
  if (wantsRedirect(form, kind, accept) && form.success_redirect) {
    return new Response(null, {
      status: 303,
      headers: {...headers, Location: form.success_redirect},
    });
  }
  return jsonResponse(body, 200, headers);
}

// ---------------------------------------------------------------------------
// CORS preflight
// ---------------------------------------------------------------------------

formsPublicRoutes.options('/api/forms/:token', c => {
  const form = getFormRowByToken(c.req.param('token'));
  if (!form || form.active !== 1) return notFoundResponse();

  const requestOrigin = c.req.header('origin');
  if (!requestOrigin) {
    return new Response(null, {status: 204, headers: cached({Allow: 'POST, OPTIONS'})});
  }
  const cors = formCorsHeaders(form.allowed_origins, requestOrigin);
  if (!cors.allowed || !cors.origin) return originNotAllowedResponse();
  return new Response(null, {status: 204, headers: formPreflightHeaders(cors.origin)});
});

// ---------------------------------------------------------------------------
// Submission
// ---------------------------------------------------------------------------

formsPublicRoutes.post('/api/forms/:token', async c => {
  const form = getFormRowByToken(c.req.param('token'));
  if (!form || form.active !== 1) return notFoundResponse();

  const requestOrigin = c.req.header('origin');
  const cors = baseCorsHeaders(form, requestOrigin);
  if (!cors.allowed) return originNotAllowedResponse();
  const headers = cors.headers;

  // Content-Type: only JSON and urlencoded are accepted.
  const rawContentType = c.req.header('content-type');
  const kind = requestKind(rawContentType);
  if (!kind) {
    return jsonResponse(
      {
        error: 'unsupported_media_type',
        message: 'Content-Type must be application/json or application/x-www-form-urlencoded.',
      },
      415,
      headers,
    );
  }

  const body = await readBodyText(c.req.raw);
  if (!body.ok) {
    return jsonResponse(
      {error: 'body_too_large', message: `The request body is larger than ${MAX_BODY_BYTES / 1024} KB.`},
      400,
      headers,
    );
  }

  const payload = parsePayload(kind, body.text);
  if (!payload.ok) {
    return jsonResponse(
      {
        error: payload.error,
        message: payload.message,
        ...(payload.field ? {field: payload.field} : {}),
      },
      400,
      headers,
    );
  }

  const accept = c.req.header('accept');

  // Honeypot: pretend success, store/send nothing (mirrors the success response
  // so a bot cannot tell it was caught; JSON/Accept: application/json -> 200).
  if (payload.honeypot) {
    return successResponse(form, kind, accept, headers, {ok: true});
  }

  // Rate limit before validation work: every real attempt from an IP counts.
  const ip = clientIp(c);
  const limit = checkFormRateLimit(form.id, ip);
  if (!limit.allowed) {
    return jsonResponse(
      {
        error: 'rate_limited',
        message: 'Too many submissions. Please try again in a little while.',
        retryAfterSeconds: limit.retryAfterSeconds,
      },
      429,
      {...headers, 'Retry-After': String(limit.retryAfterSeconds)},
    );
  }

  const visitor = extractVisitor(payload.fields, form.email_field);
  if (!visitor.ok) {
    return jsonResponse(
      {error: visitor.error, message: visitor.message, field: form.email_field},
      400,
      headers,
    );
  }

  const account = findFormAccount(form.account_id);
  if (!account) {
    console.error(`[forms] form ${form.id} belongs to missing account ${form.account_id}`);
    return jsonResponse(
      {
        error: 'form_misconfigured',
        message: 'This form is not connected to a mailbox anymore. Please contact the site owner.',
      },
      500,
      headers,
    );
  }

  // Store first: a notification failure must not lose a submission that the
  // admin can still read in Admin → Forms.
  let submissionId: string | undefined;
  if (form.store_submissions === 1) {
    const row = createSubmission({
      form,
      fields: payload.fields,
      visitorEmail: visitor.value.email,
      visitorName: visitor.value.name,
      ip,
      userAgent: c.req.header('user-agent') ?? null,
    });
    submissionId = row.id;
  }

  // Notification: always sent (unless honeypot), through the form owner's
  // identity so branding (From display name + footer) is applied by sendMail.
  // Reply-To = visitor, so replying from the inbox/Apple Mail answers them.
  const originLabel = requestOrigin ? (requestOrigin.trim().slice(0, 300) || null) : null;
  const notificationInput = {
    formName: form.name,
    visitorName: visitor.value.name,
    visitorEmail: visitor.value.email,
    fields: payload.fields,
    createdAt: Date.now(),
    ip,
    origin: originLabel,
  };
  try {
    await sendMail(
      {
        to: form.recipient_address,
        subject: notificationSubject(form.name, visitor.value.email),
        text: buildNotificationText(notificationInput),
        html: buildNotificationHtml(notificationInput),
        replyTo: visitor.value.email,
        // X-DinoMail-Form-Tag / X-DinoMail-Form / X-DinoMail-Form-Group: ingest
        // reads them so the notification lands under Mail → Categories (`forms`
        // + the form's inbox category); see inbox-tag.ts.
        headers: notificationFormHeaders(form),
      },
      {accountId: account.id, fromAddress: account.email},
    );
  } catch (error) {
    console.error('[forms] notification send failed:', error);
    return jsonResponse(
      {
        error: 'send_failed',
        message: 'The form could not be delivered right now. Please try again later.',
      },
      502,
      headers,
    );
  }

  return successResponse(form, kind, accept, headers, {
    ok: true,
    ...(submissionId ? {submissionId} : {}),
  });
});

// Other methods: 404 for unknown/inactive tokens (unified), else 405 + Allow.
formsPublicRoutes.on(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'], '/api/forms/:token', c => {
  const form = getFormRowByToken(c.req.param('token'));
  if (!form || form.active !== 1) return notFoundResponse();
  const cors = baseCorsHeaders(form, c.req.header('origin'));
  const headers = cors.allowed ? cors.headers : cached();
  return jsonResponse(
    {error: 'method_not_allowed', message: 'Use POST to submit this form.'},
    405,
    {...headers, Allow: 'POST, OPTIONS'},
  );
});
