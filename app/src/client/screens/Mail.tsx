import {useEffect, useMemo, useState} from 'react';
import {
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
  fetchThread,
  formatBytes,
  forwardPrefill,
  replyPrefill,
  visibleAttachments,
  type ComposePrefill,
  type MailThread,
  type MailThreadMessage,
} from '../mail-extra';
import {fetchDraft, type ComposeDraftPrefill} from '../compose-api';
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
): Promise<MailThread | null> {
  if (!restricted) {
    const thread = await fetchThread(threadId);
    if (thread) return thread;
  }

  const detail = await fetchMessage(fallbackId);
  if (!detail) return null;
  return {
    requested: threadId,
    threadId,
    count: 1,
    messages: [{...detail, attachments: []}],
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
  const [thread, setThread] = useState<MailThread | null>(null);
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
    setItems([]);
    setSelectedId(null);
    setThread(null);
    setActiveSearch(null);
    setReaderError(null);
    setError(null);
    setFolderAccess(null);
  }, [accountId]);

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
                <div className="av" style={{background: colorFor(group.threadId)}}>
                  {initialsOf(item.sender)}
                </div>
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
                  <div className="avatar" style={{width: 24, height: 24, fontSize: 10}}>
                    {initialsOf(message.sender)}
                  </div>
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
                <div className="rbody">
                  {message.body.trim().length > 0
                    ? message.body
                    : '(This message has no plain-text body.)'}
                </div>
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
