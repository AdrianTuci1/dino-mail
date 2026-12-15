/**
 * Forms admin API calls (Admin → Forms).
 *
 * Separate module (like `settings-api.ts`) so `client/api.ts` — shared with the
 * mail/admin screens — does not grow. Same-origin fetch, cookies included, and a
 * discriminated `FormsResult` so every call site handles failure explicitly.
 *
 * Endpoints (see docs/forms.md and server/forms/admin-routes.ts):
 *   GET    /api/admin/forms
 *   POST   /api/admin/forms
 *   PATCH  /api/admin/forms/:id
 *   DELETE /api/admin/forms/:id
 *   POST   /api/admin/forms/:id/rotate-token
 *   POST   /api/admin/forms/:id/tag-existing
 *   GET    /api/admin/forms/recipients
 *   GET    /api/admin/forms/submissions?form_id=&limit=&offset=
 *   GET    /api/admin/forms/submissions/:id
 *   PATCH  /api/admin/forms/submissions/:id          {read}
 *   POST   /api/admin/forms/submissions/:id/reply   {text, html?}
 */

export type FormsResult<T> =
  | {ok: true; data: T}
  | {ok: false; status: number; error: string; message: string};

export interface FormSubmissionCounts {
  total: number;
  unread: number;
}

export interface FormItem {
  id: string;
  name: string;
  public_token: string;
  /** Absolute endpoint from the server (`APP_URL` or request origin). The UI
   *  builds its own `${location.origin}` endpoint for copy/snippet. */
  endpoint: string;
  recipient_address: string;
  allowed_origins: string[];
  success_redirect: string | null;
  email_field: string;
  /** Inbox category notifications are tagged with (`forms` + this), or '' when disabled. */
  inbox_tag: string;
  active: boolean;
  store_submissions: boolean;
  created_at: number;
  updated_at: number;
  submissions: FormSubmissionCounts;
}

export interface FormInput {
  name: string;
  recipient_address: string;
  allowed_origins?: string[];
  success_redirect?: string | null;
  email_field?: string;
  /** Inbox category (`form-contact`); omitted on create → `form-<token>`, '' disables. */
  inbox_tag?: string;
  active?: boolean;
  store_submissions?: boolean;
  /** Custom public token on create only (`contact`); omit for a random token. */
  public_token?: string;
}

export interface RecipientSuggestion {
  address: string;
  label: string;
  kind: 'account' | 'alias' | 'catch_all';
  selectable: boolean;
  detail: string;
}

export interface RecipientsResponse {
  items: RecipientSuggestion[];
  domains: string[];
  external_allowed: boolean;
  note: string;
}

export interface SubmissionListItem {
  id: string;
  form_id: string;
  form_name: string;
  visitor_email: string | null;
  visitor_name: string | null;
  preview: string;
  created_at: number;
  read: boolean;
  replied: boolean;
  read_at: number | null;
  replied_at: number | null;
}

export interface SubmissionReplyView {
  id: string;
  message_id: string | null;
  subject: string | null;
  text: string | null;
  to: string[];
  sent_at: number | null;
}

export interface SubmissionDetail extends SubmissionListItem {
  account_id: string;
  ip: string | null;
  user_agent: string | null;
  data: Record<string, string>;
  fields: Array<{key: string; label: string; value: string}>;
  form: {id: string; name: string; recipient_address: string; email_field: string};
  /** Canonical quoted original appended after `\n\n---\n` in the reply box. */
  reply_quote: string;
  reply_message_id: string | null;
  reply: SubmissionReplyView | null;
}

export interface SubmissionListResponse {
  items: SubmissionListItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface ReplySentResponse {
  ok: true;
  provider: string;
  /** `messages.id` of the stored Sent copy. */
  id: string;
  messageId?: string;
  replied_at?: number;
}

export interface TagExistingResponse {
  ok: true;
  /** Matching notifications that gained at least one category. */
  tagged: number;
  /** Notifications matching the form (already-tagged ones included). */
  matched: number;
  /** Categories applied (`forms` + inbox_tag, deduped). */
  tags: string[];
  inbox_tag: string;
  /** Recipient account whose mailbox was scanned; null for external recipients. */
  account: string | null;
  reason: 'external_recipient' | 'inbox_tag_disabled' | null;
}

async function request<T>(path: string, init?: RequestInit): Promise<FormsResult<T>> {
  try {
    const response = await fetch(path, {
      ...init,
      credentials: 'include',
      headers: init?.body ? {'content-type': 'application/json'} : undefined,
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: typeof body.error === 'string' ? body.error : 'request_failed',
        message:
          typeof body.message === 'string' && body.message.length > 0
            ? body.message
            : `Request failed (HTTP ${response.status}).`,
      };
    }
    return {ok: true, data: body as T};
  } catch {
    return {ok: false, status: 0, error: 'network_error', message: 'Could not reach the forms API.'};
  }
}

/** GET /api/admin/forms — forms of the acting account with submission counts. */
export function fetchForms(): Promise<FormsResult<{items: FormItem[]; total: number}>> {
  return request<{items: FormItem[]; total: number}>('/api/admin/forms');
}

/** POST /api/admin/forms — create (optional custom `public_token`). */
export function createForm(input: FormInput): Promise<FormsResult<{item: FormItem}>> {
  return request<{item: FormItem}>('/api/admin/forms', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** PATCH /api/admin/forms/:id — partial edit. */
export function updateForm(id: string, patch: Partial<FormInput>): Promise<FormsResult<{item: FormItem}>> {
  return request<{item: FormItem}>(`/api/admin/forms/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

/** DELETE /api/admin/forms/:id — deletes the form and cascades its submissions. */
export function deleteForm(id: string): Promise<FormsResult<{ok: true; deleted: string}>> {
  return request<{ok: true; deleted: string}>(`/api/admin/forms/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/** POST /api/admin/forms/:id/rotate-token — old endpoint stops working. */
export function rotateFormToken(id: string): Promise<FormsResult<{item: FormItem}>> {
  return request<{item: FormItem}>(`/api/admin/forms/${encodeURIComponent(id)}/rotate-token`, {
    method: 'POST',
  });
}

/**
 * POST /api/admin/forms/:id/tag-existing — files the notifications already in
 * the recipient's mailbox under Mail → Categories (`forms` + inbox_tag).
 * Idempotent; external recipients / disabled tags answer a no-op with `reason`.
 */
export function tagExistingNotifications(id: string): Promise<FormsResult<TagExistingResponse>> {
  return request<TagExistingResponse>(`/api/admin/forms/${encodeURIComponent(id)}/tag-existing`, {
    method: 'POST',
  });
}

/** GET /api/admin/forms/recipients — accounts, aliases, catch-all markers. */
export function fetchRecipients(): Promise<FormsResult<RecipientsResponse>> {
  return request<RecipientsResponse>('/api/admin/forms/recipients');
}

/** GET /api/admin/forms/submissions — newest first, optional form filter. */
export function fetchSubmissions(options: {formId?: string; limit?: number; offset?: number} = {}): Promise<
  FormsResult<SubmissionListResponse>
> {
  const params = new URLSearchParams();
  if (options.formId) params.set('form_id', options.formId);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const query = params.toString();
  return request<SubmissionListResponse>(`/api/admin/forms/submissions${query ? `?${query}` : ''}`);
}

/** GET /api/admin/forms/submissions/:id — full data, form, quote and reply state. */
export function fetchSubmission(id: string): Promise<FormsResult<{item: SubmissionDetail}>> {
  return request<{item: SubmissionDetail}>(`/api/admin/forms/submissions/${encodeURIComponent(id)}`);
}

/** PATCH /api/admin/forms/submissions/:id — {read}. */
export function setSubmissionRead(
  id: string,
  read: boolean,
): Promise<FormsResult<{item: SubmissionDetail}>> {
  return request<{item: SubmissionDetail}>(`/api/admin/forms/submissions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({read}),
  });
}

/** POST /api/admin/forms/submissions/:id/reply — sends from the acting account. */
export function sendSubmissionReply(
  id: string,
  input: {text: string; html?: string},
): Promise<FormsResult<ReplySentResponse>> {
  return request<ReplySentResponse>(
    `/api/admin/forms/submissions/${encodeURIComponent(id)}/reply`,
    {method: 'POST', body: JSON.stringify(input)},
  );
}
