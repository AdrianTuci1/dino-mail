/**
 * Minimal Resend HTTP client (https://resend.com/docs/api-reference).
 *
 * Only the calls the send configuration needs: list/read domains (for Verify
 * and DNS setup) and send an email. The API key is passed in the Authorization
 * header and never appears in errors, logs or return values.
 */

const RESEND_BASE = 'https://api.resend.com';

export class ResendError extends Error {
  /** HTTP status from Resend, or 0 for a network/transport failure. */
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = 'resend_error') {
    super(message);
    this.name = 'ResendError';
    this.status = status;
    this.code = code;
  }
}

export interface ResendDomainRecord {
  /** Purpose label Resend uses: SPF, DKIM, DMARC, MX... */
  record?: string;
  name: string;
  type: string;
  value: string;
  ttl?: string | number;
  priority?: number;
  status?: string;
}

export interface ResendDomain {
  id: string;
  name: string;
  /** not_started | pending | verified | failure | temporary_failure */
  status: string;
  region?: string;
  records?: ResendDomainRecord[];
}

interface ErrorBody {
  message?: string;
  name?: string;
}

function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const {message, error} = body as {message?: unknown; error?: unknown};
    if (typeof message === 'string' && message.length > 0) return message;
    if (typeof error === 'string' && error.length > 0) return error;
  }
  return fallback;
}

async function resendRequest<T>(key: string, path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${RESEND_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ResendError(0, `Could not reach Resend: ${detail}`, 'network_error');
  }

  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const detail = errorMessage(body, '');
    const keyProblem =
      response.status === 401 ||
      response.status === 403 ||
      /api key/i.test(detail) ||
      /unauthorized/i.test(detail);
    if (keyProblem) {
      throw new ResendError(
        response.status,
        'Resend rejected the API key. Check that the key is valid and has domain access.',
        'invalid_api_key',
      );
    }
    throw new ResendError(
      response.status,
      errorMessage(body, `Resend returned HTTP ${response.status}`),
      'resend_request_failed',
    );
  }

  return body as T;
}

/** GET /domains — all domains on the account. */
export async function listResendDomains(key: string): Promise<ResendDomain[]> {
  const body = await resendRequest<{data?: ResendDomain[]} | ResendDomain[]>(key, '/domains');
  if (Array.isArray(body)) return body;
  return body.data ?? [];
}

/** GET /domains/:id — one domain, including its DNS records. */
export async function getResendDomain(key: string, domainId: string): Promise<ResendDomain> {
  const body = await resendRequest<ResendDomain | {data?: ResendDomain}>(
    key,
    `/domains/${encodeURIComponent(domainId)}`,
  );
  if (body && typeof body === 'object' && 'data' in body && body.data) return body.data;
  return body as ResendDomain;
}

/** Finds a domain by name, case-insensitively (trailing dots ignored). */
export function findResendDomain(domains: ResendDomain[], name: string): ResendDomain | null {
  const wanted = name.trim().toLowerCase().replace(/\.$/, '');
  return domains.find(item => item.name.trim().toLowerCase().replace(/\.$/, '') === wanted) ?? null;
}

/** One attachment in Resend's shape: `content` is base64, no data: prefix. */
export interface ResendAttachment {
  filename: string;
  content: string;
  /** Explicit MIME type (`content_type`); Resend otherwise derives it from the filename. */
  content_type?: string;
}

export interface ResendSendPayload {
  from: string;
  /** Envelope recipients; Resend expects arrays, not comma-joined strings. */
  to: string[];
  cc?: string[];
  bcc?: string[];
  /** Optional Reply-To (Resend API field `reply_to`); omitted when unset. */
  reply_to?: string;
  /** Optional custom headers (`X-DinoMail-*`); omitted when empty. */
  headers?: Record<string, string>;
  subject: string;
  text: string;
  html?: string;
  attachments?: ResendAttachment[];
}

/** POST /emails — returns the Resend message id. */
export async function sendResendEmail(key: string, payload: ResendSendPayload): Promise<{id: string}> {
  const body = await resendRequest<{id?: string}>(key, '/emails', {
    method: 'POST',
    body: JSON.stringify({
      from: payload.from,
      to: payload.to,
      ...(payload.cc && payload.cc.length > 0 ? {cc: payload.cc} : {}),
      ...(payload.bcc && payload.bcc.length > 0 ? {bcc: payload.bcc} : {}),
      ...(payload.reply_to ? {reply_to: payload.reply_to} : {}),
      ...(payload.headers && Object.keys(payload.headers).length > 0 ? {headers: payload.headers} : {}),
      subject: payload.subject,
      text: payload.text,
      ...(payload.html ? {html: payload.html} : {}),
      ...(payload.attachments && payload.attachments.length > 0
        ? {attachments: payload.attachments}
        : {}),
    }),
  });
  return {id: body.id ?? ''};
}
