/**
 * Compose-with-attachments endpoint.
 *
 *   POST /api/mail/send-with-attachments
 *   body: {to, cc?, bcc?, subject, text, attachments?[], html?}
 *   attachments: [{filename, mimeType, contentBase64}]  (max 10 files, 5 MB total)
 *   returns: {provider, id} (+ messageId when the provider returns one)
 *
 * Kept out of mail/routes.ts (mounted only from the Node entry, shared with the
 * sending/store work) so the attachment API can be mounted from server/app.ts
 * next to the other Hono routers. The guard is the same `requireRole` matrix the
 * mail routes use, applied per route: AUTH_DISABLED=1 resolves as owner in dev.
 */

import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from '../env.js';
import {requireRole} from '../roles.js';
import type {AppVariables} from '../roles.js';
import {persistOutgoingAttachments} from './attachments.js';
import {normalizeAttachments} from './send/attachments.js';
import {SendApiError, toApiError} from './send/errors.js';
import {parseRecipients, sendMail} from './send/index.js';
import {actingAccount} from './routes.js';

type SendRoutesEnv = {Bindings: AppEnv; Variables: AppVariables};

export const sendRoutes = new Hono<SendRoutesEnv>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new SendApiError(400, 'invalid_request', `"${field}" must be a string.`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new SendApiError(400, 'invalid_request', `"${field}" must be a string when present.`);
  }
  return value;
}

sendRoutes.post('/api/mail/send-with-attachments', requireRole('mailboxes.read'), async c => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_json', message: 'The request body must be JSON.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_request', message: 'The request body must be a JSON object.'}, 400);
  }

  try {
    // Recipients first: a typo should fail before we touch 7 MB of base64.
    const to = requiredString(body.to, 'to');
    parseRecipients(to, 'to');
    const cc = optionalString(body.cc, 'cc');
    if (cc !== undefined && cc.trim().length > 0) parseRecipients(cc, 'cc');
    const bcc = optionalString(body.bcc, 'bcc');
    if (bcc !== undefined && bcc.trim().length > 0) parseRecipients(bcc, 'bcc');

    const subject = requiredString(body.subject, 'subject');
    const text = requiredString(body.text, 'text');
    const html = optionalString(body.html, 'html');
    const attachments = normalizeAttachments(body.attachments);

    const account = actingAccount(c);
    const result = await sendMail({
      to,
      ...(cc && cc.trim().length > 0 ? {cc} : {}),
      ...(bcc && bcc.trim().length > 0 ? {bcc} : {}),
      subject,
      text,
      ...(html && html.length > 0 ? {html} : {}),
      attachments,
    }, {accountId: account.id, fromAddress: account.email});

    // The Sent copy itself is written by sendMail(); link its attachments to the
    // content-addressed store so the reader can list/download them without
    // re-parsing the Sent MIME. Best-effort: the response is the send result.
    if (attachments.length > 0) {
      try {
        await persistOutgoingAttachments(result.id, account.id, attachments, c.env);
      } catch (error) {
        console.error('[mail] outgoing attachments not stored, Sent copy kept as raw MIME:', error);
      }
    }

    return c.json(result);
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    const {status, body: errorBody} = toApiError(error);
    return c.json(errorBody, status as 400);
  }
});
