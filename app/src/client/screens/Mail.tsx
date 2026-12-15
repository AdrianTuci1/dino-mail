import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  ACCOUNT_SWITCHED_EVENT,
  addMessageTag,
  deleteMessage,
  emptyTrash,
  fetchFolderMessages,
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
import '../mail-view.css';
import {
  Archive,
  Download,
  FolderInput,
  Forward,
  Mail,
  Reply,
  RotateCw,
  Star,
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

const MAIL_THEME_VARS = [
  ['--bg', '--mv-bg'],
  ['--surface', '--mv-surface'],
  ['--muted', '--mv-muted'],
  ['--line', '--mv-line'],
  ['--line2', '--mv-line2'],
  ['--ink', '--mv-ink'],
  ['--ink2', '--mv-ink2'],
  ['--ink3', '--mv-ink3'],
  ['--ink4', '--mv-ink4'],
  ['--accent', '--mv-accent'],
  ['--on-accent', '--mv-on-accent'],
  ['--info', '--mv-info'],
  ['--success', '--mv-success'],
  ['--warning', '--mv-warning'],
  ['--error', '--mv-error'],
] as const;

/** Base styles inside the iframe: theme-driven, readable, no hard-coded white. */
const MAIL_FRAME_BASE_CSS = [
  'html,body{margin:0;padding:0;background:transparent;}',
  // `display:flow-root` establishes a block formatting context, so child
  // margins cannot collapse out of the body: `scrollHeight` then measures the
  // real content height the auto-height observer relies on.
  'body{display:flow-root;font-family:Figtree,-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;font-size:13.5px;line-height:1.65;color:var(--mv-ink,#141414);overflow-wrap:anywhere;word-break:break-word;}',
  '.mv-email-root{display:flow-root;}',
  'a{color:var(--mv-info,#0074E2);}',
  'img{max-width:100%;height:auto;}',
  'table{max-width:100%;}',
  'pre{white-space:pre-wrap;overflow-wrap:anywhere;}',
  'blockquote{margin:8px 0;padding:0 0 0 10px;border-left:2px solid var(--mv-line,#E7E7E9);color:var(--mv-ink2,#5C5C5C);}',
  'hr{border:0;border-top:1px solid var(--mv-line,#E7E7E9);margin:10px 0;}',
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
  /** True when anything visible survives (text, image, table or rule). */
  hasContent: boolean;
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
  return {html: safeHtml, styles, hasContent};
}

/**
 * Element whose computed style carries the shell's theme tokens.
 *
 * Theme tokens are scoped to `.app[data-theme=…]` (the login/setup shells have
 * no `.app` and stay on `:root` light defaults), so reading `documentElement`
 * alone would always yield the light palette. The reader lives inside `.app`.
 */
function mailThemeSource(): Element {
  return document.querySelector('.app') ?? document.documentElement;
}

function readMailThemeCss(): string {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return '';
  const computed = getComputedStyle(mailThemeSource());
  const declarations = MAIL_THEME_VARS.map(([source, target]) => {
    const value = computed.getPropertyValue(source).trim();
    return value.length > 0 ? `${target}:${value};` : '';
  }).join('');
  return declarations.length > 0 ? `:root{${declarations}}` : '';
}

/** Copies the shell's current theme values into the iframe's `--mv-*` variables. */
function applyMailThemeVars(doc: Document): void {
  if (typeof getComputedStyle !== 'function') return;
  const computed = getComputedStyle(mailThemeSource());
  for (const [source, target] of MAIL_THEME_VARS) {
    const value = computed.getPropertyValue(source).trim();
    if (value.length > 0) doc.documentElement.style.setProperty(target, value);
  }
}

function buildMailFrameDocument(body: string, styles: string, themeCss: string): string {
  // Email CSS first, our base second (keeps base body/link typography on the
  // theme), theme variables last (an email's own :root rules cannot override
  // the shell's theme). `</style` inside a CSS string is escaped.
  const emailCss = styles.replace(/<\/style/gi, '<\\/style');
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<style id="mv-email-css">${emailCss}</style>` +
    `<style id="mv-base-css">${MAIL_FRAME_BASE_CSS}</style>` +
    `<style id="mv-theme-css">${themeCss}</style>` +
    `</head><body><div class="mv-email-root">${body}</div></body></html>`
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
        ? buildMailFrameDocument(sanitized.html, sanitized.styles, readMailThemeCss())
        : '',
    [showHtml, sanitized],
  );

  const handleFrameLoad = useCallback(() => {
    setFrameReady(value => value + 1);
  }, []);

  // Auto-height + live theme: the frame is same-origin (no allow-scripts), so
  // the parent can measure its content, follow image loads and copy theme vars
  // into it when the shell's theme changes.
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

    applyMailThemeVars(doc);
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

    const themeObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (!cancelled) applyMailThemeVars(doc);
          })
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme', 'data-has-bg'],
    });
    themeObserver?.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme', 'data-has-bg'],
    });
    // The theme itself lives on `.app[data-theme]` (plus its inline `--app-bg-*`
    // style); watch it too so a theme switch refreshes the iframe tokens.
    const appRoot = document.querySelector('.app');
    if (appRoot) {
      themeObserver?.observe(appRoot, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme', 'data-has-bg'],
      });
    }
    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const onMediaChange = (): void => applyMailThemeVars(doc);
    media?.addEventListener?.('change', onMediaChange);

    return () => {
      cancelled = true;
      window.clearTimeout(settleTimer);
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      media?.removeEventListener?.('change', onMediaChange);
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
          style={{marginTop: 0, padding: '6px 9px', maxWidth: 320, gap: 8, textDecoration: 'none', color: 'inherit'}}>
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
  const [items, setItems] = useState<ApiMail[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [thread, setThread] = useState<MailThreadView | null>(null);
  const [activeSearch, setActiveSearch] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  /** Draft shown in the reader's inline "Add category" chip. */
  const [tagDraft, setTagDraft] = useState('');
  /** Draft id currently being fetched for the composer (blocks double clicks). */
  const [openingDraftId, setOpeningDraftId] = useState<string | null>(null);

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
    setActiveSearch(null);
    setReaderError(null);
    setError(null);
    setFolderAccess(null);
  }, [accountId]);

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

  // List: folder contents, or debounced server-side search results, narrowed to
  // the active plus-addressing category. The tag is sent to the server (which
  // filters before LIMIT) and re-applied client-side, so a server that predates
  // the `tag` parameter still shows a correct list instead of an unfiltered one.
  useEffect(() => {
    let cancelled = false;
    const trimmed = query.trim();
    const categoryFilter = category?.trim().toLowerCase() ?? '';
    setListLoading(true);
    setError(null);

    function inCategory(items: ApiMail[]): ApiMail[] {
      if (categoryFilter.length === 0) return items;
      return items.filter(item => item.tags.includes(categoryFilter));
    }

    async function load(): Promise<void> {
      if (trimmed.length > 0) {
        const data = await searchMail(trimmed);
        if (cancelled) return;
        if (data === null) {
          setError('Could not reach the mail store. Check that the server is running.');
          setItems([]);
          setSelectedId(null);
        } else {
          const matches = inCategory(data);
          setItems(matches);
          setActiveSearch(trimmed);
          // Drafts are edited in the composer, not the reader, so never auto-select
          // one: pick the first real conversation instead (or nothing in Drafts).
          setSelectedId(current => {
            if (current && matches.some(item => item.id === current && item.folder !== 'drafts')) {
              return current;
            }
            return matches.find(item => item.folder !== 'drafts')?.id ?? null;
          });
        }
        setListLoading(false);
        return;
      }

      const result = await fetchFolderMessages(folder, categoryFilter.length > 0 ? categoryFilter : null);
      if (cancelled) return;
      if (!result.ok) {
        // 403 = the folder was not shared with this session (folder-level ACL).
        setError(
          result.status === 403
            ? result.message
            : result.message || 'Could not reach the mail store.',
        );
        setItems([]);
        setSelectedId(null);
        setListLoading(false);
        return;
      }
      const data = inCategory(result.items);
      setItems(data);
      setActiveSearch(null);
      setSelectedId(current => {
        if (current && data.some(item => item.id === current && item.folder !== 'drafts')) {
          return current;
        }
        return data.find(item => item.folder !== 'drafts')?.id ?? null;
      });
      setListLoading(false);
    }

    const timer = trimmed.length > 0 ? window.setTimeout(() => void load(), 300) : null;
    if (timer === null) void load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [folder, query, category, version, reloadKey, accountId, restricted]);

  // Selected row -> conversation id. Depends on the stable id, not the object,
  // so marking messages read does not refetch the thread.
  const selectedGroup = useMemo(
    () => groups.find(group => group.items.some(item => item.id === selectedId)) ?? null,
    [groups, selectedId],
  );
  const selectedThreadId = selectedGroup?.threadId ?? null;
  const fallbackMessageId = selectedGroup?.latest.id ?? selectedId;

  // Reader: load the whole conversation; opening it marks every unread message read.
  useEffect(() => {
    const threadId = selectedThreadId;
    const fallbackId = fallbackMessageId;
    if (!threadId || !fallbackId) {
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
  }, [selectedThreadId, fallbackMessageId, reloadKey, onFoldersChanged, accountId, threadRestricted]);

  function refreshAll(): void {
    setReloadKey(key => key + 1);
    onFoldersChanged?.();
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
    setReloadKey(key => key + 1);
    onFoldersChanged?.();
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
  }

  /** Permanently empties the acting account's Trash (owner/admin only). */
  async function emptyTrashFolder(): Promise<void> {
    if (busy || emptyingTrash) return;
    const label = FOLDER_LABELS[folder] ?? 'Trash';
    const confirmed = window.confirm(
      `Permanently delete every message in ${label}${accountEmail ? ` of ${accountEmail}` : ''}? This cannot be undone.`,
    );
    if (!confirmed) return;
    setEmptyingTrash(true);
    setError(null);
    const result = await emptyTrash();
    setEmptyingTrash(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    refreshAll();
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
      <section className="list">
        <div className="listhead">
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
            <span
              className="tag"
              title={`Mailbox: ${accountEmail}`}
              style={{
                maxWidth: 96,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                marginLeft: 'auto',
              }}>
              {accountEmail}
            </span>
          ) : null}
          <button
            className="filter"
            onClick={() => refreshAll()}
            title="Refresh this folder"
            style={accountEmail ? {marginLeft: 0} : undefined}>
            <RotateCw size={14} strokeWidth={1.7} aria-hidden />
          </button>
        </div>
        {restricted ? (
          <div
            className="tiny"
            style={{padding: '6px 12px', color: 'var(--ink3)', lineHeight: 1.4}}
            title="This mailbox is shared with you folder by folder">
            Folder-scoped access{visibleFolderNames.length > 0 ? `: ${visibleFolderNames}` : ''}
          </div>
        ) : null}
        <div className="cards noborder">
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
          {groups.map(group => {
            const item = group.latest;
            const selected = item.id === selectedId;
            return (
              <div
                key={group.threadId}
                className={`mailcard${group.unread ? ' unread' : ''}${selected ? ' sel' : ''}`}
                onClick={() => {
                  // Drafts reopen in the composer rather than the reader.
                  if (item.folder === 'drafts') {
                    void openDraft(item.id);
                    return;
                  }
                  setSelectedId(item.id);
                }}>
                <SenderAvatar
                  variant="list"
                  name={item.sender}
                  email={item.email}
                  seed={group.threadId}
                  selfEmail={accountEmail}
                />
                <div className="meta">
                  <div className="who">
                    <span>{item.sender}</span>
                    <span className="tm">{item.time}</span>
                  </div>
                  <div className="subj">{item.subject}</div>
                  <div className="prev">{item.preview}</div>
                  {(group.flagged || showFolderTag || group.items.length > 1) && (
                    <div className="tags">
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
                {group.unread && <span className="dot" />}
              </div>
            );
          })}
        </div>
      </section>

      <main className="reader">
        <div className="rtool">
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
          {folder === 'trash' ? (
            <button
              className="btn secondary sm"
              title="Permanently delete every message in this Trash"
              disabled={busy || emptyingTrash || items.length === 0}
              onClick={() => void emptyTrashFolder()}>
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
    </>
  );
}
