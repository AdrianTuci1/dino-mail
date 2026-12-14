/**
 * Client side of compose-with-attachments.
 *
 * The browser cannot stream a File to the server here: the API is one JSON POST
 * (the app has no upload bucket), so each picked file is read as base64 in the
 * browser and posted inline. This module owns that conversion, the shared
 * attachment limits and the mapping from HTTP failures to operator-readable
 * messages, so ComposeDialog only manages UI state.
 *
 * Endpoint: POST /api/mail/send-with-attachments
 */

import type {SendProvider} from './api';

/** Mirrors the server cap in server/mail/send/attachments.ts. */
export const MAX_ATTACHMENT_FILES = 10;

/** Mirrors the server cap: 5 MB decoded across all attachments. */
export const MAX_ATTACHMENT_TOTAL_BYTES = 5 * 1024 * 1024;

/** One attachment as the API expects it. */
export interface ComposeAttachmentPayload {
  filename: string;
  mimeType: string;
  contentBase64: string;
}

/** Everything the compose dialog sends apart from the files. */
export interface ComposeSendInput {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  text: string;
}

/** Successful send, as returned by the server. */
export interface ComposeSentResult {
  provider: SendProvider;
  id: string;
  messageId?: string;
}

/** Failure with a message ready to render next to the Send button. */
export interface ComposeSendFailure {
  ok: false;
  error: string;
  message: string;
  status?: number;
}

export type ComposeSendOutcome = {ok: true; result: ComposeSentResult} | ComposeSendFailure;

/** Human-readable byte count (11 B / 4.2 KB / 3.1 MB). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Sum of the picked files' sizes. */
export function totalBytes(files: readonly File[]): number {
  return files.reduce((total, file) => total + file.size, 0);
}

/**
 * Checks a candidate attachment list against the limits.
 * Returns a message when the list is unusable, or null when it is fine.
 */
export function validateAttachments(files: readonly File[]): string | null {
  if (files.length > MAX_ATTACHMENT_FILES) {
    return `Up to ${MAX_ATTACHMENT_FILES} files can be attached (you have ${files.length}).`;
  }
  const total = totalBytes(files);
  if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
    return `Attachments total ${formatBytes(total)} — the limit is ${formatBytes(
      MAX_ATTACHMENT_TOTAL_BYTES,
    )} (up to ${MAX_ATTACHMENT_FILES} files).`;
  }
  return null;
}

/** Reads one File as bare base64 (strips the `data:...;base64,` prefix). */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read "${file.name}".`));
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const comma = dataUrl.indexOf(',');
      if (comma < 0) {
        reject(new Error(`Could not read "${file.name}".`));
        return;
      }
      resolve(dataUrl.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Converts picked files to the API payload shape. */
export async function filesToPayloads(
  files: readonly File[],
): Promise<ComposeAttachmentPayload[]> {
  return Promise.all(
    files.map(async file => ({
      filename: file.name || 'attachment',
      mimeType: file.type || 'application/octet-stream',
      contentBase64: await fileToBase64(file),
    })),
  );
}

function serverMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const record = body as {message?: unknown};
  return typeof record.message === 'string' && record.message.length > 0 ? record.message : null;
}

/** Maps an HTTP failure to something a person can act on. */
function failureMessage(status: number, body: unknown, fallback: string): string {
  const detail = serverMessage(body);
  switch (status) {
    case 401:
      return 'Your session expired. Sign in again and retry.';
    case 403:
      return 'Your role cannot send mail from this account.';
    case 413:
      return `Attachments exceed the limit: up to ${MAX_ATTACHMENT_FILES} files and ${formatBytes(
        MAX_ATTACHMENT_TOTAL_BYTES,
      )} in total.`;
    case 400:
      return detail ?? 'Check the recipients and the message, then try again.';
    case 502:
      return detail ?? 'The mail provider rejected this message.';
    default:
      return detail ?? fallback;
  }
}

/**
 * Sends a message with optional attachments.
 *
 * Never throws: validation, transport and provider failures all come back as
 * `{ok: false}` with a message, so the dialog can render them in place.
 */
export async function sendMailWithAttachments(
  input: ComposeSendInput,
  files: readonly File[] = [],
): Promise<ComposeSendOutcome> {
  const invalid = validateAttachments(files);
  if (invalid) return {ok: false, error: 'attachments_invalid', message: invalid};

  let attachments: ComposeAttachmentPayload[];
  try {
    attachments = await filesToPayloads(files);
  } catch (error) {
    return {
      ok: false,
      error: 'attachment_read_failed',
      message: error instanceof Error ? error.message : 'Could not read the attachments.',
    };
  }

  let response: Response;
  try {
    response = await fetch('/api/mail/send-with-attachments', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        to: input.to,
        ...(input.cc && input.cc.length > 0 ? {cc: input.cc} : {}),
        ...(input.bcc && input.bcc.length > 0 ? {bcc: input.bcc} : {}),
        subject: input.subject,
        text: input.text,
        attachments,
      }),
    });
  } catch {
    return {
      ok: false,
      error: 'network_error',
      message: 'Could not reach the server. Check your connection and try again.',
    };
  }

  const parsed: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const result = parsed as Partial<ComposeSentResult> | null;
    return {
      ok: true,
      result: {
        provider: (result?.provider ?? 'local') as SendProvider,
        id: typeof result?.id === 'string' ? result.id : '',
        ...(typeof result?.messageId === 'string' ? {messageId: result.messageId} : {}),
      },
    };
  }

  return {
    ok: false,
    status: response.status,
    error:
      typeof (parsed as {error?: unknown} | null)?.error === 'string'
        ? ((parsed as {error: string}).error)
        : `http_${response.status}`,
    message: failureMessage(response.status, parsed, `Sending failed (HTTP ${response.status}).`),
  };
}

// ---------------------------------------------------------------------------
// Drafts: save / reopen / delete (endpoints in server/mail/extra-routes.ts)
//
// A draft is a message in the account's Drafts mailbox. The composer keeps the
// server-side id, so an autosave updates the same row (PUT) instead of creating
// duplicates, and a successful send deletes it.
// ---------------------------------------------------------------------------

/** Compose fields as the dialog holds them (To/Cc/Bcc are the raw input strings). */
export interface ComposeDraftInput {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  html?: string;
}

/** A saved draft, as GET /api/mail/drafts/:id reopens it. */
export interface ComposeDraft {
  id: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  html: string | null;
}

/** What Mail.tsx hands App.tsx when a Drafts row is clicked. */
export interface ComposeDraftPrefill {
  draftId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  title?: string;
}

export type ComposeDraftSaveOutcome = {ok: true; id: string} | ComposeSendFailure;

export type ComposeDraftFetchOutcome = {ok: true; draft: ComposeDraft} | ComposeSendFailure;

function draftErrorCode(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const code = (body as {error?: unknown}).error;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

/**
 * Creates (no id) or updates a draft (id). Never throws: failures come back as
 * `{ok: false}` so the dialog can show them without losing the typed content.
 */
export async function saveDraft(
  input: ComposeDraftInput,
  id?: string,
): Promise<ComposeDraftSaveOutcome> {
  const payload = {
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    text: input.text,
    ...(input.html && input.html.length > 0 ? {html: input.html} : {}),
  };

  let response: Response;
  try {
    response = await fetch(id ? `/api/mail/drafts/${encodeURIComponent(id)}` : '/api/mail/drafts', {
      method: id ? 'PUT' : 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(payload),
    });
  } catch {
    return {
      ok: false,
      error: 'network_error',
      message: 'Could not reach the server — the draft was not saved.',
    };
  }

  const parsed: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const savedId = (parsed as {id?: unknown} | null)?.id;
    if (typeof savedId !== 'string' || savedId.length === 0) {
      return {ok: false, error: 'invalid_response', message: 'The server did not return a draft id.'};
    }
    return {ok: true, id: savedId};
  }

  return {
    ok: false,
    status: response.status,
    error: draftErrorCode(parsed) ?? `http_${response.status}`,
    message: failureMessage(response.status, parsed, 'The draft could not be saved.'),
  };
}

/** Loads a draft for reopening in the composer. */
export async function fetchDraft(id: string): Promise<ComposeDraftFetchOutcome> {
  let response: Response;
  try {
    response = await fetch(`/api/mail/drafts/${encodeURIComponent(id)}`);
  } catch {
    return {ok: false, error: 'network_error', message: 'Could not reach the server to open the draft.'};
  }

  const parsed: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: draftErrorCode(parsed) ?? `http_${response.status}`,
      message: failureMessage(response.status, parsed, 'The draft could not be opened.'),
    };
  }

  const record = (parsed ?? {}) as Record<string, unknown>;
  const stringOr = (value: unknown, fallback = ''): string =>
    typeof value === 'string' ? value : fallback;
  if (typeof record.id !== 'string' || record.id.length === 0) {
    return {ok: false, error: 'invalid_response', message: 'The server did not return a draft.'};
  }
  return {
    ok: true,
    draft: {
      id: record.id,
      to: stringOr(record.to),
      cc: stringOr(record.cc),
      bcc: stringOr(record.bcc),
      subject: stringOr(record.subject),
      text: stringOr(record.text),
      html: typeof record.html === 'string' ? record.html : null,
    },
  };
}

/** Best-effort delete (after send, on discard). Never throws. */
export async function deleteDraft(id: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/mail/drafts/${encodeURIComponent(id)}`, {method: 'DELETE'});
    return response.ok;
  } catch {
    return false;
  }
}
