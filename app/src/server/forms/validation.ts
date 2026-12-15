/**
 * Pure validation/normalisation for forms: admin form fields, CORS origins,
 * custom tokens/slugs, public submission payloads and the visitor email/name.
 *
 * No database access here; the store and routes call these and turn the
 * `{ok:false, error, message}` results into JSON responses.
 */

import {normalizeAddress} from '../mail/aliases.js';
import {normalizeTag} from '../mail/routing.js';
import type {FieldEntry} from './format.js';
import {MAX_INBOX_TAG_LENGTH} from './inbox-tag.js';

export const MAX_FORM_NAME = 120;
export const MAX_ORIGINS = 20;
export const MAX_FIELDS = 50;
export const MAX_FIELD_KEY = 100;
export const MAX_FIELD_VALUE = 5000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_REDIRECT_LENGTH = 2000;
export const MAX_VISITOR_NAME = 200;

/** Custom public token: lowercase, starts alphanumeric, 2–41 chars (`contact`). */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;
/** Payload key holding the visitor email: `email`, `contact_email`, `email_address`… */
export const EMAIL_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface ValidationFailure {
  ok: false;
  error: string;
  message: string;
  field?: string;
}

export interface ValidationOk<T> {
  ok: true;
  value: T;
}

export type ValidationResult<T> = ValidationOk<T> | ValidationFailure;

// ---------------------------------------------------------------------------
// CORS origins
// ---------------------------------------------------------------------------

/**
 * Normalizes one allowed origin: `*`, or `scheme://host[:port]` (http/https,
 * no path/query/hash/credentials). Returns the canonical `URL.origin` (lowercase
 * host, default port dropped) or null when it is not a bare origin.
 */
export function normalizeOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '*') return '*';
  if (trimmed.length === 0 || trimmed.length > 500 || /\s/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username.length > 0 || url.password.length > 0) return null;
  if (url.pathname !== '/' || url.search.length > 0 || url.hash.length > 0) return null;
  return url.origin;
}

/** Splits a stored/newline-comma list into trimmed non-empty entries. */
export function splitOriginList(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

/** Parses the `allowed_origins` API shape (array or comma/newline string). */
export function parseOriginsInput(input: unknown): ValidationResult<string> {
  let entries: unknown[];
  if (input === undefined || input === null) {
    entries = [];
  } else if (Array.isArray(input)) {
    entries = input;
  } else if (typeof input === 'string') {
    entries = splitOriginList(input);
  } else {
    return {
      ok: false,
      error: 'invalid_origins',
      message: 'allowed_origins must be an array of origins such as ["https://example.com"].',
    };
  }

  const normalized: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      return {
        ok: false,
        error: 'invalid_origins',
        message: 'Each origin must be a string such as "https://example.com" or "*".',
      };
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const origin = normalizeOrigin(trimmed);
    if (origin === null) {
      return {
        ok: false,
        error: 'invalid_origins',
        message: `"${trimmed}" is not a valid origin: use scheme://host[:port] (no path) or "*".`,
      };
    }
    if (!normalized.includes(origin)) normalized.push(origin);
  }
  if (normalized.length > MAX_ORIGINS) {
    return {
      ok: false,
      error: 'invalid_origins',
      message: `At most ${MAX_ORIGINS} allowed origins per form.`,
    };
  }
  return {ok: true, value: normalized.join('\n')};
}

// ---------------------------------------------------------------------------
// Emails & tokens
// ---------------------------------------------------------------------------

/**
 * Normalizes an email address for visitor/recipient use. Reuses the alias
 * address rules (lowercase, one @, valid labels, practical local part) and
 * rejects catch-all wildcards. Single-label domains such as `localhost` are
 * accepted so the seeded dev account can be used as a recipient.
 */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = normalizeAddress(value);
  if (!normalized) return null;
  if (normalized.startsWith('*@')) return null;
  return normalized;
}

/** Base64url random token: 24 bytes -> 32 URL-safe characters. */
export function isCustomToken(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

export function validateCustomToken(value: unknown): ValidationResult<string | null> {
  if (value === undefined || value === null) return {ok: true, value: null};
  if (typeof value !== 'string') {
    return {
      ok: false,
      error: 'invalid_public_token',
      message: 'public_token must be a string such as "contact".',
    };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return {ok: true, value: null};
  if (!SLUG_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: 'invalid_public_token',
      message:
        'public_token must be 2–41 lowercase letters, digits or inner hyphens, starting with a letter or digit (e.g. "contact").',
    };
  }
  return {ok: true, value: trimmed};
}

// ---------------------------------------------------------------------------
// Admin form input
// ---------------------------------------------------------------------------

/** Validated, partial update accepted by create/patch. */
export interface FormPatch {
  name?: string;
  recipient_address?: string;
  allowed_origins?: string;
  success_redirect?: string | null;
  email_field?: string;
  /**
   * Inbox category of notification emails (normalised with `normalizeTag`).
   * '' disables auto-tagging; omitted on create → `form-<public_token>`.
   */
  inbox_tag?: string;
  active?: boolean;
  store_submissions?: boolean;
  /** Only accepted on create; stored as `public_token`. */
  public_token?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates the admin create/patch body.
 *
 * `partial` (PATCH) only checks keys that are present; create also requires
 * `name` and `recipient_address`. Unknown keys are ignored.
 */
export function validateFormInput(
  body: unknown,
  options: {partial: boolean},
): ValidationResult<FormPatch> {
  if (!isRecord(body)) {
    return {
      ok: false,
      error: 'invalid_request',
      message: 'The request body must be a JSON object.',
    };
  }
  const patch: FormPatch = {};

  if (body.name !== undefined || !options.partial) {
    if (typeof body.name !== 'string' || body.name.trim().length === 0) {
      return {
        ok: false,
        error: 'invalid_name',
        message: `name is required (max ${MAX_FORM_NAME} characters).`,
      };
    }
    const name = body.name.trim();
    if (name.length > MAX_FORM_NAME) {
      return {
        ok: false,
        error: 'invalid_name',
        message: `name must be at most ${MAX_FORM_NAME} characters.`,
      };
    }
    // The name becomes the notification/reply subject: keep it one line.
    if (/[\x00-\x1f\x7f]/.test(name)) {
      return {
        ok: false,
        error: 'invalid_name',
        message: 'name must be a single line of text (no control characters or line breaks).',
      };
    }
    patch.name = name;
  }

  if (body.recipient_address !== undefined || !options.partial) {
    if (typeof body.recipient_address !== 'string' || body.recipient_address.trim().length === 0) {
      return {
        ok: false,
        error: 'invalid_recipient',
        message: 'recipient_address is required and must be a valid email address.',
      };
    }
    const recipient = normalizeEmail(body.recipient_address);
    if (!recipient) {
      return {
        ok: false,
        error: 'invalid_recipient',
        message: 'recipient_address must be a valid email address (catch-all wildcards are not allowed).',
      };
    }
    patch.recipient_address = recipient;
  }

  if (body.allowed_origins !== undefined) {
    const origins = parseOriginsInput(body.allowed_origins);
    if (!origins.ok) return origins;
    patch.allowed_origins = origins.value;
  }

  if (body.success_redirect !== undefined) {
    if (body.success_redirect === null || body.success_redirect === '') {
      patch.success_redirect = null;
    } else if (typeof body.success_redirect !== 'string') {
      return {
        ok: false,
        error: 'invalid_redirect',
        message: 'success_redirect must be an http(s) URL or null.',
      };
    } else {
      const trimmed = body.success_redirect.trim();
      if (trimmed.length === 0) {
        patch.success_redirect = null;
      } else {
        if (/[\x00-\x1f\x7f]/.test(trimmed)) {
          return {
            ok: false,
            error: 'invalid_redirect',
            message: 'success_redirect must be a single-line http(s) URL.',
          };
        }
        let url: URL;
        try {
          url = new URL(trimmed);
        } catch {
          return {
            ok: false,
            error: 'invalid_redirect',
            message: 'success_redirect must be an http(s) URL (e.g. https://example.com/thanks).',
          };
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          return {
            ok: false,
            error: 'invalid_redirect',
            message: 'success_redirect must use http:// or https://.',
          };
        }
        if (trimmed.length > MAX_REDIRECT_LENGTH) {
          return {
            ok: false,
            error: 'invalid_redirect',
            message: `success_redirect must be at most ${MAX_REDIRECT_LENGTH} characters.`,
          };
        }
        patch.success_redirect = trimmed;
      }
    }
  }

  if (body.email_field !== undefined) {
    if (typeof body.email_field !== 'string' || !EMAIL_FIELD_PATTERN.test(body.email_field.trim())) {
      return {
        ok: false,
        error: 'invalid_email_field',
        message:
          'email_field must be a simple field key (letters, digits, _ or -, starting with a letter; e.g. "email").',
      };
    }
    patch.email_field = body.email_field.trim();
  }

  if (body.inbox_tag !== undefined) {
    if (typeof body.inbox_tag !== 'string') {
      return {
        ok: false,
        error: 'invalid_inbox_tag',
        message: 'inbox_tag must be a string such as "form-contact" (or "" to disable tagging).',
      };
    }
    const trimmed = body.inbox_tag.trim();
    if (trimmed.length === 0) {
      // Explicit empty = no auto-tagging for this form (notifications carry no
      // X-DinoMail-Form-Tag header and ingest adds nothing).
      patch.inbox_tag = '';
    } else {
      if (trimmed.length > MAX_INBOX_TAG_LENGTH) {
        return {
          ok: false,
          error: 'invalid_inbox_tag',
          message: `inbox_tag must be at most ${MAX_INBOX_TAG_LENGTH} characters.`,
        };
      }
      const normalized = normalizeTag(trimmed);
      if (normalized === null) {
        return {
          ok: false,
          error: 'invalid_inbox_tag',
          message:
            'inbox_tag must contain at least one character in a-z, 0-9, dot, dash or underscore (e.g. "form-contact").',
        };
      }
      patch.inbox_tag = normalized;
    }
  }

  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      return {ok: false, error: 'invalid_active', message: 'active must be a boolean.'};
    }
    patch.active = body.active;
  }

  if (body.store_submissions !== undefined) {
    if (typeof body.store_submissions !== 'boolean') {
      return {
        ok: false,
        error: 'invalid_store_submissions',
        message: 'store_submissions must be a boolean.',
      };
    }
    patch.store_submissions = body.store_submissions;
  }

  if (!options.partial) {
    // Optional custom token: `public_token` (canonical) or `slug` (alias).
    const rawToken = body.public_token !== undefined ? body.public_token : body.slug;
    if (
      body.public_token !== undefined &&
      body.slug !== undefined &&
      typeof body.public_token === 'string' &&
      typeof body.slug === 'string' &&
      body.public_token.trim().length > 0 &&
      body.slug.trim().length > 0 &&
      body.public_token.trim() !== body.slug.trim()
    ) {
      return {
        ok: false,
        error: 'invalid_public_token',
        message: 'public_token and slug disagree; send only one of them.',
      };
    }
    const token = validateCustomToken(rawToken);
    if (!token.ok) return token;
    patch.public_token = token.value;
  }

  return {ok: true, value: patch};
}

// ---------------------------------------------------------------------------
// Public submission payload
// ---------------------------------------------------------------------------

/** True when a honeypot value counts as "filled in" by a bot. */
export function isHoneypotFilled(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value === 'boolean') return value;
  return String(value).trim().length > 0;
}

export interface ParsedFields {
  /** Flat fields, `_gotcha` excluded, order preserved. */
  fields: FieldEntry[];
  /** True when the `_gotcha` honeypot field was non-empty. */
  honeypot: boolean;
}

/** Normalizes one submitted key/value pair; returns a failure for non-flat data. */
export function normalizeFieldValue(
  key: string,
  value: unknown,
): ValidationResult<string> {
  if (typeof value === 'string') return {ok: true, value};
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return {ok: false, error: 'invalid_field', field: key, message: `"${key}" must be a finite number.`};
    }
    return {ok: true, value: String(value)};
  }
  if (typeof value === 'boolean') return {ok: true, value: value ? 'true' : 'false'};
  if (value === null) return {ok: true, value: ''};
  return {
    ok: false,
    error: 'invalid_field',
    field: key,
    message: `"${key}" must be a flat string, number or boolean.`,
  };
}

/**
 * Validates the flat field object of a JSON body. Caps: 50 fields (excluding
 * `_gotcha`), key <= 100 chars, value <= 5000 chars.
 */
export function normalizeJsonFields(raw: Record<string, unknown>): ValidationResult<ParsedFields> {
  const keys = Object.keys(raw);
  const fieldKeys = keys.filter(key => key !== '_gotcha');
  if (fieldKeys.length > MAX_FIELDS) {
    return {
      ok: false,
      error: 'too_many_fields',
      message: `At most ${MAX_FIELDS} fields are allowed per submission.`,
    };
  }
  const fields: FieldEntry[] = [];
  for (const key of keys) {
    if (key === '_gotcha') continue;
    if (key.trim().length === 0 || key !== key.trim() || key.length > MAX_FIELD_KEY || /[\x00-\x1f\x7f]/.test(key)) {
      return {
        ok: false,
        error: 'invalid_field',
        message: `Field names must be 1–${MAX_FIELD_KEY} printable characters without surrounding spaces.`,
      };
    }
    const normalized = normalizeFieldValue(key, raw[key]);
    if (!normalized.ok) return normalized;
    if (normalized.value.length > MAX_FIELD_VALUE) {
      return {
        ok: false,
        error: 'field_too_long',
        field: key,
        message: `"${key}" is longer than ${MAX_FIELD_VALUE} characters.`,
      };
    }
    fields.push({key, value: normalized.value});
  }
  return {ok: true, value: {fields, honeypot: isHoneypotFilled(raw._gotcha)}};
}

/** Same limits for a parsed `application/x-www-form-urlencoded` body. */
export function normalizeFormFields(params: URLSearchParams): ValidationResult<ParsedFields> {
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [key, value] of params.entries()) {
    // Duplicate keys: first value wins (URLSearchParams appends in order).
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push([key, value]);
  }
  const fieldEntries = entries.filter(([key]) => key !== '_gotcha');
  if (fieldEntries.length > MAX_FIELDS) {
    return {
      ok: false,
      error: 'too_many_fields',
      message: `At most ${MAX_FIELDS} fields are allowed per submission.`,
    };
  }
  const fields: FieldEntry[] = [];
  for (const [key, value] of fieldEntries) {
    if (key.trim().length === 0 || key !== key.trim() || key.length > MAX_FIELD_KEY || /[\x00-\x1f\x7f]/.test(key)) {
      return {
        ok: false,
        error: 'invalid_field',
        message: `Field names must be 1–${MAX_FIELD_KEY} printable characters without surrounding spaces.`,
      };
    }
    if (value.length > MAX_FIELD_VALUE) {
      return {
        ok: false,
        error: 'field_too_long',
        field: key,
        message: `"${key}" is longer than ${MAX_FIELD_VALUE} characters.`,
      };
    }
    fields.push({key, value});
  }
  const gotcha = params.get('_gotcha');
  return {ok: true, value: {fields, honeypot: isHoneypotFilled(gotcha)}};
}

export interface VisitorIdentity {
  email: string;
  name: string | null;
}

/**
 * Requires a valid visitor email. The configured `email_field` is authoritative
 * when it is present and non-empty; `email` is accepted as a fallback when a
 * form uses a different field name. `visitor_name` comes from `name`,
 * `full_name` or `nume`, whichever is first non-empty.
 */
export function extractVisitor(
  fields: readonly FieldEntry[],
  emailField: string,
): ValidationResult<VisitorIdentity> {
  const find = (key: string): string => {
    const entry = fields.find(field => field.key === key);
    return entry ? entry.value.trim() : '';
  };

  let rawEmail = find(emailField);
  let sourceField = emailField;
  if (rawEmail.length === 0 && emailField !== 'email') {
    rawEmail = find('email');
    sourceField = 'email';
  }
  if (rawEmail.length === 0) {
    return {
      ok: false,
      error: 'invalid_email',
      message: `A valid visitor email is required in "${emailField}".`,
    };
  }
  const email = normalizeEmail(rawEmail);
  if (!email) {
    return {
      ok: false,
      error: 'invalid_email',
      message: `"${sourceField}" must be a valid email address.`,
    };
  }

  let name: string | null = null;
  for (const key of ['name', 'full_name', 'nume']) {
    const candidate = find(key);
    if (candidate.length > 0) {
      name = candidate.slice(0, MAX_VISITOR_NAME);
      break;
    }
  }
  return {ok: true, value: {email, name}};
}

// ---------------------------------------------------------------------------
// Request content negotiation (public endpoint)
// ---------------------------------------------------------------------------

export type RequestKind = 'json' | 'form';

/** Maps Content-Type to the accepted public request kinds; null = unsupported. */
export function requestKind(contentType: string | undefined): RequestKind | null {
  const media = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (media === 'application/json') return 'json';
  if (media === 'application/x-www-form-urlencoded') return 'form';
  return null;
}

/**
 * True when the client explicitly prefers JSON: `Accept` names
 * `application/json` (or a `+json` media type). Browser form posts send
 * `text/html,…` and fetch callers that want JSON send `Accept: application/json`.
 */
export function acceptsJson(accept: string | undefined): boolean {
  if (!accept) return false;
  for (const part of accept.split(',')) {
    const [media, ...params] = part.trim().toLowerCase().split(';');
    const type = (media ?? '').trim();
    if (type !== 'application/json' && !type.endsWith('+json')) continue;
    const q = params.find(param => param.trim().startsWith('q='));
    if (q && Number(q.trim().slice(2)) === 0) continue;
    return true;
  }
  return false;
}
