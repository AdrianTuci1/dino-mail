/**
 * Sending-side branding: resolves an account's sender identity and applies it to
 * one outgoing message (From display name + text/HTML signature footer).
 *
 * Exported separately from `send/index.ts` so every outbound path that bypasses
 * `sendMail` (today: the Agent API reply in `agent/reply.ts`) can apply the
 * exact same rules with two calls:
 *
 *   const branding = resolveIdentityForSend(accountId, fromAddress);
 *   const prepared = prepareOutgoing(message, branding);
 *
 * Rules (documented with examples in docs/send.md):
 *   - From becomes `"Display Name" <address>` / `Display Name <address>` when a
 *     display name is configured (DB row overrides MAIL_FROM_NAME); the raw MIME
 *     header is RFC 2047 encoded for non-ASCII names, the provider payload keeps
 *     the UTF-8 name so Resend/nodemailer encode it themselves.
 *   - text/plain gets `\n\n-- \n<signatureText>` appended when signatureText is
 *     set (skipped when the body already ends with that block).
 *   - text/html gets the branded `<div data-dino-mail-signature …>` block — avatar
 *     `<img>` when an image exists, bold display name first line, remaining
 *     lines escaped with `<br>`, muted colour and a border-top separator, inline
 *     styles only. Only when the message already has an HTML part.
 *   - No signature and no avatar (and no display name): the message is returned
 *     byte-for-byte unchanged, exactly as before this feature existed.
 *
 * The footer is added at send time; the composer and drafts never contain it.
 */

import {readEnv} from '../../env.js';
import {defaultAccount} from '../db.js';
import {getIdentity} from '../../branding/store.js';
import {normalizeDisplayName, normalizeSignatureText} from '../../branding/store.js';
import type {OutgoingAttachment} from './attachments.js';
import {formatFrom, formatFromHeader} from './mime.js';

/** Resolved branding for one send. */
export interface SendBranding {
  /** Account whose identity was resolved (the Sent copy's owner). */
  accountId: string;
  /** Effective From display name ('' means plain address). */
  displayName: string;
  /** Effective signature/footer text ('' means none). */
  signatureText: string;
  /** Absolute versioned avatar URL, or null when no image is configured. */
  avatarUrl: string | null;
  /** From address without a display name. */
  fromAddress: string;
  /** Raw-MIME From header value (RFC 2047-safe). */
  fromHeader: string;
  /** Provider payload From value (UTF-8 display name for Resend/nodemailer). */
  from: string;
  /** True when a footer (text signature and/or HTML brand block) applies. */
  hasFooter: boolean;
}

/** The subset of `Outgoing` the branding layer needs (keeps this file cycle-free). */
export interface OutgoingLike {
  to: string;
  cc?: string;
  bcc?: string;
  /** Optional Reply-To; passed through untouched (branding never sets it). */
  replyTo?: string;
  /** Optional custom headers; passed through untouched (branding never sets them). */
  headers?: Record<string, string>;
  subject: string;
  text: string;
  html?: string;
  attachments?: readonly OutgoingAttachment[];
}

/** A message after branding, plus the From values for the provider and raw MIME. */
export interface PreparedOutgoing<M extends OutgoingLike> {
  /** Message with the signature/footer appended (same object fields otherwise). */
  message: M;
  /** Provider payload From (`Display Name <address>` or plain address). */
  from: string;
  /** Raw-MIME From header value (RFC 2047-safe). */
  fromHeader: string;
  /** From address only — stored as `messages.from_email`. */
  fromAddress: string;
  /** Display name ('' when none) — stored as `messages.from_name`. */
  fromName: string;
}

/** Public origin used for the avatar URL in HTML signatures. */
function appOrigin(): string {
  const configured = readEnv(undefined, 'APP_URL');
  if (configured && configured.trim().length > 0) return configured.trim().replace(/\/+$/, '');
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const port = proc?.env?.PORT && proc.env.PORT.length > 0 ? proc.env.PORT : '3000';
  return `http://localhost:${port}`;
}

/**
 * Splits `Display Name <address>` when an operator put a name into MAIL_FROM /
 * the stored from address; a plain address passes through untouched. An identity
 * display name, when set, wins over the embedded one.
 */
function splitFromAddress(value: string): {address: string; displayName: string} {
  const trimmed = value.trim();
  const match = /^(.*?)\s*<([^<>]+)>\s*$/.exec(trimmed);
  if (!match) return {address: trimmed, displayName: ''};
  const name = (match[1] ?? '').trim().replace(/^"(.*)"$/, '$1').trim();
  return {address: (match[2] ?? '').trim(), displayName: name};
}

/**
 * Resolves the branding identity of the account that is sending.
 *
 * `accountId` is the acting/sending account (defaults to the seeded account when
 * a caller omits it, e.g. the admin test send); `fromAddress` is the From address
 * the send pipeline already resolved (the account email in production).
 */
export function resolveIdentityForSend(
  accountId: string | undefined,
  fromAddress: string,
): SendBranding {
  const resolvedAccountId =
    accountId && accountId.length > 0 ? accountId : defaultAccount.id;
  const identity = getIdentity(resolvedAccountId);
  const parsed = splitFromAddress(fromAddress);
  const displayName = identity.displayName || parsed.displayName;
  const address = parsed.address || fromAddress.trim();
  const hasAvatar =
    identity.avatarBytes !== null &&
    identity.avatarMime !== null &&
    identity.avatarBytes.byteLength > 0;
  // Every save bumps updated_at, so this is the cache-busting version of the
  // public avatar URL; when an avatar exists the row always has an updated_at.
  const avatarUrl =
    hasAvatar && identity.updatedAt !== null
      ? `${appOrigin()}/api/branding/avatar?v=${identity.updatedAt}`
      : null;
  const signatureText = identity.signatureText;
  return {
    accountId: resolvedAccountId,
    displayName,
    signatureText,
    avatarUrl,
    fromAddress: address,
    fromHeader: formatFromHeader(displayName, address),
    from: formatFrom(displayName, address),
    hasFooter: signatureText.length > 0 || hasAvatar,
  };
}

/** Escapes text for HTML element content and double-quoted attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Appends the plain-text signature block: `\n\n-- \n<signatureText>`.
 *
 * Skipped when the body already ends with the exact same block (a client that
 * already carries the signature, or a message re-sent through the pipeline), so
 * nothing is ever appended twice. Bodies without a signature are returned as-is.
 */
export function appendTextSignature(text: string, signatureText: string): string {
  const signature = normalizeSignatureText(signatureText);
  if (signature.length === 0) return text;
  const normalized = text.replace(/\r\n?/g, '\n');
  const block = `\n\n-- \n${signature}`;
  const end = normalized.replace(/\s+$/, '');
  if (end === `-- \n${signature}` || end.endsWith(block)) return text;
  const base = normalized.replace(/\n+$/, '');
  return base.length > 0 ? `${base}${block}` : `-- \n${signature}`;
}

/**
 * Builds the branded HTML signature block (inline styles only, no external CSS,
 * safe for Gmail / Apple Mail / Outlook):
 *
 *   <div data-dino-mail-signature style="border-top:…;color:#5C5C5E;…">
 *     [<table> avatar 44×44 + ] <div><b>Display Name</b></div>
 *                              <div>signature line 1<br>signature line 2</div>
 *   </div>
 *
 * The avatar `<img>` is present only when an image exists; the block without an
 * avatar still carries the bold display name and escaped signature lines.
 */
export function buildHtmlSignature(
  input: Pick<SendBranding, 'displayName' | 'signatureText' | 'avatarUrl'>,
): string {
  const displayName = normalizeDisplayName(input.displayName);
  const signature = normalizeSignatureText(input.signatureText);
  const lines = signature.length > 0 ? signature.split('\n') : [];

  const textParts: string[] = [];
  if (displayName.length > 0) {
    textParts.push(
      `<div style="font-weight:700;color:#141414;font-size:14px;line-height:1.35;">${escapeHtml(displayName)}</div>`,
    );
  }
  if (lines.length > 0) {
    textParts.push(
      `<div${displayName.length > 0 ? ' style="margin-top:3px;"' : ''}>${lines.map(escapeHtml).join('<br>')}</div>`,
    );
  }
  const textHtml = textParts.join('');

  const avatarUrl = input.avatarUrl;
  let inner: string;
  if (avatarUrl) {
    const avatarCell =
      `<td style="vertical-align:top;padding:0 12px 0 0;">` +
      `<img src="${escapeHtml(avatarUrl)}" width="44" height="44" alt="${escapeHtml(displayName || 'Profile image')}" ` +
      `style="display:block;width:44px;height:44px;border-radius:8px;border:0;outline:none;text-decoration:none;" />` +
      `</td>`;
    const textCell = textHtml.length > 0 ? `<td style="vertical-align:top;">${textHtml}</td>` : '';
    inner =
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">` +
      `<tr>${avatarCell}${textCell}</tr></table>`;
  } else {
    inner = textHtml;
  }

  return (
    `<div data-dino-mail-signature style="margin-top:24px;padding-top:14px;border-top:1px solid #E7E7E9;` +
    `color:#5C5C5E;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;` +
    `font-size:13px;line-height:1.5;">${inner}</div>`
  );
}

/**
 * Appends the branded HTML block to an existing HTML body. A full document gets
 * the block inserted before `</body>`; a fragment gets it appended. Skipped when
 * the HTML already ends with the same block.
 */
export function appendHtmlSignature(html: string, branding: SendBranding): string {
  const block = buildHtmlSignature(branding);
  if (html.trimEnd().endsWith(block)) return html;
  const bodyClose = /<\/body>/i;
  const index = html.search(bodyClose);
  if (index >= 0) return `${html.slice(0, index)}\n${block}\n${html.slice(index)}`;
  return `${html}\n${block}`;
}

/**
 * Applies the resolved identity to one outgoing message: From + footer. Pure
 * apart from nothing — the caller decides what to do with the result. Messages
 * without a footer keep their text/html byte-for-byte.
 */
export function prepareOutgoing<M extends OutgoingLike>(
  message: M,
  branding: SendBranding,
): PreparedOutgoing<M> {
  let text = message.text;
  let html = message.html;
  if (branding.hasFooter) {
    text = appendTextSignature(text, branding.signatureText);
    if (typeof html === 'string' && html.length > 0) {
      html = appendHtmlSignature(html, branding);
    }
  }
  const branded: M = {
    ...message,
    text,
    ...(html !== undefined ? {html} : {}),
  };
  return {
    message: branded,
    from: branding.from,
    fromHeader: branding.fromHeader,
    fromAddress: branding.fromAddress,
    fromName: branding.displayName,
  };
}
