import PostalMime from 'postal-mime';
import {randomUUID} from 'node:crypto';
import {authDisabled} from '../auth/session.js';
import {db, defaultAccount, inboxMailboxId, nextUid} from './db.js';
import {normalizeTag} from './routing.js';
import {normalizeHtml} from './html.js';
import {
  MAX_ATTACHMENTS,
  attachmentPartsFromMime,
  persistAttachmentParts,
} from './attachments.js';

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ');
}

function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** Where one stored copy of a message goes. */
export interface IngestTarget {
  accountId: string;
  mailboxId: string;
  /**
   * Plus-addressing tags for this copy. `resolveRecipients()` already unions the
   * tags of every recipient that resolved here; ingest normalises them again and
   * stores one `message_tags` row per tag.
   */
  tags?: readonly string[];
}

/** Normalised, de-duplicated tags of one stored copy; invalid/empty ones dropped. */
function normalizedTags(tags: readonly string[] | undefined): string[] {
  if (!tags || tags.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of tags) {
    const tag = normalizeTag(raw);
    if (tag !== null) unique.add(tag);
  }
  return [...unique];
}

/** Writes the `message_tags` rows of one stored copy (idempotent per message+tag). */
function storeTags(messageId: string, accountId: string, tags: readonly string[]): void {
  if (tags.length === 0) return;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO message_tags (message_id, tag, account_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  const now = Date.now();
  for (const tag of tags) insert.run(messageId, tag, accountId, now);
}

/** Accepts a single envelope recipient or a list, for the old call sites. */
function recipientList(envelopeTo?: string | readonly string[]): string[] {
  if (typeof envelopeTo === 'string') return envelopeTo.length > 0 ? [envelopeTo] : [];
  if (Array.isArray(envelopeTo)) return envelopeTo.filter(item => item.length > 0);
  return [];
}

/**
 * The pre-routing behaviour: with AUTH_DISABLED=1 (dev only) a message without a
 * resolved recipient is filed into the default account's Inbox. Without that
 * flag there is nowhere safe to put it, so the caller must supply a target.
 */
function legacyTarget(envelopeTo: readonly string[]): IngestTarget {
  if (authDisabled(undefined)) {
    return {accountId: defaultAccount.id, mailboxId: inboxMailboxId(defaultAccount.id)};
  }
  const to = envelopeTo.length > 0 ? envelopeTo.join(', ') : '(no envelope recipient)';
  throw new Error(`no inbound route for ${to}`);
}

/**
 * Parses one raw MIME message and files one copy in the resolved account and
 * mailbox. Callers resolve the recipient first with `resolveRecipient()`; a
 * message delivered to several distinct mailboxes is ingested once per target.
 *
 * `env` is the request environment on Workers (so the attachment store can see
 * bindings such as the R2 bucket); on Node it is undefined and `process.env` is
 * read instead. Attachment storage happens after the message row is committed
 * and is best-effort: a broken backend never loses the message.
 */
export async function ingestRaw(
  raw: Buffer,
  envelopeTo?: string | readonly string[],
  target?: IngestTarget,
  env?: unknown,
): Promise<string> {
  const envelope = recipientList(envelopeTo);
  const route = target ?? legacyTarget(envelope);

  const parser = new PostalMime({attachmentEncoding: 'arraybuffer'});
  const email = await parser.parse(raw);

  const uid = nextUid(route.mailboxId);
  const id = randomUUID();

  const from = email.from ?? {address: '', name: ''};
  const text = (email.text ?? stripHtml(email.html ?? '')).trim();
  const html = normalizeHtml(email.html);
  const messageId = email.messageId ?? `<${id}@localhost>`;
  // postal-mime 4.x exposes References/In-Reply-To as raw header strings, not
  // arrays: pull the Message-IDs out so thread_id matches the root's own id and
  // the conversation groups (see IMAP draftMetadata, which does the same).
  const references = (email.references ?? '').match(/<[^>]+>/g) ?? [];
  const threadId = references.at(-1) ?? messageId;

  const recipients = (email.to ?? []).map(item => item.address).filter(Boolean);
  if (recipients.length === 0) recipients.push(...envelope);

  db.prepare(
    `INSERT INTO messages (
       id, account_id, mailbox_id, uid, message_id, thread_id, in_reply_to,
       from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
       received_at, seen, flagged
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
  ).run(
    ...([
      id,
      route.accountId,
      route.mailboxId,
      uid,
      messageId,
      threadId,
      String(email.inReplyTo ?? ''),
      String(from.name ?? ''),
      String(from.address ?? ''),
      JSON.stringify(recipients),
      String(email.subject ?? '(no subject)'),
      previewOf(text),
      String(text),
      html,
      raw.toString('utf8'),
      raw.length,
      Date.now(),
    ] satisfies Array<string | number>),
  );

  storeTags(id, route.accountId, normalizedTags(route.tags));

  // Content-addressed attachment store: decode each part once and link it to
  // this stored copy. `persistAttachmentParts` swallows per-part failures, and
  // this extra guard covers a parser that produces unexpected part shapes: the
  // message (and its canonical raw MIME) is already stored either way.
  try {
    const parts = attachmentPartsFromMime(email.attachments, MAX_ATTACHMENTS);
    if (parts.length > 0) await persistAttachmentParts(id, route.accountId, parts, env);
  } catch (error) {
    console.error(`[mail] attachment extraction failed for ${id}; message kept as raw MIME`, error);
  }

  return id;
}

/** Files one message copy for every resolved target (same raw bytes). */
export async function ingestForTargets(
  raw: Buffer,
  envelopeTo: readonly string[],
  targets: readonly IngestTarget[],
  env?: unknown,
): Promise<string[]> {
  if (targets.length === 0) return [await ingestRaw(raw, envelopeTo, undefined, env)];
  return Promise.all(
    targets.map(target =>
      ingestRaw(
        raw,
        envelopeTo,
        {
          accountId: target.accountId,
          mailboxId: target.mailboxId,
          ...(target.tags && target.tags.length > 0 ? {tags: target.tags} : {}),
        },
        env,
      ),
    ),
  );
}
