/**
 * SORT and THREAD (RFC 5256) over the messages of one selected mailbox.
 *
 * The caller builds `SortableMessage`/`ThreadableMessage` values from the DB
 * row plus the parsed MIME headers (the parser stays in imap.ts/mime.ts); this
 * module only implements the ordering and threading algorithms and the wire
 * formatting of the untagged SORT/THREAD responses.
 *
 * Implemented sort keys: ARRIVAL, DATE, FROM, SIZE, SUBJECT (plus REVERSE).
 * Implemented thread algorithms: ORDEREDSUBJECT and REFERENCES.
 *
 * Internationalisation is the RFC 5256 I18NLEVEL=1 baseline only: strings are
 * compared case-insensitively by Unicode code unit (close to i;unicode-casemap
 * for ASCII subjects/addresses). The I18NLEVEL capability is not advertised.
 */

import type {ImapArg} from './parser.js';

export type SortKeyName = 'ARRIVAL' | 'DATE' | 'FROM' | 'SIZE' | 'SUBJECT';

export interface SortCriterion {
  key: SortKeyName;
  reverse: boolean;
}

/** Message projection used by SORT. */
export interface SortableMessage {
  /** Mailbox sequence number: the implicit final sort criterion. */
  seq: number;
  /** Number returned to the client: the sequence number, or the UID for UID SORT/THREAD. */
  value: number;
  /** INTERNALDATE in epoch milliseconds. */
  arrival: number;
  /** Sent date (Date header, INTERNALDATE fallback) in epoch milliseconds. */
  sentDate: number;
  /** RFC822.SIZE in octets. */
  size: number;
  /** Raw Subject header. */
  subject: string;
  /** addr-mailbox of the first From address, lowercased ('' when absent). */
  from: string;
}

/** Message projection used by THREAD. */
export interface ThreadableMessage extends SortableMessage {
  /** Normalized Message-ID, always present (a synthetic one is assigned upstream). */
  messageId: string;
  /** Normalized Message-IDs from References, in order. */
  references: string[];
  /** Normalized In-Reply-To Message-ID when References is unusable. */
  parentId: string | null;
}

export interface ThreadNode {
  /** Sequence number or UID; null for a placeholder that is not in the result set. */
  value: number | null;
  /** Sent date used to order siblings. */
  date: number;
  /** Stable creation/sequence order tie-breaker. */
  order: number;
  children: ThreadNode[];
}

const SORT_KEYS = new Set<string>(['ARRIVAL', 'DATE', 'FROM', 'SIZE', 'SUBJECT']);

/**
 * Parses a `(SUBJECT REVERSE DATE)` sort-criteria list. Returns null when the
 * argument is not a list or contains an unsupported key.
 */
export function parseSortCriteria(arg: ImapArg | undefined): SortCriterion[] | null {
  if (!arg || arg.list === undefined) return null;
  const items = arg.list;
  const criteria: SortCriterion[] = [];
  for (let index = 0; index < items.length; index++) {
    const text = (items[index] as ImapArg).text.toUpperCase();
    if (text === 'REVERSE') {
      // REVERSE prefixes the next key; a trailing REVERSE is invalid.
      index++;
      const next = items[index];
      if (!next) return null;
      const key = next.text.toUpperCase();
      if (!SORT_KEYS.has(key)) return null;
      criteria.push({key: key as SortKeyName, reverse: true});
      continue;
    }
    if (!SORT_KEYS.has(text)) return null;
    criteria.push({key: text as SortKeyName, reverse: false});
  }
  return criteria.length > 0 ? criteria : null;
}

// ---------------------------------------------------------------------------
// Base subject (RFC 5256 section 2.1)
// ---------------------------------------------------------------------------

function normalizeSubjectWhitespace(value: string): string {
  return value.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** Removes trailing `(fwd)` artifacts (subj-trailer). */
function stripSubjectTrailers(value: string): string {
  let current = value;
  for (;;) {
    const next = current.replace(/\s*\(fwd\)\s*$/i, '').trim();
    if (next === current) return current;
    current = next;
  }
}

/** Removes leading `[blob]`/`re:`/`fw:`/`fwd:` artifacts (subj-leader, steps 3-5). */
function stripSubjectLeaders(value: string): string {
  let current = value;
  for (;;) {
    const trimmed = current.replace(/^\s+/, '');
    // subj-blob: "[" *BLOBCHAR "]" where BLOBCHAR excludes '[' and ']' (RFC 5256 §5).
    const refwd = /^(?:\[[^[\]]*\]\s*)*(?:re|fwd?)\s*:\s*/i.exec(trimmed);
    if (refwd) {
      current = trimmed.slice(refwd[0].length);
      continue;
    }
    const blob = /^\[[^[\]]*\]\s*/.exec(trimmed);
    if (blob && blob[0].length < trimmed.length) {
      current = trimmed.slice(blob[0].length);
      continue;
    }
    return trimmed;
  }
}

/** The RFC 5256 "base subject" used to sort and thread by subject. */
export function baseSubject(rawSubject: string): string {
  let value = normalizeSubjectWhitespace(rawSubject);
  for (let guard = 0; guard < 16; guard++) {
    value = stripSubjectLeaders(stripSubjectTrailers(value));
    // Step (6): unwrap "[fwd: subject]" and start over from step (2).
    const forwarded = /^\[fwd:\s*([\s\S]*?)\s*\]$/i.exec(value);
    if (!forwarded) break;
    value = normalizeSubjectWhitespace(forwarded[1] ?? '');
  }
  return value;
}

/** True when the base-subject rules removed a reply/forward artifact. */
export function isReplyOrForward(rawSubject: string): boolean {
  const normalized = normalizeSubjectWhitespace(rawSubject);
  if (stripSubjectTrailers(normalized) !== normalized) return true;
  if (stripSubjectLeaders(normalized) !== normalized) return true;
  return /^\[fwd:/i.test(normalized);
}

// ---------------------------------------------------------------------------
// SORT
// ---------------------------------------------------------------------------

/** Case-insensitive ascending collation (I18NLEVEL=1 baseline). */
function collate(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareKey(criterion: SortCriterion, a: SortableMessage, b: SortableMessage): number {
  switch (criterion.key) {
    case 'ARRIVAL':
      return a.arrival - b.arrival;
    case 'DATE':
      return a.sentDate - b.sentDate;
    case 'SIZE':
      return a.size - b.size;
    case 'FROM':
      return collate(a.from, b.from);
    case 'SUBJECT':
      return collate(baseSubject(a.subject), baseSubject(b.subject));
  }
}

/** Sorts matching messages per RFC 5256 (ascending, with REVERSE per key). */
export function sortMessages(messages: SortableMessage[], criteria: SortCriterion[]): SortableMessage[] {
  return [...messages].sort((a, b) => {
    for (const criterion of criteria) {
      let result = compareKey(criterion, a, b);
      if (criterion.reverse) result = -result;
      if (result !== 0) return result;
    }
    // Implicit "sequence number" criterion; REVERSE never applies to it.
    return a.seq - b.seq;
  });
}

// ---------------------------------------------------------------------------
// THREAD: ORDEREDSUBJECT
// ---------------------------------------------------------------------------

/** Groups matching messages by base subject, then sorts threads by first date. */
export function threadOrderedSubject(messages: ThreadableMessage[]): ThreadNode[] {
  const sorted = [...messages].sort((a, b) => {
    const bySubject = collate(baseSubject(a.subject), baseSubject(b.subject));
    if (bySubject !== 0) return bySubject;
    if (a.sentDate !== b.sentDate) return a.sentDate - b.sentDate;
    return a.seq - b.seq;
  });

  const groups: ThreadableMessage[][] = [];
  for (const message of sorted) {
    const group = groups[groups.length - 1];
    const previous = group?.[group.length - 1];
    if (group && previous && collate(baseSubject(previous.subject), baseSubject(message.subject)) === 0) {
      group.push(message);
    } else {
      groups.push([message]);
    }
  }

  const threads: ThreadNode[] = groups.map(group => {
    const root = group[0] as ThreadableMessage;
    // RFC 5256: the second message is the child of the root; every later
    // message is a sibling of the second, i.e. also a child of the root.
    const children: ThreadNode[] = group.slice(1).map(message => ({
      value: message.value,
      date: message.sentDate,
      order: message.seq,
      children: [],
    }));
    return {value: root.value, date: root.sentDate, order: root.seq, children};
  });

  return threads.sort((a, b) => a.date - b.date || a.order - b.order);
}

// ---------------------------------------------------------------------------
// THREAD: REFERENCES
// ---------------------------------------------------------------------------

interface ReferenceNode {
  message: ThreadableMessage | null;
  parent: ReferenceNode | null;
  children: ReferenceNode[];
  order: number;
}

function isAncestor(candidate: ReferenceNode, node: ReferenceNode): boolean {
  let current: ReferenceNode | null = node.parent;
  while (current) {
    if (current === candidate) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Attaches `child` under `parent` unless that would create a loop. An existing
 * parent is never changed: RFC 5256 step 1.A keeps the first link it made.
 */
function link(parent: ReferenceNode, child: ReferenceNode): void {
  if (parent === child) return;
  if (child.parent) return;
  if (isAncestor(child, parent)) return;
  child.parent = parent;
  parent.children.push(child);
}

/** Attaches `child` under `parent`, replacing any previous parent (step 1.B). */
function attach(parent: ReferenceNode, child: ReferenceNode): void {
  if (parent === child) return;
  if (child.parent === parent) return;
  if (isAncestor(child, parent)) return;
  if (child.parent) detach(child);
  child.parent = parent;
  parent.children.push(child);
}

function detach(child: ReferenceNode): void {
  const parent = child.parent;
  if (!parent) return;
  parent.children = parent.children.filter(candidate => candidate !== child);
  child.parent = null;
}

function effectiveDate(node: ReferenceNode): number {
  if (node.message) return node.message.sentDate;
  if (node.children.length === 0) return 0;
  return Math.min(...node.children.map(effectiveDate));
}

function threadSubjectOf(node: ReferenceNode, depth = 0): string {
  if (node.message) return baseSubject(node.message.subject);
  if (depth > 32 || node.children.length === 0) return '';
  const first = [...node.children].sort((a, b) => effectiveDate(a) - effectiveDate(b) || a.order - b.order)[0];
  return first ? threadSubjectOf(first, depth + 1) : '';
}

function isReplyNode(node: ReferenceNode, depth = 0): boolean {
  if (node.message) return isReplyOrForward(node.message.subject);
  if (depth > 32 || node.children.length === 0) return false;
  const first = [...node.children].sort((a, b) => effectiveDate(a) - effectiveDate(b) || a.order - b.order)[0];
  return first ? isReplyNode(first, depth + 1) : false;
}

function sortReferenceList(nodes: ReferenceNode[]): ReferenceNode[] {
  const sorted = [...nodes].sort((a, b) => effectiveDate(a) - effectiveDate(b) || a.order - b.order);
  for (const node of sorted) node.children = sortReferenceList(node.children);
  return sorted;
}

/** Removes dummy nodes, promoting their children (RFC 5256 step 3). */
function pruneDummies(nodes: ReferenceNode[], atRoot: boolean): ReferenceNode[] {
  const result: ReferenceNode[] = [];
  for (const node of nodes) {
    if (node.message === null) {
      const children = pruneDummies(node.children, false);
      if (children.length === 0) continue;
      // A dummy with one child is replaced by it. At the root a dummy with
      // several children is kept (it marks "siblings of a missing parent").
      if (atRoot && children.length > 1) {
        node.children = children;
        result.push(node);
      } else {
        result.push(...children);
      }
      continue;
    }
    node.children = pruneDummies(node.children, false);
    result.push(node);
  }
  return result;
}

/**
 * The RFC 5256 REFERENCES algorithm: ancestry from References/In-Reply-To with
 * dummy messages for missing ancestors, dummy pruning, base-subject thread
 * merging and sibling ordering by sent date.
 */
export function threadReferences(messages: ThreadableMessage[]): ThreadNode[] {
  const ordered = [...messages].sort((a, b) => a.seq - b.seq);
  const byId = new Map<string, ReferenceNode>();
  const allNodes: ReferenceNode[] = [];
  let order = 0;

  const createNode = (message: ThreadableMessage | null): ReferenceNode => {
    const node: ReferenceNode = {message, parent: null, children: [], order: ++order};
    allNodes.push(node);
    return node;
  };

  const ensureNode = (messageId: string): ReferenceNode => {
    const existing = byId.get(messageId);
    if (existing) return existing;
    const node = createNode(null);
    byId.set(messageId, node);
    return node;
  };

  for (const message of ordered) {
    const placeholder = byId.get(message.messageId);
    let node: ReferenceNode;
    if (placeholder && placeholder.message === null) {
      // Fill the placeholder that an earlier message's references created.
      placeholder.message = message;
      node = placeholder;
    } else if (placeholder) {
      // Duplicate Message-ID: only the first message keeps the id (step 1.A).
      node = createNode(message);
    } else {
      node = createNode(message);
      byId.set(message.messageId, node);
    }

    // Step 1.B: the message's own references decide its parent, so break a
    // stale link inherited from another message's References header.
    if (node.parent) detach(node);

    const ancestry =
      message.references.length > 0 ? message.references : message.parentId ? [message.parentId] : [];
    for (let index = 1; index < ancestry.length; index++) {
      link(ensureNode(ancestry[index - 1] as string), ensureNode(ancestry[index] as string));
    }
    if (ancestry.length > 0) {
      link(ensureNode(ancestry[ancestry.length - 1] as string), node);
    }
  }

  const roots = pruneDummies(
    allNodes.filter(node => node.parent === null),
    true,
  );

  // Step 5: merge threads with the same non-empty base subject.
  let current = roots;
  for (let pass = 0; pass < 8; pass++) {
    const table = new Map<string, number>();
    const next: ReferenceNode[] = [];
    let merged = false;
    for (const node of current) {
      const subject = threadSubjectOf(node);
      if (!subject) {
        next.push(node);
        continue;
      }
      const key = subject.toLowerCase();
      const existingIndex = table.get(key);
      if (existingIndex === undefined) {
        table.set(key, next.length);
        next.push(node);
        continue;
      }
      const existing = next[existingIndex] as ReferenceNode;
      merged = true;
      const nodeReply = isReplyNode(node);
      const existingReply = isReplyNode(existing);
      if (nodeReply && !existingReply) {
        attach(existing, node);
      } else if (!nodeReply && existingReply) {
        attach(node, existing);
        next[existingIndex] = node;
      } else {
        const dummy = createNode(null);
        dummy.children = [existing, node];
        existing.parent = dummy;
        node.parent = dummy;
        next[existingIndex] = dummy;
      }
    }
    current = next;
    if (!merged) break;
  }

  const toThreadNode = (node: ReferenceNode): ThreadNode => ({
    value: node.message ? node.message.value : null,
    date: effectiveDate(node),
    order: node.order,
    children: sortReferenceList(node.children).map(toThreadNode),
  });

  return sortReferenceList(current).map(toThreadNode);
}

// ---------------------------------------------------------------------------
// Wire formatting
// ---------------------------------------------------------------------------

/**
 * Renders a thread as an RFC 5256 thread-list. Single-child chains are
 * flattened into `(parent child grandchild)`; siblings become adjacent nested
 * thread-lists, e.g. `(3 6 (4 23)(44 7 96))`.
 */
function formatThread(node: ThreadNode): string {
  const parts: string[] = [];
  let current: ThreadNode | null = node;
  for (let guard = 0; current && guard < 512; guard++) {
    if (current.value === null) {
      if (current.children.length === 1) {
        current = current.children[0] as ThreadNode;
        continue;
      }
      parts.push(current.children.map(formatThread).join(''));
      current = null;
      break;
    }
    parts.push(String(current.value));
    if (current.children.length === 0) {
      current = null;
      break;
    }
    if (current.children.length === 1) {
      current = current.children[0] as ThreadNode;
      continue;
    }
    parts.push(current.children.map(formatThread).join(''));
    current = null;
    break;
  }
  return `(${parts.join(' ')})`;
}

/** Renders the untagged THREAD data part, e.g. `(2)(3 6 (4 23))`. */
export function formatThreads(threads: ThreadNode[]): string {
  return threads.map(formatThread).join('');
}
