/**
 * AccountAvatar — a mailbox's uploaded profile image, with initials fallback.
 *
 * The image is served by `GET /api/mail/sender-avatar?email=…` (the same
 * session-guarded resolver the mail list uses: an internal account resolves to
 * its uploaded identity image; 404 falls back to initials). The initials are
 * always rendered underneath so there is never an empty circle, and a failed or
 * slow image simply leaves them visible.
 *
 * Used by Admin → Mailboxes (list + detail), Admin → Accounts, and the topbar
 * account switcher / account menu. `cacheBust` is appended as `&v=` so a fresh
 * upload in Settings → Signature appears on the next refresh even while the
 * browser still has the previous URL cached.
 */
import {useEffect, useState, type CSSProperties} from 'react';
import './account-avatar.css';

export function accountInitials(name: string | undefined, email: string): string {
  const source = (name ?? '').trim() || email.trim();
  const local = email.includes('@') ? email.slice(0, email.indexOf('@')) : email;
  const words = source.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase() || local.slice(0, 2).toUpperCase();
  }
  const one = (words[0] ?? local).replace(/[^a-zA-Z0-9]/g, '');
  return (one.slice(0, 2) || '··').toUpperCase();
}

interface AccountAvatarProps {
  email: string;
  name?: string;
  /** Square size in CSS pixels. */
  size?: number;
  /** Border radius; defaults to a circle. */
  radius?: number | string;
  /** Extra classes (e.g. `av ax-head-avatar`, `avatar`). */
  className?: string;
  style?: CSSProperties;
  /** Changes the image URL (`&v=<cacheBust>`) so a fresh upload is fetched. */
  cacheBust?: string | number;
  title?: string;
}

export function AccountAvatar({
  email,
  name,
  size = 30,
  radius = '50%',
  className,
  style,
  cacheBust,
  title,
}: AccountAvatarProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const normalized = email.trim().toLowerCase();
  // internal=1: only the account's own uploaded image; 404 falls back to
  // initials (never a Gravatar or the domain favicon, which for internal
  // mailboxes would all look the same).
  const src = `/api/mail/sender-avatar?email=${encodeURIComponent(normalized)}&internal=1${
    cacheBust !== undefined && cacheBust !== '' ? `&v=${encodeURIComponent(String(cacheBust))}` : ''
  }`;

  useEffect(() => {
    setLoaded(false);
    setFailed(false);
  }, [normalized, cacheBust]);

  const initials = accountInitials(name, email);
  return (
    <span
      className={`ac-av${className ? ` ${className}` : ''}`}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        fontSize: Math.max(8, Math.round(size * 0.38)),
        ...style,
      }}
      title={title}
      aria-hidden="true"
      data-account-avatar={email}>
      <span className="ac-av-initials">{initials}</span>
      {!failed ? (
        <img
          className="ac-av-img"
          src={src}
          alt=""
          draggable={false}
          style={{opacity: loaded ? 1 : 0}}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      ) : null}
    </span>
  );
}
