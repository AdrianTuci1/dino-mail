import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  ACCOUNT_SWITCHED_EVENT,
  addMessageTag,
  deleteMessage,
  emptyTrash,
  fetchFolders,
  fetchMessage,
  folderIsVisible,
  folderPermissionFrom,
  moveMessage,
  normalizeMailTag,
  removeMessageTag,
  searchMail,
  setMessageFlags,
  type ApiFolders,
  type ApiMail,
  type MailFolderKey,
} from '../api';
import {
  attachmentDownloadUrl,
  fetchMessageAttachments,
  fetchThread,
  formatBytes,
  forwardPrefill,
  replyPrefill,
  visibleAttachments,
  type MailAttachmentInfo,
  type ComposePrefill,
  type MailThread,
  type MailThreadMessage,
} from '../mail-extra';
import {IDENTITY_CHANGED_EVENT} from '../settings-api';
import {fetchDraft, type ComposeDraftPrefill} from '../compose-api';
import {Modal} from '../Modal';
import '../mail-view.css';
import '../mail-mobile.css';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  CalendarDays,
  Check,
  Download,
  FolderInput,
  Forward,
  Mail,
  MailCheck,
  Minus,
  Paperclip,
  Reply,
  RotateCw,
  Star,
  StarOff,
  Tag,
  Trash2,
  X,
} from 'lucide-react';

const FOLDER_LABELS: Record<string, string> = {
  inbox: 'Inbox',
  starred: 'Starred',
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

const COLORS = ['#E9EEF7', '#EFEAE3', '#E7F0E9', '#F1E9EF'];
const MOVE_TARGETS: MailFolderKey[] = ['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash'];
/** Messages requested per list page (server allows 1..200; default stays 100). */
const PAGE_SIZE = 50;
/** Server-side upper bound for one page (used when refreshing a loaded window). */
const MAX_PAGE_SIZE = 200;
/** Settings → Mail: single-column Gmail-like list vs. list + reading pane. */
type MailLayout = 'gmail' | 'split';
const MAIL_PREFS_EVENT = 'dino-mail:mail-prefs-changed';
const MAIL_LAYOUT_CACHE_PREFIX = 'dino-mail:mail-layout:';
const GMAIL_LAYOUT: MailLayout = 'gmail';
/** The layout the server reports when an account has no saved preference. */
function asMailLayout(value: unknown): MailLayout | null {
  return value === 'gmail' || value === 'split' ? value : null;
}

/** Per-account cache so a reload paints the saved layout before `/api/settings/mail` answers. */
function readCachedMailLayout(accountId: string | null): MailLayout {
  try {
    const cached = window.localStorage.getItem(`${MAIL_LAYOUT_CACHE_PREFIX}${accountId ?? 'acting'}`);
    return asMailLayout(cached) ?? GMAIL_LAYOUT;
  } catch {
    return GMAIL_LAYOUT;
  }
}

function rememberMailLayout(accountId: string | null, layout: MailLayout): void {
  try {
    window.localStorage.setItem(`${MAIL_LAYOUT_CACHE_PREFIX}${accountId ?? 'acting'}`, layout);
  } catch {
    // Private mode / storage disabled: the server stays the source of truth.
  }
}

/** GET /api/settings/mail — the acting account's layout (null on failure). */
async function fetchMailLayout(): Promise<MailLayout | null> {
  try {
    const response = await fetch('/api/settings/mail');
    if (!response.ok) return null;
    const data = (await response.json()) as {layout?: unknown};
    return asMailLayout(data.layout);
  } catch {
    return null;
  }
}

/** A list response row as the server sends it (pagination + Gmail flags are additive). */
type ApiMailRow = ApiMail & {
  hasAttachments?: boolean;
  hasCalendar?: boolean;
};

type MailPageResult =
  | {
      ok: true;
      items: ApiMailRow[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    }
  | {ok: false; status: number; error: string; message: string};

/**
 * GET /api/mail/list?folder&tag&limit&offset — one page of a folder view.
 *
 * Kept local to Mail.tsx (instead of the older `fetchFolderMessages` helper in
 * api.ts) because pagination and the Gmail row flags are additive list fields
 * this screen owns. `total`/`hasMore` fall back gracefully against a server
 * that predates pagination (one capped page, no Load more).
 */
async function fetchMailPage(
  folder: string,
  tag: string | null,
  limit: number,
  offset: number,
): Promise<MailPageResult> {
  const params = new URLSearchParams({folder, limit: String(limit), offset: String(offset)});
  if (tag) params.set('tag', tag);
  try {
    const response = await fetch(`/api/mail/list?${params.toString()}`);
    const data = (await response.json().catch(() => null)) as
      | {
          items?: unknown;
          total?: unknown;
          limit?: unknown;
          offset?: unknown;
          hasMore?: unknown;
          error?: string;
          message?: string;
        }
      | null;
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: data?.error ?? `http_${response.status}`,
        message: data?.message ?? `Could not load this folder (HTTP ${response.status}).`,
      };
    }
    const rawItems = Array.isArray(data?.items) ? data.items : [];
    const items: ApiMailRow[] = rawItems
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map(item => {
        const rawTags = Array.isArray(item.tags) ? item.tags : [];
        const tags = [...new Set(rawTags.filter((tag): tag is string => typeof tag === 'string').map(tag => tag.trim().toLowerCase()).filter(Boolean))];
        return {...(item as unknown as ApiMail), tags} as ApiMailRow;
      });
    const parsedTotal = Number(data?.total);
    const total = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : items.length;
    const serverLimit = Number(data?.limit);
    const serverOffset = Number(data?.offset);
    const hasMore =
      typeof data?.hasMore === 'boolean' ? data.hasMore : offset + items.length < total;
    return {
      ok: true,
      items,
      total,
      limit: Number.isFinite(serverLimit) && serverLimit > 0 ? serverLimit : limit,
      offset: Number.isFinite(serverOffset) && serverOffset >= 0 ? serverOffset : offset,
      hasMore,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      message: 'Could not reach the mail store. Check that the server is running.',
    };
  }
}

// ---------------------------------------------------------------------------
// Batch actions (POST /api/mail/batch)
//
// The list's selection bar sends one request for every selected conversation
// instead of N per-message calls. The server validates the acting account,
// folder permissions, the 200-id cap and returns affected/changed/ignored
// counts; the client only ever sends ids it loaded from the current list.
// ---------------------------------------------------------------------------

type BatchAction =
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'
  | 'move'
  | 'delete'
  | 'archive'
  | 'spam'
  | 'trash';

interface BatchResponse {
  ok: true;
  action: BatchAction;
  /** Messages the action applied to (including ones already in that state). */
  affected: number;
  /** Messages that actually changed (flag flipped / folder moved). */
  changed: number;
  /** Ids that were unknown, cross-account or in an ungranted folder. */
  ignored: number;
  ignoredIds?: string[];
  folder?: MailFolderKey;
  account?: string;
}

type BatchOutcome =
  | {ok: true; data: BatchResponse}
  | {ok: false; status: number; error: string; message: string};

async function batchMail(input: {
  action: BatchAction;
  ids: string[];
  folder?: MailFolderKey;
}): Promise<BatchOutcome> {
  try {
    const response = await fetch('/api/mail/batch', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(input),
    });
    const data = (await response.json().catch(() => null)) as
      | (Partial<BatchResponse> & {error?: string; message?: string})
      | null;
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: data?.error ?? `http_${response.status}`,
        message:
          data?.message ?? `Could not apply the action to the selected conversations (HTTP ${response.status}).`,
      };
    }
    return {ok: true, data: data as BatchResponse};
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      message: 'Could not reach the mail store. Check that the server is running.',
    };
  }
}

/** Must match the mobile breakpoint in styles.css / mail-mobile.css. */
const MOBILE_QUERY = '(max-width: 900px)';

/**
 * True on the single-pane layout (tablet/phone): the list is full-width and a
 * conversation opens as a content-area reader with Back (topbar/sidebar kept).
 * On desktop the
 * three-pane layout keeps the reader visible next to the list.
 */
function useMobileViewport(): boolean {
  const [mobile, setMobile] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(MOBILE_QUERY).matches;
  });
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(MOBILE_QUERY);
    const onChange = () => setMobile(query.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return mobile;
}

function initialsOf(name: string): string {
  return (
    name
      .replace(/@.*$/, '')
      .split(/[\s._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(part => part[0]?.toUpperCase() ?? '')
      .join('') || '?'
  );
}

function colorFor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) % 9973;
  return COLORS[hash % COLORS.length] ?? '#E9EEF7';
}

/**
 * Thread messages as the reader receives them: the thread endpoint adds
 * `bodyHtml` (HTML body, null when none) and `tags`; both are optional so a
 * server that predates HTML rendering still type-checks and falls back to text.
 */
type MailThreadMessageView = MailThreadMessage & {
  bodyHtml?: string | null;
  tags?: string[];
};

type MailThreadView = Omit<MailThread, 'messages'> & {
  messages: MailThreadMessageView[];
};

// ---------------------------------------------------------------------------
// Sender avatars
//
// `GET /api/mail/sender-avatar?email=…` resolves the sender's image server-side
// (internal account avatar → Gravatar → domain favicon) and answers 404 when it
// knows none. The list/reader never wait for it: initials render immediately,
// the <img> loads asynchronously and disappears on error, so an offline or
// unknown sender gracefully stays on initials. Resolved URLs are cached per
// address and known misses are remembered briefly (skipped for the acting
// account so a freshly uploaded own avatar shows on the next visit).
// ---------------------------------------------------------------------------

const AVATAR_URL_CACHE = new Map<string, string>();
const AVATAR_MISSING_CACHE = new Map<string, number>();
const AVATAR_MISSING_TTL_MS = 20_000;

function senderAvatarUrl(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0 || !normalized.includes('@')) return null;
  const cached = AVATAR_URL_CACHE.get(normalized);
  if (cached) return cached;
  const url = `/api/mail/sender-avatar?email=${encodeURIComponent(normalized)}`;
  AVATAR_URL_CACHE.set(normalized, url);
  return url;
}

function avatarMissingRecently(email: string): boolean {
  const at = AVATAR_MISSING_CACHE.get(email);
  if (at === undefined) return false;
  if (Date.now() - at > AVATAR_MISSING_TTL_MS) {
    AVATAR_MISSING_CACHE.delete(email);
    return false;
  }
  return true;
}

type AvatarVariant = 'list' | 'reader' | 'thread';

/**
 * One sender avatar: initials on a soft colour, replaced by the resolved image
 * once it loads. `variant` picks the slot the surrounding layout expects (the
 * list row's `.av`, the reader's `.avatar` or the compact thread-summary slot).
 */
function SenderAvatar({
  name,
  email,
  seed,
  variant,
  selfEmail = null,
}: {
  name: string;
  email: string;
  seed?: string;
  variant: AvatarVariant;
  /** Acting account address: its misses are never cached so own uploads appear at once. */
  selfEmail?: string | null;
}) {
  const normalized = email.trim().toLowerCase();
  const isSelf =
    selfEmail !== null &&
    selfEmail.trim().length > 0 &&
    selfEmail.trim().toLowerCase() === normalized;
  const url = senderAvatarUrl(email);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [status, setStatus] = useState<'idle' | 'ok' | 'missing'>(() => {
    if (!url) return 'missing';
    if (!isSelf && avatarMissingRecently(normalized)) return 'missing';
    return 'idle';
  });
  // Only reset when the address actually changes. A fast (cached) image can
  // fire onLoad before passive effects run; an unconditional mount effect would
  // then wipe the `ok` state back to `idle` and leave the initials showing.
  const avatarKeyRef = useRef(normalized);

  useEffect(() => {
    if (avatarKeyRef.current === normalized) return;
    avatarKeyRef.current = normalized;
    if (!url) {
      setStatus('missing');
      return;
    }
    setStatus(!isSelf && avatarMissingRecently(normalized) ? 'missing' : 'idle');
  }, [url, normalized, isSelf]);

  // A cached image can be complete before React's onLoad fires (the same avatar
  // URL is often already loaded by the list row): adopt an already-loaded image
  // after commit so the initials never stay on top of an image that is ready.
  useEffect(() => {
    if (status !== 'idle') return;
    const img = imgRef.current;
    if (!img || !img.complete) return;
    if (img.naturalWidth > 0) {
      AVATAR_MISSING_CACHE.delete(normalized);
      setStatus('ok');
    } else {
      if (!isSelf) AVATAR_MISSING_CACHE.set(normalized, Date.now());
      setStatus('missing');
    }
  }, [status, normalized, isSelf]);

  const showImage = url !== null && status !== 'missing';
  const classes =
    variant === 'list'
      ? 'av mv-av'
      : variant === 'thread'
        ? 'av mv-av mv-av-thread'
        : 'avatar av mv-av mv-av-reader';
  return (
    <span
      className={`${classes}${status === 'ok' ? ' has-img' : ''}`}
      style={{background: colorFor(seed ?? (normalized || name)), color: '#33507A'}}
      data-avatar={status}>
      <span className="mv-av-initials" aria-hidden="true">
        {initialsOf(name || email)}
      </span>
      {showImage ? (
        <img
          ref={imgRef}
          className="mv-av-img"
          src={url}
          alt=""
          decoding="async"
          onLoad={() => {
            AVATAR_MISSING_CACHE.delete(normalized);
            setStatus('ok');
          }}
          onError={() => {
            if (!isSelf) AVATAR_MISSING_CACHE.set(normalized, Date.now());
            setStatus('missing');
          }}
        />
      ) : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Safe HTML email rendering
//
// HTML mail is untrusted input from the internet. It is never injected into the
// app DOM: a client-side sanitizer rebuilds it from an allowlist of tags and
// attributes into a fresh document, and the result is rendered inside a
// sandboxed iframe with its own stylesheet.
//
//   sanitizer   scripts, event handlers (on*), forms/inputs, nested frames,
//               objects/embeds, SVG/MathML, <link>/<meta>/<base>, javascript:
//               and other non-http(s) links are dropped; links become
//               target=_blank rel="noopener noreferrer nofollow"; remote images
//               are kept (so signature logos show by default); `cid:` images
//               resolve to the message's inline attachment endpoint; CSS is
//               stripped of @import/expression/behavior/javascript:/non-http
//               url(); HTML comments are dropped.
//   sandbox     sandbox="allow-same-origin allow-popups
//               allow-popups-to-escape-sandbox": no allow-scripts, no
//               allow-forms, no allow-top-navigation. Scripts cannot execute
//               even if one slipped through; links open in a new tab; the
//               parent can measure the frame for auto-height and the inline
//               cid images can use the session cookie.
//   isolation   Every email renders in its own document, so its CSS cannot
//               touch the app shell. Our base stylesheet keeps body text on
//               the theme tokens (--mv-* copied from the parent's CSS vars) and
//               sits after the email's own CSS, keeping base typography/colors
//               readable in light and dark themes.
// ---------------------------------------------------------------------------

/** Inline raster image types the server will serve with `?inline=1` (keep in sync). */
const INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

/** Tags kept in the sanitized email body (a conservative email-HTML allowlist). */
const ALLOWED_EMAIL_TAGS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br',
  'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'dfn',
  'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font', 'footer', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'ol',
  'p', 'pre', 'q', 's', 'samp', 'section', 'small', 'span', 'strike', 'strong', 'sub',
  'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'tt',
  'u', 'ul', 'var', 'wbr',
]);

/**
 * Tags removed together with their content. Unknown/inline tags outside this
 * list are unwrapped (their text survives); these are the ones that execute,
 * embed, navigate or submit something.
 */
const DROPPED_EMAIL_TAGS = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'svg', 'math',
  'template', 'noscript', 'link', 'meta', 'base', 'title', 'head', 'audio', 'video',
  'source', 'track', 'canvas', 'dialog', 'portal', 'map', 'area', 'param', 'xmp',
]);

/**
 * Attributes copied onto allowed elements. There is no `on*`, no `href`/`src`
 * here (handled per tag) and no `srcdoc`/`formaction`/`action`: an attribute
 * outside this set can never survive sanitization.
 */
const GLOBAL_EMAIL_ATTRS = new Set([
  'align', 'alt', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'class', 'color',
  'colspan', 'datetime', 'dir', 'face', 'height', 'id', 'lang', 'nowrap', 'role',
  'rowspan', 'scope', 'size', 'start', 'style', 'title', 'valign', 'width',
]);

/**
 * Base styles inside the iframe: a light email canvas with dark default text,
 * like Gmail/Apple Mail render authored HTML. The shell's own dark/light theme
 * never changes the email document, so senders that hard-code dark text (our own
 * signature, most newsletters) stay readable, and their own backgrounds/CSS are
 * applied after this base sheet instead of being overridden by theme tokens.
 * The email's <body>/<html> background and text colour (attributes or inline
 * style) are captured by the sanitizer and applied to the frame body as well.
 */
const MAIL_FRAME_BASE_CSS = [
  'html{color-scheme:light;}',
  'html,body{margin:0;padding:0;background:#ffffff;color:#141414;}',
  // `display:flow-root` establishes a block formatting context, so child
  // margins cannot collapse out of the body: `scrollHeight` then measures the
  // real content height the auto-height observer relies on.
  'body{display:flow-root;font-family:Figtree,-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;font-size:13.5px;line-height:1.65;color:#141414;overflow-wrap:anywhere;word-break:break-word;}',
  '.mv-email-root{display:flow-root;}',
  'a{color:#0b57d0;}',
  'img{max-width:100%;height:auto;}',
  'table{max-width:100%;}',
  'pre{white-space:pre-wrap;overflow-wrap:anywhere;}',
  'blockquote{margin:8px 0;padding:0 0 0 10px;border-left:2px solid #E3E3E5;color:#555555;}',
  'hr{border:0;border-top:1px solid #E7E7E9;margin:10px 0;}',
].join('\n');

function isSafeInlineImageMime(mimeType: string): boolean {
  return INLINE_IMAGE_MIMES.has(mimeType.trim().toLowerCase());
}

/** Canonical form of a Content-ID / `cid:` reference for map lookups. */
function normalizeContentId(value: string): string {
  let normalized = value.trim();
  if (normalized.startsWith('<') && normalized.endsWith('>')) {
    normalized = normalized.slice(1, -1);
  }
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Not percent-encoded; keep as-is.
  }
  return normalized.trim().toLowerCase();
}

/** `cid:` reference → session-guarded inline attachment URL (raster images only). */
function buildCidMap(
  messageId: string,
  attachments: readonly MailAttachmentInfo[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const attachment of attachments) {
    if (!attachment.contentId) continue;
    if (!isSafeInlineImageMime(attachment.mimeType)) continue;
    const key = normalizeContentId(attachment.contentId);
    if (key.length === 0) continue;
    map.set(
      key,
      `/api/mail/message/${encodeURIComponent(messageId)}/attachments/${attachment.index}?inline=1`,
    );
  }
  return map;
}

/**
 * Removes active content from inline/embedded CSS while keeping layout rules.
 * `url()` is kept only for http(s) and raster data images (remote images are
 * already allowed in HTML); everything else becomes `none`.
 */
function sanitizeCss(css: string): string {
  let out = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  out = out.replace(/@import[^;]*(?:;|$)/gi, '');
  out = out.replace(/expression\s*\(/gi, 'blocked(');
  out = out.replace(/javascript\s*:/gi, 'blocked:');
  out = out.replace(/vbscript\s*:/gi, 'blocked:');
  out = out.replace(/-moz-binding\s*:[^;}]*/gi, '');
  out = out.replace(/behavior\s*:[^;}]*/gi, '');
  out = out.replace(
    /url\s*\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi,
    (match, _quote: string, inner: string) => {
      const cleaned = inner.trim();
      if (/^https?:\/\//i.test(cleaned)) return match;
      if (/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(cleaned)) return match;
      return 'none';
    },
  );
  return out;
}

/** Absolute http(s)/mailto/tel link, or null (drops javascript:, data:, relative…). */
function safeLinkUrl(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value.startsWith('//') ? `https:${value}` : value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' &&
    url.protocol !== 'https:' &&
    url.protocol !== 'mailto:' &&
    url.protocol !== 'tel:'
  ) {
    return null;
  }
  return url.href;
}

/** Image src: remote http(s), raster data URL, or a resolved `cid:` reference. */
function safeImageSrc(raw: string, cidMap: ReadonlyMap<string, string>): string | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (/^cid:/i.test(value)) {
    const key = normalizeContentId(value.slice(4));
    if (key.length === 0) return null;
    return cidMap.get(key) ?? null;
  }
  if (/^data:/i.test(value)) {
    if (!/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(value)) return null;
    if (value.length > 4_000_000) return null;
    return value;
  }
  let url: URL;
  try {
    url = new URL(value.startsWith('//') ? `https:${value}` : value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.href;
}

function copySafeEmailAttributes(source: Element, target: Element): void {
  for (const attribute of Array.from(source.attributes)) {
    const name = attribute.name.toLowerCase();
    if (name === 'href' || name === 'src') continue; // validated per tag
    if (name.startsWith('on')) continue; // never copied; belt and braces
    // `data-*` attributes are inert; keeping them preserves brand markers such
    // as `data-dino-mail-signature` (used for styling the signature block).
    if (!name.startsWith('data-') && !GLOBAL_EMAIL_ATTRS.has(name)) continue;
    if (name === 'style') {
      const style = sanitizeCss(attribute.value);
      if (style.trim().length > 0) target.setAttribute('style', style);
      continue;
    }
    target.setAttribute(name, attribute.value);
  }
}

interface SanitizedMail {
  /** Sanitized body markup (safe to place in the frame document). */
  html: string;
  /** Sanitized email `<style>` blocks kept for layout/typography. */
  styles: string;
  /** Background/text presentation from the email's <html>/<body> (attrs or style). */
  bodyStyle: string;
  /** True when anything visible survives (text, image, table or rule). */
  hasContent: boolean;
}

/** A conservative CSS colour value for <body bgcolor>/<font color> style attributes. */
function safeCssColor(value: string): string | null {
  const trimmed = value.trim();
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
  if (/^(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(trimmed)) return trimmed;
  if (/^[a-z]{3,20}$/i.test(trimmed)) return trimmed;
  return null;
}

/**
 * Presentation carried by the email's <html>/<body> tags is normally dropped
 * with the tags themselves; keep the background/text rules (validated) so a
 * sender's page background survives in the frame. Inline `style` wins over
 * attributes; <body> wins over <html>.
 */
function emailBodyPresentation(parsed: Document): string {
  const parts: string[] = [];
  for (const element of [parsed.documentElement, parsed.body]) {
    if (!element) continue;
    const bgcolor = element.getAttribute('bgcolor');
    const safeBg = bgcolor ? safeCssColor(bgcolor) : null;
    if (safeBg) parts.push(`background-color:${safeBg};`);
    const background = element.getAttribute('background');
    if (background) {
      const safeUrl = safeLinkUrl(background);
      if (safeUrl) parts.push(`background-image:url("${safeUrl}");background-repeat:repeat;`);
    }
    const color = element.getAttribute('text') ?? element.getAttribute('color');
    const safeColor = color ? safeCssColor(color) : null;
    if (safeColor) parts.push(`color:${safeColor};`);
  }
  for (const element of [parsed.documentElement, parsed.body]) {
    const style = element?.getAttribute('style');
    if (!style) continue;
    const cleaned = sanitizeCss(style);
    if (cleaned.trim().length > 0) parts.push(cleaned);
  }
  return parts.join('');
}

/**
 * Rebuilds untrusted email HTML from the allowlist above into a fresh document.
 * Never returns original markup: every element/attribute is recreated, text is
 * copied as text nodes (so no raw HTML can be smuggled back in), and links,
 * images and CSS go through their validators.
 */
function sanitizeMailHtml(
  html: string,
  messageId: string,
  attachments: readonly MailAttachmentInfo[],
): SanitizedMail {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const styles = Array.from(parsed.querySelectorAll('style'))
    .map(style => sanitizeCss(style.textContent ?? ''))
    .filter(css => css.trim().length > 0)
    .join('\n');
  const cidMap = buildCidMap(messageId, attachments);
  const bodyStyle = emailBodyPresentation(parsed);
  const output = document.implementation.createHTMLDocument('');
  const container = output.createElement('div');

  const walkChildren = (source: Node, target: Node): void => {
    for (const child of Array.from(source.childNodes)) walkNode(child, target);
  };

  const walkNode = (source: Node, target: Node): void => {
    if (source.nodeType === Node.TEXT_NODE) {
      target.appendChild(output.createTextNode(source.nodeValue ?? ''));
      return;
    }
    if (source.nodeType !== Node.ELEMENT_NODE) return; // comments etc. dropped
    const element = source as Element;
    const tag = element.tagName.toLowerCase();
    if (tag === 'style') return; // collected above and sanitized
    if (DROPPED_EMAIL_TAGS.has(tag)) return;
    if (!ALLOWED_EMAIL_TAGS.has(tag)) {
      // Unknown/inline elements (e.g. <o:p> from Outlook) are unwrapped: their
      // text survives without the untrusted wrapper.
      walkChildren(element, target);
      return;
    }

    if (tag === 'img') {
      const src = safeImageSrc(element.getAttribute('src') ?? '', cidMap);
      if (src === null) return; // unsafe/broken src: drop the image, not the alt text
      const image = output.createElement('img');
      image.setAttribute('src', src);
      copySafeEmailAttributes(element, image);
      if (!image.hasAttribute('alt')) image.setAttribute('alt', '');
      target.appendChild(image);
      return;
    }

    if (tag === 'a') {
      const href = safeLinkUrl(element.getAttribute('href') ?? '');
      if (href === null) {
        walkChildren(element, target); // inert text, not a link
        return;
      }
      const anchor = output.createElement('a');
      anchor.setAttribute('href', href);
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer nofollow');
      copySafeEmailAttributes(element, anchor);
      walkChildren(element, anchor);
      target.appendChild(anchor);
      return;
    }

    const node = output.createElement(tag);
    copySafeEmailAttributes(element, node);
    walkChildren(element, node);
    target.appendChild(node);
  };

  if (parsed.body) walkChildren(parsed.body, container);
  const safeHtml = container.innerHTML;
  const text = (container.textContent ?? '').trim();
  const hasContent = text.length > 0 || container.querySelector('img,table,hr') !== null;
  return {html: safeHtml, styles, bodyStyle, hasContent};
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildMailFrameDocument(body: string, styles: string, bodyStyle: string): string {
  // Our base sheet first (light email canvas + baseline typography), then the
  // email's own CSS so its backgrounds/colours win, then the captured <body>
  // presentation as an inline style. `</style` inside a CSS string is escaped.
  const emailCss = styles.replace(/<\/style/gi, '<\\/style');
  const bodyAttr = bodyStyle.trim().length > 0 ? ` style="${escapeAttr(bodyStyle)}"` : '';
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<style id="mv-base-css">${MAIL_FRAME_BASE_CSS}</style>` +
    `<style id="mv-email-css">${emailCss}</style>` +
    `</head><body${bodyAttr}><div class="mv-email-root">${body}</div></body></html>`
  );
}

/**
 * Body of one message: sanitized HTML in a sandboxed, auto-height iframe with
 * images shown by default, plus a "Plain text"/"HTML" toggle; messages without
 * HTML (or whose HTML sanitizes to nothing) render the plain-text body exactly
 * as before.
 */
function MailBody({message}: {message: MailThreadMessageView}) {
  const rawHtml =
    typeof message.bodyHtml === 'string' && message.bodyHtml.trim().length > 0
      ? message.bodyHtml
      : null;
  const [mode, setMode] = useState<'html' | 'plain'>(rawHtml ? 'html' : 'plain');
  const [frameHeight, setFrameHeight] = useState(140);
  const [frameReady, setFrameReady] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    setMode(rawHtml ? 'html' : 'plain');
  }, [message.id, rawHtml]);

  const sanitized = useMemo(
    () => (rawHtml ? sanitizeMailHtml(rawHtml, message.id, message.attachments) : null),
    [rawHtml, message.id, message.attachments],
  );
  const canHtml = sanitized !== null && sanitized.hasContent;
  const showHtml = canHtml && mode === 'html';
  const srcDoc = useMemo(
    () =>
      showHtml && sanitized
        ? buildMailFrameDocument(sanitized.html, sanitized.styles, sanitized.bodyStyle)
        : '',
    [showHtml, sanitized],
  );

  const handleFrameLoad = useCallback(() => {
    setFrameReady(value => value + 1);
  }, []);

  // Auto-height: the frame is same-origin (no allow-scripts), so the parent can
  // measure its content and follow image loads. The email document keeps its
  // own light canvas, so a shell theme switch needs no iframe style sync.
  useEffect(() => {
    if (!showHtml) return;
    const frame = iframeRef.current;
    if (!frame) return;
    const doc = frame.contentDocument;
    if (!doc || !doc.body) return;
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    const imageCleanups: Array<() => void> = [];

    const syncHeight = (): void => {
      if (cancelled) return;
      const body = doc.body;
      if (!body) return;
      const root = doc.querySelector('.mv-email-root');
      const height = Math.ceil(Math.max(body.scrollHeight, root ? root.scrollHeight : 0));
      if (height <= 0) return;
      const next = Math.max(60, Math.min(height + 2, 6000));
      // 2px tolerance (= the frame's 1px borders): content whose height depends
      // on the viewport cannot ratchet the frame taller on every measure.
      setFrameHeight(current => (Math.abs(next - current) <= 2 ? current : next));
    };

    syncHeight();

    for (const image of Array.from(doc.images)) {
      if (image.complete) continue;
      const onImageSettled = (): void => syncHeight();
      image.addEventListener('load', onImageSettled);
      image.addEventListener('error', onImageSettled);
      imageCleanups.push(() => {
        image.removeEventListener('load', onImageSettled);
        image.removeEventListener('error', onImageSettled);
      });
    }

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => syncHeight());
      resizeObserver.observe(doc.body);
    }
    const settleTimer = window.setTimeout(syncHeight, 300);
    const fonts = (doc as Document & {fonts?: FontFaceSet}).fonts;
    void fonts?.ready?.then(() => syncHeight()).catch(() => undefined);

    return () => {
      cancelled = true;
      window.clearTimeout(settleTimer);
      resizeObserver?.disconnect();
      for (const cleanup of imageCleanups) cleanup();
    };
  }, [showHtml, srcDoc, frameReady]);

  return (
    <div className="mv-body" data-mv-mode={showHtml ? 'html' : 'plain'}>
      {canHtml ? (
        <div className="mv-bodybar">
          <button
            type="button"
            className="mv-viewtoggle"
            aria-pressed={showHtml}
            title={showHtml ? 'Show the plain-text version instead' : 'Show the formatted HTML version'}
            onClick={() => setMode(showHtml ? 'plain' : 'html')}>
            {showHtml ? 'Plain text' : 'HTML'}
          </button>
        </div>
      ) : null}
      {showHtml ? (
        <iframe
          ref={iframeRef}
          className="mv-html-frame"
          title={`Message body from ${message.sender}`}
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          style={{height: `${frameHeight}px`}}
          onLoad={handleFrameLoad}
        />
      ) : (
        <div className="rbody mv-plain">
          {message.body.trim().length > 0 ? message.body : '(This message has no plain-text body.)'}
        </div>
      )}
    </div>
  );
}

/**
 * One list row: a conversation (thread) rather than a single message.
 * `latest` is the newest message, which supplies sender/subject/preview/time;
 * `unread` and `flagged` are true when any message in the thread carries them.
 */
interface MailGroup {
  threadId: string;
  items: ApiMail[];
  latest: ApiMail;
  unread: boolean;
  flagged: boolean;
}

/**
 * Groups the folder's messages by thread id, preserving the server's order:
 * the group's position is the position of its newest message, so the list stays
 * sorted by latest activity. A message whose thread id is empty is its own row.
 */
function groupByThread(items: ApiMail[]): MailGroup[] {
  const order: string[] = [];
  const buckets = new Map<string, ApiMail[]>();
  for (const item of items) {
    const key = item.threadId.length > 0 ? item.threadId : item.id;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(key, [item]);
      order.push(key);
    }
  }

  const groups: MailGroup[] = [];
  for (const key of order) {
    const bucket = buckets.get(key);
    const latest = bucket?.[0];
    if (!bucket || !latest) continue;
    groups.push({
      threadId: key,
      items: bucket,
      latest,
      unread: bucket.some(item => item.unread),
      flagged: bucket.some(item => item.flagged),
    });
  }
  return groups;
}

/**
 * Loads the whole conversation. Falls back to the single-message endpoint when
 * the thread route is unavailable, so the reader still renders.
 *
 * `restricted` marks a folder-scoped session: the account-wide thread endpoint
 * could include messages from folders the grant does not cover, so it reads only
 * the one message (already folder-checked by the server) instead.
 */
async function loadThread(
  threadId: string,
  fallbackId: string,
  restricted: boolean,
): Promise<MailThreadView | null> {
  if (!restricted) {
    const thread = await fetchThread(threadId);
    if (thread) return thread;
  }

  // Single-message fallback (folder-scoped grants): the message detail carries
  // `bodyHtml` and the attachments endpoint supplies the cid: metadata; both
  // are merged into the thread-shaped payload the reader renders.
  const [detail, attachments] = await Promise.all([
    fetchMessage(fallbackId),
    fetchMessageAttachments(fallbackId),
  ]);
  if (!detail) return null;
  const detailHtml = (detail as typeof detail & {bodyHtml?: unknown}).bodyHtml;
  const bodyHtml = typeof detailHtml === 'string' && detailHtml.trim().length > 0 ? detailHtml : null;
  return {
    requested: threadId,
    threadId,
    count: 1,
    messages: [{...detail, bodyHtml, attachments: attachments ?? []}],
    attachments: [],
  };
}

/** Attachment chips for one message; inline (cid:) parts are not shown. */
function AttachmentChips({message}: {message: MailThreadMessage}) {
  const attachments = visibleAttachments(message.attachments);
  if (attachments.length === 0) return null;
  return (
    <div style={{display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8}}>
      {attachments.map(attachment => (
        <a
          key={`${message.id}-${attachment.index}`}
          className="attach"
          href={attachmentDownloadUrl(message.id, attachment.index)}
          download={attachment.filename}
          title={`Download ${attachment.filename}`}
          style={{
            marginTop: 0,
            padding: '6px 9px',
            maxWidth: 'min(320px, 100%)',
            gap: 8,
            textDecoration: 'none',
            color: 'inherit',
          }}>
          <span className="file" style={{width: 22, height: 26}} />
          <span style={{minWidth: 0, display: 'flex', flexDirection: 'column'}}>
            <span
              className="nm"
              style={{overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
              {attachment.filename}
            </span>
            <span className="sz">
              {attachment.mimeType} · {formatBytes(attachment.size)}
            </span>
          </span>
          <span style={{fontSize: 12, color: 'var(--ink3)', marginLeft: 'auto'}}>
            <Download size={13} strokeWidth={1.7} aria-hidden />
          </span>
        </a>
      ))}
    </div>
  );
}

/**
 * Display-only plus tag of one recipient address (`you+news@host` -> `news`),
 * mirroring the server's normalisation. The thread endpoint predates the tag
 * work and carries `to` but no `tags`, so the reader derives the category of
 * every message in a conversation from its recipients instead of showing chips
 * only on the newest one.
 */
function plusTagOf(address: string): string | null {
  const at = address.lastIndexOf('@');
  const local = at === -1 ? address : address.slice(0, at);
  const plus = local.indexOf('+');
  // A local part starting with `+` has no usable base: not a plus address.
  if (plus <= 0) return null;
  const tag = local
    .slice(plus + 1)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 32);
  return tag.length > 0 ? tag : null;
}

/**
 * Plus-addressing categories of one thread message: the server's `tags` when
 * present, otherwise derived from the recipients. The list row is the last
 * resort for the newest message.
 */
function tagsOfMessage(message: MailThreadMessage, group: MailGroup | null): string[] {
  const direct = (message as MailThreadMessage & {tags?: unknown}).tags;
  if (Array.isArray(direct)) {
    return direct.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0);
  }
  const derived = new Set<string>();
  for (const address of message.to ?? []) {
    const tag = plusTagOf(address);
    if (tag) derived.add(tag);
  }
  if (derived.size > 0) return [...derived].sort();
  return group?.latest.id === message.id ? group.latest.tags : [];
}

/**
 * Tags as stored on the thread payload. The thread endpoint (and the message
 * endpoint) already returns `tags[]`; the shared thread type predates categories,
 * so the fresh list from a manual write is grafted on with this shape.
 */
function threadMessageWithTags(
  message: MailThreadMessage,
  tags: string[],
): MailThreadMessage & {tags: string[]} {
  return {...message, tags};
}

/**
 * Themed checkbox for multi-select (list rows + select-all).
 *
 * The native input covers the whole label (invisible but focusable and
 * keyboard-operable) so the hit target is comfortable on touch; the visible
 * box follows the theme tokens (accent / on-accent) instead of the browser's
 * native checkbox colours. `indeterminate` is a DOM property, hence the ref.
 */
function SelectBox({
  checked,
  indeterminate = false,
  label,
  title,
  testId,
  className,
  onToggle,
}: {
  checked: boolean;
  indeterminate?: boolean;
  label: string;
  title?: string;
  /** Stable hook for the UI smoke (`data-sel`). */
  testId?: string;
  className?: string;
  onToggle: (event: ReactMouseEvent<HTMLInputElement>) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label
      className={`selwrap${className ? ` ${className}` : ''}`}
      title={title}
      onClick={event => event.stopPropagation()}>
      <input
        ref={inputRef}
        type="checkbox"
        className="selinput"
        checked={checked}
        onChange={() => {
          // Selection is driven by onClick/onToggle so Shift-click can select a
          // range; the empty handler keeps React's controlled-input warning away.
        }}
        onClick={onToggle}
        aria-label={label}
        aria-checked={indeterminate ? 'mixed' : undefined}
        data-sel={testId}
      />
      <span
        className={`selbox${checked || indeterminate ? ' on' : ''}${indeterminate ? ' ind' : ''}`}
        aria-hidden="true">
        {indeterminate ? (
          <Minus size={12} strokeWidth={2.8} />
        ) : checked ? (
          <Check size={12} strokeWidth={2.6} />
        ) : null}
      </span>
    </label>
  );
}

interface MailScreenProps {
  folder: string;
  query: string;
  /** Active plus-addressing category (tag) filter; null for the plain folder. */
  category?: string | null;
  version?: number;
  /** Acting account (from the topbar switcher); a change reloads everything. */
  accountId?: string | null;
  /** Email of the acting account, shown next to the folder title. */
  accountEmail?: string | null;
  onFoldersChanged?: () => void;
  /** Clears the category filter (the chip's × calls this). */
  onClearCategory?: () => void;
  /** Opens the shell's composer with reply/forward To, Subject and quote. */
  onCompose?: (prefill: ComposePrefill) => void;
  /** Opens a saved Draft in the composer (instead of the reader) for editing. */
  onOpenDraft?: (prefill: ComposeDraftPrefill) => void;
}

/**
 * Folder list + thread reader, all data from the real store.
 *
 * The list is grouped by thread id: one row per conversation with a count badge.
 * Opening a row loads the whole thread (GET /api/mail/thread/:threadId) and marks
 * its unread messages read. Attachments come from the on-demand MIME parser and
 * download through the raw-bytes endpoint; Reply/Forward hand a prefill to the
 * composer owned by App.tsx.
 */
export function MailScreen({
  folder,
  query,
  category = null,
  version = 0,
  accountId = null,
  accountEmail = null,
  onFoldersChanged,
  onClearCategory,
  onCompose,
  onOpenDraft,
}: MailScreenProps) {
  const [items, setItems] = useState<ApiMailRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [thread, setThread] = useState<MailThreadView | null>(null);
  const [activeSearch, setActiveSearch] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  // ---- pagination / Load more ------------------------------------------------
  /** Total messages in the current folder/tag/search view (server `total`). */
  const [total, setTotal] = useState(0);
  /** More messages exist after the loaded window; drives the Load more button. */
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  /** In-app Empty Trash confirmation (native confirm can be blocked/suppressed). */
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState(false);
  const [emptyTrashError, setEmptyTrashError] = useState<string | null>(null);
  /** Draft shown in the reader's inline "Add category" chip. */
  const [tagDraft, setTagDraft] = useState('');
  /** Draft id currently being fetched for the composer (blocks double clicks). */
  const [openingDraftId, setOpeningDraftId] = useState<string | null>(null);
  /**
   * Multi-select state: selected *conversations* keyed by thread id (the same
   * visible rows the checkboxes render) plus the last anchor for Shift-click
   * ranges. Bulk actions expand the selection to every loaded message of those
   * conversations and call POST /api/mail/batch once.
   */
  const [selectedThreads, setSelectedThreads] = useState<Set<string>>(() => new Set());
  const [anchorThreadId, setAnchorThreadId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  /**
   * Mobile master/detail: true while the content-area reader replaces the list.
   * Ignored on desktop, where the reader is always part of the three-pane
   * layout; on phones/tablets it is what makes a tapped row open full-window
   * and Back return to the preserved list.
   */
  const [readerOpen, setReaderOpen] = useState(false);
  /**
   * Mail layout (Settings → Mail): `gmail` (default) is the single-column
   * Gmail-like list whose reader opens full-width with Back; `split` is the
   * classic desktop list + reading pane. Phones/tablets always use the
   * full-window master/detail reader in both layouts.
   */
  const [layout, setLayout] = useState<MailLayout>(() => readCachedMailLayout(accountId));
  const gmailMode = layout === 'gmail';
  const gmailRef = useRef(gmailMode);
  gmailRef.current = gmailMode;
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const cardsRef = useRef<HTMLDivElement | null>(null);
  /** Set by refreshAll(): re-fetch the loaded window instead of the first page. */
  const refreshLoadedRef = useRef(false);
  const loadedCountRef = useRef(0);
  loadedCountRef.current = items.length;
  const viewKeyRef = useRef('');
  const isMobile = useMobileViewport();
  // Read inside async list loads without making them re-run on viewport resize.
  const mobileRef = useRef(isMobile);
  mobileRef.current = isMobile;

  const groups = useMemo(() => groupByThread(items), [items]);

  /** Visible folders + effective permissions (folder-scoped sharing). */
  const [folderAccess, setFolderAccess] = useState<ApiFolders | null>(null);

  // A different acting account means different mail: drop everything cached and
  // let the effects below load the new account's folder.
  useEffect(() => {
    AVATAR_MISSING_CACHE.clear();
    setItems([]);
    setSelectedId(null);
    setThread(null);
    setSelectedThreads(new Set());
    setAnchorThreadId(null);
    setReaderOpen(false);
    setTotal(0);
    setHasMore(false);
    setLoadingMore(false);
    setLoadMoreError(null);
    setActiveSearch(null);
    setReaderError(null);
    setError(null);
    setFolderAccess(null);
  }, [accountId]);

  // Selection belongs to the visible list: a folder/category/search/account
  // change, a layout switch or any reload (including after a bulk action) clears
  // it so ids the user can no longer see are never acted upon.
  useEffect(() => {
    setSelectedThreads(new Set());
    setAnchorThreadId(null);
  }, [folder, category, query, accountId, version, reloadKey, layout]);

  // On the single-pane layout, leaving the current view closes the full-window
  // reader (e.g. picking another folder from the drawer while a mail is open).
  useEffect(() => {
    setReaderOpen(false);
  }, [folder, category, query, accountId]);

  // Mail layout (Settings → Mail): read the acting account's saved preference on
  // mount/account switch, cache it per account for a flash-free reload, and
  // follow live changes from Settings (`dino-mail:mail-prefs-changed`) plus
  // window focus (e.g. the pref saved in another tab).
  useEffect(() => {
    let cancelled = false;
    setLayout(readCachedMailLayout(accountId));
    const load = async (): Promise<void> => {
      const loaded = await fetchMailLayout();
      if (cancelled || loaded === null) return;
      setLayout(loaded);
      rememberMailLayout(accountIdRef.current, loaded);
    };
    void load();
    function onPrefsChanged(event: Event): void {
      const detail = (event as CustomEvent<{layout?: unknown}>).detail;
      const next = asMailLayout(detail?.layout);
      if (!next) return;
      setLayout(next);
      rememberMailLayout(accountIdRef.current, next);
    }
    function onFocus(): void {
      void load();
    }
    window.addEventListener(MAIL_PREFS_EVENT, onPrefsChanged);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener(MAIL_PREFS_EVENT, onPrefsChanged);
      window.removeEventListener('focus', onFocus);
    };
  }, [accountId]);

  // Switching layout closes an open gmail reader: the split pane is already
  // visible on desktop, and on mobile the list is the landing view again.
  useEffect(() => {
    setReaderOpen(false);
  }, [layout]);

  // Identity edits can make a sender avatar appear (or change): forget cached
  // misses so the next mount/row retries instead of staying on initials.
  useEffect(() => {
    const clearAvatarMisses = (): void => {
      AVATAR_MISSING_CACHE.clear();
    };
    window.addEventListener(IDENTITY_CHANGED_EVENT, clearAvatarMisses);
    window.addEventListener(ACCOUNT_SWITCHED_EVENT, clearAvatarMisses);
    return () => {
      window.removeEventListener(IDENTITY_CHANGED_EVENT, clearAvatarMisses);
      window.removeEventListener(ACCOUNT_SWITCHED_EVENT, clearAvatarMisses);
    };
  }, []);

  // Folder visibility/permissions drive the write actions and the restricted
  // reader. A folder-only grantee gets a shorter folder list from the server.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const data = await fetchFolders();
      if (!cancelled && data) setFolderAccess(data);
    })();
    return () => {
      cancelled = true;
    };
  }, [version, reloadKey, accountId]);

  const restricted = folderAccess?.restricted === true;
  // Until the folder list is known, read conservatively through the per-message
  // endpoint: the account-wide thread endpoint could include ungranted folders.
  const threadRestricted = folderAccess === null || restricted;
  const permissionOf = (key: string | null | undefined) => folderPermissionFrom(folderAccess, key);
  const canWriteFolder = (key: string | null | undefined) => permissionOf(key) !== 'read';

  // List: the first page of folder contents (50 newest; "Load more" appends the
  // rest), or debounced server-side search results, narrowed to the active
  // plus-addressing category. The tag is sent to the server (which filters
  // before LIMIT/OFFSET) and re-applied client-side, so a server that predates
  // the `tag` parameter still shows a correct list instead of an unfiltered one.
  //
  // `refreshAll()` marks the run as a refresh: the loaded window (up to the
  // server's 200 cap) is re-read so "Load more" pages survive a star/move/delete
  // instead of dropping back to page 1. Folder/category/search/account/layout
  // changes always restart at offset 0 and scroll the list to the top.
  useEffect(() => {
    let cancelled = false;
    const trimmed = query.trim();
    const categoryFilter = category?.trim().toLowerCase() ?? '';
    const keepWindow = refreshLoadedRef.current;
    refreshLoadedRef.current = false;
    const requestLimit = keepWindow
      ? Math.min(MAX_PAGE_SIZE, Math.max(PAGE_SIZE, loadedCountRef.current))
      : PAGE_SIZE;
    viewKeyRef.current = `${accountId ?? ''}|${folder}|${categoryFilter}|${trimmed}`;
    setListLoading(true);
    setError(null);
    if (!keepWindow) {
      setHasMore(false);
      setLoadingMore(false);
      setLoadMoreError(null);
      // A new view starts at the top of the list, like a folder click in Gmail.
      if (cardsRef.current) cardsRef.current.scrollTop = 0;
    }

    function inCategory(rows: ApiMailRow[]): ApiMailRow[] {
      if (categoryFilter.length === 0) return rows;
      return rows.filter(item => item.tags.includes(categoryFilter));
    }

    /**
     * Which row the reader shows after a list load. Split desktop auto-opens the
     * newest conversation; gmail and the single-pane layout land on the list.
     */
    function nextSelected(current: string | null, rows: ApiMailRow[]): string | null {
      if (current && rows.some(item => item.id === current && item.folder !== 'drafts')) {
        return current;
      }
      if (mobileRef.current || gmailRef.current) return null;
      return rows.find(item => item.folder !== 'drafts')?.id ?? null;
    }

    async function load(): Promise<void> {
      if (trimmed.length > 0) {
        const data = await searchMail(trimmed);
        if (cancelled) return;
        if (data === null) {
          setError('Could not reach the mail store. Check that the server is running.');
          setItems([]);
          setTotal(0);
          setHasMore(false);
          setSelectedId(null);
        } else {
          const matches = inCategory(data as ApiMailRow[]);
          setItems(matches);
          // Search stays capped server-side (100); there is no Load more for it.
          setTotal(matches.length);
          setHasMore(false);
          setLoadMoreError(null);
          setActiveSearch(trimmed);
          // Drafts are edited in the composer, not the reader, so never auto-select
          // one: pick the first real conversation instead (or nothing in Drafts).
          setSelectedId(current => nextSelected(current, matches));
        }
        setListLoading(false);
        return;
      }

      const page = await fetchMailPage(
        folder,
        categoryFilter.length > 0 ? categoryFilter : null,
        requestLimit,
        0,
      );
      if (cancelled) return;
      if (!page.ok) {
        // 403 = the folder was not shared with this session (folder-level ACL).
        setError(
          page.status === 403 ? page.message : page.message || 'Could not reach the mail store.',
        );
        setItems([]);
        setTotal(0);
        setHasMore(false);
        setSelectedId(null);
        setListLoading(false);
        return;
      }
      const data = inCategory(page.items);
      setItems(data);
      setTotal(page.total);
      setHasMore(page.hasMore && data.length > 0);
      setActiveSearch(null);
      setSelectedId(current => nextSelected(current, data));
      setListLoading(false);
    }

    const timer = trimmed.length > 0 ? window.setTimeout(() => void load(), 300) : null;
    if (timer === null) void load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [folder, query, category, version, reloadKey, accountId, restricted, layout]);

  // Selected row -> conversation id. Depends on the stable id, not the object,
  // so marking messages read does not refetch the thread.
  const selectedGroup = useMemo(
    () => groups.find(group => group.items.some(item => item.id === selectedId)) ?? null,
    [groups, selectedId],
  );
  const selectedThreadId = selectedGroup?.threadId ?? null;
  const fallbackMessageId = selectedGroup?.latest.id ?? selectedId;
  /**
   * Is the reader actually on screen? Split desktop shows it permanently; gmail
   * and the single-pane layout show it only while `readerOpen` (full-window
   * with Back). When hidden, the reader effect must not load the thread — that
   * would silently mark unread mail read after Back or a refresh.
   */
  const readerVisible = (!isMobile && !gmailMode) || readerOpen;

  // Reader: load the whole conversation; opening it marks every unread message read.
  useEffect(() => {
    const threadId = selectedThreadId;
    const fallbackId = fallbackMessageId;
    if (!threadId || !fallbackId || !readerVisible) {
      setThread(null);
      setThreadLoading(false);
      setReaderError(null);
      return;
    }
    let cancelled = false;
    setThreadLoading(true);
    setReaderError(null);

    async function open(conversationId: string, messageId: string): Promise<void> {
      const loaded = await loadThread(conversationId, messageId, threadRestricted);
      if (cancelled) return;
      setThread(loaded);
      setThreadLoading(false);
      if (!loaded) {
        setReaderError('Could not load this conversation.');
        return;
      }

      const unreadIds = loaded.messages.filter(message => message.unread).map(message => message.id);
      if (unreadIds.length === 0) return;
      const results = await Promise.all(unreadIds.map(id => setMessageFlags(id, {seen: true})));
      if (cancelled) return;
      const seen = new Set(unreadIds.filter((id, index) => results[index]?.ok === true));
      if (seen.size === 0) return;
      setThread(current =>
        current
          ? {
              ...current,
              messages: current.messages.map(message =>
                seen.has(message.id) ? {...message, unread: false} : message,
              ),
            }
          : current,
      );
      setItems(current =>
        current.map(row => (seen.has(row.id) ? {...row, unread: false} : row)),
      );
      onFoldersChanged?.();
    }

    void open(threadId, fallbackId);
    return () => {
      cancelled = true;
    };
  }, [
    selectedThreadId,
    fallbackMessageId,
    reloadKey,
    onFoldersChanged,
    accountId,
    threadRestricted,
    readerVisible,
  ]);

  function refreshAll(): void {
    // List effect re-reads the loaded window (up to the 200 cap) instead of
    // resetting to page 1 whenever the list itself was merely refreshed.
    refreshLoadedRef.current = true;
    setReloadKey(key => key + 1);
    onFoldersChanged?.();
  }

  /**
   * "Load more": fetches the next page (offset = loaded messages) and appends it,
   * de-duplicated by message id. `groupByThread` re-runs over the combined list,
   * so a conversation whose messages span the page boundary merges into its
   * existing row instead of appearing twice. The view key guards against a
   * folder/search/layout change landing while the page is in flight.
   */
  async function loadMore(): Promise<void> {
    if (loadingMore || listLoading || !hasMore) return;
    if (query.trim().length > 0) return;
    const offset = items.length;
    const categoryFilter = category?.trim().toLowerCase() ?? '';
    const viewKey = viewKeyRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    const page = await fetchMailPage(
      folder,
      categoryFilter.length > 0 ? categoryFilter : null,
      PAGE_SIZE,
      offset,
    );
    if (viewKeyRef.current !== viewKey) return;
    setLoadingMore(false);
    if (!page.ok) {
      setLoadMoreError(page.message);
      return;
    }
    const appended = page.items.filter(item => {
      if (categoryFilter.length > 0 && !item.tags.includes(categoryFilter)) return false;
      return true;
    });
    setItems(current => {
      const known = new Set(current.map(item => item.id));
      return [...current, ...appended.filter(item => !known.has(item.id))];
    });
    setTotal(page.total);
    // An empty page with hasMore still true would loop forever: stop.
    setHasMore(page.hasMore && appended.length > 0);
  }

  /**
   * Opens a Drafts-folder row in the composer. A draft has no recipients yet, so
   * the reader would only show an empty message; editing is the useful action.
   * The composer owns the saved draft id, so autosave updates this same row and
   * a successful send removes it from the folder.
   */
  async function openDraft(id: string): Promise<void> {
    if (openingDraftId !== null || !onOpenDraft) return;
    setOpeningDraftId(id);
    setError(null);
    const outcome = await fetchDraft(id);
    setOpeningDraftId(null);
    if (!outcome.ok) {
      setError(outcome.message);
      // The row may be gone (e.g. sent from another tab): reload the folder.
      setReloadKey(key => key + 1);
      return;
    }
    onOpenDraft({
      draftId: outcome.draft.id,
      to: outcome.draft.to,
      cc: outcome.draft.cc,
      bcc: outcome.draft.bcc,
      subject: outcome.draft.subject,
      body: outcome.draft.text,
      title: 'Draft',
    });
  }

  const lastMessage = thread && thread.messages.length > 0 ? thread.messages[thread.messages.length - 1] ?? null : null;
  const activeId = lastMessage?.id ?? selectedGroup?.latest.id ?? null;
  const activeFolder = lastMessage?.folder ?? selectedGroup?.latest.folder ?? null;
  const activeFlagged = lastMessage?.flagged ?? selectedGroup?.latest.flagged ?? false;
  /** Folder-level ACL: a `read` grant hides every write action of that folder. */
  const activeWritable = canWriteFolder(activeFolder);
  const visibleMoveTargets = MOVE_TARGETS.filter(target => folderIsVisible(folderAccess, target));

  // ---- multi-select: what is selected, and what may be done with it ---------
  const selectedGroups = useMemo(
    () => groups.filter(group => selectedThreads.has(group.threadId)),
    [groups, selectedThreads],
  );
  const selectedConversationCount = selectedGroups.length;
  const selectedMessageCount = useMemo(
    () => selectedGroups.reduce((total, group) => total + group.items.length, 0),
    [selectedGroups],
  );
  const allSelected = groups.length > 0 && selectedConversationCount === groups.length;
  const someSelected = selectedConversationCount > 0;
  /** Every selected message lives in a writable folder (read-only grants disable the bar). */
  const canBulkWrite =
    selectedGroups.length > 0 &&
    selectedGroups.every(group => group.items.every(item => canWriteFolder(item.folder)));
  /** True when every selected message already lives in Trash (Delete would be a no-op). */
  const allSelectedInTrash =
    selectedGroups.length > 0 &&
    selectedGroups.every(group => group.items.every(item => item.folder === 'trash'));

  // Keep selection inside the visible list when rows disappear (moved by the
  // reader or another tab) without dropping it on an in-place flag update.
  useEffect(() => {
    setSelectedThreads(current => {
      if (current.size === 0) return current;
      const visible = new Set(groups.map(group => group.threadId));
      let changed = false;
      const next = new Set<string>();
      for (const threadId of current) {
        if (visible.has(threadId)) next.add(threadId);
        else changed = true;
      }
      return changed ? next : current;
    });
    setAnchorThreadId(current =>
      current !== null && groups.some(group => group.threadId === current) ? current : null,
    );
  }, [groups]);

  // A moved/deleted conversation can empty the open reader; fall back to the list
  // on the single-pane layout instead of leaving an empty full-window pane.
  useEffect(() => {
    if (readerOpen && selectedGroup === null && !listLoading) setReaderOpen(false);
  }, [readerOpen, selectedGroup, listLoading]);

  // Escape: close the mobile reader first; otherwise clear the selection when
  // no text field, overlay or modal owns the key. (Clear button does the same.)
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const editable =
        target !== null &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          (target.tagName === 'INPUT' &&
            (target as HTMLInputElement).type !== 'checkbox' &&
            (target as HTMLInputElement).type !== 'radio'));
      if (editable) return;
      // Compose, palette and centered modals own Escape while they are open.
      if (document.querySelector('.overlay.on, .palette-overlay, .modal-card')) return;
      if (readerOpen) {
        event.preventDefault();
        setReaderOpen(false);
        return;
      }
      if (selectedThreads.size === 0) return;
      event.preventDefault();
      setSelectedThreads(new Set());
      setAnchorThreadId(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [readerOpen, selectedThreads]);

  function clearSelection(): void {
    setSelectedThreads(new Set());
    setAnchorThreadId(null);
  }

  /** Plain checkbox click: toggle one conversation and make it the range anchor. */
  function toggleThread(threadId: string): void {
    setSelectedThreads(current => {
      const next = new Set(current);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
    setAnchorThreadId(threadId);
  }

  /**
   * Shift-click: add the contiguous visible range between the last anchor and
   * the clicked row (inclusive), preserving selection outside the range. Without
   * an anchor the clicked row becomes the anchor.
   */
  function selectRange(index: number): void {
    if (groups.length === 0) return;
    const clamped = Math.max(0, Math.min(index, groups.length - 1));
    const anchorIndex =
      anchorThreadId === null ? -1 : groups.findIndex(group => group.threadId === anchorThreadId);
    const from = anchorIndex >= 0 ? anchorIndex : clamped;
    const start = Math.min(from, clamped);
    const end = Math.max(from, clamped);
    setSelectedThreads(current => {
      const next = new Set(current);
      for (let i = start; i <= end; i += 1) {
        const group = groups[i];
        if (group) next.add(group.threadId);
      }
      return next;
    });
    if (anchorIndex < 0) setAnchorThreadId(groups[clamped]?.threadId ?? null);
  }

  function toggleSelectAll(): void {
    if (allSelected) {
      clearSelection();
      return;
    }
    setSelectedThreads(new Set(groups.map(group => group.threadId)));
    setAnchorThreadId(groups[0]?.threadId ?? null);
  }

  /** Row click: Shift selects a range; a plain click opens the conversation. */
  function handleRowClick(group: MailGroup, index: number, event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.shiftKey) {
      event.preventDefault();
      selectRange(index);
      return;
    }
    const item = group.latest;
    // Drafts reopen in the composer rather than the reader.
    if (item.folder === 'drafts') {
      void openDraft(item.id);
      return;
    }
    setSelectedId(item.id);
    // Gmail layout (all viewports) and the single-pane mobile/tablet layout show
    // the content-area reader over the preserved list. Split desktop keeps the
    // reading pane always visible, so the state stays false there (Escape then
    // clears selection instead of closing an invisible reader).
    if (mobileRef.current || gmailRef.current) setReaderOpen(true);
  }

  /** Checkbox click: Shift selects a range, otherwise toggles the conversation. */
  function handleRowCheck(
    event: ReactMouseEvent<HTMLInputElement>,
    group: MailGroup,
    index: number,
  ): void {
    event.stopPropagation();
    if (event.shiftKey) {
      selectRange(index);
      return;
    }
    toggleThread(group.threadId);
  }

  /** "Back" in the mobile reader: return to the list (state and scroll are kept). */
  function backToList(): void {
    setReaderOpen(false);
  }

  /**
   * Applies one batch action to every loaded message of the selected
   * conversations. Flag changes update the list/reader in place (so an open
   * thread is not re-fetched and auto-marked read); moves/deletes reload the
   * folder, badges and tags.
   */
  async function runBulk(action: BatchAction, destination?: MailFolderKey): Promise<void> {
    if (bulkBusy || selectedGroups.length === 0) return;
    if (!canBulkWrite) {
      setError('This selection is read-only; changing it needs read_write access.');
      return;
    }
    const ids: string[] = [];
    for (const group of selectedGroups) {
      for (const item of group.items) ids.push(item.id);
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return;
    // The list holds at most 100 messages, so a selection stays under the
    // server's 200-id cap; guard anyway so a future larger list fails cleanly.
    if (uniqueIds.length > 200) {
      setError('Select at most 200 messages at once.');
      return;
    }
    setBulkBusy(true);
    setError(null);
    const result = await batchMail({
      action,
      ids: uniqueIds,
      ...(action === 'move' && destination ? {folder: destination} : {}),
    });
    setBulkBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    clearSelection();
    if (action === 'read' || action === 'unread' || action === 'star' || action === 'unstar') {
      const changedIds = new Set(uniqueIds);
      if (action === 'read' || action === 'unread') {
        const unread = action === 'unread';
        setItems(current =>
          current.map(row => (changedIds.has(row.id) ? {...row, unread} : row)),
        );
        setThread(current =>
          current
            ? {
                ...current,
                messages: current.messages.map(message =>
                  changedIds.has(message.id) ? {...message, unread} : message,
                ),
              }
            : current,
        );
      } else {
        const flagged = action === 'star';
        setItems(current =>
          current.map(row => (changedIds.has(row.id) ? {...row, flagged} : row)),
        );
        setThread(current =>
          current
            ? {
                ...current,
                messages: current.messages.map(message =>
                  changedIds.has(message.id) ? {...message, flagged} : message,
                ),
              }
            : current,
        );
        // In the Starred view an unstared conversation has to leave the list.
        if (folder === 'starred' && !flagged) {
          refreshAll();
          setReaderOpen(false);
          return;
        }
      }
      onFoldersChanged?.();
      return;
    }
    // move / delete / archive / spam / trash: rows leave this view.
    refreshAll();
    setReaderOpen(false);
  }

  /** Target folder of the selection bar's "Move to" select. */
  function bulkMoveTargetDisabled(target: MailFolderKey): boolean {
    if (!canWriteFolder(target)) return true;
    return (
      selectedGroups.length > 0 &&
      selectedGroups.every(group => group.items.every(item => item.folder === target))
    );
  }

  /**
   * Gmail-row star: stars/unstars every loaded message of one conversation
   * through the batch endpoint (same semantics as the selection bar), updates
   * the row/reader in place and refreshes the sidebar Starred count. The click
   * never opens the reader.
   */
  async function toggleRowStar(group: MailGroup, event: ReactMouseEvent<HTMLButtonElement>): Promise<void> {
    event.stopPropagation();
    if (busy || bulkBusy) return;
    const ids = group.items.map(item => item.id);
    if (ids.length === 0) return;
    const starred = !group.flagged;
    setBusy(true);
    setError(null);
    const result = await batchMail({action: starred ? 'star' : 'unstar', ids});
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    const idSet = new Set(ids);
    setItems(current =>
      current.map(row => (idSet.has(row.id) ? {...row, flagged: starred} : row)),
    );
    setThread(current =>
      current
        ? {
            ...current,
            messages: current.messages.map(message =>
              idSet.has(message.id) ? {...message, flagged: starred} : message,
            ),
          }
        : current,
    );
    // In the Starred view an unstared conversation has to leave the list.
    if (folder === 'starred' && !starred) {
      refreshAll();
      return;
    }
    onFoldersChanged?.();
  }

  async function toggleStar(): Promise<void> {
    if (!activeId || busy) return;
    setBusy(true);
    setError(null);
    const result = await setMessageFlags(activeId, {flagged: !activeFlagged});
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setThread(current =>
      current
        ? {
            ...current,
            messages: current.messages.map(message =>
              message.id === activeId ? {...message, flagged: result.data.item.flagged} : message,
            ),
          }
        : current,
    );
    // In the Starred view an unstared conversation has to leave the list.
    refreshAll();
    // On the single-pane layout, unstaring from the Starred view returns to the
    // list instead of leaving a content-area reader whose row just disappeared.
    if (folder === 'starred' && activeFlagged) setReaderOpen(false);
  }

  async function markUnread(): Promise<void> {
    if (!activeId || busy) return;
    setBusy(true);
    setError(null);
    const ids = thread && thread.messages.length > 0 ? thread.messages.map(message => message.id) : [activeId];
    const results = await Promise.all(ids.map(id => setMessageFlags(id, {seen: false})));
    setBusy(false);
    if (results.some(result => !result.ok)) {
      setError('Could not mark the conversation unread.');
      return;
    }
    // Update in place instead of refreshing: a reload would reopen the thread and
    // its "mark opened messages read" effect would immediately undo this.
    const unread = new Set(ids);
    setThread(current =>
      current
        ? {
            ...current,
            messages: current.messages.map(message =>
              unread.has(message.id) ? {...message, unread: true} : message,
            ),
          }
        : current,
    );
    setItems(current =>
      current.map(row => (unread.has(row.id) ? {...row, unread: true} : row)),
    );
    onFoldersChanged?.();
  }

  /**
   * Reflects a fresh message payload after a manual category write: the list row
   * and the open thread both carry the server's `tags[]` (the source of truth).
   */
  function applyMessageTags(messageId: string, tags: string[]): void {
    setItems(current => current.map(row => (row.id === messageId ? {...row, tags} : row)));
    setThread(current =>
      current
        ? {
            ...current,
            messages: current.messages.map(message =>
              message.id === messageId ? threadMessageWithTags(message, tags) : message,
            ),
          }
        : current,
    );
  }

  /** Adds the inline "Add category" chip's value to the message (Enter). */
  async function addCategory(messageId: string): Promise<void> {
    if (busy) return;
    const tag = normalizeMailTag(tagDraft);
    if (tag === null) {
      setError('Category names use a-z, 0-9, dot, dash or underscore.');
      return;
    }
    setBusy(true);
    setError(null);
    const result = await addMessageTag(messageId, tag);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setTagDraft('');
    applyMessageTags(result.data.item.id, result.data.item.tags);
    // The sidebar/palette counts come from the same GET /api/mail/tags list.
    onFoldersChanged?.();
    // The active category filter may include/exclude this message now.
    if (category !== null) setReloadKey(key => key + 1);
  }

  /** Removes one category chip from one message (the mail itself is untouched). */
  async function removeCategory(messageId: string, tag: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await removeMessageTag(messageId, tag);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    applyMessageTags(result.data.item.id, result.data.item.tags);
    onFoldersChanged?.();
    if (category !== null) setReloadKey(key => key + 1);
  }

  async function moveTo(target: MailFolderKey): Promise<void> {
    if (!activeId || busy || activeFolder === target) return;
    setBusy(true);
    setError(null);
    const result = await moveMessage(activeId, target);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    refreshAll();
    // The moved conversation left this view; on mobile go back to the list.
    setReaderOpen(false);
  }

  /** Opens the in-app confirmation for permanently emptying the acting account's Trash. */
  function requestEmptyTrash(): void {
    if (busy || emptyingTrash || total === 0) return;
    setEmptyTrashError(null);
    setEmptyTrashConfirm(true);
  }

  function closeEmptyTrashConfirm(): void {
    if (emptyingTrash) return;
    setEmptyTrashConfirm(false);
    setEmptyTrashError(null);
  }

  /**
   * Permanently empties the acting account's Trash (owner/admin only, enforced
   * server-side). Called from the in-app confirmation modal; on success refreshes
   * folders/counts, clears any selection and closes the reader.
   */
  async function emptyTrashFolder(): Promise<void> {
    if (busy || emptyingTrash) return;
    setEmptyingTrash(true);
    setEmptyTrashError(null);
    setError(null);
    const result = await emptyTrash();
    setEmptyingTrash(false);
    if (!result.ok) {
      setEmptyTrashError(result.message);
      setError(result.message);
      return;
    }
    setEmptyTrashConfirm(false);
    setEmptyTrashError(null);
    setSelectedThreads(new Set());
    setAnchorThreadId(null);
    refreshAll();
    setReaderOpen(false);
  }

  async function remove(): Promise<void> {
    if (!activeId || busy) return;
    setBusy(true);
    setError(null);
    const result = await deleteMessage(activeId);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    refreshAll();
    setReaderOpen(false);
  }

  const listTitle = activeSearch ? 'Search' : (FOLDER_LABELS[folder] ?? 'Inbox');
  const showFolderTag = activeSearch !== null || folder === 'starred';
  const threadSubject = lastMessage?.subject ?? thread?.messages[0]?.subject ?? '';
  const visibleFolderNames = (folderAccess?.items ?? [])
    .map(item => item.name)
    .join(', ')
    .trim();

  return (
    <>
      <section
        className={`list${gmailMode ? ' gmail' : ''}${someSelected ? ' selmode' : ''}${
          readerOpen ? ' reader-open' : ''
        }`}>
        <div className="listhead">
          <SelectBox
            className="headcheck"
            checked={allSelected}
            indeterminate={someSelected && !allSelected}
            label={
              allSelected
                ? 'Deselect all conversations in this view'
                : 'Select all conversations in this view'
            }
            title={allSelected ? 'Clear selection' : 'Select all loaded conversations'}
            testId="all"
            onToggle={() => toggleSelectAll()}
          />
          {someSelected ? (
            <>
              <span className="ltitle selcount" role="status" aria-live="polite">
                {selectedConversationCount} selected
              </span>
              {selectedMessageCount > selectedConversationCount ? (
                <span className="count" title="Messages across the selected conversations">
                  {selectedMessageCount} messages
                </span>
              ) : null}
              <span className="spacer" />
              <button
                type="button"
                className="btn ghost sm selclear"
                title="Clear selection (Esc)"
                aria-label="Clear selection"
                onClick={() => clearSelection()}>
                <X size={13} strokeWidth={2} aria-hidden />
                Clear
              </button>
            </>
          ) : (
            <>
              <span className="ltitle">{listTitle}</span>
              <span className="count" title="Conversations in this view">
                {groups.length}
              </span>
              {listLoading ? <span className="count">…</span> : null}
              {category ? (
                <span
                  className="tag cat-chip"
                  title={`Only mail in the “${category}” category`}
                  style={{flex: 'none', maxWidth: 150, overflow: 'hidden', whiteSpace: 'nowrap'}}>
                  <Tag size={10} strokeWidth={1.8} aria-hidden />
                  <span style={{minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis'}}>
                    Category: {category}
                  </span>
                  <button
                    type="button"
                    className="chipx"
                    aria-label={`Clear category filter ${category}`}
                    title="Clear category filter"
                    onClick={event => {
                      event.stopPropagation();
                      onClearCategory?.();
                    }}>
                    <X size={10} strokeWidth={2} aria-hidden />
                  </button>
                </span>
              ) : null}
              {accountEmail ? (
                <span className="tag account-pill" title={`Mailbox: ${accountEmail}`}>
                  {accountEmail}
                </span>
              ) : null}
              <button
                className="filter"
                onClick={() => refreshAll()}
                title="Refresh this folder"
                aria-label="Refresh this folder">
                <RotateCw size={14} strokeWidth={1.7} aria-hidden />
              </button>
            </>
          )}
        </div>
        {folder === 'trash' && activeSearch === null && total > 0 ? (
          <div className="trashbar" data-trash-bar="true">
            <span className="trashbar-note">Messages here are deleted forever.</span>
            <button
              type="button"
              className="btn secondary sm"
              data-action="empty-trash"
              title="Permanently delete every message in this Trash"
              disabled={busy || emptyingTrash || items.length === 0}
              onClick={() => requestEmptyTrash()}>
              <Trash2 size={14} strokeWidth={1.7} aria-hidden />
              {emptyingTrash ? 'Emptying…' : 'Empty Trash'}
            </button>
          </div>
        ) : null}
        {someSelected ? (
          <div className="selbar" role="toolbar" aria-label="Actions for the selected conversations">
            <button
              type="button"
              className="btn secondary sm"
              title="Mark the selected conversations as read"
              disabled={!canBulkWrite || bulkBusy}
              onClick={() => void runBulk('read')}>
              <MailCheck size={14} strokeWidth={1.7} aria-hidden />
              Mark read
            </button>
            <button
              type="button"
              className="btn secondary sm"
              title="Mark the selected conversations as unread"
              disabled={!canBulkWrite || bulkBusy}
              onClick={() => void runBulk('unread')}>
              <Mail size={14} strokeWidth={1.7} aria-hidden />
              Mark unread
            </button>
            <button
              type="button"
              className="btn secondary sm"
              title="Star the selected conversations"
              disabled={!canBulkWrite || bulkBusy}
              onClick={() => void runBulk('star')}>
              <Star size={14} strokeWidth={1.7} aria-hidden />
              Star
            </button>
            <button
              type="button"
              className="btn secondary sm"
              title="Remove the star from the selected conversations"
              disabled={!canBulkWrite || bulkBusy}
              onClick={() => void runBulk('unstar')}>
              <StarOff size={14} strokeWidth={1.7} aria-hidden />
              Unstar
            </button>
            <span className="selmove-wrap" title="Move the selected conversations to a folder">
              <FolderInput size={14} strokeWidth={1.7} aria-hidden />
              <select
                className="movesel selmove"
                aria-label="Move selected conversations to folder"
                value=""
                disabled={!canBulkWrite || bulkBusy}
                onChange={event => {
                  const target = event.target.value as MailFolderKey;
                  if (target) void runBulk('move', target);
                }}>
                <option value="">Move to ▾</option>
                {visibleMoveTargets.map(target => (
                  <option key={target} value={target} disabled={bulkMoveTargetDisabled(target)}>
                    {FOLDER_LABELS[target]}
                  </option>
                ))}
              </select>
            </span>
            <button
              type="button"
              className="btn secondary sm"
              title={allSelectedInTrash ? 'The selection is already in Trash' : 'Move the selected conversations to Trash'}
              disabled={!canBulkWrite || bulkBusy || allSelectedInTrash}
              onClick={() => void runBulk('delete')}>
              <Trash2 size={14} strokeWidth={1.7} aria-hidden />
              Delete
            </button>
            {!canBulkWrite ? (
              <span className="tiny selhint" title="Read-only folder access">
                Read-only selection
              </span>
            ) : null}
          </div>
        ) : null}
        {restricted ? (
          <div
            className="tiny"
            style={{padding: '6px 12px', color: 'var(--ink3)', lineHeight: 1.4}}
            title="This mailbox is shared with you folder by folder">
            Folder-scoped access{visibleFolderNames.length > 0 ? `: ${visibleFolderNames}` : ''}
          </div>
        ) : null}
        <div className="cards noborder" ref={cardsRef}>
          {error ? <div className="empty">{error}</div> : null}
          {!error && !listLoading && groups.length === 0 ? (
            <div className="empty">
              {category
                ? activeSearch
                  ? `No messages matching “${activeSearch}” in the “${category}” category.`
                  : `No messages in ${FOLDER_LABELS[folder] ?? 'this folder'} with the “${category}” category.`
                : activeSearch
                  ? `No messages match “${activeSearch}”.`
                  : `No messages in ${FOLDER_LABELS[folder] ?? 'this folder'}.`}
            </div>
          ) : null}
          {groups.map((group, index) => {
            const item = group.latest;
            const flags = item as ApiMailRow;
            const selected = item.id === selectedId;
            const picked = selectedThreads.has(group.threadId);
            const rowTags = gmailMode && Array.isArray(item.tags) ? item.tags.slice(0, 3) : [];
            const hasIcons = gmailMode && (flags.hasAttachments === true || flags.hasCalendar === true);
            const showTags =
              rowTags.length > 0 || group.flagged || showFolderTag || group.items.length > 1;
            return (
              <div
                key={group.threadId}
                className={`mailcard${group.unread ? ' unread' : ''}${selected ? ' sel' : ''}${picked ? ' picked' : ''}${gmailMode ? ' gmail-row' : ''}`}
                data-thread={group.threadId}
                data-has-attachments={flags.hasAttachments === true ? 'true' : undefined}
                data-has-calendar={flags.hasCalendar === true ? 'true' : undefined}
                onClick={event => handleRowClick(group, index, event)}>
                <SelectBox
                  className="rowcheck"
                  checked={picked}
                  label={`Select conversation from ${item.sender}: ${item.subject}`}
                  title={
                    picked
                      ? 'Deselect conversation'
                      : 'Select conversation (Shift-click selects a range)'
                  }
                  testId={group.threadId}
                  onToggle={event => handleRowCheck(event, group, index)}
                />
                {gmailMode ? (
                  <button
                    type="button"
                    className={`rowstar${group.flagged ? ' on' : ''}`}
                    title={group.flagged ? 'Remove star' : 'Star this conversation'}
                    aria-label={group.flagged ? 'Remove star' : 'Star this conversation'}
                    aria-pressed={group.flagged}
                    disabled={busy || bulkBusy}
                    onClick={event => void toggleRowStar(group, event)}>
                    <Star
                      size={15}
                      strokeWidth={1.7}
                      fill={group.flagged ? 'currentColor' : 'none'}
                      aria-hidden
                    />
                  </button>
                ) : null}
                <SenderAvatar
                  variant="list"
                  name={item.sender}
                  email={item.email}
                  seed={group.threadId}
                  selfEmail={accountEmail}
                />
                <div className="meta">
                  {gmailMode ? (
                    <div className="who">
                      <span className="who-name">{item.sender}</span>
                      <span className="who-meta">
                        {hasIcons ? (
                          <span className="rowicons">
                            {flags.hasCalendar === true ? (
                              <span
                                className="rowicon cal"
                                title="Calendar invitation"
                                aria-label="Calendar invitation">
                                <CalendarDays size={13} strokeWidth={1.7} aria-hidden />
                              </span>
                            ) : null}
                            {flags.hasAttachments === true ? (
                              <span
                                className="rowicon clip"
                                title="Has attachments"
                                aria-label="Has attachments">
                                <Paperclip size={13} strokeWidth={1.7} aria-hidden />
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                        <span className="tm">{item.time}</span>
                      </span>
                    </div>
                  ) : (
                    <div className="who">
                      <span>{item.sender}</span>
                      <span className="tm">{item.time}</span>
                    </div>
                  )}
                  <div className="subj">{item.subject}</div>
                  <div className="prev">{item.preview}</div>
                  {showTags && (
                    <div className="tags">
                      {rowTags.map(tag => (
                        <span
                          key={`${group.threadId}-tag-${tag}`}
                          className="tag cat-chip"
                          title={`Category: ${tag}`}>
                          <Tag size={10} strokeWidth={1.7} aria-hidden />
                          <span className="cat-chip-label">{tag}</span>
                        </span>
                      ))}
                      {group.items.length > 1 ? (
                        <span className="tag">{group.items.length} messages</span>
                      ) : null}
                      {group.flagged ? (
                        <span className="tag">
                          <Star size={10} strokeWidth={1.7} fill="currentColor" aria-hidden />
                          Starred
                        </span>
                      ) : null}
                      {showFolderTag ? (
                        <span className="tag">{FOLDER_LABELS[item.folder] ?? item.folder}</span>
                      ) : null}
                    </div>
                  )}
                </div>
                {group.unread && !gmailMode ? <span className="dot" /> : null}
              </div>
            );
          })}
          {groups.length > 0 ? (
            <div className="listfoot" data-list-footer>
              <span className="listfoot-info">
                {activeSearch !== null
                  ? `${items.length} match${items.length === 1 ? '' : 'es'}${hasMore ? ' · showing the newest 100' : ''}`
                  : `Showing ${items.length} of ${total} message${total === 1 ? '' : 's'}`}
              </span>
              {activeSearch === null && hasMore ? (
                <button
                  type="button"
                  className="btn secondary sm loadmore"
                  disabled={loadingMore || listLoading}
                  aria-label="Load more messages"
                  onClick={() => void loadMore()}>
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              ) : null}
              {loadMoreError ? (
                <span className="listfoot-error" role="alert">
                  {loadMoreError}{' '}
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}>
                    Retry
                  </button>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <main className={`reader${gmailMode ? ' gmail' : ''}${readerOpen ? ' open' : ''}`}>
        <div className="rtool">
          <button
            type="button"
            className="mback"
            title="Back to the message list"
            aria-label="Back to the message list"
            onClick={backToList}>
            <ArrowLeft size={16} strokeWidth={2} aria-hidden />
            Back
          </button>
          <button
            className="iconbtn"
            title={activeWritable ? 'Mark conversation unread' : 'Read-only folder access'}
            disabled={!activeId || busy || !activeWritable}
            onClick={() => void markUnread()}>
            <Mail size={15} strokeWidth={1.7} aria-hidden />
          </button>
          <button
            className={`iconbtn${activeFlagged ? ' on' : ''}`}
            title={activeWritable ? (activeFlagged ? 'Remove star' : 'Star this conversation') : 'Read-only folder access'}
            disabled={!activeId || busy || !activeWritable}
            onClick={() => void toggleStar()}>
            <Star
              size={15}
              strokeWidth={1.7}
              fill={activeFlagged ? 'currentColor' : 'none'}
              aria-hidden
            />
          </button>
          <button
            className="iconbtn"
            title={activeWritable && folderIsVisible(folderAccess, 'archive') ? 'Archive' : 'Read-only or not shared'}
            disabled={
              !activeId ||
              busy ||
              !activeWritable ||
              !folderIsVisible(folderAccess, 'archive') ||
              activeFolder === 'archive'
            }
            onClick={() => void moveTo('archive')}>
            <Archive size={15} strokeWidth={1.7} aria-hidden />
          </button>
          <button
            className="iconbtn"
            title={activeWritable ? 'Move to Trash' : 'Read-only folder access'}
            disabled={!activeId || busy || !activeWritable || activeFolder === 'trash'}
            onClick={() => void remove()}>
            <Trash2 size={15} strokeWidth={1.7} aria-hidden />
          </button>
          <span style={{display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--ink3)'}}>
            <FolderInput size={14} strokeWidth={1.7} aria-hidden />
            <select
              className="movesel"
              title="Move to folder"
              value=""
              disabled={!activeId || busy || !activeWritable}
              onChange={event => {
                const target = event.target.value as MailFolderKey;
                if (target) void moveTo(target);
              }}>
              <option value="">Move ▾</option>
              {visibleMoveTargets.map(target => (
                <option key={target} value={target} disabled={activeFolder === target}>
                  {FOLDER_LABELS[target]}
                </option>
              ))}
            </select>
          </span>
          {folder === 'trash' && activeSearch === null ? (
            <button
              className="btn secondary sm"
              data-action="empty-trash-reader"
              title="Permanently delete every message in this Trash"
              disabled={busy || emptyingTrash || items.length === 0}
              onClick={() => requestEmptyTrash()}>
              <Trash2 size={14} strokeWidth={1.7} aria-hidden />
              {emptyingTrash ? 'Emptying…' : 'Empty Trash'}
            </button>
          ) : null}
          <div className="spacer" />
          <button
            className="btn secondary sm"
            title="Reply to the latest message"
            disabled={!lastMessage}
            onClick={() => {
              if (lastMessage) onCompose?.(replyPrefill(lastMessage));
            }}>
            <Reply size={14} strokeWidth={1.7} aria-hidden />
            Reply
          </button>
          <button
            className="btn primary sm"
            title="Forward the latest message"
            disabled={!lastMessage}
            onClick={() => {
              if (lastMessage) onCompose?.(forwardPrefill(lastMessage));
            }}>
            <Forward size={14} strokeWidth={1.7} aria-hidden />
            Forward
          </button>
        </div>

        {error ? <div className="empty">{error}</div> : null}

        {!thread ? (
          <div className="empty">
            {threadLoading
              ? 'Loading conversation…'
              : (readerError ??
                (openingDraftId !== null
                  ? 'Opening draft in the composer…'
                  : folder === 'drafts'
                    ? 'Drafts open in the composer — click a draft above to continue editing.'
                    : 'Select a conversation to read it.'))}
          </div>
        ) : (
          <>
            <div className="rsubj">{threadSubject}</div>
            <div className="rmeta">
              <span>
                {thread.count > 1 ? `${thread.count} messages in this conversation` : '1 message'}
              </span>
              {lastMessage ? (
                <>
                  <span>·</span>
                  <SenderAvatar
                    variant="thread"
                    name={lastMessage.sender}
                    email={lastMessage.email}
                    seed={thread.threadId}
                    selfEmail={accountEmail}
                  />
                  <span>
                    last from <b>{lastMessage.sender}</b>
                  </span>
                  <span>·</span>
                  <span>{new Date(lastMessage.receivedAt).toLocaleString('ro-RO')}</span>
                </>
              ) : null}
              <div className="spacer" />
              {lastMessage ? (
                <span className="tag">{FOLDER_LABELS[lastMessage.folder] ?? lastMessage.folder}</span>
              ) : null}
            </div>
            <div className="hr" />
            {threadLoading ? <div className="empty">Loading conversation…</div> : null}
            {thread.messages.map((message, index) => (
              <div key={message.id}>
                <div className="rmeta" style={{flexWrap: 'wrap'}}>
                  <SenderAvatar
                    variant="reader"
                    name={message.sender}
                    email={message.email}
                    seed={message.threadId || message.id}
                    selfEmail={accountEmail}
                  />
                  <b>{message.sender}</b>
                  {message.email && message.email !== message.sender ? (
                    <span>{`<${message.email}>`}</span>
                  ) : null}
                  <span>·</span>
                  <span>to {message.to.length > 0 ? message.to.join(', ') : 'me'}</span>
                  <span>·</span>
                  <span>{new Date(message.receivedAt).toLocaleString('ro-RO')}</span>
                  {message.unread ? <span className="tag">Unread</span> : null}
                  {message.flagged ? (
                    <span className="tag">
                      <Star size={10} strokeWidth={1.7} fill="currentColor" aria-hidden />
                      Starred
                    </span>
                  ) : null}
                  {tagsOfMessage(message, selectedGroup).map(tag => {
                    // Categories are writable exactly where the message is: a
                    // read-only folder grant shows the chip without the ×.
                    const writable = canWriteFolder(message.folder);
                    return (
                      <span
                        key={`msg-${message.id}-tag-${tag}`}
                        className="tag cat-chip"
                        title={`Category: ${tag}`}>
                        <Tag size={10} strokeWidth={1.7} aria-hidden />
                        <span className="cat-chip-label">{tag}</span>
                        {writable ? (
                          <button
                            type="button"
                            className="chipx"
                            aria-label={`Remove category ${tag}`}
                            title={`Remove the “${tag}” category from this message`}
                            disabled={busy}
                            onClick={event => {
                              event.stopPropagation();
                              void removeCategory(message.id, tag);
                            }}>
                            <X size={10} strokeWidth={2} aria-hidden />
                          </button>
                        ) : null}
                      </span>
                    );
                  })}
                  {/* Inline "Add category" chip on the conversation's latest message:
                      categories are stored per message copy, and the latest copy is
                      the one the reader is about. */}
                  {index === thread.messages.length - 1 && canWriteFolder(message.folder) ? (
                    <span className="tag cat-chip addcat" title="Add a category to this message">
                      <Tag size={10} strokeWidth={1.7} aria-hidden />
                      <input
                        value={tagDraft}
                        onChange={event => setTagDraft(event.target.value)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void addCategory(message.id);
                          } else if (event.key === 'Escape') {
                            setTagDraft('');
                          }
                        }}
                        placeholder="Add category"
                        aria-label="Add category"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={32}
                        disabled={busy}
                      />
                    </span>
                  ) : null}
                  <div className="spacer" />
                  {thread.count > 1 ? (
                    <span className="tag">
                      {index === thread.messages.length - 1 ? 'Latest' : `#${index + 1}`}
                    </span>
                  ) : null}
                </div>
                <MailBody message={message} />
                <AttachmentChips message={message} />
                {index < thread.messages.length - 1 ? <div className="hr" /> : null}
              </div>
            ))}
          </>
        )}
      </main>

      {emptyTrashConfirm ? (
        <Modal
          name="empty-trash"
          title="Empty Trash?"
          subtitle={accountEmail || undefined}
          size="sm"
          busy={emptyingTrash}
          onClose={closeEmptyTrashConfirm}
          footer={
            <>
              <button
                type="button"
                className="btn danger sm"
                data-action="confirm-empty-trash"
                disabled={emptyingTrash}
                onClick={() => void emptyTrashFolder()}>
                <Trash2 size={14} strokeWidth={1.7} aria-hidden />
                {emptyingTrash ? 'Emptying…' : 'Empty Trash'}
              </button>
              <div className="spacer" />
              <button
                type="button"
                className="btn secondary sm"
                data-action="cancel-empty-trash"
                disabled={emptyingTrash}
                onClick={closeEmptyTrashConfirm}>
                Cancel
              </button>
            </>
          }>
          <div className="trash-confirm">
            <span className="trash-confirm-icon" aria-hidden="true">
              <AlertTriangle size={18} strokeWidth={1.8} />
            </span>
            <div className="trash-confirm-body">
              <p className="trash-confirm-lead">
                Permanently delete <b>{total} message{total === 1 ? '' : 's'}</b> from Trash
                {accountEmail ? (
                  <>
                    {' '}of <b>{accountEmail}</b>
                  </>
                ) : null}
                ?
              </p>
              <p className="trash-confirm-note">
                This cannot be undone. Every message in Trash, with its attachments and categories,
                is removed for good.
              </p>
              {emptyTrashError ? (
                <div className="trash-confirm-error" role="alert">
                  {emptyTrashError}
                </div>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
