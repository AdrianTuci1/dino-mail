/**
 * Centered result modal for a one-time invite or password-reset link.
 *
 * Shared by Admin → Mailboxes (drawer Invite / Reset password) and
 * Admin → Accounts so both surfaces tell the same, accurate story:
 *
 *   - `emailSent` is true when the configured outbound provider accepted the
 *     message (Resend in production, or an SMTP relay on a self-hosted install);
 *     `emailProvider` names it so the copy can say what actually happened.
 *   - when no provider delivered it, the copy says so and asks the admin to
 *     share the link instead of claiming an email was or was not sent.
 *   - the link is clickable and offered as Copy link / Open link, with a
 *     Dismiss button. It is shown once; the modal is the record of the last
 *     action.
 */

import {useEffect, useRef, useState, type ReactNode} from 'react';
import {Check, Copy, ExternalLink, KeyRound, UserPlus} from 'lucide-react';
import {Modal} from './Modal';

/** One-time link returned by the invite / password-reset endpoints. */
export interface AccountLinkState {
  kind: 'invite' | 'reset';
  email: string;
  url: string;
  /** True only when the configured outbound provider accepted the message. */
  emailSent: boolean;
  /** Provider that delivered it (`resend` / `smtp`), null when nothing was sent. */
  emailProvider?: 'resend' | 'smtp' | null;
  /** ISO timestamp (24h TTL); empty when the server did not return one. */
  expiresAt: string;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the
 * async Clipboard API is unavailable (non-secure contexts, headless browsers).
 */
export async function copyText(text: string): Promise<boolean> {
  if (text.length === 0) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the selection-based fallback
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function statusCopy(link: AccountLinkState): string {
  if (!link.emailSent) {
    return `No email was sent — copy the link below and share it with ${link.email} yourself.`;
  }
  if (link.emailProvider === 'resend') {
    return `Resend sent this link to ${link.email}. You can also copy or open it below.`;
  }
  if (link.emailProvider === 'smtp') {
    return `The SMTP relay sent this link to ${link.email}. You can also copy or open it below.`;
  }
  return `An email with this link was sent to ${link.email} via your configured sending provider. You can also copy or open it below.`;
}

function expiryLabel(expiresAt: string): string {
  if (!expiresAt) return '';
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return '';
  return ` Expires ${date.toLocaleString()}.`;
}

interface AccountLinkModalProps {
  link: AccountLinkState;
  onDismiss: () => void;
}

export function AccountLinkModal({link, onDismiss}: AccountLinkModalProps) {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  async function copy(): Promise<void> {
    const ok = await copyText(link.url);
    setCopied(ok ? 'ok' : 'fail');
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setCopied('idle');
      timer.current = null;
    }, 1800);
  }

  const title = link.kind === 'invite' ? 'Invite link ready' : 'Password reset link ready';
  const icon: ReactNode =
    link.kind === 'invite' ? (
      <UserPlus size={16} strokeWidth={1.8} aria-hidden />
    ) : (
      <KeyRound size={16} strokeWidth={1.8} aria-hidden />
    );

  return (
    <Modal
      name="account-link"
      title={title}
      subtitle={`One-time ${link.kind === 'invite' ? 'invite' : 'password reset'} link for ${link.email}`}
      badges={<span className="modal-icon" aria-hidden>{icon}</span>}
      size="sm"
      onClose={onDismiss}
      footer={
        <>
          <button
            type="button"
            className="btn primary sm"
            data-action="copy-link"
            disabled={link.url.length === 0}
            onClick={() => void copy()}>
            {copied === 'ok' ? (
              <>
                <Check size={13} strokeWidth={1.8} aria-hidden />
                Copied
              </>
            ) : (
              <>
                <Copy size={13} strokeWidth={1.7} aria-hidden />
                Copy link
              </>
            )}
          </button>
          <a
            className="btn secondary sm"
            data-action="open-link"
            href={link.url || '#'}
            target="_blank"
            rel="noreferrer"
            aria-disabled={link.url.length === 0}
            style={link.url.length === 0 ? {pointerEvents: 'none', opacity: 0.45} : undefined}>
            <ExternalLink size={13} strokeWidth={1.7} aria-hidden />
            Open link
          </a>
          <div className="spacer" />
          <button type="button" className="btn ghost sm" data-action="dismiss" onClick={onDismiss}>
            Dismiss
          </button>
        </>
      }>
      <div className="link-result">
        <div className="link-result-status">
          <span
            className={`badge ${link.emailSent ? 'ok' : 'warn'}`}
            data-badge="email-sent"
            data-email-sent={link.emailSent ? 'true' : 'false'}
            data-email-provider={link.emailProvider ?? ''}>
            {link.emailSent ? 'email sent' : 'email not sent'}
          </span>
          <span style={{fontSize: 12, color: 'var(--ink2)', lineHeight: 1.5}}>
            {statusCopy(link)}
          </span>
        </div>

        <div className="link-box">
          <div className="tiny" style={{fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase'}}>
            One-time link
          </div>
          {link.url.length > 0 ? (
            <a className="link-url" data-link-url href={link.url} target="_blank" rel="noreferrer">
              {link.url}
            </a>
          ) : (
            <code className="link-url" data-link-url>
              link unavailable
            </code>
          )}
        </div>

        <div className="tiny" style={{lineHeight: 1.55}}>
          Valid 24 hours, single use. Opening it signs the account in after the new password is
          set.{expiryLabel(link.expiresAt)}
        </div>

        {copied === 'fail' ? (
          <div style={{fontSize: 11.5, color: 'var(--error)'}}>
            Could not copy automatically — select the link above and copy it by hand.
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
