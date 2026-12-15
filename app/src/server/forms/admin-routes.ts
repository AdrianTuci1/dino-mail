/**
 * Forms admin API (session + owner/admin, `admin.access`), mounted at `/` by
 * the shared Hono app.
 *
 *   GET    /api/admin/forms                          list forms + submission counts
 *   POST   /api/admin/forms                          create (optional custom public_token/slug)
 *   PATCH  /api/admin/forms/:id                      edit
 *   DELETE /api/admin/forms/:id                      delete + cascade submissions
 *   POST   /api/admin/forms/:id/rotate-token         replace token with a fresh random one
 *   POST   /api/admin/forms/:id/tag-existing         tag already-delivered notifications (idempotent)
 *   GET    /api/admin/forms/recipients               recipient suggestions (accounts/aliases, external allowed)
 *   GET    /api/admin/forms/submissions              newest-first list (?form_id=&limit=&offset=)
 *   GET    /api/admin/forms/submissions/:id          full data + form + quote + reply state
 *   PATCH  /api/admin/forms/submissions/:id          {read?: boolean}
 *   POST   /api/admin/forms/submissions/:id/reply    {text, html?} -> sends reply from acting account
 *
 * Forms and submissions belong to the acting account (`actingAccount(c)`, the
 * signed `morrow_account` switch cookie) and are resolved under that account:
 * foreign/unknown ids answer 404. Owner/admin reach any account through the
 * account switcher; other roles never pass `requireRole('admin.access')`.
 */

import {Hono, type Context} from 'hono';
import type {AppEnv} from '../env.js';
import {readEnv} from '../env.js';
import {requireRole, type AppVariables} from '../roles.js';
import {actingAccount} from '../mail/routes.js';
import {sendMail} from '../mail/send/index.js';
import {toApiError} from '../mail/send/errors.js';
import {
  composeReplyText,
  ensureQuoteHtml,
  replySubject,
} from './format.js';
import {
  createForm,
  deleteForm,
  formBelongsToAccount,
  getFormCounts,
  getSubmissionDetail,
  listForms,
  listRecipientSuggestions,
  listSubmissions,
  markSubmissionReplied,
  rotateFormToken,
  setSubmissionRead,
  tagExistingNotifications,
  toFormView,
  updateForm,
} from './store.js';
import {validateFormInput} from './validation.js';

type AdminFormsEnv = {Bindings: AppEnv; Variables: AppVariables};

export const formsAdminRoutes = new Hono<AdminFormsEnv>();

/** Public origin used in `endpoint`: APP_URL when set, else the request origin. */
function originOf(c: {env: AppEnv; req: {url: string}}): string {
  const configured = readEnv(c.env, 'APP_URL');
  if (configured && configured.trim().length > 0) return configured.trim().replace(/\/+$/, '');
  try {
    return new URL(c.req.url).origin;
  } catch {
    return 'http://localhost';
  }
}

type ParsedJson =
  | {ok: true; body: Record<string, unknown>}
  | {ok: false; error: 'invalid_json' | 'invalid_request'; message: string};

async function readJsonObject(c: {req: {json: () => Promise<unknown>}}): Promise<ParsedJson> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return {ok: false, error: 'invalid_json', message: 'The request body must be JSON.'};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {ok: false, error: 'invalid_request', message: 'The request body must be a JSON object.'};
  }
  return {ok: true, body: parsed as Record<string, unknown>};
}

function notFound(c: Context<AdminFormsEnv>): Response {
  return c.json({error: 'not_found', message: 'No form with that id.'}, 404);
}

function submissionNotFound(c: Context<AdminFormsEnv>): Response {
  return c.json({error: 'not_found', message: 'No submission with that id.'}, 404);
}

/** Parses a non-negative integer query param; returns null when invalid. */
function parseQueryInt(value: string | undefined): number | null | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------
// Recipients & submissions (registered before `/:id` so static paths win)
// ---------------------------------------------------------------------------

/** Recipient suggestions for the editor: accounts + exact aliases + catch-all markers. */
formsAdminRoutes.get('/api/admin/forms/recipients', requireRole('admin.access'), c => {
  return c.json(listRecipientSuggestions());
});

/** Newest-first submissions of the acting account, optionally filtered by form. */
formsAdminRoutes.get('/api/admin/forms/submissions', requireRole('admin.access'), c => {
  const account = actingAccount(c);
  const limit = parseQueryInt(c.req.query('limit'));
  const offset = parseQueryInt(c.req.query('offset'));
  if (limit === null) {
    return c.json({error: 'invalid_limit', message: 'limit must be a non-negative integer.'}, 400);
  }
  if (offset === null) {
    return c.json({error: 'invalid_offset', message: 'offset must be a non-negative integer.'}, 400);
  }
  const formId = (c.req.query('form_id') ?? '').trim();
  if (formId.length > 0 && !formBelongsToAccount(account.id, formId)) {
    return notFound(c);
  }
  const result = listSubmissions(account.id, {
    ...(formId.length > 0 ? {formId} : {}),
    ...(limit !== undefined ? {limit} : {}),
    ...(offset !== undefined ? {offset} : {}),
  });
  return c.json(result);
});

/** Full submission detail: data, form, quote for replies and reply state/history. */
formsAdminRoutes.get('/api/admin/forms/submissions/:id', requireRole('admin.access'), c => {
  const account = actingAccount(c);
  const item = getSubmissionDetail(account.id, c.req.param('id'));
  if (!item) return submissionNotFound(c);
  return c.json({item});
});

/** Marks a submission read or unread. */
formsAdminRoutes.patch('/api/admin/forms/submissions/:id', requireRole('admin.access'), async c => {
  const account = actingAccount(c);
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return c.json({error: parsed.error, message: parsed.message}, 400);
  if (typeof parsed.body.read !== 'boolean') {
    return c.json({error: 'invalid_request', message: 'read must be a boolean.'}, 400);
  }
  const item = setSubmissionRead(account.id, c.req.param('id'), parsed.body.read);
  if (!item) return submissionNotFound(c);
  return c.json({item});
});

/**
 * Replies to the visitor by email.
 *
 * Sends from the acting account (same identity/branding as the composer, no
 * Reply-To), subject `Re: <form name>`, reply text + the quoted original (the
 * server appends the canonical quote if the caller left it out), stores a Sent
 * copy, and marks the submission read + replied (`replied_at`,
 * `reply_message_id` = the Sent copy id). Returns `{ok, provider, id}`.
 */
formsAdminRoutes.post('/api/admin/forms/submissions/:id/reply', requireRole('admin.access'), async c => {
  const account = actingAccount(c);
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return c.json({error: parsed.error, message: parsed.message}, 400);

  const text = parsed.body.text;
  if (typeof text !== 'string') {
    return c.json({error: 'invalid_text', message: 'text is required and must be a string.'}, 400);
  }
  if (text.length > 100_000) {
    return c.json({error: 'invalid_text', message: 'text must be at most 100000 characters.'}, 400);
  }
  const rawHtml = parsed.body.html;
  if (rawHtml !== undefined && rawHtml !== null && typeof rawHtml !== 'string') {
    return c.json({error: 'invalid_html', message: 'html must be a string when present.'}, 400);
  }
  const html = typeof rawHtml === 'string' && rawHtml.length > 0 ? rawHtml : undefined;
  if (html !== undefined && html.length > 500_000) {
    return c.json({error: 'invalid_html', message: 'html must be at most 500000 characters.'}, 400);
  }

  const detail = getSubmissionDetail(account.id, c.req.param('id'));
  if (!detail) return submissionNotFound(c);
  if (!detail.visitor_email) {
    return c.json(
      {
        error: 'no_visitor_email',
        message: 'This submission has no visitor email address, so it cannot be replied to by email.',
      },
      400,
    );
  }

  const composed = composeReplyText(text, detail.reply_quote);
  if (!composed.ok) {
    return c.json({error: composed.error, message: composed.message}, 400);
  }
  const subject = replySubject(detail.form.name);
  const finalHtml = html !== undefined ? ensureQuoteHtml(html, detail.reply_quote) : undefined;

  let result: Awaited<ReturnType<typeof sendMail>>;
  try {
    result = await sendMail(
      {
        to: detail.visitor_email,
        subject,
        text: composed.text,
        ...(finalHtml !== undefined ? {html: finalHtml} : {}),
      },
      {accountId: account.id, fromAddress: account.email},
    );
  } catch (error) {
    console.error('[forms] reply send failed:', error);
    const mapped = toApiError(error);
    return c.json(
      {
        ...mapped.body,
        error: mapped.body.error === 'internal_error' ? 'send_failed' : mapped.body.error,
      },
      mapped.status as 400,
    );
  }

  const updated = markSubmissionReplied(account.id, detail.id, result.id);
  return c.json({
    ok: true,
    provider: result.provider,
    id: result.id,
    ...(result.messageId ? {messageId: result.messageId} : {}),
    ...(updated?.replied_at ? {replied_at: updated.replied_at} : {}),
  });
});

// ---------------------------------------------------------------------------
// Forms CRUD
// ---------------------------------------------------------------------------

/** Every form of the acting account with submission counts. */
formsAdminRoutes.get('/api/admin/forms', requireRole('admin.access'), c => {
  const account = actingAccount(c);
  const items = listForms(account.id, originOf(c));
  return c.json({items, total: items.length});
});

/** Creates a form. `public_token`/`slug` is optional; default is a random token. */
formsAdminRoutes.post('/api/admin/forms', requireRole('admin.access'), async c => {
  const account = actingAccount(c);
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return c.json({error: parsed.error, message: parsed.message}, 400);

  const validated = validateFormInput(parsed.body, {partial: false});
  if (!validated.ok) return c.json({error: validated.error, message: validated.message}, 400);

  const result = createForm(account.id, validated.value);
  if (!result.ok) return c.json({error: result.error, message: result.message}, result.status);

  const origin = originOf(c);
  const item = toFormView(result.form, origin, getFormCounts(account.id, result.form.id));
  return c.json({item}, 201);
});

/** Edits one form of the acting account (partial). */
formsAdminRoutes.patch('/api/admin/forms/:id', requireRole('admin.access'), async c => {
  const account = actingAccount(c);
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return c.json({error: parsed.error, message: parsed.message}, 400);

  const validated = validateFormInput(parsed.body, {partial: true});
  if (!validated.ok) return c.json({error: validated.error, message: validated.message}, 400);

  const result = updateForm(account.id, c.req.param('id'), validated.value);
  if (!result.ok) {
    return c.json({error: result.error, message: result.message}, result.status as 400);
  }
  const origin = originOf(c);
  const item = toFormView(result.form, origin, getFormCounts(account.id, result.form.id));
  return c.json({item});
});

/** Deletes a form and cascades its submissions. */
formsAdminRoutes.delete('/api/admin/forms/:id', requireRole('admin.access'), c => {
  const account = actingAccount(c);
  const id = c.req.param('id');
  if (!deleteForm(account.id, id)) return notFound(c);
  return c.json({ok: true, deleted: id});
});

/** Replaces the public token with a fresh random one; the old endpoint stops working. */
formsAdminRoutes.post('/api/admin/forms/:id/rotate-token', requireRole('admin.access'), c => {
  const account = actingAccount(c);
  const id = c.req.param('id');
  const row = rotateFormToken(account.id, id);
  if (!row) return notFound(c);
  const item = toFormView(row, originOf(c), getFormCounts(account.id, id));
  return c.json({item});
});

/**
 * Tags the notifications that are already in the recipient's mailbox for this
 * form (`forms` + `inbox_tag`), so old form mail shows under Mail → Categories.
 * Idempotent: rows that already carry the categories are skipped; `tagged` is
 * the number of messages that gained at least one category. External recipients
 * and disabled tags are no-ops reported via `reason`.
 */
formsAdminRoutes.post('/api/admin/forms/:id/tag-existing', requireRole('admin.access'), c => {
  const account = actingAccount(c);
  const id = c.req.param('id');
  const result = tagExistingNotifications(account.id, id);
  if (!result) return notFound(c);
  return c.json(result);
});
