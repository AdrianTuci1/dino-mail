/**
 * Errors the send endpoints translate into JSON responses.
 *
 * Client-facing messages are written for an operator: they name what to fix
 * and never embed credentials.
 */

import {ResendError} from './resend.js';

export class SendApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SendApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export interface ApiErrorResponse {
  status: number;
  body: Record<string, unknown> & {error: string; message: string};
}

/** Maps a thrown error to a safe JSON error response. */
export function toApiError(error: unknown): ApiErrorResponse {
  if (error instanceof SendApiError) {
    return {status: error.status, body: {error: error.code, message: error.message, ...error.extra}};
  }
  if (error instanceof ResendError) {
    const clientProblem =
      error.code === 'invalid_api_key' ||
      error.status === 400 ||
      error.status === 401 ||
      error.status === 403;
    return {
      status: clientProblem ? 400 : 502,
      body: {error: error.code, message: error.message},
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {status: 500, body: {error: 'internal_error', message}};
}
