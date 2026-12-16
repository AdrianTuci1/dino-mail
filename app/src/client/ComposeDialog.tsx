/**
 * Self-contained compose dialog: To/Cc/Bcc, subject, body and attachments.
 *
 * Deliberately standalone (no App.tsx changes): the lead mounts it once and the
 * old inline composer block is removed. It reuses the app's existing composer
 * markup/classes (`overlay on`, `composer`, `ch`, `cb`, `cf`, `f-row`, `attach`)
 * so it looks identical to the current composer — no new card styles.
 *
 * Prefill: {to, cc, bcc, subject, body, title}. The values are copied into local
 * state when the dialog opens, so reply/forward prefill and a blank "New message"
 * both work, and typing does not fight the parent's state.
 *
 * Drafts: a draft id (from a Drafts-folder row) keeps autosave on the same row;
 * "Save draft" is explicit, typing autosaves after two idle seconds, closing
 * flushes a pending change, discarding removes a saved draft, and a successful
 * send deletes it (no stale draft left in Drafts).
 */

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {Check, Paperclip, Send, Trash2, X} from 'lucide-react';
import {
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  deleteDraft,
  formatBytes,
  saveDraft,
  sendMailWithAttachments,
  totalBytes,
  validateAttachments,
  type ComposeDraftInput,
  type ComposeSentResult,
} from './compose-api';

export interface ComposeDialogProps {
  /** Controls visibility; the dialog renders nothing while closed. */
  open: boolean;
  /** Called on ✕, overlay click, Escape, 🗑 or after a successful send. */
  onClose: () => void;
  /** Called once after the server confirms the send (e.g. refresh Sent). */
  onSent?: (result: ComposeSentResult) => void;
  /** Prefill values; read when the dialog opens. */
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  /** Heading: "New message" / "Reply" / "Forward" / "Draft". */
  title?: string;
  /** Existing draft row to update while editing (opened from the Drafts folder). */
  draftId?: string;
  /** A draft row was created, updated or deleted: the shell should reload Drafts. */
  onDraftsChanged?: () => void;
}

interface PickedFile {
  file: File;
  key: string;
}

/** How long "✓ Sent" stays up before the dialog closes itself. */
const SUCCESS_CLOSE_DELAY_MS = 900;

/** Idle time after a keystroke before the composer autosaves. */
const AUTOSAVE_IDLE_MS = 2000;

/** How long the "✓ Draft saved" badge stays visible. */
const SAVED_BADGE_MS = 2500;

/**
 * Compose window size (desktop only; phones use the full-window sheet).
 *
 * The window is docked bottom-right; dragging the accent outer curve at its
 * top-left corner changes width and height (the bottom-right corner stays put).
 * Size is stored per browser so the next compose/reply/forward reopens at the
 * last chosen size; double-click (or Home/0 on the handle) resets to the default
 * 520px card. Bounds keep the window reachable inside the 24px overlay gutter.
 */
const COMPOSE_SIZE_KEY = 'dino-mail:compose-size:v1';
const COMPOSE_MIN_WIDTH = 380;
const COMPOSE_MIN_HEIGHT = 360;
const COMPOSE_VIEWPORT_GUTTER = 48;

interface ComposeSize {
  width: number;
  height: number;
}

function clampComposeSize(size: ComposeSize): ComposeSize {
  const maxWidth = Math.max(COMPOSE_MIN_WIDTH, window.innerWidth - COMPOSE_VIEWPORT_GUTTER);
  const maxHeight = Math.max(COMPOSE_MIN_HEIGHT, window.innerHeight - COMPOSE_VIEWPORT_GUTTER);
  return {
    width: Math.round(Math.min(Math.max(size.width, COMPOSE_MIN_WIDTH), maxWidth)),
    height: Math.round(Math.min(Math.max(size.height, COMPOSE_MIN_HEIGHT), maxHeight)),
  };
}

function readStoredComposeSize(): ComposeSize | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(COMPOSE_SIZE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ComposeSize>;
    if (
      typeof parsed.width !== 'number' ||
      typeof parsed.height !== 'number' ||
      !Number.isFinite(parsed.width) ||
      !Number.isFinite(parsed.height)
    ) {
      return null;
    }
    return clampComposeSize({width: parsed.width, height: parsed.height});
  } catch {
    return null;
  }
}

function storeComposeSize(size: ComposeSize | null): void {
  try {
    if (size) window.localStorage.setItem(COMPOSE_SIZE_KEY, JSON.stringify(size));
    else window.localStorage.removeItem(COMPOSE_SIZE_KEY);
  } catch {
    // Storage may be disabled (private mode); resizing still works for this open.
  }
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export function ComposeDialog({
  open,
  onClose,
  onSent,
  to = '',
  cc = '',
  bcc = '',
  subject = '',
  body = '',
  title = 'New message',
  draftId,
  onDraftsChanged,
}: ComposeDialogProps) {
  const [toValue, setToValue] = useState(to);
  const [ccValue, setCcValue] = useState(cc);
  const [bccValue, setBccValue] = useState(bcc);
  const [subjectValue, setSubjectValue] = useState(subject);
  const [bodyValue, setBodyValue] = useState(body);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const closeTimerRef = useRef<number | null>(null);

  // Draft bookkeeping: the server row this dialog updates (null until saved),
  // and the content snapshot that matches it, so closing an unchanged draft
  // does not write anything. Refs keep queued saves reading the latest values.
  const draftIdRef = useRef<string | null>(null);
  const lastSavedRef = useRef('');
  const contentRef = useRef<ComposeDraftInput>({to, cc, bcc, subject, text: body});
  const sendingRef = useRef(false);
  const sentRef = useRef(false);
  const discardedRef = useRef(false);
  const autosaveTimerRef = useRef<number | null>(null);
  const savedBadgeTimerRef = useRef<number | null>(null);
  const saveChainRef = useRef<Promise<unknown> | null>(null);

  // Resizable compose card (desktop): `size` null = the CSS default (520px wide,
  // auto height). Dragging the top-left accent curve adjusts both dimensions.
  const [size, setSize] = useState<ComposeSize | null>(() => readStoredComposeSize());
  const sizeRef = useRef<ComposeSize | null>(size);
  sizeRef.current = size;
  const [resizing, setResizing] = useState(false);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const resizeDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
  } | null>(null);

  const contentKey = JSON.stringify([toValue, ccValue, bccValue, subjectValue, bodyValue]);
  const hasContent = [toValue, ccValue, bccValue, subjectValue, bodyValue].some(
    value => value.trim().length > 0,
  );

  // Latest content for the async save path (queued saves run after later renders).
  contentRef.current = {
    to: toValue,
    cc: ccValue,
    bcc: bccValue,
    subject: subjectValue,
    text: bodyValue,
  };
  sendingRef.current = sending;

  // Reset from prefill every time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setToValue(to);
    setCcValue(cc);
    setBccValue(bcc);
    setSubjectValue(subject);
    setBodyValue(body);
    setFiles([]);
    setSending(false);
    setSent(false);
    setError(null);
    setDirty(false);
    setSaveStatus('idle');
    setSaveError(null);
    draftIdRef.current = draftId ?? null;
    lastSavedRef.current = JSON.stringify([to, cc, bcc, subject, body]);
    sendingRef.current = false;
    sentRef.current = false;
    discardedRef.current = false;
    resizeDragRef.current = null;
    setResizing(false);
    setSize(readStoredComposeSize());
    // Intentionally keyed on `open` only: the prefill is read when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Clear pending timers if the component unmounts first.
  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (autosaveTimerRef.current !== null) window.clearTimeout(autosaveTimerRef.current);
      if (savedBadgeTimerRef.current !== null) window.clearTimeout(savedBadgeTimerRef.current);
    },
    [],
  );

  // Track whether the content differs from what the server has.
  useEffect(() => {
    if (!open) return;
    setDirty(contentKey !== lastSavedRef.current);
  }, [open, contentKey]);

  // Autosave: two seconds after the last edit, upsert the draft row. Failures are
  // surfaced inline but never block typing or sending.
  useEffect(() => {
    if (!open || sending || sent) return;
    if (!dirty || !hasContent) return;
    const timer = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      void queueSave();
    }, AUTOSAVE_IDLE_MS);
    autosaveTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (autosaveTimerRef.current === timer) autosaveTimerRef.current = null;
    };
    // queueSave is intentionally not a dependency: the timer only has to fire once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sending, sent, dirty, hasContent, contentKey]);

  // Keep a chosen size inside the viewport when the browser window shrinks.
  useEffect(() => {
    if (!open) return;
    function onViewportResize(): void {
      setSize(previous => {
        if (!previous) return previous;
        const next = clampComposeSize(previous);
        return next.width === previous.width && next.height === previous.height ? previous : next;
      });
    }
    window.addEventListener('resize', onViewportResize);
    return () => window.removeEventListener('resize', onViewportResize);
  }, [open]);

  // While dragging the corner, keep the resize cursor and suppress text selection.
  useEffect(() => {
    if (!resizing) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'nwse-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [resizing]);

  // The app also handles Escape; doing it here keeps the dialog self-contained.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent): void {
      // close() (not onClose) so Escape flushes a pending autosave like ✕ does.
      if (event.key === 'Escape') close();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, sending, onClose]);

  if (!open) return null;

  // ---- top-left corner resize ------------------------------------------------
  // The window is anchored bottom-right by the overlay; dragging the top-left
  // handle left/up grows width/height, right/down shrinks them. Pointer capture
  // keeps the drag alive even when the pointer leaves the small arc.
  function startResize(event: ReactPointerEvent<HTMLButtonElement>): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const rect = composerRef.current?.getBoundingClientRect();
    if (!rect) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic/stale pointer: drag still works while the pointer stays on the handle.
    }
    resizeDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: rect.width,
      startHeight: rect.height,
    };
    const start = clampComposeSize({width: rect.width, height: rect.height});
    sizeRef.current = start;
    setSize(start);
    setResizing(true);
  }

  function moveResize(event: ReactPointerEvent<HTMLButtonElement>): void {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const next = clampComposeSize({
      width: drag.startWidth - (event.clientX - drag.startX),
      height: drag.startHeight - (event.clientY - drag.startY),
    });
    if (sizeRef.current?.width === next.width && sizeRef.current?.height === next.height) return;
    sizeRef.current = next;
    setSize(next);
  }

  function finishResize(event: ReactPointerEvent<HTMLButtonElement>): void {
    if (!resizeDragRef.current) return;
    resizeDragRef.current = null;
    setResizing(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // already released
    }
    if (sizeRef.current) storeComposeSize(sizeRef.current);
  }

  function resetComposeSize(): void {
    resizeDragRef.current = null;
    setResizing(false);
    sizeRef.current = null;
    setSize(null);
    storeComposeSize(null);
  }

  /** Keyboard resize: arrows nudge (Shift = 40px), Home/0 resets the default. */
  function nudgeResize(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (event.key === 'Home' || event.key === '0') {
      event.preventDefault();
      resetComposeSize();
      return;
    }
    const step = event.shiftKey ? 40 : 16;
    let widthDelta = 0;
    let heightDelta = 0;
    if (event.key === 'ArrowLeft') widthDelta = step;
    else if (event.key === 'ArrowRight') widthDelta = -step;
    else if (event.key === 'ArrowUp') heightDelta = step;
    else if (event.key === 'ArrowDown') heightDelta = -step;
    else return;
    event.preventDefault();
    const current = composerRef.current?.getBoundingClientRect();
    if (!current) return;
    const base = sizeRef.current ?? {width: current.width, height: current.height};
    const next = clampComposeSize({width: base.width + widthDelta, height: base.height + heightDelta});
    sizeRef.current = next;
    setSize(next);
    storeComposeSize(next);
  }

  /**
   * Upserts the draft row. Serialized through `saveChainRef` so an autosave
   * cannot overtake the explicit save or the delete-after-send that follows it.
   */
  function queueSave(): Promise<boolean> {
    const previous = saveChainRef.current ?? Promise.resolve();
    const next = previous.then(
      () => persistDraft(),
      () => persistDraft(),
    );
    saveChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function persistDraft(): Promise<boolean> {
    if (sendingRef.current || sentRef.current || discardedRef.current) return false;
    const values = contentRef.current;
    const snapshot = JSON.stringify([values.to, values.cc, values.bcc, values.subject, values.text]);
    const existing = draftIdRef.current;
    const meaningful = [values.to, values.cc, values.bcc, values.subject, values.text].some(
      value => value.trim().length > 0,
    );
    // Nothing changed: an opened draft or a reply prefill is not rewritten.
    if (snapshot === lastSavedRef.current) return true;
    // A blank new message has nothing worth storing.
    if (!existing && !meaningful) return false;

    setSaveStatus('saving');
    setSaveError(null);
    const input: ComposeDraftInput = {...values};
    let outcome = await saveDraft(input, existing ?? undefined);
    // The draft was deleted in another tab (or by a send): recreate it silently.
    if (!outcome.ok && outcome.error === 'not_found' && existing) {
      draftIdRef.current = null;
      outcome = await saveDraft(input);
    }
    if (!outcome.ok) {
      setSaveStatus('error');
      setSaveError(outcome.message);
      return false;
    }
    // A send or discard raced this save: never leave a leftover draft behind.
    if (sentRef.current || discardedRef.current) {
      await deleteDraft(outcome.id);
      onDraftsChanged?.();
      return false;
    }
    draftIdRef.current = outcome.id;
    lastSavedRef.current = snapshot;
    setDirty(
      JSON.stringify([
        contentRef.current.to,
        contentRef.current.cc,
        contentRef.current.bcc,
        contentRef.current.subject,
        contentRef.current.text,
      ]) !== snapshot,
    );
    setSaveStatus('saved');
    setSaveError(null);
    onDraftsChanged?.();
    if (savedBadgeTimerRef.current !== null) window.clearTimeout(savedBadgeTimerRef.current);
    savedBadgeTimerRef.current = window.setTimeout(() => {
      savedBadgeTimerRef.current = null;
      setSaveStatus('idle');
    }, SAVED_BADGE_MS);
    return true;
  }

  function clearAutosaveTimer(): void {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }

  function close(): void {
    if (sending) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    clearAutosaveTimer();
    // Best-effort flush: closing a draft after typing keeps the text.
    if (!sentRef.current && !discardedRef.current) void queueSave();
    onClose();
  }

  /** 🗑: close without saving, and remove the stored draft if there is one. */
  async function discard(): Promise<void> {
    if (sending) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    clearAutosaveTimer();
    discardedRef.current = true;
    const id = draftIdRef.current;
    draftIdRef.current = null;
    // Pretend the current text is saved so the close path does not flush it.
    lastSavedRef.current = JSON.stringify([
      contentRef.current.to,
      contentRef.current.cc,
      contentRef.current.bcc,
      contentRef.current.subject,
      contentRef.current.text,
    ]);
    onClose();
    if (id === null) return;
    const deleted = await deleteDraft(id);
    if (deleted) onDraftsChanged?.();
  }

  function handleSaveDraft(): void {
    if (sending || sent) return;
    clearAutosaveTimer();
    void queueSave();
  }

  function addFiles(selected: FileList | null): void {
    if (!selected || selected.length === 0) return;
    const incoming = Array.from(selected);
    const candidate = [...files.map(item => item.file), ...incoming];
    const invalid = validateAttachments(candidate);
    if (invalid) {
      setError(invalid);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    setError(null);
    setFiles(current => [
      ...current,
      ...incoming.map((file, index) => ({
        file,
        key: `${file.name}-${file.size}-${file.lastModified}-${index}`,
      })),
    ]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  function removeFile(key: string): void {
    setFiles(current => current.filter(item => item.key !== key));
    setError(null);
  }

  async function handleSend(): Promise<void> {
    if (sending || sent) return;
    if (toValue.trim().length === 0) {
      setError('Add at least one recipient in "To".');
      return;
    }
    const invalid = validateAttachments(files.map(item => item.file));
    if (invalid) {
      setError(invalid);
      return;
    }

    setSending(true);
    sendingRef.current = true;
    clearAutosaveTimer();
    setError(null);
    const outcome = await sendMailWithAttachments(
      {
        to: toValue.trim(),
        cc: ccValue.trim(),
        bcc: bccValue.trim(),
        subject: subjectValue,
        text: bodyValue,
      },
      files.map(item => item.file),
    );

    if (!outcome.ok) {
      setSending(false);
      sendingRef.current = false;
      setError(outcome.message);
      return;
    }

    // Sent: from here on no autosave may recreate the draft. Wait for any save
    // already in flight, then drop the draft row so Drafts never shows it again.
    sentRef.current = true;
    setSending(false);
    sendingRef.current = false;
    setSent(true);
    if (saveChainRef.current) await saveChainRef.current;
    const draftToDelete = draftIdRef.current;
    draftIdRef.current = null;
    if (draftToDelete !== null) {
      await deleteDraft(draftToDelete);
      onDraftsChanged?.();
    }
    onSent?.(outcome.result);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, SUCCESS_CLOSE_DELAY_MS);
  }

  const attachedBytes = totalBytes(files.map(item => item.file));

  return (
    <div
      className={`overlay on compose-overlay${resizing ? ' resizing' : ''}`}
      onClick={event => {
        if (event.target === event.currentTarget) close();
      }}>
      <div className="composer-wrap" style={size ? {width: `${size.width}px`} : undefined}>
        <button
          type="button"
          className="composer-resize"
          aria-label="Resize message window"
          title="Drag to resize · double-click to reset"
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onLostPointerCapture={() => {
            if (!resizeDragRef.current) return;
            resizeDragRef.current = null;
            setResizing(false);
            if (sizeRef.current) storeComposeSize(sizeRef.current);
          }}
          onDoubleClick={event => {
            event.preventDefault();
            resetComposeSize();
          }}
          onKeyDown={nudgeResize}>
          <svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true" focusable="false">
            <path className="composer-resize-halo" d="M 28 8 A 20 20 0 0 0 8 28" />
            <path className="composer-resize-arc" d="M 28 8 A 20 20 0 0 0 8 28" />
          </svg>
        </button>
        <div
          ref={composerRef}
          className="composer"
          role="dialog"
          aria-modal="true"
          aria-label={title}
          style={size ? {width: '100%', height: `${size.height}px`} : undefined}>
        <div className="ch">
          <span>{sent ? 'Message sent' : title}</span>
          <button style={{color: 'var(--composer-head-ink)', display: 'inline-flex', opacity: 0.62}} aria-label="Close" onClick={close}>
            <X size={16} strokeWidth={1.7} aria-hidden />
          </button>
        </div>

        <div className="cb">
          {sent ? (
            <div style={{padding: '18px 2px', display: 'flex', flexDirection: 'column', gap: 6}}>
              <span
                style={{
                  fontSize: 14,
                  fontWeight: 650,
                  color: 'var(--success)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}>
                <Check size={15} strokeWidth={1.7} aria-hidden />
                Sent
              </span>
              <span style={{fontSize: 12, color: 'var(--ink3)'}}>
                A copy was saved to Sent.
              </span>
            </div>
          ) : (
            <>
              <div className="f-row">
                To <input
                  value={toValue}
                  placeholder="name@example.com"
                  onChange={event => setToValue(event.target.value)}
                  disabled={sending}
                  autoFocus
                />
              </div>
              <div className="f-row">
                Cc <input
                  value={ccValue}
                  placeholder="optional"
                  onChange={event => setCcValue(event.target.value)}
                  disabled={sending}
                />
              </div>
              <div className="f-row">
                Bcc <input
                  value={bccValue}
                  placeholder="optional"
                  onChange={event => setBccValue(event.target.value)}
                  disabled={sending}
                />
              </div>
              <div className="f-row">
                Subject <input
                  value={subjectValue}
                  placeholder="Subject"
                  onChange={event => setSubjectValue(event.target.value)}
                  disabled={sending}
                />
              </div>
              <textarea
                value={bodyValue}
                placeholder="Write your message…"
                onChange={event => setBodyValue(event.target.value)}
                disabled={sending}
                style={{
                  minHeight: 140,
                  fontSize: 13,
                  lineHeight: 1.7,
                  border: 0,
                  outline: 'none',
                  resize: 'vertical',
                  fontFamily: 'inherit',
                  background: 'none',
                  color: 'var(--ink)',
                }}
              />

              {files.length > 0 && (
                <div style={{display: 'flex', flexDirection: 'column', gap: 6}}>
                  {files.map(item => (
                    <div
                      key={item.key}
                      className="attach"
                      style={{marginTop: 0, padding: '7px 9px', maxWidth: '100%'}}>
                      <span className="file" style={{width: 22, height: 26}} />
                      <div style={{minWidth: 0, flex: 1}}>
                        <div
                          className="nm"
                          style={{whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'}}>
                          {item.file.name}
                        </div>
                        <div className="sz">{formatBytes(item.file.size)}</div>
                      </div>
                      <button
                        className="btn ghost sm"
                        aria-label={`Remove ${item.file.name}`}
                        title="Remove attachment"
                        disabled={sending}
                        onClick={() => removeFile(item.key)}>
                        <X size={14} strokeWidth={1.7} aria-hidden />
                      </button>
                    </div>
                  ))}
                  <div style={{fontSize: 11, color: 'var(--ink3)'}}>
                    {files.length} of {MAX_ATTACHMENT_FILES} files · {formatBytes(attachedBytes)} of{' '}
                    {formatBytes(MAX_ATTACHMENT_TOTAL_BYTES)}
                  </div>
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  style={{
                    background: 'var(--err-bg)',
                    color: 'var(--error)',
                    border: '1px solid var(--err-border)',
                    borderRadius: 8,
                    padding: '8px 10px',
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}>
                  {error}
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={event => addFiles(event.target.files)}
              />
            </>
          )}
        </div>

        <div className="cf">
          {sent ? (
            <span style={{fontSize: 12, color: 'var(--ink3)'}}>Closing…</span>
          ) : (
            <>
              <button
                className="btn primary sm"
                disabled={sending || toValue.trim().length === 0}
                onClick={() => void handleSend()}>
                <Send size={14} strokeWidth={1.7} aria-hidden />
                {sending ? 'Sending…' : 'Send'}
              </button>
              <button
                className="btn ghost sm"
                title="Save this message in Drafts without sending"
                disabled={sending || !dirty}
                onClick={handleSaveDraft}>
                {saveStatus === 'saving' ? (
                  'Saving…'
                ) : saveStatus === 'saved' ? (
                  <>
                    <Check size={14} strokeWidth={1.7} aria-hidden />
                    Draft saved
                  </>
                ) : (
                  'Save draft'
                )}
              </button>
              {saveError ? (
                <span role="alert" style={{color: 'var(--error)', fontSize: 11, maxWidth: 240}}>
                  {saveError}
                </span>
              ) : null}
              <span style={{color: 'var(--ink3)', fontSize: 12}}>B I U ⋯</span>
              <div className="spacer" />
              <button
                className="btn ghost sm"
                title={`Attach files (max ${MAX_ATTACHMENT_FILES}, ${formatBytes(
                  MAX_ATTACHMENT_TOTAL_BYTES,
                )})`}
                aria-label="Attach files"
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}>
                <Paperclip size={15} strokeWidth={1.7} aria-hidden />
              </button>
              <button
                className="btn ghost sm"
                title="Discard draft and close"
                aria-label="Discard draft and close"
                disabled={sending}
                onClick={() => void discard()}>
                <Trash2 size={15} strokeWidth={1.7} aria-hidden />
              </button>
            </>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}
