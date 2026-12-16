/**
 * Minimal IMAP4rev1 server over the local store.
 *
 * Scope: enough for a real IMAP client (Apple Mail / iPhone) to list and select
 * mailboxes, fetch envelopes, body structures and body sections, append drafts,
 * change flags, move mail, expunge and receive real-time updates over IDLE.
 *
 * Message categories (`message_tags`, the plus-addressing tags the reader also
 * edits by hand) are IMAP keywords: they are listed in SELECT/FETCH FLAGS,
 * searchable with SEARCH KEYWORD/UNKEYWORD, stored with STORE +FLAGS/-FLAGS and
 * carried by APPEND/COPY/MOVE. Keywords are the normalised tag atoms
 * (`[a-z0-9._-]`, max 32 chars), so no `$` prefix is added; system flags
 * (`\Seen`, ...) keep their own side storage and are never touched by a
 * keyword-only STORE.
 *
 * Implemented extensions: UIDPLUS, MOVE, IDLE, NAMESPACE, UNSELECT, ID, ENABLE,
 * SORT and THREAD (RFC 5256: ORDEREDSUBJECT/REFERENCES, ARRIVAL/DATE/FROM/SIZE/
 * SUBJECT + REVERSE), CONDSTORE and QRESYNC (RFC 7162: MODSEQ, HIGHESTMODSEQ,
 * CHANGEDSINCE, STORE UNCHANGEDSINCE/MODIFIED, ENABLE QRESYNC, SELECT/EXAMINE
 * QRESYNC, VANISHED/VANISHED (EARLIER) and the UID FETCH VANISHED modifier).
 * TLS: implicit TLS (IMAPS) when configured, and STARTTLS on the plain listener
 * when configured with IMAP_TLS_MODE=starttls|both. When a certificate is
 * configured, LOGIN/AUTHENTICATE are refused until the connection is encrypted
 * (LOGINDISABLED + NO [PRIVACYREQUIRED]); plaintext login is kept only when no
 * certificate is configured (IMAP_TLS_MODE=off / dev). Auth attempts, connections,
 * pre-auth lifetime, command lines and literals are bounded (docs/imap.md).
 *
 * Missing extensions (documented in docs/imap.md): AUTHENTICATE mechanisms other
 * than PLAIN, UTF-8 mailbox names and full I18NLEVEL=1 collation.
 */

import {createServer, type Server, type Socket} from 'node:net';
import {
  createSecureContext,
  createServer as createTlsServer,
  TLSSocket,
  type SecureContext,
  type TlsOptions,
} from 'node:tls';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {db, defaultAccount, ensureMailbox} from './db.js';
import {
  addTagRow,
  copyTagsForMessage,
  removeTagRow,
  removeTagsForMessage,
  tagsByMailbox,
} from './api.js';
import {normalizeTag} from './routing.js';
import {
  checkAuthThrottle,
  recordAuthFailure,
  recordAuthSuccess,
} from './auth-rate-limit.js';
import {IpConnectionLimiter} from './connection-limit.js';
import {verify as verifyMailCredentials, type MailAccount} from '../auth/app-passwords.js';
import {
  DEFAULT_MAX_LINE_LENGTH,
  DEFAULT_MAX_LITERAL,
  ImapCommandReader,
  argIs,
  argText,
  type ImapArg,
  type ImapCommand,
} from './imap/parser.js';
import {
  decodedText,
  findHeader,
  fullBlock,
  parseMessage,
  sectionData,
  type MimePart,
  type ParsedMessage,
} from './imap/mime.js';
import {buildEnvelope, formatInternalDate, imapString, type EnvelopeFallback} from './imap/envelope.js';
import {buildBody, buildBodyStructure} from './imap/bodystructure.js';
import {
  bumpMessageModseq,
  forgetMessage,
  highestModseq,
  messageModseq,
  nextModseq,
  reconcileModseqs,
  setMessageModseq,
} from './imap/condstore.js';
import {
  formatThreads,
  parseSortCriteria,
  sortMessages,
  threadOrderedSubject,
  threadReferences,
  type ThreadableMessage,
} from './imap/sort.js';
import {
  earliestExpungeModseq,
  expungedSince,
  qresyncStoreAvailable,
  recordExpunge,
} from './imap/qresync.js';

/**
 * QRESYNC requires ENABLE (always advertised) plus the expunge-history side
 * table; when the table cannot be created the server falls back to CONDSTORE.
 */
const QRESYNC_SUPPORTED = qresyncStoreAvailable();

/** Capabilities that always apply (STARTTLS is added per connection when available). */
const BASE_CAPABILITIES =
  'IMAP4rev1 UIDPLUS MOVE IDLE NAMESPACE UNSELECT ID SORT THREAD=ORDEREDSUBJECT THREAD=REFERENCES CONDSTORE ENABLE SPECIAL-USE LITERAL+' +
  (QRESYNC_SUPPORTED ? ' QRESYNC' : '');

/**
 * Resource-exhaustion guards for the internet-facing IMAP listener. Every value
 * has an environment override (see docs/imap.md) so a deployment (and the
 * security smoke test) can tune them without editing code.
 */
const DEFAULT_MAX_CONNECTIONS = 200;
/** Apple Mail keeps several connections open (typically 4-6); 12 leaves headroom. */
const DEFAULT_MAX_CONNECTIONS_PER_IP = 12;
const DEFAULT_PREAUTH_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_LINE_BYTES = DEFAULT_MAX_LINE_LENGTH;
/** Before authentication only tiny literals (LOGIN arguments etc.) are accepted. */
const DEFAULT_MAX_LITERAL_PREAUTH_BYTES = 8 * 1024;
/** After authentication APPEND can carry a whole message (SMTP accepts 25 MiB). */
const DEFAULT_MAX_LITERAL_BYTES = DEFAULT_MAX_LITERAL;
/** STARTTLS handshake deadline; the implicit-TLS listener uses the same value. */
const TLS_HANDSHAKE_TIMEOUT_MS = 30_000;
/** Bound on queued commands: a client flooding pipelined commands is disconnected. */
const MAX_QUEUED_COMMANDS = 512;

/**
 * Opt-in protocol tracing for client-compatibility debugging (`IMAP_DEBUG=1`).
 * Logs connection open/close, command names + safe argument summaries (LOGIN
 * user only, never passwords/literals) and abrupt-close codes. Off by default
 * so mail content and addresses do not end up in routine logs.
 */
const IMAP_DEBUG = process.env.IMAP_DEBUG === '1' || process.env.IMAP_DEBUG === 'true';

/** Charsets SORT/THREAD accept for the search criteria (RFC 5256 requires these two). */
const SUPPORTED_CHARSETS = new Set(['US-ASCII', 'UTF-8', 'ASCII']);


const ROLE_NAMES: Record<string, string> = {
  inbox: 'INBOX',
  sent: 'Sent',
  draft: 'Drafts',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

/** Names Apple Mail / other clients use for the junk mailbox (mapped to role spam). */
const JUNK_NAME_RE = /^(?:junk|junk[ -]?e-?mail|spam)$/i;

/** Side tables owned by the IMAP layer (db.ts is deliberately left untouched). */
db.exec(`
  CREATE TABLE IF NOT EXISTS imap_message_flags (
    message_id TEXT PRIMARY KEY,
    deleted INTEGER NOT NULL DEFAULT 0,
    draft INTEGER NOT NULL DEFAULT 0,
    answered INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS imap_mailbox_uidnext (
    mailbox_id TEXT PRIMARY KEY,
    next_uid INTEGER NOT NULL
  );
`);

interface MailboxRow {
  id: string;
  name: string;
  role: string;
}

interface MessageRow {
  id: string;
  uid: number;
  message_id: string | null;
  in_reply_to: string | null;
  from_name: string | null;
  from_email: string | null;
  to_json: string;
  subject: string | null;
  raw: string | null;
  size: number;
  received_at: number;
  seen: number;
  flagged: number;
}

interface SelectedMailbox {
  id: string;
  name: string;
  role: string;
  uidValidity: number;
  readOnly: boolean;
  /** UIDs as of the last time the client was told about the mailbox (IDLE diff). */
  snapshotUids: number[];
}

interface ConnectionState {
  authed: boolean;
  /** Account this connection serves, fixed by LOGIN: one account per connection. */
  accountId: string | null;
  selected: SelectedMailbox | null;
  idle: {tag: string; timer: ReturnType<typeof setInterval>} | null;
  /** AUTHENTICATE PLAIN waiting for its base64 continuation line. */
  sasl: {tag: string} | null;
}

// ---------------------------------------------------------------------------
// Store helpers
// ---------------------------------------------------------------------------

function findRoleMailbox(accountId: string, role: string): MailboxRow | null {
  const row = db
    .prepare('SELECT id, name, role FROM mailboxes WHERE account_id = ? AND role = ?')
    .get(accountId, role) as unknown as MailboxRow | undefined;
  return row ?? null;
}

function ensureRoleMailbox(accountId: string, role: keyof typeof ROLE_NAMES): MailboxRow {
  const existing = findRoleMailbox(accountId, role);
  if (existing) return existing;
  const display = ROLE_NAMES[role] ?? role;
  const id = ensureMailbox(accountId, display, role);
  return {id, name: display, role};
}

function allMailboxes(accountId: string): MailboxRow[] {
  return db
    .prepare('SELECT id, name, role FROM mailboxes WHERE account_id = ? ORDER BY name')
    .all(accountId) as unknown as MailboxRow[];
}

function displayName(mailbox: MailboxRow): string {
  return ROLE_NAMES[mailbox.role] ?? mailbox.name;
}

function resolveMailbox(accountId: string, requested: string): MailboxRow | null {
  const name = requested.trim();
  if (name.length === 0) return null;
  for (const [role, display] of Object.entries(ROLE_NAMES)) {
    if (display.toUpperCase() === name.toUpperCase()) return findRoleMailbox(accountId, role);
    if (role === 'spam' && JUNK_NAME_RE.test(name)) return findRoleMailbox(accountId, role);
  }
  const row = db
    .prepare(
      `SELECT id, name, role FROM mailboxes
       WHERE account_id = ? AND (name = ? COLLATE NOCASE OR role = ? COLLATE NOCASE)
       ORDER BY name LIMIT 1`,
    )
    .get(accountId, name, name.toLowerCase()) as unknown as MailboxRow | undefined;
  return row ?? null;
}

function readMessages(mailboxId: string): MessageRow[] {
  return db
    .prepare(
      `SELECT id, uid, message_id, in_reply_to, from_name, from_email, to_json,
              subject, raw, size, received_at, seen, flagged
       FROM messages WHERE mailbox_id = ? ORDER BY uid ASC`,
    )
    .all(mailboxId) as unknown as MessageRow[];
}

interface MessageFlagState {
  deleted: boolean;
  draft: boolean;
  answered: boolean;
}

const NO_FLAGS: MessageFlagState = {deleted: false, draft: false, answered: false};

/** Loads the IMAP-only flags (everything except \\Seen and \\Flagged, which live in messages). */
function loadFlags(): Map<string, MessageFlagState> {
  const rows = db
    .prepare('SELECT message_id, deleted, draft, answered FROM imap_message_flags')
    .all() as unknown as Array<{message_id: string; deleted: number; draft: number; answered: number}>;
  const map = new Map<string, MessageFlagState>();
  for (const row of rows) {
    map.set(row.message_id, {deleted: Boolean(row.deleted), draft: Boolean(row.draft), answered: Boolean(row.answered)});
  }
  return map;
}

function flagStateOf(flags: Map<string, MessageFlagState>, id: string): MessageFlagState {
  return flags.get(id) ?? NO_FLAGS;
}

function maxUidOf(mailboxId: string): number {
  const row = db.prepare('SELECT MAX(uid) AS maxUid FROM messages WHERE mailbox_id = ?').get(mailboxId) as unknown as
    | {maxUid: number | null}
    | undefined;
  return Number(row?.maxUid ?? 0);
}

function storedUidNext(mailboxId: string): number {
  const row = db
    .prepare('SELECT next_uid FROM imap_mailbox_uidnext WHERE mailbox_id = ?')
    .get(mailboxId) as unknown as {next_uid: number} | undefined;
  return Number(row?.next_uid ?? 1);
}

function bumpUidNext(mailboxId: string, value: number): void {
  db.prepare(
    `INSERT INTO imap_mailbox_uidnext (mailbox_id, next_uid) VALUES (?, ?)
     ON CONFLICT(mailbox_id) DO UPDATE SET next_uid = MAX(imap_mailbox_uidnext.next_uid, excluded.next_uid)`,
  ).run(mailboxId, value);
}

/** UIDNEXT that is monotonic per mailbox, even if the highest-UID message was expunged. */
function peekUidNext(mailboxId: string): number {
  const next = Math.max(maxUidOf(mailboxId) + 1, storedUidNext(mailboxId));
  bumpUidNext(mailboxId, next);
  return next;
}

/** Reserves the next UID. It is never reused, even after expunges. */
function allocateUid(mailboxId: string): number {
  const uid = peekUidNext(mailboxId);
  bumpUidNext(mailboxId, uid + 1);
  return uid;
}

/** System flags this server stores (everything else is an IMAP keyword). */
const SYSTEM_FLAGS = new Set(['\\SEEN', '\\ANSWERED', '\\FLAGGED', '\\DELETED', '\\DRAFT', '\\RECENT']);

/** True when a flag atom is a system flag (`\Seen`, `\Deleted`, ...). */
function isSystemFlag(flag: string): boolean {
  return flag.startsWith('\\');
}

/**
 * IMAP keywords of every message in one mailbox, keyed by message id. A keyword
 * is exactly a plus-addressing category (`message_tags.tag`): the normaliser only
 * keeps `[a-z0-9._-]` (max 32 chars), which are all atom-safe characters, so the
 * stored tag can be sent back as a keyword verbatim.
 */
function loadKeywords(mailboxId: string): Map<string, Set<string>> {
  const byMessage = new Map<string, Set<string>>();
  for (const [messageId, tags] of tagsByMailbox(mailboxId)) {
    byMessage.set(messageId, new Set(tags));
  }
  return byMessage;
}

/** Keywords of one message, sorted (deterministic FETCH output). */
function keywordsOf(keywords: Map<string, Set<string>> | null | undefined, messageId: string): string[] {
  const tags = keywords?.get(messageId);
  return tags ? [...tags].sort() : [];
}

/** Every keyword used in a mailbox, sorted (the SELECT `* FLAGS` list). */
function distinctKeywords(keywords: Map<string, Set<string>>): string[] {
  const all = new Set<string>();
  for (const tags of keywords.values()) for (const tag of tags) all.add(tag);
  return [...all].sort();
}

/**
 * Splits a flag list from STORE/APPEND into system flags and keyword atoms.
 * System flags are normalised to `\Seen` casing (a bare `Seen` is accepted for
 * compatibility). Everything else is a keyword: it is run through the category
 * normaliser, so keywords stay atom-safe (`$Forwarded` -> `forwarded`); an atom
 * that normalises to nothing cannot be stored and is dropped.
 */
function splitFlagSet(raw: readonly string[]): {system: Set<string>; keywords: Set<string>} {
  const system = new Set<string>();
  const keywords = new Set<string>();
  for (const value of raw) {
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    const candidate = trimmed.toUpperCase();
    const asSystem = candidate.startsWith('\\') ? candidate : `\\${candidate}`;
    if (SYSTEM_FLAGS.has(asSystem)) {
      system.add(asSystem);
      continue;
    }
    // Unknown `\Flag` extensions are not stored: only the standard system flags
    // and keyword atoms are permanent flags here.
    if (isSystemFlag(trimmed)) continue;
    const tag = normalizeTag(trimmed);
    if (tag !== null) keywords.add(tag);
  }
  return {system, keywords};
}

/**
 * Replaces the keywords (= `message_tags` rows) of one message with `desired`.
 * Returns true when the set really changed; the caller bumps CONDSTORE once for
 * the whole STORE (a keyword change is a FLAGS change, RFC 7162 3.1).
 */
function setMessageKeywords(
  row: MessageRow,
  accountId: string,
  desired: ReadonlySet<string>,
  keywords: Map<string, Set<string>>,
): boolean {
  const current = keywords.get(row.id) ?? new Set<string>();
  let changed = false;
  for (const tag of desired) {
    if (current.has(tag)) continue;
    if (addTagRow(row.id, accountId, tag)) changed = true;
  }
  for (const tag of current) {
    if (desired.has(tag)) continue;
    if (removeTagRow(row.id, tag)) changed = true;
  }
  keywords.set(row.id, new Set(desired));
  return changed;
}

function flagsOf(
  row: MessageRow,
  flagState: Map<string, MessageFlagState>,
  keywords?: Map<string, Set<string>> | null,
): string[] {
  const flags: string[] = [];
  if (row.seen) flags.push('\\Seen');
  if (row.flagged) flags.push('\\Flagged');
  const extra = flagStateOf(flagState, row.id);
  if (extra.deleted) flags.push('\\Deleted');
  if (extra.draft) flags.push('\\Draft');
  if (extra.answered) flags.push('\\Answered');
  for (const keyword of keywordsOf(keywords, row.id)) flags.push(keyword);
  return flags;
}

function flagsString(
  row: MessageRow,
  flagState: Map<string, MessageFlagState>,
  keywords?: Map<string, Set<string>> | null,
): string {
  return `(${flagsOf(row, flagState, keywords).join(' ')})`;
}

function rawBuffer(row: MessageRow): Buffer {
  const raw = (row.raw ?? '').replace(/\r?\n/g, '\r\n');
  return Buffer.from(raw, 'utf8');
}

function envelopeFallback(row: MessageRow): EnvelopeFallback {
  let to: string[] = [];
  try {
    const parsed = JSON.parse(row.to_json) as unknown;
    if (Array.isArray(parsed)) to = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    to = [];
  }
  return {
    fromName: row.from_name,
    fromEmail: row.from_email,
    to,
    subject: row.subject,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
  };
}

// ---------------------------------------------------------------------------
// Sequence sets
// ---------------------------------------------------------------------------

/**
 * Expands an IMAP sequence-set against the given ordered values (sequence
 * numbers or UIDs, ascending). `*` is the last value; ranges expand to the
 * values present in that numeric interval.
 */
function expandSet(spec: string, values: number[]): number[] {
  if (values.length === 0) return [];
  const last = values[values.length - 1] as number;
  const resolve = (token: string): number | null => {
    if (token === '*') return last;
    const parsed = Number(token);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const selected = new Set<number>();
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) {
      const value = resolve(trimmed);
      if (value !== null && values.includes(value)) selected.add(value);
      continue;
    }
    const from = resolve(trimmed.slice(0, colon));
    const to = resolve(trimmed.slice(colon + 1));
    if (from === null || to === null) continue;
    const low = Math.min(from, to);
    const high = Math.max(from, to);
    for (const value of values) {
      if (value >= low && value <= high) selected.add(value);
    }
  }
  return [...selected].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// QRESYNC SELECT/EXAMINE parameters (RFC 7162 §3.2.5)
// ---------------------------------------------------------------------------

/** `SELECT mailbox (QRESYNC (uidvalidity modseq [known-uids [seq-match-data]]))`. */
interface QresyncSelectParams {
  /** UIDVALIDITY the client last saw; a mismatch disables the incremental replay. */
  uidValidity: number;
  /** HIGHESTMODSEQ the client last saw; only later changes are replayed. */
  modseq: number;
  /** Sequence set of UIDs the client already knows, or null (defaults to `1:<uidnext-1>`). */
  knownUids: string | null;
  /** Message-number/UID pairs the client knows, used to bound the VANISHED report. */
  seqMatch: {sequences: string; uids: string} | null;
}

const SEQUENCE_SET = /^(?:\d+|\*)(?::(?:\d+|\*))?(?:,(?:\d+|\*)(?::(?:\d+|\*))?)*$/;

function isSequenceSet(value: string): boolean {
  return value.length > 0 && SEQUENCE_SET.test(value);
}

/** Parses a non-negative decimal that fits in a JS number, or null. */
function parseUint(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Parses the fields of the inner list of `(QRESYNC (uidvalidity modseq ...))`; null when malformed. */
function parseQresyncSelectParams(fields: ImapArg[]): QresyncSelectParams | null {
  if (fields.length < 2 || fields.length > 4) return null;
  const uidValidity = parseUint(argText(fields[0]));
  const modseq = parseUint(argText(fields[1]));
  if (uidValidity === null || modseq === null) return null;

  let knownUids: string | null = null;
  if (fields[2] !== undefined) {
    const known = argText(fields[2]).trim();
    if (!isSequenceSet(known)) return null;
    knownUids = known;
  }

  let seqMatch: {sequences: string; uids: string} | null = null;
  if (fields[3] !== undefined) {
    const pair = fields[3];
    if (!pair.list || pair.list.length !== 2) return null;
    const sequences = argText(pair.list[0]).trim();
    const uids = argText(pair.list[1]).trim();
    if (!isSequenceSet(sequences) || !isSequenceSet(uids)) return null;
    seqMatch = {sequences, uids};
  }

  return {uidValidity, modseq, knownUids, seqMatch};
}

/** Parses a sequence set into inclusive `[low, high]` ranges; `*` resolves to `last`. */
function sequenceSetRanges(spec: string, last: number): Array<[number, number]> {
  const resolve = (token: string): number | null => (token === '*' ? last : parseUint(token));
  const ranges: Array<[number, number]> = [];
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) {
      const value = resolve(trimmed);
      if (value !== null) ranges.push([value, value]);
      continue;
    }
    const from = resolve(trimmed.slice(0, colon));
    const to = resolve(trimmed.slice(colon + 1));
    if (from === null || to === null) continue;
    ranges.push([Math.min(from, to), Math.max(from, to)]);
  }
  return ranges;
}

function rangeSetContains(ranges: Array<[number, number]>, value: number): boolean {
  return ranges.some(([low, high]) => value >= low && value <= high);
}

/**
 * Expands a (small) sequence set into ascending values; null when it is too
 * large to matter, in which case the caller ignores the match data instead of
 * allocating a huge array on behalf of a client.
 */
function sequenceSetValues(spec: string, last: number, limit = 10000): number[] | null {
  const values = new Set<number>();
  for (const [low, high] of sequenceSetRanges(spec, last)) {
    if (high - low + 1 > limit - values.size) return null;
    for (let value = low; value <= high; value++) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Implements the message sequence match data rule of RFC 7162 §3.2.5.2: pairs
 * the client supplies are compared with the current mailbox; the last pair
 * that still matches bounds the VANISHED (EARLIER) report, because the client
 * already saw every expunge up to that point.
 */
function qresyncSeqMatchBound(
  seqMatch: {sequences: string; uids: string},
  rows: MessageRow[],
  uidNext: number,
): number {
  const sequences = sequenceSetValues(seqMatch.sequences, rows.length);
  const uids = sequenceSetValues(seqMatch.uids, Math.max(0, uidNext - 1));
  if (!sequences || !uids || sequences.length !== uids.length) return 0;
  let bound = 0;
  for (let index = 0; index < sequences.length; index++) {
    const sequence = sequences[index] as number;
    const uid = uids[index] as number;
    const row = rows[sequence - 1];
    if (row && row.uid === uid) bound = Math.max(bound, uid);
  }
  return bound;
}

// ---------------------------------------------------------------------------
// MIME helpers for APPEND metadata
// ---------------------------------------------------------------------------

function firstTextPart(part: MimePart): MimePart | null {
  if (part.type === 'TEXT') return part;
  if (part.children) {
    for (const child of part.children) {
      const found = firstTextPart(child);
      if (found) return found;
    }
  }
  return null;
}

/** First inline `text/html` part (attachments with an HTML type are ignored). */
function firstHtmlPart(part: MimePart): MimePart | null {
  if (part.disposition?.type === 'attachment') return null;
  if (part.type === 'TEXT' && part.subtype === 'HTML') return part;
  if (part.children) {
    for (const child of part.children) {
      const found = firstHtmlPart(child);
      if (found) return found;
    }
  }
  return null;
}

function stripHtml(value: string): string {
  return value
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ');
}

function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
}

interface DraftMetadata {
  subject: string;
  fromName: string;
  fromEmail: string;
  to: string[];
  messageId: string;
  inReplyTo: string | null;
  threadId: string;
  bodyText: string;
  /** HTML body of the appended message, null when it has no HTML part. */
  html: string | null;
}

function draftMetadata(raw: Buffer): DraftMetadata {
  const parsed = parseMessage(raw);
  const root = parsed.root;
  const textPart = firstTextPart(root);
  const isHtml = root.type === 'TEXT' && root.subtype === 'HTML';
  let bodyText = textPart ? decodedText(textPart) : '';
  if (isHtml && textPart === root) bodyText = stripHtml(bodyText);
  bodyText = bodyText.trim();

  const references = (findHeader(root, 'references') ?? '').match(/<[^>]+>/g) ?? [];
  const inReplyTo = findHeader(root, 'in-reply-to') ?? null;
  const messageId =
    findHeader(root, 'message-id') ?? findHeader(root, 'message-id'.toUpperCase()) ?? `<${randomUUID()}@localhost>`;
  const htmlPart = firstHtmlPart(root);
  const htmlRaw = htmlPart ? decodedText(htmlPart) : '';
  const html = htmlRaw.trim().length > 0 ? htmlRaw : null;

  const toHeader = findHeader(root, 'to') ?? '';
  const to = toHeader
    .split(',')
    .map(item => {
      const open = item.lastIndexOf('<');
      const close = item.indexOf('>', open + 1);
      return (open >= 0 && close > open ? item.slice(open + 1, close) : item).trim();
    })
    .filter(item => item.includes('@'));

  const fromHeader = findHeader(root, 'from') ?? '';
  const fromMatch = /<([^>]*)>/.exec(fromHeader);
  const fromEmail = (fromMatch?.[1] ?? fromHeader).trim();
  const fromName = fromMatch ? fromHeader.slice(0, fromMatch.index).trim().replace(/^"|"$/g, '') : '';

  return {
    subject: (findHeader(root, 'subject') ?? '').trim() || '(no subject)',
    fromName,
    fromEmail,
    to,
    messageId,
    inReplyTo,
    threadId: references.length > 0 ? (references[references.length - 1] as string) : messageId,
    bodyText,
    html,
  };
}

interface InsertOptions {
  accountId: string;
  mailboxId: string;
  raw: Buffer;
  flags: string[];
  receivedAt: number;
}

function insertMessage({accountId, mailboxId, raw, flags, receivedAt}: InsertOptions): {uid: number; id: string} {
  const uid = allocateUid(mailboxId);
  const id = randomUUID();
  const metadata = draftMetadata(raw);
  const seen = flags.some(flag => flag.toUpperCase() === '\\SEEN');
  const flagged = flags.some(flag => flag.toUpperCase() === '\\FLAGGED');
  const deleted = flags.some(flag => flag.toUpperCase() === '\\DELETED');
  const draft = flags.some(flag => flag.toUpperCase() === '\\DRAFT');
  const answered = flags.some(flag => flag.toUpperCase() === '\\ANSWERED');

  db.prepare(
    `INSERT INTO messages (
       id, account_id, mailbox_id, uid, message_id, thread_id, in_reply_to,
       from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
       received_at, seen, flagged
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    accountId,
    mailboxId,
    uid,
    metadata.messageId,
    metadata.threadId,
    metadata.inReplyTo,
    metadata.fromName,
    metadata.fromEmail,
    JSON.stringify(metadata.to),
    metadata.subject,
    previewOf(metadata.bodyText),
    metadata.bodyText,
    metadata.html ?? '',
    raw.toString('utf8'),
    raw.length,
    receivedAt,
    seen ? 1 : 0,
    flagged ? 1 : 0,
  );

  if (deleted || draft || answered) {
    saveFlagState(id, {deleted, draft, answered});
  }
  // CONDSTORE: appended mail gets a fresh mod-sequence from the mailbox counter.
  setMessageModseq(id, mailboxId, nextModseq(mailboxId));
  return {id, uid};
}

function saveFlagState(messageId: string, state: MessageFlagState, flags?: Map<string, MessageFlagState>): void {
  if (!state.deleted && !state.draft && !state.answered) {
    db.prepare('DELETE FROM imap_message_flags WHERE message_id = ?').run(messageId);
    flags?.delete(messageId);
    return;
  }
  db.prepare(
    `INSERT INTO imap_message_flags (message_id, deleted, draft, answered) VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET deleted = excluded.deleted, draft = excluded.draft, answered = excluded.answered`,
  ).run(messageId, state.deleted ? 1 : 0, state.draft ? 1 : 0, state.answered ? 1 : 0);
  flags?.set(messageId, {...state});
}

/**
 * Applies a system-flag set to a message, bumping its CONDSTORE mod-sequence only
 * when the effective flag set really changed (RFC 7162 3.1).
 *
 * @returns true when at least one flag changed.
 */
function setMessageFlags(
  row: MessageRow,
  desired: Set<string>,
  flags: Map<string, MessageFlagState>,
  mailboxId: string,
  options: {bump?: boolean} = {},
): boolean {
  const seen = desired.has('\\SEEN') ? 1 : 0;
  const flagged = desired.has('\\FLAGGED') ? 1 : 0;
  const deleted = desired.has('\\DELETED');
  const draft = desired.has('\\DRAFT');
  const answered = desired.has('\\ANSWERED');

  const current = flagsOf(row, flags).map(flag => flag.toUpperCase());
  const next: string[] = [];
  if (seen) next.push('\\SEEN');
  if (flagged) next.push('\\FLAGGED');
  if (deleted) next.push('\\DELETED');
  if (draft) next.push('\\DRAFT');
  if (answered) next.push('\\ANSWERED');
  const changed = current.length !== next.length || current.some(flag => !next.includes(flag));

  if (row.seen !== seen || row.flagged !== flagged) {
    db.prepare('UPDATE messages SET seen = ?, flagged = ? WHERE id = ?').run(seen, flagged, row.id);
    row.seen = seen;
    row.flagged = flagged;
  }
  saveFlagState(row.id, {deleted, draft, answered}, flags);
  // STORE also writes keywords in the same command: it bumps CONDSTORE itself so
  // one STORE produces one mod-sequence (options.bump === false).
  if (changed && options.bump !== false) bumpMessageModseq(row.id, mailboxId);
  return changed;
}

const MONTH_INDEX = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Parses an IMAP date-time (`8-Dec-2026 23:07:23 +0000`) into epoch milliseconds. */
function parseInternalDate(text: string): number | null {
  const match = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})\s*$/.exec(text);
  if (!match) return null;
  const month = MONTH_INDEX.indexOf((match[2] ?? '').toLowerCase());
  if (month < 0) return null;
  const utc = Date.UTC(
    Number(match[3]),
    month,
    Number(match[1]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  const offset = (Number(match[8]) * 60 + Number(match[9])) * 60_000;
  return utc - (match[7] === '+' ? offset : -offset);
}

// ---------------------------------------------------------------------------
// SEARCH
// ---------------------------------------------------------------------------

interface SearchContext {
  row: MessageRow;
  seq: number;
  uid: number;
  flags: Set<string>;
  /** IMAP keywords (= categories) of this message, normalised tag atoms. */
  keywords: Set<string>;
  parsed: (row: MessageRow) => ParsedMessage;
  parsedCache: Map<string, ParsedMessage>;
}

const SEARCH_NO_ARG = new Set([
  'ALL',
  'ANSWERED',
  'DELETED',
  'DRAFT',
  'FLAGGED',
  'NEW',
  'OLD',
  'RECENT',
  'SEEN',
  'UNANSWERED',
  'UNDELETED',
  'UNDRAFT',
  'UNFLAGGED',
  'UNSEEN',
]);
const SEARCH_ONE_ARG = new Set([
  'BCC',
  'BODY',
  'CC',
  'FROM',
  'KEYWORD',
  'LARGER',
  'ON',
  'SENTBEFORE',
  'SENTON',
  'SENTSINCE',
  'SINCE',
  'SMALLER',
  'SUBJECT',
  'TEXT',
  'TO',
  'UNKEYWORD',
  'BEFORE',
  'UID',
]);
const SEARCH_TWO_ARG = new Set(['HEADER']);

function headerValueOf(ctx: SearchContext, name: string): string {
  const parsed = ctx.parsed(ctx.row);
  const fromRaw = findHeader(parsed.root, name);
  if (fromRaw !== undefined) return fromRaw;
  const lower = name.toLowerCase();
  if (lower === 'from') return `${ctx.row.from_name ?? ''} <${ctx.row.from_email ?? ''}>`;
  if (lower === 'subject') return ctx.row.subject ?? '';
  if (lower === 'to') {
    try {
      const to = JSON.parse(ctx.row.to_json) as unknown;
      return Array.isArray(to) ? to.join(', ') : '';
    } catch {
      return '';
    }
  }
  if (lower === 'message-id') return ctx.row.message_id ?? '';
  if (lower === 'in-reply-to') return ctx.row.in_reply_to ?? '';
  return '';
}

function bodyTextOf(ctx: SearchContext): string {
  const parsed = ctx.parsed(ctx.row);
  const part = firstTextPart(parsed.root);
  if (part) return decodedText(part);
  return ctx.row.subject ?? '';
}

function textOf(ctx: SearchContext): string {
  const parsed = ctx.parsed(ctx.row);
  const headers = parsed.root.headers.map(header => `${header.name}: ${header.value}`).join('\r\n');
  return `${headers}\r\n\r\n${bodyTextOf(ctx)}`;
}

function dayStart(epochMs: number): number {
  const date = new Date(epochMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function searchDateArg(arg: ImapArg): number | null {
  const text = argText(arg).trim();
  // 1-Feb-2026 or 01-Feb-2026
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(text);
  if (!match) return null;
  const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(
    (match[2] ?? '').toLowerCase(),
  );
  if (month < 0) return null;
  return Date.UTC(Number(match[3]), month, Number(match[1]));
}

function flagMatch(ctx: SearchContext, flag: string): boolean {
  return ctx.flags.has(flag.toUpperCase());
}

interface SearchEval {
  match: boolean;
  next: number;
}

/** Bound on SEARCH operator/list recursion so a pathological expression cannot exhaust the stack. */
const MAX_SEARCH_DEPTH = 64;

function evaluateSearch(tokens: ImapArg[], start: number, ctx: SearchContext, depth = 0): SearchEval {
  if (depth > MAX_SEARCH_DEPTH) return {match: false, next: start + 1};
  const token = tokens[start];
  if (!token) return {match: false, next: start + 1};

  if (token.list) {
    let index = 0;
    let match = true;
    while (index < token.list.length) {
      const result = evaluateSearch(token.list, index, ctx, depth + 1);
      if (!result.match) match = false;
      index = Math.max(result.next, index + 1);
    }
    return {match, next: start + 1};
  }

  const key = token.text.toUpperCase();

  if (SEARCH_NO_ARG.has(key)) {
    switch (key) {
      case 'ALL':
        return {match: true, next: start + 1};
      case 'SEEN':
        return {match: flagMatch(ctx, '\\Seen'), next: start + 1};
      case 'UNSEEN':
        return {match: !flagMatch(ctx, '\\Seen'), next: start + 1};
      case 'FLAGGED':
        return {match: flagMatch(ctx, '\\Flagged'), next: start + 1};
      case 'UNFLAGGED':
        return {match: !flagMatch(ctx, '\\Flagged'), next: start + 1};
      case 'DELETED':
        return {match: flagMatch(ctx, '\\Deleted'), next: start + 1};
      case 'UNDELETED':
        return {match: !flagMatch(ctx, '\\Deleted'), next: start + 1};
      case 'DRAFT':
        return {match: flagMatch(ctx, '\\Draft'), next: start + 1};
      case 'ANSWERED':
        return {match: flagMatch(ctx, '\\Answered'), next: start + 1};
      case 'UNDRAFT':
        return {match: !flagMatch(ctx, '\\Draft'), next: start + 1};
      case 'UNANSWERED':
        return {match: !flagMatch(ctx, '\\Answered'), next: start + 1};
      case 'NEW':
        return {match: !flagMatch(ctx, '\\Seen'), next: start + 1};
      case 'OLD':
      case 'RECENT':
        return {match: false, next: start + 1};
      default:
        return {match: false, next: start + 1};
    }
  }

  if (key === 'NOT') {
    const result = evaluateSearch(tokens, start + 1, ctx, depth + 1);
    return {match: !result.match, next: result.next};
  }

  if (key === 'OR') {
    const left = evaluateSearch(tokens, start + 1, ctx, depth + 1);
    const right = evaluateSearch(tokens, left.next, ctx, depth + 1);
    return {match: left.match || right.match, next: right.next};
  }

  if (key === 'UID') {
    const setToken = tokens[start + 1];
    if (!setToken) return {match: false, next: start + 1};
    const uids = expandSet(argText(setToken), [ctx.uid]);
    return {match: uids.includes(ctx.uid), next: start + 2};
  }

  // A bare sequence set (`1:*`, `2,4`) matches by sequence number.
  if (/^[\d*: ,]+$/.test(token.text) && /\d|\*/.test(token.text)) {
    const seqs = expandSet(token.text, [ctx.seq]);
    return {match: seqs.includes(ctx.seq), next: start + 1};
  }

  if (SEARCH_ONE_ARG.has(key)) {
    const valueToken = tokens[start + 1];
    if (!valueToken) return {match: false, next: start + 1};
    const value = argText(valueToken);
    const upper = value.toUpperCase();
    switch (key) {
      case 'FROM':
        return {match: headerValueOf(ctx, 'from').toUpperCase().includes(upper), next: start + 2};
      case 'TO':
        return {match: headerValueOf(ctx, 'to').toUpperCase().includes(upper), next: start + 2};
      case 'CC':
        return {match: headerValueOf(ctx, 'cc').toUpperCase().includes(upper), next: start + 2};
      case 'BCC':
        return {match: headerValueOf(ctx, 'bcc').toUpperCase().includes(upper), next: start + 2};
      case 'SUBJECT':
        return {match: headerValueOf(ctx, 'subject').toUpperCase().includes(upper), next: start + 2};
      case 'BODY':
        return {match: bodyTextOf(ctx).toUpperCase().includes(upper), next: start + 2};
      case 'TEXT':
        return {match: textOf(ctx).toUpperCase().includes(upper), next: start + 2};
      case 'KEYWORD': {
        // Keyword = a message category; system flags are not keywords.
        const keyword = normalizeTag(value);
        return {match: keyword !== null && ctx.keywords.has(keyword), next: start + 2};
      }
      case 'UNKEYWORD': {
        const keyword = normalizeTag(value);
        return {match: keyword === null || !ctx.keywords.has(keyword), next: start + 2};
      }
      case 'LARGER':
        return {match: ctx.row.size > Number(value || '0'), next: start + 2};
      case 'SMALLER':
        return {match: ctx.row.size < Number(value || '0'), next: start + 2};
      case 'SINCE': {
        const date = searchDateArg(valueToken);
        return {match: date !== null && ctx.row.received_at >= date, next: start + 2};
      }
      case 'BEFORE': {
        const date = searchDateArg(valueToken);
        return {match: date !== null && ctx.row.received_at < date, next: start + 2};
      }
      case 'ON': {
        const date = searchDateArg(valueToken);
        return {match: date !== null && dayStart(ctx.row.received_at) === date, next: start + 2};
      }
      case 'SENTBEFORE':
      case 'SENTON':
      case 'SENTSINCE': {
        const date = searchDateArg(valueToken);
        const header = headerValueOf(ctx, 'date');
        const parsedDate = Date.parse(header);
        if (date === null || Number.isNaN(parsedDate)) return {match: false, next: start + 2};
        if (key === 'SENTBEFORE') return {match: parsedDate < date, next: start + 2};
        if (key === 'SENTSINCE') return {match: parsedDate >= date, next: start + 2};
        return {match: dayStart(parsedDate) === date, next: start + 2};
      }
      default:
        return {match: false, next: start + 2};
    }
  }

  if (SEARCH_TWO_ARG.has(key)) {
    const field = tokens[start + 1];
    const value = tokens[start + 2];
    if (!field || !value) return {match: false, next: start + 1};
    const header = headerValueOf(ctx, argText(field));
    return {match: header.toUpperCase().includes(argText(value).toUpperCase()), next: start + 3};
  }

  return {match: false, next: start + 1};
}

// ---------------------------------------------------------------------------
// Mailbox matching for LIST
// ---------------------------------------------------------------------------

function patternToRegExp(pattern: string): RegExp {
  let source = '^';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else if (ch === '%') source += '[^/]*';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  source += '$';
  return new RegExp(source, 'i');
}

function mailboxMatches(name: string, reference: string, pattern: string): boolean {
  if (pattern.length === 0) return true;
  let combined = pattern;
  if (reference.length > 0 && !pattern.startsWith('/')) combined = reference + pattern;
  if (combined.startsWith('/')) combined = combined.replace(/^\/+/, '');
  if (combined === '' || combined === '*') return true;
  return patternToRegExp(combined).test(name);
}

function specialUse(mailbox: MailboxRow): string {
  switch (mailbox.role) {
    case 'draft':
      return ' \\Drafts';
    case 'sent':
      return ' \\Sent';
    case 'archive':
      return ' \\Archive';
    case 'trash':
      return ' \\Trash';
    case 'spam':
      return ' \\Junk';
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// FETCH items
// ---------------------------------------------------------------------------

interface FetchItem {
  name: string;
  value?: string;
  literal?: Buffer;
}

interface FetchRequestItem {
  kind:
    | 'uid'
    | 'flags'
    | 'size'
    | 'internaldate'
    | 'envelope'
    | 'bodystructure'
    | 'body'
    | 'literal'
    | 'modseq';
  responseName: string;
  section?: string;
  /** Fetching a non-PEEK body section marks the message \Seen. */
  marksSeen: boolean;
  partial?: {start: number; count: number};
}

function parseFetchItems(arg: ImapArg | undefined): FetchRequestItem[] {
  const raw: string[] = [];
  if (!arg) return [];
  if (arg.list) {
    for (const item of arg.list) raw.push(item.text);
  } else {
    raw.push(arg.text);
  }

  const expanded: string[] = [];
  for (const item of raw) {
    const upper = item.toUpperCase();
    if (upper === 'ALL') expanded.push('FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE');
    else if (upper === 'FAST') expanded.push('FLAGS', 'INTERNALDATE', 'RFC822.SIZE');
    else if (upper === 'FULL') expanded.push('FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODY');
    else expanded.push(item);
  }

  const requests: FetchRequestItem[] = [];
  for (const item of expanded) {
    const upper = item.toUpperCase();
    if (upper === 'UID') requests.push({kind: 'uid', responseName: 'UID', marksSeen: false});
    else if (upper === 'FLAGS') requests.push({kind: 'flags', responseName: 'FLAGS', marksSeen: false});
    else if (upper === 'MODSEQ') requests.push({kind: 'modseq', responseName: 'MODSEQ', marksSeen: false});
    else if (upper === 'RFC822.SIZE') requests.push({kind: 'size', responseName: 'RFC822.SIZE', marksSeen: false});
    else if (upper === 'INTERNALDATE')
      requests.push({kind: 'internaldate', responseName: 'INTERNALDATE', marksSeen: false});
    else if (upper === 'ENVELOPE') requests.push({kind: 'envelope', responseName: 'ENVELOPE', marksSeen: false});
    else if (upper === 'BODYSTRUCTURE')
      requests.push({kind: 'bodystructure', responseName: 'BODYSTRUCTURE', marksSeen: false});
    else if (upper === 'BODY') requests.push({kind: 'body', responseName: 'BODY', marksSeen: false});
    else if (upper === 'RFC822') requests.push({kind: 'literal', responseName: 'RFC822', section: '', marksSeen: true});
    else if (upper === 'RFC822.HEADER')
      requests.push({kind: 'literal', responseName: 'RFC822.HEADER', section: 'HEADER', marksSeen: false});
    else if (upper === 'RFC822.TEXT')
      requests.push({kind: 'literal', responseName: 'RFC822.TEXT', section: 'TEXT', marksSeen: true});
    else if (upper.startsWith('BODY[') || upper.startsWith('BODY.PEEK[')) {
      const peek = upper.startsWith('BODY.PEEK[');
      const open = item.indexOf('[');
      const close = item.lastIndexOf(']');
      if (open < 0 || close < open) continue;
      const section = item.slice(open + 1, close).trim();
      const suffix = item.slice(close + 1);
      const partialMatch = /^<(\d+)\.(\d+)>$/.exec(suffix.trim());
      const request: FetchRequestItem = {
        kind: 'literal',
        responseName: `BODY[${section}]`,
        section,
        marksSeen: !peek,
      };
      if (partialMatch) {
        request.partial = {start: Number(partialMatch[1]), count: Number(partialMatch[2])};
      }
      requests.push(request);
    }
    // Unknown items are ignored; the response simply omits them.
  }
  return requests;
}

function applyPartial(data: Buffer, partial: {start: number; count: number} | undefined): Buffer {
  if (!partial) return data;
  const start = Math.min(partial.start, data.length);
  const end = partial.count >= 0 ? Math.min(start + partial.count, data.length) : data.length;
  return data.subarray(start, end);
}

/** FETCH modifiers (RFC 4466 syntax): CONDSTORE's CHANGEDSINCE and QRESYNC's VANISHED. */
interface FetchModifiers {
  changedSince: number | null;
  /** RFC 7162 §3.2.6: report expunged UIDs in the requested set as VANISHED (EARLIER). */
  vanished: boolean;
}

/** Parses `(CHANGEDSINCE 123 [VANISHED])`; null for a malformed/unsupported modifier list. */
function parseFetchModifiers(arg: ImapArg | undefined): FetchModifiers | null {
  const modifiers: FetchModifiers = {changedSince: null, vanished: false};
  if (!arg) return modifiers;
  if (arg.list === undefined) return null;
  const items = arg.list;
  // The modifiers may appear in any order (RFC 4466); VANISHED is only valid
  // together with CHANGEDSINCE, which is enforced after the scan.
  for (let index = 0; index < items.length; index++) {
    const name = (items[index] as ImapArg).text.toUpperCase();
    if (name === 'VANISHED') {
      if (modifiers.vanished) return null;
      modifiers.vanished = true;
      continue;
    }
    if (name !== 'CHANGEDSINCE' || modifiers.changedSince !== null) return null;
    const value = argText(items[index + 1]).trim();
    if (!/^\d+$/.test(value) || Number(value) <= 0) return null;
    modifiers.changedSince = Number(value);
    index++;
  }
  if (modifiers.vanished && modifiers.changedSince === null) return null;
  return modifiers;
}

/** Compresses values into an IMAP sequence set, e.g. [1,2,3,5] -> `1:3,5`. */
function formatSequenceSet(values: number[]): string {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const parts: string[] = [];
  let start: number | null = null;
  let previous: number | null = null;
  for (const value of sorted) {
    if (start === null) {
      start = value;
      previous = value;
      continue;
    }
    if (previous !== null && value === previous + 1) {
      previous = value;
      continue;
    }
    parts.push(start === previous ? String(start) : `${start}:${previous}`);
    start = value;
    previous = value;
  }
  if (start !== null) parts.push(start === previous ? String(start) : `${start}:${previous}`);
  return parts.join(',');
}

/** Normalizes an RFC 2822 msg-id to `<id>` form, or null when unusable. */
function normalizeMessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /<([^<>\s]+)>/.exec(raw);
  const value = (match?.[1] ?? raw.trim().replace(/^</, '').replace(/>$/, '')).trim();
  if (value.length === 0 || /[\s<>]/.test(value) || !value.includes('@')) return null;
  return `<${value}>`;
}

/** All msg-ids found in a References header, normalized. */
function parseReferences(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const found = raw.match(/<[^<>]+>/g) ?? [];
  const references: string[] = [];
  for (const value of found) {
    const normalized = normalizeMessageId(value);
    if (normalized) references.push(normalized);
  }
  return references;
}

// ---------------------------------------------------------------------------
// LOGIN
// ---------------------------------------------------------------------------

/** Dev-only escape hatch: AUTH_DISABLED=1 restores the historical permissive LOGIN. */
function authDisabled(): boolean {
  const value = process.env.AUTH_DISABLED;
  return value === '1' || value === 'true';
}

/**
 * The pre-auth LOGIN rule: with AUTH_DISABLED=1 the password is not checked, but
 * the user name still has to name an account of this installation (email or
 * local part). `you@localhost` and the seeded local part fall back to the
 * seeded account so pre-auth dev scripts keep working. The real LOGIN path
 * always verifies a password/app password against accounts/app_passwords.
 */
function devLoginAccount(user: string): {id: string; email: string} | null {
  const lower = user.trim().toLowerCase();
  if (lower.length === 0) return null;

  const rows = db
    .prepare('SELECT id, email FROM accounts ORDER BY created_at, rowid')
    .all() as unknown as Array<{id: string; email: string}>;
  for (const row of rows) {
    const email = row.email.toLowerCase();
    const localPart = email.split('@')[0] ?? '';
    if (lower === email || lower === localPart) return {id: row.id, email: row.email};
  }

  const seededLocalPart = defaultAccount.email.toLowerCase().split('@')[0] ?? '';
  if (lower === 'you@localhost' || lower === seededLocalPart) {
    return {id: defaultAccount.id, email: defaultAccount.email};
  }
  return null;
}

// ---------------------------------------------------------------------------
// TLS configuration (implicit TLS and STARTTLS)
// ---------------------------------------------------------------------------

/** Loaded certificate material for STARTTLS upgrades. */
interface ImapTlsConfig {
  key: Buffer;
  cert: Buffer;
  secureContext: SecureContext;
}

/**
 * How the IMAP listener uses TLS:
 *  - implicit: TLS from the first byte (IMAPS, the historical behaviour)
 *  - starttls: plain TCP listener that advertises/accepts STARTTLS
 *  - both: STARTTLS on IMAP_PORT plus implicit TLS on IMAP_TLS_PORT (default 993)
 *  - off: always plain TCP (explicit opt-out even when certs are configured)
 */
type ImapTlsMode = 'off' | 'implicit' | 'starttls' | 'both';

/** Reads IMAP_TLS_MODE (and the friendly IMAP_STARTTLS alias); defaults to implicit TLS. */
function requestedTlsMode(): ImapTlsMode {
  const raw = (process.env.IMAP_TLS_MODE ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'plain' || raw === 'none') return 'off';
  if (raw === 'starttls' || raw === 'explicit') return 'starttls';
  if (raw === 'both') return 'both';
  if (raw === 'implicit' || raw === 'imaps' || raw === 'tls') return 'implicit';
  if (raw.length > 0) console.error(`[imap] unknown IMAP_TLS_MODE="${raw}", falling back to implicit TLS`);
  const legacy = (process.env.IMAP_STARTTLS ?? '').trim().toLowerCase();
  if (legacy === '1' || legacy === 'true' || legacy === 'yes') return 'starttls';
  return 'implicit';
}

/**
 * Loads IMAP_TLS_KEY/IMAP_TLS_CERT. A configured but unreadable key or cert is a
 * startup error: silently falling back to plaintext would expose passwords.
 */
function loadTlsConfig(): ImapTlsConfig | null {
  const keyPath = process.env.IMAP_TLS_KEY;
  const certPath = process.env.IMAP_TLS_CERT;
  if (!keyPath || !certPath) return null;
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  return {key, cert, secureContext: createSecureContext({key, cert})};
}

interface ImapLimits {
  maxConnections: number;
  maxConnectionsPerIp: number;
  preAuthTimeoutMs: number;
  maxLineBytes: number;
  maxLiteralPreAuth: number;
  maxLiteral: number;
}

/** Reads a positive integer env override; invalid values keep the default. */
function readLimitEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    console.error(`[imap] ignoring invalid ${name}="${raw}" (using ${fallback})`);
    return fallback;
  }
  return Math.min(value, max);
}

function loadImapLimits(): ImapLimits {
  return {
    maxConnections: readLimitEnv('IMAP_MAX_CONNECTIONS', DEFAULT_MAX_CONNECTIONS, 1, 100_000),
    maxConnectionsPerIp: readLimitEnv(
      'IMAP_MAX_CONNECTIONS_PER_IP',
      DEFAULT_MAX_CONNECTIONS_PER_IP,
      1,
      10_000,
    ),
    preAuthTimeoutMs: readLimitEnv(
      'IMAP_PREAUTH_TIMEOUT_MS',
      DEFAULT_PREAUTH_TIMEOUT_MS,
      100,
      3_600_000,
    ),
    maxLineBytes: readLimitEnv('IMAP_MAX_LINE_BYTES', DEFAULT_MAX_LINE_BYTES, 1024, 16 * 1024 * 1024),
    maxLiteralPreAuth: readLimitEnv(
      'IMAP_MAX_LITERAL_PREAUTH_BYTES',
      DEFAULT_MAX_LITERAL_PREAUTH_BYTES,
      1024,
      16 * 1024 * 1024,
    ),
    maxLiteral: readLimitEnv('IMAP_MAX_LITERAL_BYTES', DEFAULT_MAX_LITERAL_BYTES, 1024, 128 * 1024 * 1024),
  };
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

class ImapConnection {
  private socket: Socket;
  /** Non-null when this connection was accepted on a STARTTLS-capable listener. */
  private readonly startTlsConfig: ImapTlsConfig | null;
  private reader: ImapCommandReader;
  private readonly state: ConnectionState = {authed: false, accountId: null, selected: null, idle: null, sasl: null};
  private closed = false;
  /** True once the socket has been upgraded with STARTTLS (or was accepted with implicit TLS). */
  private tlsActive = false;
  /** True once the TLS handshake has completed on this socket (never plaintext). */
  private tlsReady = false;
  /** Remote endpoint for diagnostics (e.g. 78.97.142.219:52344). */
  private readonly remote: string;
  /** Remote IP alone, for auth throttling and connection accounting. */
  private readonly remoteIp: string;
  private readonly limits: ImapLimits;
  /** Deadline for finishing authentication on this connection (null after auth). */
  private preAuthTimer: ReturnType<typeof setTimeout> | null = null;
  /** Diagnostics counters (only logged when IMAP_DEBUG=1). */
  private readonly openedAt = Date.now();
  private debugCommands = 0;
  /** STARTTLS negotiation is in progress: the plaintext reader must stay quiet. */
  private upgrading = false;
  /** Set by any CONDSTORE enabling command (RFC 7162 3.1). */
  private modseqEnabled = false;
  /** Set once the client has successfully issued `ENABLE QRESYNC` (RFC 7162 3.2.3). */
  private qresyncEnabled = false;
  /** Commands are run one after another: LOGIN awaits scrypt, which is async. */
  private readonly queue: ImapCommand[] = [];
  private pumping = false;
  private readonly dataListener = (chunk: Buffer | string) => this.onData(chunk);

  constructor(socket: Socket, startTlsConfig: ImapTlsConfig | null = null, limits: ImapLimits = loadImapLimits()) {
    this.socket = socket;
    this.remote = `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? '?'}`;
    this.remoteIp = socket.remoteAddress ?? 'unknown';
    this.startTlsConfig = startTlsConfig;
    this.limits = limits;
    this.tlsActive = typeof (socket as {encrypted?: boolean}).encrypted === 'boolean'
      ? Boolean((socket as {encrypted?: boolean}).encrypted)
      : false;
    this.tlsReady = this.tlsActive;
    this.reader = new ImapCommandReader({
      maxLineLength: limits.maxLineBytes,
      maxLiteral: limits.maxLiteralPreAuth,
    });
  }

  /**
   * True when a certificate is configured for STARTTLS but the connection is
   * still plaintext: credentials must not be accepted until the client upgrades.
   * Implicit TLS is `tlsActive` from the first byte; with no certificate (or
   * IMAP_TLS_MODE=off) `startTlsConfig` is null and the dev plaintext LOGIN
   * behaviour is kept.
   */
  private tlsRequired(): boolean {
    return this.startTlsConfig !== null && !this.tlsActive;
  }

  /**
   * The CAPABILITY list for this connection: STARTTLS only before the TLS
   * upgrade; AUTH=PLAIN + SASL-IR only before authentication (RFC 3501 §7.2:
   * AUTH= mechanisms are only advertised in the non-authenticated state).
   * Apple Mail prefers `AUTHENTICATE PLAIN <initial-response>` when SASL-IR is
   * advertised, and falls back to LOGIN otherwise.
   *
   * When a STARTTLS-capable certificate is configured, pre-TLS connections get
   * LOGINDISABLED and no AUTH= mechanisms / SASL-IR: LOGIN and AUTHENTICATE are
   * refused until the STARTTLS upgrade succeeds.
   */
  private capabilities(): string {
    let authPart = '';
    if (!this.state.authed) {
      authPart = this.tlsRequired() ? ' LOGINDISABLED' : ' AUTH=PLAIN SASL-IR';
    }
    const base = `${BASE_CAPABILITIES}${authPart}`;
    return this.startTlsConfig !== null && !this.tlsActive && !this.upgrading
      ? `${base} STARTTLS`
      : base;
  }

  start(): void {
    this.write(`* OK [CAPABILITY ${this.capabilities()}] DinoMail IMAP ready\r\n`);
    this.armPreAuthTimeout();
    if (IMAP_DEBUG) {
      console.log(`[imap] open ${this.remote} tls=${this.tlsActive ? 'yes' : 'no'}`);
    }
    this.socket.on('data', this.dataListener);
    this.socket.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      console.error(`[imap] socket error${code ? ` ${code}` : ''} ${error.message} remote=${this.remote}`);
      this.cleanup();
    });
    this.socket.on('close', () => {
      if (IMAP_DEBUG) {
        console.log(
          `[imap] close ${this.remote} after ${Date.now() - this.openedAt}ms cmds=${this.debugCommands} authed=${this.state.authed ? 'yes' : 'no'} selected=${this.state.selected?.name ?? '-'}`,
        );
      }
      this.cleanup();
    });
  }

  private cleanup(): void {
    this.closed = true;
    this.clearPreAuthTimer();
    if (this.state.idle) {
      clearInterval(this.state.idle.timer);
      this.state.idle = null;
    }
  }

  /**
   * Unauthenticated sockets get a bounded lifetime so a connection can sit idle
   * (or trickle bytes) without ever logging in. Never writes plaintext while a
   * TLS handshake is in flight; the 30 s handshake deadline covers that state.
   */
  private armPreAuthTimeout(): void {
    this.clearPreAuthTimer();
    if (this.state.authed) return;
    this.preAuthTimer = setTimeout(() => {
      this.preAuthTimer = null;
      if (this.closed || this.state.authed) return;
      if (IMAP_DEBUG) {
        console.log(
          `[imap] pre-auth timeout after ${this.limits.preAuthTimeoutMs}ms ${this.remote} tls=${this.tlsActive ? 'yes' : 'no'}`,
        );
      }
      if (!this.upgrading && (!this.tlsActive || this.tlsReady)) {
        this.write('* BYE [UNAVAILABLE] Pre-authentication timeout\r\n');
        this.endConnection();
      } else {
        this.cleanup();
        this.socket.destroy();
      }
    }, this.limits.preAuthTimeoutMs);
    this.preAuthTimer.unref?.();
  }

  private clearPreAuthTimer(): void {
    if (this.preAuthTimer !== null) {
      clearTimeout(this.preAuthTimer);
      this.preAuthTimer = null;
    }
  }

  /**
   * Flushes a final reply and half-closes the socket, force-destroying it if the
   * peer keeps its side open so a rejected connection cannot hold resources.
   */
  private endConnection(): void {
    this.cleanup();
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
      return;
    }
    const timer = setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy();
    }, 1000);
    timer.unref?.();
  }

  private write(data: string | Buffer): void {
    if (this.closed) return;
    this.socket.write(data);
  }

  private onData(chunk: Buffer | string): void {
    if (this.closed) return;
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (process.env.IMAP_DEBUG === '2' || process.env.IMAP_DEBUG === 'raw') {
      const text = buffer
        .toString('utf8')
        .replace(/(AUTHENTICATE PLAIN )[A-Za-z0-9+/=]+/gi, '$1<b64>')
        .replace(/(LOGIN )[^\r\n]+/gi, '$1<redacted>');
      console.log(
        `[imap] raw-in ${this.remote} ${buffer.length}b parsed=${0} ${JSON.stringify(text.slice(0, 2000))}`,
      );
    }
    const result = this.reader.feed(buffer);
    if (process.env.IMAP_DEBUG === '2' || process.env.IMAP_DEBUG === 'raw') {
      console.log(
        `[imap] fed ${this.remote} ${buffer.length}b -> ${result.commands.length} cmd(s), ${result.continuations} literal(s)`,
      );
    }
    for (let i = 0; i < result.continuations; i++) {
      this.write('+ Ready for literal data\r\n');
    }
    this.queue.push(...result.commands);
    if (this.queue.length > MAX_QUEUED_COMMANDS) {
      this.write('* BYE [UNAVAILABLE] Too many pipelined commands\r\n');
      this.endConnection();
      return;
    }
    void this.pump();
  }

  /**
   * STARTTLS (RFC 3501 6.2.1): answer OK on the plain socket, then wrap it in a
   * server-side TLS socket. The plaintext reader is detached first and the
   * server stays silent after the tagged OK until the TLS handshake begins,
   * which is also the plaintext-injection guard clients check for.
   */
  private async handleStartTls(tag: string): Promise<void> {
    const tlsConfig = this.startTlsConfig;
    if (!tlsConfig) {
      this.write(`${tag} NO [UNAVAILABLE] TLS is not configured on this server\r\n`);
      return;
    }
    if (this.upgrading) {
      this.write(`${tag} BAD TLS negotiation already in progress\r\n`);
      return;
    }
    if (this.tlsActive) {
      this.write(`${tag} BAD TLS is already active\r\n`);
      return;
    }
    if (this.state.authed) {
      this.write(`${tag} BAD STARTTLS is only valid before authentication\r\n`);
      return;
    }

    this.upgrading = true;
    const rawSocket = this.socket;
    // From here the plaintext parser must not consume TLS handshake bytes.
    rawSocket.removeListener('data', this.dataListener);
    this.reader = new ImapCommandReader({
      maxLineLength: this.limits.maxLineBytes,
      // STARTTLS is only valid before authentication, so the pre-auth literal
      // cap applies to anything parsed on the upgraded socket.
      maxLiteral: this.limits.maxLiteralPreAuth,
    });
    this.queue.length = 0;

    await new Promise<void>(resolve => {
      if (this.closed || rawSocket.destroyed) {
        resolve();
        return;
      }
      rawSocket.write(`${tag} OK Begin TLS negotiation now\r\n`, () => resolve());
    });
    if (this.closed || rawSocket.destroyed) {
      this.upgrading = false;
      return;
    }

    let secureSocket: TLSSocket;
    try {
      secureSocket = new TLSSocket(rawSocket, {
        isServer: true,
        secureContext: tlsConfig.secureContext,
      });
    } catch (error) {
      console.error('[imap] STARTTLS upgrade failed', error);
      this.upgrading = false;
      this.socket.destroy();
      this.cleanup();
      return;
    }

    this.socket = secureSocket;
    this.tlsActive = true;
    this.upgrading = false;
    secureSocket.on('data', this.dataListener);
    secureSocket.on('error', error => {
      // Peers closing abruptly is routine; do not cry wolf over it.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ECONNRESET' && code !== 'EPIPE') console.error('[imap] TLS socket error', error.message, 'remote=' + this.remote);
      this.cleanup();
    });
    secureSocket.on('close', () => this.cleanup());
    secureSocket.on('secure', () => {
      // The handshake succeeded: drop the handshake deadline and log the cipher.
      secureSocket.setTimeout(0);
      this.tlsReady = true;
      // Restart the pre-auth deadline so a slow handshake does not eat the
      // client's time to LOGIN after the upgrade.
      if (!this.state.authed) this.armPreAuthTimeout();
      const cipher = secureSocket.getCipher();
      console.log(`[imap] STARTTLS established (${cipher?.standardName ?? cipher?.name ?? 'unknown'}) remote=${this.remote}`);
    });
    secureSocket.setTimeout(TLS_HANDSHAKE_TIMEOUT_MS, () => {
      if (this.closed) return;
      console.error('[imap] TLS handshake timeout');
      secureSocket.destroy();
    });
  }

  /** Runs queued commands strictly in order (a LOGIN reply must precede the next command). */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && this.queue.length > 0) {
        const command = this.queue.shift() as ImapCommand;
        try {
          await this.dispatch(command);
        } catch (error) {
          console.error('[imap] command failed', error);
          this.write('* BAD internal error\r\n');
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Safe one-line argument summary for IMAP_DEBUG traces (never passwords/literal bodies). */
  private debugCommandSummary(commandName: string, args: ImapArg[]): string {
    if (commandName === 'LOGIN') {
      return `user=${argText(args[0])} password=<redacted>`;
    }
    if (commandName === 'AUTHENTICATE') {
      return `mechanism=${argText(args[0])} <redacted>`;
    }
    const part = (arg: ImapArg): string => {
      if (arg.literal !== undefined) return `{literal ${arg.literal.length}b}`;
      if (arg.list !== undefined) return `(${arg.list.map(part).join(' ')})`;
      return arg.text;
    };
    return args
      .slice(0, 10)
      .map(part)
      .join(' ')
      .slice(0, 180);
  }

  private async dispatch(command: ImapCommand): Promise<void> {
    const tokens = command.tokens;
    const first = argText(tokens[0]);

    // Framing limits enforced by the parser: the literal was never retained (or
    // the line was never buffered past the cap). Reply with BAD and close
    // cleanly instead of trying to resynchronise on an untrusted stream.
    if (first === 'BAD_LITERAL' || first === 'BAD_LINE' || first === 'BAD_PARSE') {
      const tag = first === 'BAD_LITERAL' ? argText(tokens[1]) : '';
      const reason =
        first === 'BAD_LITERAL' ? 'Literal too large' : first === 'BAD_LINE' ? 'Command line too long' : 'Malformed command';
      this.write(`${tag ? `${tag} BAD` : '* BAD'} ${reason}\r\n`);
      this.endConnection();
      return;
    }

    if (tokens.length === 1 && first.toUpperCase() === 'DONE') {
      this.endIdle();
      return;
    }

    // AUTHENTICATE continuation: the client's base64 SASL response arrives as a
    // bare line (no tag/command), so consume it before parsing commands.
    if (this.state.sasl) {
      const pending = this.state.sasl;
      this.state.sasl = null;
      await this.finishAuthenticate(pending.tag, argText(tokens[0]));
      return;
    }

    // A command arriving while idling: end IDLE first, then process it.
    if (this.state.idle) this.endIdle();

    if (tokens.length < 2) {
      this.write('* BAD empty command\r\n');
      return;
    }

    const tag = first;
    const commandName = argText(tokens[1]).toUpperCase();
    const args = tokens.slice(2);
    if (IMAP_DEBUG) {
      this.debugCommands += 1;
      console.log(`[imap] cmd ${this.remote} ${tag} ${commandName} ${this.debugCommandSummary(commandName, args)}`);
    }

    switch (commandName) {
      case 'CAPABILITY':
        this.write(`* CAPABILITY ${this.capabilities()}\r\n${tag} OK CAPABILITY completed\r\n`);
        return;
      case 'STARTTLS':
        await this.handleStartTls(tag);
        return;
      case 'NOOP':
        this.pollSelected();
        this.write(`${tag} OK NOOP completed\r\n`);
        return;
      case 'ID':
        this.write(`* ID ("name" "DinoMail" "version" "0.1" "vendor" "dino-mail")\r\n${tag} OK ID completed\r\n`);
        return;
      case 'ENABLE':
        this.handleEnable(tag, args);
        return;
      case 'AUTHENTICATE':
        await this.handleAuthenticate(tag, args);
        return;
      case 'LOGIN':
        await this.handleLogin(tag, args);
        return;
      case 'LOGOUT':
        this.write(`* BYE DinoMail IMAP server logging out\r\n${tag} OK LOGOUT completed\r\n`);
        this.cleanup();
        this.socket.end();
        return;
      case 'NAMESPACE':
        this.requireAuth(tag) && this.write(`* NAMESPACE (("" "/")) NIL NIL\r\n${tag} OK NAMESPACE completed\r\n`);
        return;
      case 'LIST':
      case 'LSUB':
        this.handleList(tag, args);
        return;
      case 'CREATE':
        this.handleCreate(tag, args);
        return;
      case 'DELETE':
      case 'RENAME':
        this.write(`${tag} NO [CANNOT] Not supported by this server\r\n`);
        return;
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
        if (this.requireAuth(tag)) this.write(`${tag} OK ${commandName} completed\r\n`);
        return;
      case 'STATUS':
        this.handleStatus(tag, args);
        return;
      case 'SELECT':
      case 'EXAMINE':
        this.handleSelect(tag, args, commandName === 'EXAMINE');
        return;
      case 'UNSELECT':
        if (this.requireAuth(tag)) {
          this.state.selected = null;
          this.write(`${tag} OK UNSELECT completed\r\n`);
        }
        return;
      case 'CLOSE':
        this.handleClose(tag);
        return;
      case 'CHECK':
        if (this.requireSelected(tag)) this.write(`${tag} OK CHECK completed\r\n`);
        return;
      case 'FETCH':
        this.handleFetch(tag, args, false);
        return;
      case 'STORE':
        this.handleStore(tag, args, false);
        return;
      case 'SEARCH':
        this.handleSearch(tag, args, false);
        return;
      case 'SORT':
        this.handleSort(tag, args, false);
        return;
      case 'THREAD':
        this.handleThread(tag, args, false);
        return;
      case 'COPY':
        this.handleCopy(tag, args, false);
        return;
      case 'MOVE':
        this.handleMove(tag, args, false);
        return;
      case 'APPEND':
        this.handleAppend(tag, args);
        return;
      case 'EXPUNGE':
        this.handleExpunge(tag, undefined);
        return;
      case 'IDLE':
        this.beginIdle(tag);
        return;
      case 'UID': {
        const subcommand = argText(args[0]).toUpperCase();
        const subArgs = args.slice(1);
        switch (subcommand) {
          case 'FETCH':
            this.handleFetch(tag, subArgs, true);
            return;
          case 'STORE':
            this.handleStore(tag, subArgs, true);
            return;
          case 'SEARCH':
            this.handleSearch(tag, subArgs, true);
            return;
          case 'SORT':
            this.handleSort(tag, subArgs, true);
            return;
          case 'THREAD':
            this.handleThread(tag, subArgs, true);
            return;
          case 'COPY':
            this.handleCopy(tag, subArgs, true);
            return;
          case 'MOVE':
            this.handleMove(tag, subArgs, true);
            return;
          case 'EXPUNGE':
            this.handleExpunge(tag, subArgs[0]);
            return;
          default:
            this.write(`${tag} BAD unsupported UID command\r\n`);
            return;
        }
      }
      default:
        this.write(`${tag} BAD unsupported command ${commandName}\r\n`);
    }
  }

  /** Account fixed by LOGIN. Only call after requireAuth/requireSelected. */
  private accountId(): string {
    return this.state.accountId ?? defaultAccount.id;
  }

  private requireAuth(tag: string): boolean {
    if (this.state.authed && this.state.accountId !== null) return true;
    this.write(`${tag} NO [AUTHENTICATIONFAILED] Not authenticated\r\n`);
    return false;
  }

  private requireSelected(tag: string): boolean {
    if (!this.state.authed || this.state.accountId === null) {
      this.write(`${tag} NO [AUTHENTICATIONFAILED] Not authenticated\r\n`);
      return false;
    }
    if (!this.state.selected) {
      this.write(`${tag} NO [NONEXISTENT] No mailbox selected\r\n`);
      return false;
    }
    return true;
  }

  /**
   * LOGIN: the account password or an app password from auth/app-passwords.
   * AUTH_DISABLED=1 keeps the old dev behaviour (any password for the seeded
   * account) and is the only path that skips verification.
   */
  private async handleLogin(tag: string, args: ImapArg[]): Promise<void> {
    if (this.tlsRequired()) {
      this.write(`${tag} NO [PRIVACYREQUIRED] Use STARTTLS\r\n`);
      return;
    }
    const user = argText(args[0]).trim();
    const password = argText(args[1]);
    await this.verifyAndFinishAuth(tag, user, password, 'LOGIN');
  }

  /**
   * AUTHENTICATE PLAIN (RFC 4616), with or without SASL-IR initial response.
   * Apple Mail (iOS 18+/26) authenticates with `AUTHENTICATE PLAIN <base64>`
   * when AUTH=PLAIN/SASL-IR are advertised; without this command it received
   * `BAD unsupported command` and looped/reconnected.
   */
  private async handleAuthenticate(tag: string, args: ImapArg[]): Promise<void> {
    if (this.tlsRequired()) {
      this.write(`${tag} NO [PRIVACYREQUIRED] Use STARTTLS\r\n`);
      return;
    }
    const mechanism = argText(args[0]).toUpperCase();
    if (mechanism !== 'PLAIN') {
      this.write(`${tag} NO [AUTHENTICATIONFAILED] Unsupported authentication mechanism\r\n`);
      return;
    }
    if (args.length >= 2) {
      const initial = argText(args[1]);
      await this.finishAuthenticate(tag, initial === '=' ? '' : initial);
      return;
    }
    // No SASL-IR: ask for the base64 PLAIN response on a continuation line.
    this.state.sasl = {tag};
    this.write('+ \r\n');
  }

  /** Decodes a base64 PLAIN response (`[authzid] NUL authcid NUL passwd`) and verifies it. */
  private async finishAuthenticate(tag: string, base64: string): Promise<void> {
    let decoded = '';
    try {
      decoded = Buffer.from(base64.trim(), 'base64').toString('utf8');
    } catch {
      decoded = '';
    }
    const parts = decoded.split('\0');
    let user = '';
    let password = '';
    if (parts.length >= 3) {
      user = parts[1] ?? '';
      password = parts.slice(2).join('\0');
    } else if (parts.length === 2) {
      // Some clients omit the (empty) authzid component.
      user = parts[0] ?? '';
      password = parts[1] ?? '';
    }
    await this.verifyAndFinishAuth(tag, user.trim(), password, 'AUTHENTICATE');
  }

  /** Shared credential check for LOGIN and AUTHENTICATE PLAIN. */
  private async verifyAndFinishAuth(
    tag: string,
    userInput: string,
    password: string,
    verb: 'LOGIN' | 'AUTHENTICATE',
  ): Promise<void> {
    const user = userInput.trim();

    // Defense in depth: LOGIN/AUTHENTICATE already refuse plaintext when a
    // certificate is configured, and SASL continuations replay through here.
    if (this.tlsRequired()) {
      this.write(`${tag} NO [PRIVACYREQUIRED] Use STARTTLS\r\n`);
      return;
    }

    if (authDisabled()) {
      const devAccount = devLoginAccount(user);
      if (devAccount) {
        this.finishAuthentication(devAccount, tag, verb);
      } else {
        this.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      }
      return;
    }

    const attempt = {ip: this.remoteIp, username: user};
    const throttle = checkAuthThrottle(attempt);
    if (!throttle.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(throttle.retryAfterMs / 1000));
      console.warn(
        `[imap] ${verb} throttled remote=${this.remote} user=${user || '(empty)'} retryAfter=${retryAfterSeconds}s`,
      );
      this.write(`${tag} NO [UNAVAILABLE] Too many failed attempts\r\n`);
      return;
    }

    if (user.length === 0 || password.length === 0) {
      recordAuthFailure(attempt);
      this.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      return;
    }

    let account: MailAccount | null = null;
    let verifyThrew = false;
    try {
      account = await verifyMailCredentials(user, password, 'imap');
    } catch (error) {
      verifyThrew = true;
      console.error(`[imap] ${verb} verification failed`, error);
    }

    // Multi-account: this connection now serves exactly the account verified
    // here. Every mailbox/message query below is scoped to it, so two clients
    // logged into different accounts cannot see each other's mail.
    if (IMAP_DEBUG) {
      console.log(`[imap] ${verb.toLowerCase()} ${account ? 'ok' : 'failed'} remote=${this.remote} user=${user}`);
    }
    if (account) {
      recordAuthSuccess(attempt);
      this.finishAuthentication(account, tag, verb);
    } else {
      // Internal verification errors are not the client's fault: do not lock the
      // account out for them. Bad credentials (and empty ones) count.
      if (!verifyThrew) recordAuthFailure(attempt);
      this.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
    }
  }

  /**
   * Common success path: fix the account on the connection, stop the pre-auth
   * deadline, raise the literal cap for authenticated APPENDs (the command
   * queue is drained in order, so commands parsed from the next chunk already
   * use the larger cap) and advertise the post-auth capabilities.
   */
  private finishAuthentication(
    account: {id: string},
    tag: string,
    verb: 'LOGIN' | 'AUTHENTICATE',
  ): void {
    this.state.authed = true;
    this.state.accountId = account.id;
    this.clearPreAuthTimer();
    this.reader.setMaxLiteral(this.limits.maxLiteral);
    this.ensureStandardMailboxes(account.id);
    this.write(`${tag} OK [CAPABILITY ${this.capabilities()}] ${verb} completed\r\n`);
  }

  /**
   * Apple Mail (and other clients) expect the standard special-use folders to
   * exist when the first LIST/SELECT runs; create the empty role mailboxes on
   * successful IMAP auth so \Inbox \Sent \Drafts \Archive \Junk \Trash are all
   * advertised (INBOX + Sent + Trash usually exist already; web users see empty
   * Drafts/Archive/Spam instead of NO [NONEXISTENT] probes).
   */
  private ensureStandardMailboxes(accountId: string): void {
    for (const role of ['inbox', 'sent', 'draft', 'archive', 'spam', 'trash'] as const) {
      try {
        ensureRoleMailbox(accountId, role);
      } catch (error) {
        console.error(`[imap] ensure standard mailbox ${role} failed`, error);
      }
    }
  }

  /**
   * ENABLE (RFC 5161): CONDSTORE and QRESYNC are recognised. The server works
   * without ENABLE too (it always reports HIGHESTMODSEQ); clients use this to
   * announce that they want mod-sequences in unsolicited FETCH responses, and
   * `ENABLE QRESYNC` additionally switches the connection to VANISHED responses
   * and unlocks the SELECT/EXAMINE QRESYNC parameter (RFC 7162 3.2.3).
   */
  private handleEnable(tag: string, args: ImapArg[]): void {
    if (!this.requireAuth(tag)) return;
    const requested: string[] = [];
    for (const arg of args) {
      if (arg.list) for (const item of arg.list) requested.push(item.text.toUpperCase());
      else requested.push(arg.text.toUpperCase());
    }
    const enabled: string[] = [];
    for (const name of requested) {
      if (name === 'CONDSTORE') {
        this.modseqEnabled = true;
        if (!enabled.includes('CONDSTORE')) enabled.push('CONDSTORE');
      } else if (name === 'QRESYNC' && QRESYNC_SUPPORTED) {
        // QRESYNC implies CONDSTORE (RFC 7162 3.2.3).
        this.modseqEnabled = true;
        this.qresyncEnabled = true;
        if (!enabled.includes('QRESYNC')) enabled.push('QRESYNC');
      }
    }
    // RFC 5161: unknown extensions are ignored; the untagged ENABLED lists only
    // the ones that are now active.
    if (enabled.length > 0) this.write(`* ENABLED ${enabled.join(' ')}\r\n`);
    this.write(`${tag} OK ENABLE completed\r\n`);
  }

  private handleList(tag: string, args: ImapArg[]): void {
    if (!this.requireAuth(tag)) return;
    const reference = argText(args[0]);
    const pattern = argText(args[1]);
    if (pattern.length === 0) {
      // `LIST "" ""` is the hierarchy-delimiter discovery convention.
      this.write(`* LIST (\\Noselect) "/" ""\r\n`);
      this.write(`${tag} OK LIST completed\r\n`);
      return;
    }
    for (const mailbox of allMailboxes(this.accountId())) {
      const name = displayName(mailbox);
      if (!mailboxMatches(name, reference, pattern)) continue;
      this.write(`* LIST (\\HasNoChildren${specialUse(mailbox)}) "/" ${imapString(name)}\r\n`);
    }
    this.write(`${tag} OK LIST completed\r\n`);
  }

  private handleCreate(tag: string, args: ImapArg[]): void {
    if (!this.requireAuth(tag)) return;
    const requested = argText(args[0]).trim();
    for (const [role, display] of Object.entries(ROLE_NAMES)) {
      if (display.toUpperCase() === requested.toUpperCase() || (role === 'spam' && JUNK_NAME_RE.test(requested))) {
        ensureRoleMailbox(this.accountId(), role);
        this.write(`${tag} OK CREATE completed\r\n`);
        return;
      }
    }
    if (requested.length === 0) {
      this.write(`${tag} NO [CANNOT] Invalid mailbox name\r\n`);
      return;
    }
    if (resolveMailbox(this.accountId(), requested)) {
      this.write(`${tag} NO [ALREADYEXISTS] Mailbox already exists\r\n`);
      return;
    }
    ensureMailbox(this.accountId(), requested, `custom:${requested.toLowerCase()}`);
    this.write(`${tag} OK CREATE completed\r\n`);
  }

  private handleStatus(tag: string, args: ImapArg[]): void {
    if (!this.requireAuth(tag)) return;
    const name = argText(args[0]);
    const mailbox = resolveMailbox(this.accountId(), name);
    if (!mailbox) {
      this.write(`${tag} NO [NONEXISTENT] Mailbox does not exist\r\n`);
      return;
    }
    const rows = readMessages(mailbox.id);
    const unseen = rows.filter(row => !row.seen).length;
    const requested = new Set<string>();
    const itemsArg = args[1];
    if (itemsArg?.list) for (const item of itemsArg.list) requested.add(item.text.toUpperCase());
    else if (itemsArg) requested.add(itemsArg.text.toUpperCase());
    // STATUS (HIGHESTMODSEQ) is a CONDSTORE enabling command (RFC 7162 3.1).
    if (requested.has('HIGHESTMODSEQ')) {
      this.modseqEnabled = true;
      reconcileModseqs(mailbox.id);
    }

    const fields: string[] = [];
    if (requested.has('MESSAGES')) fields.push(`MESSAGES ${rows.length}`);
    if (requested.has('RECENT')) fields.push('RECENT 0');
    if (requested.has('UIDNEXT')) fields.push(`UIDNEXT ${peekUidNext(mailbox.id)}`);
    if (requested.has('UIDVALIDITY')) fields.push('UIDVALIDITY 1');
    if (requested.has('UNSEEN')) fields.push(`UNSEEN ${unseen}`);
    if (requested.has('HIGHESTMODSEQ')) fields.push(`HIGHESTMODSEQ ${highestModseq(mailbox.id)}`);
    if (fields.length === 0) fields.push(`MESSAGES ${rows.length}`);

    this.write(`* STATUS ${imapString(displayName(mailbox))} (${fields.join(' ')})\r\n`);
    this.write(`${tag} OK STATUS completed\r\n`);
  }

  /**
   * SELECT/EXAMINE with the two RFC 7162 parameters:
   *
   *   SELECT mailbox (CONDSTORE)
   *   SELECT mailbox (QRESYNC (uidvalidity modseq [known-uids [seq-match-data]]))
   *
   * QRESYNC is only valid after a positively acknowledged `ENABLE QRESYNC`
   * (RFC 7162 §3.2.5); arguments are validated before the mailbox is switched,
   * so a malformed parameter leaves the current selection untouched.
   */
  private handleSelect(tag: string, args: ImapArg[], readOnly: boolean): void {
    if (!this.requireAuth(tag)) return;
    const requested = argText(args[0]);

    // Parameter syntax is validated before the mailbox is opened (RFC 7162 3.2.5).
    let qresync: QresyncSelectParams | null = null;
    const params = args[1];
    if (params !== undefined) {
      if (params.list === undefined) {
        this.write(`${tag} BAD invalid SELECT/EXAMINE parameter\r\n`);
        return;
      }
      for (let index = 0; index < params.list.length; index++) {
        const item = params.list[index] as ImapArg;
        if (item.list !== undefined) {
          this.write(`${tag} BAD unsupported SELECT/EXAMINE parameter\r\n`);
          return;
        }
        const name = argText(item).toUpperCase();
        if (name === 'CONDSTORE') {
          // SELECT/EXAMINE (CONDSTORE) is a CONDSTORE enabling command (RFC 7162 3.1.8).
          this.modseqEnabled = true;
          continue;
        }
        if (name !== 'QRESYNC' || qresync !== null) {
          this.write(`${tag} BAD unsupported SELECT/EXAMINE parameter\r\n`);
          return;
        }
        // The QRESYNC argument is the parenthesized list right after the atom:
        // `(QRESYNC (uidvalidity modseq [known-uids [seq-match-data]]))`.
        const qresyncArgs = params.list[index + 1];
        if (!qresyncArgs || qresyncArgs.list === undefined) {
          this.write(`${tag} BAD malformed QRESYNC parameter\r\n`);
          return;
        }
        qresync = parseQresyncSelectParams(qresyncArgs.list);
        if (qresync === null) {
          this.write(`${tag} BAD malformed QRESYNC parameter\r\n`);
          return;
        }
        index++;
      }
    }
    if (qresync !== null) {
      if (!this.qresyncEnabled) {
        this.write(`${tag} BAD QRESYNC is only valid after ENABLE QRESYNC\r\n`);
        return;
      }
      // Using the QRESYNC parameter is itself a CONDSTORE enabling command.
      this.modseqEnabled = true;
    }

    const mailbox = resolveMailbox(this.accountId(), requested);
    if (!mailbox) {
      this.write(`${tag} NO [NONEXISTENT] Mailbox does not exist\r\n`);
      return;
    }
    // Advertising CONDSTORE means a mailbox switch must report [CLOSED] first
    // (RFC 7162 3.2.11), which is also the boundary between the two mailboxes.
    if (this.state.selected && this.state.selected.id !== mailbox.id) {
      this.write('* OK [CLOSED] Previous mailbox closed\r\n');
    }
    // Mail delivered outside IMAP (SMTP/web API) gets its CONDSTORE value here.
    reconcileModseqs(mailbox.id);
    const uidNext = peekUidNext(mailbox.id);
    const rows = readMessages(mailbox.id);
    const firstUnseen = rows.find(row => !row.seen);
    const flagState = loadFlags();
    // Keywords in use in this mailbox: categories of its messages (RFC 3501 6.3.1
    // says the FLAGS response lists the flags applicable to the mailbox).
    const keywords = loadKeywords(mailbox.id);
    const highest = highestModseq(mailbox.id);

    this.state.selected = {
      id: mailbox.id,
      name: displayName(mailbox),
      role: mailbox.role,
      uidValidity: 1,
      readOnly,
      snapshotUids: rows.map(row => row.uid),
    };

    const selectFlags = [
      '\\Seen',
      '\\Answered',
      '\\Flagged',
      '\\Deleted',
      '\\Draft',
      ...distinctKeywords(keywords),
    ];
    this.write(`* FLAGS (${selectFlags.join(' ')})\r\n`);
    const permanent = readOnly ? '' : '\\Seen \\Flagged \\Deleted \\Draft \\*';
    this.write(`* OK [PERMANENTFLAGS (${permanent})] Limited\r\n`);
    this.write(`* ${rows.length} EXISTS\r\n`);
    this.write('* 0 RECENT\r\n');
    this.write('* OK [UIDVALIDITY 1] UIDs valid\r\n');
    this.write(`* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n`);
    if (firstUnseen) this.write(`* OK [UNSEEN ${rows.indexOf(firstUnseen) + 1}] First unseen message\r\n`);
    this.write(`* OK [HIGHESTMODSEQ ${highest}] Highest mod-sequence\r\n`);

    // QRESYNC replay (RFC 7162 3.2.5.1). If the client's UIDVALIDITY does not
    // match, the dynamic data is skipped and the client resynchronises fully;
    // otherwise expunges are reported as VANISHED (EARLIER) before the changed
    // messages, because only the latter carry message sequence numbers.
    if (qresync !== null && qresync.uidValidity === 1) {
      const maxUid = Math.max(0, uidNext - 1);
      const known = qresync.knownUids === null ? null : sequenceSetRanges(qresync.knownUids, maxUid);
      const knownOf = (uid: number): boolean => (known === null ? uid <= maxUid : rangeSetContains(known, uid));
      const bound = qresync.seqMatch === null ? 0 : qresyncSeqMatchBound(qresync.seqMatch, rows, uidNext);

      const vanished: number[] = [];
      for (const record of expungedSince(mailbox.id, qresync.modseq)) {
        if (!knownOf(record.uid) || record.uid <= bound) continue;
        vanished.push(record.uid);
      }
      if (vanished.length > 0) {
        this.write(`* VANISHED (EARLIER) ${formatSequenceSet(vanished)}\r\n`);
      }
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index] as MessageRow;
        if (!knownOf(row.uid)) continue;
        const modseq = messageModseq(row.id);
        if (modseq <= qresync.modseq) continue;
        this.write(
          `* ${index + 1} FETCH (UID ${row.uid} FLAGS ${flagsString(row, flagState, keywords)} MODSEQ (${modseq}))\r\n`,
        );
      }
    }

    this.write(`${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] SELECT completed\r\n`);
  }

  private handleAppend(tag: string, args: ImapArg[]): void {
    if (!this.requireAuth(tag)) return;
    const requested = argText(args[0]);
    let rawFlags: string[] = [];
    let receivedAt: number | null = null;
    let payload: Buffer | null = null;
    for (const arg of args.slice(1)) {
      if (arg.literal !== undefined) {
        payload = arg.literal;
        continue;
      }
      if (arg.list) {
        rawFlags = collectFlags(arg);
        continue;
      }
      if (arg.text.trim().length > 0) receivedAt = parseInternalDate(arg.text);
    }
    if (!payload) {
      this.write(`${tag} BAD APPEND requires a literal message\r\n`);
      return;
    }

    let target = resolveMailbox(this.accountId(), requested);
    if (!target) {
      for (const [role, display] of Object.entries(ROLE_NAMES)) {
        if (display.toUpperCase() !== requested.trim().toUpperCase()) continue;
        if (role === 'inbox') break;
        target = ensureRoleMailbox(this.accountId(), role);
        break;
      }
    }
    if (!target) {
      this.write(`${tag} NO [TRYCREATE] No such destination mailbox\r\n`);
      return;
    }

    const {system: systemFlags, keywords: keywordFlags} = splitFlagSet(rawFlags);
    const {uid, id} = insertMessage({
      accountId: this.accountId(),
      mailboxId: target.id,
      raw: payload,
      flags: [...systemFlags],
      receivedAt: receivedAt ?? Date.now(),
    });
    // Keywords on APPEND are categories of the newly stored copy.
    for (const keyword of keywordFlags) addTagRow(id, this.accountId(), keyword);

    // If the client appended to the mailbox it has selected, tell it the new size.
    if (this.state.selected && this.state.selected.id === target.id) {
      const count = readMessages(target.id).length;
      this.state.selected.snapshotUids = readMessages(target.id).map(row => row.uid);
      this.write(`* ${count} EXISTS\r\n`);
    }
    this.write(`${tag} OK [APPENDUID 1 ${uid}] APPEND completed\r\n`);
  }

  private handleClose(tag: string): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected;
    if (selected && !selected.readOnly) this.expungeMessages(selected.id, null, false);
    this.state.selected = null;
    this.write(`${tag} OK CLOSE completed\r\n`);
  }

  // -------------------------------------------------------------------------
  // IDLE
  // -------------------------------------------------------------------------

  private beginIdle(tag: string): void {
    if (!this.requireAuth(tag)) return;
    if (this.state.idle) return;
    if (this.state.selected) {
      this.state.selected.snapshotUids = readMessages(this.state.selected.id).map(row => row.uid);
    }
    this.write('+ idling\r\n');
    const timer = setInterval(() => {
      try {
        this.pollSelected();
      } catch (error) {
        console.error('[imap] idle poll failed', error);
      }
    }, 1000);
    // Do not keep the process alive just because a client is idling.
    timer.unref?.();
    this.state.idle = {tag, timer};
  }

  private endIdle(): boolean {
    const idle = this.state.idle;
    if (!idle) return false;
    clearInterval(idle.timer);
    this.state.idle = null;
    this.write(`${idle.tag} OK IDLE terminated\r\n`);
    return true;
  }

  /** Emits EXISTS/EXPUNGE (or VANISHED) when the selected mailbox changed underneath the client. */
  private pollSelected(): void {
    const selected = this.state.selected;
    if (!selected || this.closed) return;
    const rows = readMessages(selected.id);
    const fresh = rows.map(row => row.uid);
    const freshSet = new Set(fresh);
    const removed: Array<{seq: number; uid: number}> = [];
    selected.snapshotUids.forEach((uid, index) => {
      if (!freshSet.has(uid)) removed.push({seq: index + 1, uid});
    });
    if (this.qresyncEnabled) {
      // RFC 7162 3.2.10: QRESYNC clients get the UIDs, not message numbers.
      if (removed.length > 0) {
        this.write(`* VANISHED ${formatSequenceSet(removed.map(entry => entry.uid))}\r\n`);
      }
    } else {
      for (let i = removed.length - 1; i >= 0; i--) {
        const entry = removed[i] as {seq: number; uid: number};
        this.write(`* ${entry.seq} EXPUNGE\r\n`);
      }
    }
    const previousCount = selected.snapshotUids.length;
    const afterExpunge = previousCount - removed.length;
    selected.snapshotUids = fresh;
    if (fresh.length > afterExpunge) {
      this.write(`* ${fresh.length} EXISTS\r\n`);
    }
  }

  // -------------------------------------------------------------------------
  // FETCH
  // -------------------------------------------------------------------------

  private handleFetch(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    const modifiers = parseFetchModifiers(args[2]);
    if (!modifiers) {
      this.write(`${tag} BAD unsupported or malformed FETCH modifier\r\n`);
      return;
    }
    const setSpec = argText(args[0]);
    const requests = parseFetchItems(args[1]);
    const changedSince = modifiers.changedSince;
    // RFC 7162 §3.2.6: VANISHED is only valid on UID FETCH, only together with
    // CHANGEDSINCE, and only after the client has enabled QRESYNC.
    if (modifiers.vanished && (!uidMode || changedSince === null || !this.qresyncEnabled)) {
      this.write(`${tag} BAD invalid VANISHED FETCH modifier\r\n`);
      return;
    }
    // FETCH (MODSEQ) and FETCH (CHANGEDSINCE n) are CONDSTORE enabling commands.
    if (changedSince !== null || requests.some(request => request.kind === 'modseq')) this.modseqEnabled = true;
    // Once enabled, every untagged FETCH response must carry MODSEQ (RFC 7162 3.1),
    // so add it unless the client already asked for it. Conditional FETCH
    // responses must also carry the UID (RFC 7162 3.2.4).
    const includeModseq =
      changedSince !== null || this.modseqEnabled || requests.some(request => request.kind === 'modseq');
    if (includeModseq && !requests.some(request => request.kind === 'modseq')) {
      requests.push({kind: 'modseq', responseName: 'MODSEQ', marksSeen: false});
    }
    if (includeModseq && !requests.some(request => request.kind === 'uid')) {
      requests.unshift({kind: 'uid', responseName: 'UID', marksSeen: false});
    }

    const rows = readMessages(selected.id);
    const values = uidMode ? rows.map(row => row.uid) : rows.map((_row, index) => index + 1);
    const wanted = new Set(expandSet(setSpec, values));
    const flagState = loadFlags();
    // Category keywords are part of FLAGS, so FETCH must report them too.
    const keywords = loadKeywords(selected.id);

    // QRESYNC: UID FETCH (CHANGEDSINCE n VANISHED) additionally replays expunges
    // of the requested UID set. VANISHED (EARLIER) must precede every FETCH
    // response (RFC 7162 3.2.6).
    if (modifiers.vanished && changedSince !== null) {
      const maxUid = Math.max(0, peekUidNext(selected.id) - 1);
      const requestedUids = sequenceSetRanges(setSpec, maxUid);
      // RFC 7162 3.2.6: a modseq older than the oldest remembered expunge means
      // "report all expunged messages from the requested set".
      const oldest = earliestExpungeModseq(selected.id);
      const floor = oldest !== null && changedSince < oldest - 1 ? 0 : changedSince;
      const vanished = expungedSince(selected.id, floor)
        .map(record => record.uid)
        .filter(uid => rangeSetContains(requestedUids, uid));
      if (vanished.length > 0) {
        this.write(`* VANISHED (EARLIER) ${formatSequenceSet(vanished)}\r\n`);
      }
    }
    const parsedCache = new Map<string, ParsedMessage>();
    const parsedOf = (row: MessageRow): ParsedMessage => {
      const cached = parsedCache.get(row.id);
      if (cached) return cached;
      const parsed = parseMessage(rawBuffer(row));
      parsedCache.set(row.id, parsed);
      return parsed;
    };

    const targets: number[] = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index] as MessageRow;
      if (!wanted.has(values[index] as number)) continue;
      // CHANGEDSINCE: only messages whose metadata changed after the given modseq.
      if (changedSince !== null && messageModseq(row.id) <= changedSince) continue;
      targets.push(index);
    }

    // Non-PEEK fetches implicitly set \Seen; do that before rendering flags and
    // bump the CONDSTORE mod-sequence exactly like a STORE would.
    if (requests.some(request => request.marksSeen)) {
      for (const index of targets) {
        const row = rows[index] as MessageRow;
        if (row.seen) continue;
        const desired = new Set(flagsOf(row, flagState).map(flag => flag.toUpperCase()));
        desired.add('\\SEEN');
        setMessageFlags(row, desired, flagState, selected.id);
      }
    }

    for (const index of targets) {
      const row = rows[index] as MessageRow;
      const items: FetchItem[] = [];
      for (const request of requests) {
        switch (request.kind) {
          case 'uid':
            items.push({name: 'UID', value: String(row.uid)});
            break;
          case 'flags':
            items.push({name: 'FLAGS', value: flagsString(row, flagState, keywords)});
            break;
          case 'size':
            items.push({name: 'RFC822.SIZE', value: String(row.size)});
            break;
          case 'internaldate':
            items.push({name: 'INTERNALDATE', value: formatInternalDate(row.received_at)});
            break;
          case 'modseq':
            items.push({name: 'MODSEQ', value: `(${messageModseq(row.id)})`});
            break;
          case 'envelope': {
            const parsed = parsedOf(row);
            items.push({name: 'ENVELOPE', value: buildEnvelope(parsed, envelopeFallback(row))});
            break;
          }
          case 'bodystructure': {
            const parsed = parsedOf(row);
            items.push({name: 'BODYSTRUCTURE', value: buildBodyStructure(parsed)});
            break;
          }
          case 'body': {
            const parsed = parsedOf(row);
            items.push({name: 'BODY', value: buildBody(parsed)});
            break;
          }
          case 'literal': {
            const parsed = parsedOf(row);
            let data: Buffer | null;
            if (!request.section) data = fullBlock(parsed.root);
            else data = sectionData(parsed, request.section);
            if (data === null) {
              items.push({name: request.responseName, value: 'NIL'});
              break;
            }
            const sliced = applyPartial(data, request.partial);
            items.push({name: request.responseName, literal: sliced});
            break;
          }
        }
      }
      this.writeFetchLine(index + 1, items);
    }
    this.write(`${tag} OK ${uidMode ? 'UID FETCH' : 'FETCH'} completed\r\n`);
  }

  private writeFetchLine(seq: number, items: FetchItem[]): void {
    const buffers: Buffer[] = [];
    let text = `* ${seq} FETCH (`;
    let separator = '';
    for (const item of items) {
      if (item.literal !== undefined) {
        text += `${separator}${item.name} {${item.literal.length}}\r\n`;
        buffers.push(Buffer.from(text, 'utf8'));
        buffers.push(item.literal);
        text = '';
        separator = ' ';
      } else {
        text += `${separator}${item.name} ${item.value ?? 'NIL'}`;
        separator = ' ';
      }
    }
    text += ')\r\n';
    buffers.push(Buffer.from(text, 'utf8'));
    this.write(Buffer.concat(buffers));
  }

  // -------------------------------------------------------------------------
  // STORE
  // -------------------------------------------------------------------------

  private handleStore(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    const setSpec = argText(args[0]);
    let index = 1;
    let unchangedSince: number | null = null;
    // STORE modifiers go between the sequence set and the item name (RFC 7162 3.1.3).
    if (args[index]?.list !== undefined) {
      const modifiers = args[index]?.list ?? [];
      let valid = modifiers.length > 0;
      for (let position = 0; position < modifiers.length; position++) {
        const name = (modifiers[position] as ImapArg).text.toUpperCase();
        if (name !== 'UNCHANGEDSINCE' || unchangedSince !== null) {
          valid = false;
          break;
        }
        const value = argText(modifiers[position + 1]).trim();
        if (!/^\d+$/.test(value)) {
          valid = false;
          break;
        }
        unchangedSince = Number(value);
        position++;
      }
      if (!valid) {
        this.write(`${tag} BAD unsupported or malformed STORE modifier\r\n`);
        return;
      }
      index++;
    }
    const operation = argText(args[index]).toUpperCase();
    // `STORE 1 +FLAGS (\Seen)` and `STORE 1 +FLAGS \Seen` are both valid.
    // System flags and keyword atoms travel in the same list; keywords are the
    // message's plus-addressing categories (`message_tags`).
    const requested = splitFlagSet(collectFlags(args[index + 1]));
    const silent = operation.endsWith('.SILENT');
    const mode = operation.replace('.SILENT', '');
    if (mode !== 'FLAGS' && mode !== '+FLAGS' && mode !== '-FLAGS') {
      this.write(`${tag} BAD unsupported STORE operation\r\n`);
      return;
    }
    // STORE (UNCHANGEDSINCE n) is a CONDSTORE enabling command.
    if (unchangedSince !== null) this.modseqEnabled = true;
    const includeModseq = unchangedSince !== null || this.modseqEnabled;

    const rows = readMessages(selected.id);
    const values = uidMode ? rows.map(row => row.uid) : rows.map((_row, position) => position + 1);
    const wanted = new Set(expandSet(setSpec, values));
    const flagState = loadFlags();
    const keywords = loadKeywords(selected.id);
    const accountId = this.accountId();
    const failed: number[] = [];
    let attempted = 0;

    for (let position = 0; position < rows.length; position++) {
      const row = rows[position] as MessageRow;
      if (!wanted.has(values[position] as number)) continue;
      attempted++;
      // Conditional STORE: do not touch a message changed after the client's modseq.
      if (unchangedSince !== null && messageModseq(row.id) > unchangedSince) {
        failed.push(values[position] as number);
        continue;
      }
      const current = new Set(flagsOf(row, flagState).map(flag => flag.toUpperCase()));
      let desired: Set<string>;
      if (mode === '+FLAGS') desired = new Set([...current, ...requested.system]);
      else if (mode === '-FLAGS') desired = new Set([...current].filter(flag => !requested.system.has(flag)));
      else desired = new Set(requested.system);
      // One STORE is one FLAGS change: bump CONDSTORE once for both halves.
      const systemChanged = setMessageFlags(row, desired, flagState, selected.id, {bump: false});
      const currentKeywords = new Set(keywords.get(row.id) ?? []);
      let desiredKeywords: Set<string>;
      if (mode === '+FLAGS') desiredKeywords = new Set([...currentKeywords, ...requested.keywords]);
      else if (mode === '-FLAGS') {
        desiredKeywords = new Set([...currentKeywords].filter(keyword => !requested.keywords.has(keyword)));
      } else desiredKeywords = new Set(requested.keywords);
      const keywordsChanged = setMessageKeywords(row, accountId, desiredKeywords, keywords);
      if (systemChanged || keywordsChanged) bumpMessageModseq(row.id, selected.id);
      // RFC 7162 3.1.3: a conditional STORE always answers with the new state,
      // even for +FLAGS.SILENT.
      if (!silent || unchangedSince !== null) {
        const parts: string[] = [];
        // After a CONDSTORE enabling command, untagged FETCH responses must
        // carry both UID and MODSEQ (RFC 7162 3.2.4).
        if (uidMode || includeModseq) parts.push(`UID ${row.uid}`);
        parts.push(`FLAGS ${flagsString(row, flagState, keywords)}`);
        if (includeModseq) parts.push(`MODSEQ (${messageModseq(row.id)})`);
        this.write(`* ${position + 1} FETCH (${parts.join(' ')})\r\n`);
      }
    }

    if (failed.length > 0) {
      // Some or all messages failed the UNCHANGEDSINCE test: OK when at least
      // one was stored, NO when none was (RFC 7162 3.1.3).
      const code = `[MODIFIED ${formatSequenceSet(failed)}]`;
      if (attempted > failed.length) this.write(`${tag} OK ${code} Conditional STORE completed\r\n`);
      else this.write(`${tag} NO ${code} Conditional STORE failed\r\n`);
      return;
    }
    const highest = highestModseq(selected.id);
    this.write(`${tag} OK [HIGHESTMODSEQ ${highest}] ${uidMode ? 'UID STORE' : 'STORE'} completed\r\n`);
  }

  // -------------------------------------------------------------------------
  // SEARCH / SORT / THREAD
  // -------------------------------------------------------------------------

  /** Runs the SEARCH criteria over the selected mailbox, in mailbox order. */
  private searchMatches(
    selected: SelectedMailbox,
    tokens: ImapArg[],
    start: number,
    uidMode: boolean,
  ): Array<{row: MessageRow; seq: number; value: number}> {
    const rows = readMessages(selected.id);
    const flagState = loadFlags();
    const keywordMap = loadKeywords(selected.id);
    const parsedCache = new Map<string, ParsedMessage>();
    const parsed = (row: MessageRow): ParsedMessage => {
      const cached = parsedCache.get(row.id);
      if (cached) return cached;
      const result = parseMessage(rawBuffer(row));
      parsedCache.set(row.id, result);
      return result;
    };

    const matches: Array<{row: MessageRow; seq: number; value: number}> = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index] as MessageRow;
      const context: SearchContext = {
        row,
        seq: index + 1,
        uid: row.uid,
        flags: new Set(flagsOf(row, flagState).map(flag => flag.toUpperCase())),
        keywords: new Set(keywordMap.get(row.id) ?? []),
        parsed,
        parsedCache,
      };
      let position = start;
      let matched = true;
      while (position < tokens.length) {
        const result = evaluateSearch(tokens, position, context);
        if (!result.match) matched = false;
        position = Math.max(result.next, position + 1);
      }
      if (matched) matches.push({row, seq: index + 1, value: uidMode ? row.uid : index + 1});
    }
    return matches;
  }

  /**
   * Projects matched rows into the SORT/THREAD message shape, reading the
   * Date/From/Subject/References headers (with the indexed DB columns as
   * fallback) and normalizing Message-IDs.
   */
  private projectMessages(matches: Array<{row: MessageRow; seq: number; value: number}>): ThreadableMessage[] {
    const parsedCache = new Map<string, ParsedMessage>();
    const parsedOf = (row: MessageRow): ParsedMessage => {
      const cached = parsedCache.get(row.id);
      if (cached) return cached;
      const result = parseMessage(rawBuffer(row));
      parsedCache.set(row.id, result);
      return result;
    };

    return matches.map(match => {
      const row = match.row;
      const root = parsedOf(row).root;
      const dateHeader = findHeader(root, 'date');
      const parsedDate = dateHeader ? Date.parse(dateHeader) : Number.NaN;
      // RFC 5256 2.2: fall back to INTERNALDATE when the sent date is missing.
      const sentDate = Number.isNaN(parsedDate) ? row.received_at : parsedDate;
      const subject = findHeader(root, 'subject') ?? row.subject ?? '';
      const fromHeader = findHeader(root, 'from') ?? '';
      const angle = /<([^>]*)>/.exec(fromHeader);
      const fromAddress = (angle?.[1] ?? fromHeader).trim();
      const fromEmail = fromAddress.includes('@') ? fromAddress : (row.from_email ?? '');
      const from = (fromEmail.split('@')[0] ?? '').trim().toLowerCase();
      const messageId =
        normalizeMessageId(findHeader(root, 'message-id') ?? row.message_id) ?? `<${row.id}@imap.localhost>`;
      const references = parseReferences(findHeader(root, 'references'));
      const inReplyTo = normalizeMessageId(findHeader(root, 'in-reply-to') ?? row.in_reply_to);

      return {
        seq: match.seq,
        value: match.value,
        arrival: row.received_at,
        sentDate,
        size: row.size,
        subject,
        from,
        messageId,
        references,
        parentId: inReplyTo,
      };
    });
  }

  private handleSearch(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    let start = 0;
    if (argIs(args[0], 'CHARSET')) start = 2;
    const matches = this.searchMatches(selected, args, start, uidMode);
    const values = matches.map(match => match.value);
    this.write(`* SEARCH${values.length > 0 ? ` ${values.join(' ')}` : ''}\r\n`);
    this.write(`${tag} OK ${uidMode ? 'UID SEARCH' : 'SEARCH'} completed\r\n`);
  }

  private handleSort(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    const criteria = parseSortCriteria(args[0]);
    if (!criteria) {
      this.write(`${tag} BAD invalid SORT criteria\r\n`);
      return;
    }
    const charset = argText(args[1]).trim().toUpperCase();
    if (!SUPPORTED_CHARSETS.has(charset)) {
      this.write(`${tag} NO [BADCHARSET (US-ASCII UTF-8)] Unsupported SORT charset\r\n`);
      return;
    }
    // RFC 5256: the charset is mandatory, the search criteria may be empty.
    const matches = this.searchMatches(selected, args, 2, uidMode);
    const sorted = sortMessages(this.projectMessages(matches), criteria);
    const values = sorted.map(message => message.value);
    this.write(`* SORT${values.length > 0 ? ` ${values.join(' ')}` : ''}\r\n`);
    this.write(`${tag} OK ${uidMode ? 'UID SORT' : 'SORT'} completed\r\n`);
  }

  private handleThread(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    const algorithm = argText(args[0]).trim().toUpperCase();
    if (algorithm !== 'ORDEREDSUBJECT' && algorithm !== 'REFERENCES') {
      this.write(`${tag} BAD unsupported THREAD algorithm\r\n`);
      return;
    }
    const charset = argText(args[1]).trim().toUpperCase();
    if (!SUPPORTED_CHARSETS.has(charset)) {
      this.write(`${tag} NO [BADCHARSET (US-ASCII UTF-8)] Unsupported THREAD charset\r\n`);
      return;
    }
    const matches = this.searchMatches(selected, args, 2, uidMode);
    const messages = this.projectMessages(matches);
    const threads = algorithm === 'ORDEREDSUBJECT' ? threadOrderedSubject(messages) : threadReferences(messages);
    this.write(`* THREAD${threads.length > 0 ? ` ${formatThreads(threads)}` : ''}\r\n`);
    this.write(`${tag} OK ${uidMode ? 'UID THREAD' : 'THREAD'} completed\r\n`);
  }

  // -------------------------------------------------------------------------
  // COPY / MOVE / EXPUNGE
  // -------------------------------------------------------------------------

  private targetMailbox(requested: string, createRoles: boolean): MailboxRow | null {
    const resolved = resolveMailbox(this.accountId(), requested);
    if (resolved) return resolved;
    if (!createRoles) return null;
    for (const [role, display] of Object.entries(ROLE_NAMES)) {
      if (display.toUpperCase() === requested.trim().toUpperCase()) {
        if (role === 'inbox') return null;
        return ensureRoleMailbox(this.accountId(), role);
      }
    }
    return null;
  }

  private copyRows(rows: MessageRow[], target: MailboxRow): {sourceUids: number[]; targetUids: number[]} {
    const flagState = loadFlags();
    const sourceUids: number[] = [];
    const targetUids: number[] = [];
    for (const row of rows) {
      const targetUid = allocateUid(target.id);
      const id = randomUUID();
      db.prepare(
        `INSERT INTO messages (
           id, account_id, mailbox_id, uid, message_id, thread_id, in_reply_to,
           from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
           received_at, seen, flagged
         )
         SELECT ?, account_id, ?, ?, message_id, thread_id, in_reply_to,
                from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
                received_at, seen, flagged
         FROM messages WHERE id = ?`,
      ).run(id, target.id, targetUid, row.id);
      const extra = flagStateOf(flagState, row.id);
      if (extra.deleted || extra.draft || extra.answered) saveFlagState(id, extra);
      // Categories are keywords (part of FLAGS): a copy carries them along.
      copyTagsForMessage(row.id, id);
      // CONDSTORE: a copied message is new mail in the destination mailbox.
      setMessageModseq(id, target.id, nextModseq(target.id));
      sourceUids.push(row.uid);
      targetUids.push(targetUid);
    }
    return {sourceUids, targetUids};
  }

  private handleCopy(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    const target = this.targetMailbox(argText(args[1]), false);
    if (!target) {
      this.write(`${tag} NO [TRYCREATE] No such destination mailbox\r\n`);
      return;
    }
    const rows = this.selectedRows(selected, argText(args[0]), uidMode);
    const {sourceUids, targetUids} = this.copyRows(rows, target);
    const code = sourceUids.length > 0 ? ` [COPYUID 1 ${sourceUids.join(',')} ${targetUids.join(',')}]` : '';
    this.write(`${tag} OK${code} ${uidMode ? 'UID COPY' : 'COPY'} completed\r\n`);
  }

  private handleMove(tag: string, args: ImapArg[], uidMode: boolean): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    if (selected.readOnly) {
      this.write(`${tag} NO [READ-ONLY] Mailbox is read-only\r\n`);
      return;
    }
    const target = this.targetMailbox(argText(args[1]), true);
    if (!target) {
      this.write(`${tag} NO [TRYCREATE] No such destination mailbox\r\n`);
      return;
    }
    const rows = this.selectedRows(selected, argText(args[0]), uidMode);
    if (rows.length === 0) {
      this.write(`${tag} OK ${uidMode ? 'UID MOVE' : 'MOVE'} completed\r\n`);
      return;
    }
    const {sourceUids, targetUids} = this.copyRows(rows, target);

    const allRows = readMessages(selected.id);
    const movedUids = new Set(rows.map(row => row.uid));
    const expungedSequences: number[] = [];
    for (let index = 0; index < allRows.length; index++) {
      const row = allRows[index] as MessageRow;
      if (movedUids.has(row.uid)) expungedSequences.push(index + 1);
    }
    for (const row of rows) {
      // MOVE is an expunge from the source mailbox: remember it for QRESYNC
      // replay and advance HIGHESTMODSEQ (RFC 7162 3.2). The source copy's
      // category rows go with it (the destination copy got its own).
      recordExpunge(selected.id, row.uid, nextModseq(selected.id));
      removeTagsForMessage(row.id);
      db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
      forgetMessage(row.id);
    }
    db.prepare(`DELETE FROM imap_message_flags WHERE message_id IN (${rows.map(() => '?').join(',') || 'NULL'})`).run(
      ...rows.map(row => row.id),
    );
    if (this.qresyncEnabled) {
      this.write(`* VANISHED ${formatSequenceSet(rows.map(row => row.uid))}\r\n`);
    } else {
      for (let i = expungedSequences.length - 1; i >= 0; i--) {
        this.write(`* ${expungedSequences[i]} EXPUNGE\r\n`);
      }
    }
    selected.snapshotUids = readMessages(selected.id).map(row => row.uid);
    this.write(`${tag} OK [COPYUID 1 ${sourceUids.join(',')} ${targetUids.join(',')}] MOVE completed\r\n`);
  }

  private selectedRows(selected: SelectedMailbox, setSpec: string, uidMode: boolean): MessageRow[] {
    const rows = readMessages(selected.id);
    const values = uidMode ? rows.map(row => row.uid) : rows.map((_row, index) => index + 1);
    const wanted = new Set(expandSet(setSpec, values));
    return rows.filter((_row, index) => wanted.has(values[index] as number));
  }

  private handleExpunge(tag: string, uidSet: ImapArg | undefined): void {
    if (!this.requireSelected(tag)) return;
    const selected = this.state.selected as SelectedMailbox;
    if (selected.readOnly) {
      this.write(`${tag} NO [READ-ONLY] Mailbox is read-only\r\n`);
      return;
    }
    const only = uidSet ? new Set(expandSet(argText(uidSet), readMessages(selected.id).map(row => row.uid))) : null;
    const expunged = this.expungeMessages(selected.id, only, true);
    selected.snapshotUids = readMessages(selected.id).map(row => row.uid);
    // RFC 7162 3.2.7/3.2.9: a QRESYNC-enabled client is told the new
    // HIGHESTMODSEQ in the tagged OK, because the expunge moved it.
    const updated = expunged.length > 0 && this.qresyncEnabled ? ` [HIGHESTMODSEQ ${highestModseq(selected.id)}]` : '';
    this.write(`${tag} OK${updated} ${uidSet ? 'UID EXPUNGE' : 'EXPUNGE'} completed\r\n`);
  }

  /**
   * Deletes the messages flagged \Deleted (optionally restricted to a UID set).
   *
   * Each destruction is recorded in the QRESYNC expunge history together with a
   * freshly reserved mod-sequence, so a client that cached an older
   * HIGHESTMODSEQ can be told about it later with `VANISHED (EARLIER)`. Returns
   * the expunged UIDs.
   */
  private expungeMessages(mailboxId: string, onlyUids: Set<number> | null, notify: boolean): number[] {
    const rows = readMessages(mailboxId);
    const flagState = loadFlags();
    const victims: Array<{seq: number; id: string; uid: number}> = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index] as MessageRow;
      if (!flagStateOf(flagState, row.id).deleted) continue;
      if (onlyUids && !onlyUids.has(row.uid)) continue;
      victims.push({seq: index + 1, id: row.id, uid: row.uid});
    }
    if (victims.length === 0) return [];
    for (const victim of victims) {
      recordExpunge(mailboxId, victim.uid, nextModseq(mailboxId));
      // Categories belong to the destroyed copy: never leave orphan tag rows.
      removeTagsForMessage(victim.id);
      db.prepare('DELETE FROM messages WHERE id = ?').run(victim.id);
      db.prepare('DELETE FROM imap_message_flags WHERE message_id = ?').run(victim.id);
      forgetMessage(victim.id);
    }
    if (notify) {
      if (this.qresyncEnabled) {
        // RFC 7162 3.2.10: VANISHED instead of EXPUNGE once QRESYNC is enabled.
        this.write(`* VANISHED ${formatSequenceSet(victims.map(victim => victim.uid))}\r\n`);
      } else {
        for (let i = victims.length - 1; i >= 0; i--) {
          this.write(`* ${(victims[i] as {seq: number}).seq} EXPUNGE\r\n`);
        }
      }
    }
    return victims.map(victim => victim.uid);
  }
}

function collectFlags(arg: ImapArg | undefined): string[] {
  const flags: string[] = [];
  if (!arg) return flags;
  const push = (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !flags.includes(trimmed)) flags.push(trimmed);
  };
  if (arg.list) for (const item of arg.list) push(item.text);
  else push(arg.text);
  return flags;
}

/**
 * Starts the IMAP listener(s).
 *
 * TLS behaviour is driven by the environment (see docs/imap.md):
 *  - no IMAP_TLS_KEY/IMAP_TLS_CERT: plain TCP only, STARTTLS is not advertised
 *  - IMAP_TLS_MODE=implicit (default with certs): TLS from the first byte (IMAPS)
 *  - IMAP_TLS_MODE=starttls: plain listener that upgrades via STARTTLS
 *  - IMAP_TLS_MODE=both: STARTTLS on IMAP_PORT plus implicit TLS on IMAP_TLS_PORT
 *  - IMAP_TLS_MODE=off: plain TCP even with certs configured
 */
export function startImapServer(port = Number(process.env.IMAP_PORT ?? 1143), host = '0.0.0.0'): Server {
  const requestedMode = requestedTlsMode();
  const tlsConfig = requestedMode === 'off' ? null : loadTlsConfig();
  const mode: ImapTlsMode = tlsConfig ? requestedMode : 'off';
  if (!tlsConfig && requestedMode !== 'off') {
    console.log('[imap] IMAP_TLS_KEY/IMAP_TLS_CERT are not configured; IMAP runs on plain TCP without STARTTLS');
  }
  if (!tlsConfig && requestedMode === 'starttls') {
    console.log('[imap] STARTTLS was requested but no certificate is configured; STARTTLS will be rejected');
  }

  const limits = loadImapLimits();
  const startTlsConfig = mode === 'starttls' || mode === 'both' ? tlsConfig : null;
  // Per-IP connection cap shared by the plain/STARTTLS and implicit-TLS
  // listeners: one source cannot occupy every slot, whichever port it uses.
  const perIpLimiter = new IpConnectionLimiter(limits.maxConnectionsPerIp);
  /** Refuses an excess connection cleanly; on implicit TLS this is already encrypted. */
  const rejectConnection = (socket: Socket, reason: string): void => {
    console.warn(`[imap] refusing ${socket.remoteAddress ?? '?'}: ${reason}`);
    try {
      socket.write('* BYE [UNAVAILABLE] Too many connections\r\n');
    } catch {
      // Peer may already be gone; closing is still the right answer.
    }
    socket.end();
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 1000);
    timer.unref?.();
  };
  const acceptConnection = (socket: Socket, connect: () => void): void => {
    // `active` is the total across both listeners (both use this limiter).
    if (perIpLimiter.active >= limits.maxConnections) {
      rejectConnection(socket, `total connection limit ${limits.maxConnections} reached`);
      return;
    }
    if (!perIpLimiter.tryAcquire(socket.remoteAddress)) {
      rejectConnection(socket, `${limits.maxConnectionsPerIp} connections per IP already open`);
      return;
    }
    const remoteIp = socket.remoteAddress;
    socket.once('close', () => perIpLimiter.release(remoteIp));
    connect();
  };
  const plainHandler = (socket: Socket) => {
    acceptConnection(socket, () => new ImapConnection(socket, startTlsConfig, limits).start());
  };
  const implicitHandler = (socket: Socket) => {
    acceptConnection(socket, () => new ImapConnection(socket, null, limits).start());
  };
  const tlsOptions: TlsOptions | null = tlsConfig
    ? {key: tlsConfig.key, cert: tlsConfig.cert, handshakeTimeout: TLS_HANDSHAKE_TIMEOUT_MS}
    : null;

  let server: Server;
  if (tlsOptions && mode === 'implicit') {
    server = createTlsServer(tlsOptions, implicitHandler) as unknown as Server;
    server.on('tlsClientError', error => {
      console.error('[imap] TLS client error', (error as NodeJS.ErrnoException).code ?? '', error.message);
    });
  } else {
    server = createServer(plainHandler);
  }
  // One slot above the documented total lets the first excess connection reach
  // the handler for a clean BYE; Node's hard cap drops anything beyond that.
  server.maxConnections = limits.maxConnections + 1;
  server.on('error', error => console.error('[imap] server error', error.message));

  if (mode === 'both') {
    const tlsPort = Number(process.env.IMAP_TLS_PORT ?? 993);
    if (tlsPort === port) {
      console.error(`[imap] IMAP_TLS_PORT equals IMAP_PORT (${port}); the implicit TLS listener is disabled`);
    } else {
      const implicitServer = createTlsServer(tlsOptions as TlsOptions, implicitHandler);
      implicitServer.maxConnections = limits.maxConnections + 1;
      implicitServer.on('error', error => console.error('[imap] implicit TLS server error', error.message));
      implicitServer.on('tlsClientError', error => {
        console.error('[imap] TLS client error', (error as NodeJS.ErrnoException).code ?? '', error.message);
      });
      implicitServer.listen(tlsPort, host, () => {
        console.log(`[imap] implicit TLS listening on ${host}:${tlsPort}`);
      });
    }
  }

  const description =
    mode === 'implicit'
      ? 'implicit TLS/IMAPS'
      : mode === 'starttls'
        ? 'plain TCP + STARTTLS'
        : mode === 'both'
          ? 'plain TCP + STARTTLS (plus implicit TLS)'
          : 'plain TCP';
  console.log(
    `[imap] limits: ${limits.maxConnections} connections total, ${limits.maxConnectionsPerIp} per IP, ` +
      `${limits.preAuthTimeoutMs}ms pre-auth timeout, line ${limits.maxLineBytes}B, literal ` +
      `${limits.maxLiteralPreAuth}B pre-auth / ${limits.maxLiteral}B authenticated`,
  );
  server.listen(port, host, () => {
    console.log(`[imap] listening on ${host}:${port} (${description})`);
  });
  return server;
}
