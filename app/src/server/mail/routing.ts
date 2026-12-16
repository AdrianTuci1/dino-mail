/**
 * Inbound recipient resolution: which account + mailbox a message belongs to.
 *
 * Order (first match wins):
 *   1. an exact alias row (`support@example.com`),
 *   2. an exact account address (an account of this installation),
 *   3. the same two lookups for the *base* of a plus address
 *      (`you+news@example.com` -> `you@example.com`); the requested tag rides
 *      along on the resolved copy (`tag: 'news'`). Tags reserved for form
 *      notifications (`forms`, `form-*`) are ignored here: external mail must
 *      not be able to create the Forms categories through a plus address,
 *   4. the catch-all row (`*@example.com`), but only for a receiving domain
 *      (see isReceivingDomain in aliases.ts),
 *   5. nothing: the caller rejects the recipient (SMTP 550).
 *
 * A full-address alias/account always wins over the stripped base, so an admin
 * can route `you+news@` somewhere else on purpose, and a literal `+` in a local
 * part keeps working. The tag is a *category*, never a routing key: it is
 * attached to the copy the address resolved to.
 *
 * Aliases come before account addresses on purpose: an admin can point an
 * address that happens to be an account at a different folder/account without
 * rewriting the account row. Disabled accounts never resolve — the soft delete
 * in Admin makes an address stop receiving mail.
 *
 * Node-only (node:sqlite), like the rest of the local store.
 */

import {db, inboxMailboxId} from './db.js';
import {
  findAliasByAddress,
  findCatchAllForDomain,
  isReceivingDomain,
  normalizeAddress,
  splitAddress,
  type AliasRow,
} from './aliases.js';

/** How a recipient matched; logged by SMTP and useful in transcripts. */
export type ResolutionVia = 'alias' | 'account' | 'catch-all';

export interface ResolvedRecipient {
  accountId: string;
  mailboxId: string;
  via: ResolutionVia;
  /** The normalised address that was asked for. */
  address: string;
  /** The alias row address (`*@domain` for a catch-all), when one matched. */
  aliasAddress?: string;
  /**
   * Plus-addressing category of the address (`you+news@host` -> `news`), when the
   * local part carried a usable one. Stored in `message_tags` for this copy.
   */
  tag?: string;
}

/**
 * One delivery target after de-duplication, carrying the union of the tags that
 * its recipients asked for (several RCPTs can resolve to the same copy).
 */
export interface ResolvedTarget extends Omit<ResolvedRecipient, 'tag'> {
  /** Union of the recipients' tags, in recipient order, de-duplicated. */
  tags: string[];
}

/** Longest tag we store; longer tags are truncated so the category list stays sane. */
export const MAX_TAG_LENGTH = 32;

/** Anything outside this alphabet is dropped from a tag (so `News!` -> `news`). */
const INVALID_TAG_CHARS = /[^a-z0-9._-]/g;

/** Aggregate category owned by form notifications (`forms/inbox-tag.ts`). */
export const RESERVED_FORM_TAG = 'forms';
/** Prefix of per-form categories (default `form-<public_token>`). */
export const RESERVED_FORM_TAG_PREFIX = 'form-';

/**
 * True for the categories the Forms module owns: the aggregate `forms` tag and
 * every `form-*` per-form tag. Those categories identify form notifications in
 * Mail → Categories, so plus-addressing must not assign them from external
 * mail (`you+forms@host`, `you+form-contact@host`). Trusted form-notification
 * tagging happens in `forms/delivery-tags.ts` and never goes through
 * plus-address parsing, so real form mail keeps its categories.
 */
export function isReservedFormTag(tag: string | null | undefined): boolean {
  if (typeof tag !== 'string' || tag.length === 0) return false;
  return tag === RESERVED_FORM_TAG || tag.startsWith(RESERVED_FORM_TAG_PREFIX);
}

/**
 * Normalises the category part of a plus address.
 *
 * Lowercased, trimmed, reduced to `[a-z0-9._-]` (other characters are dropped)
 * and capped at 32 characters. Returns null when nothing usable remains, which
 * every caller treats as "no tag" — so `you+@host` behaves exactly like
 * `you@host`, and `you+News@host` is the same category as `you+news@host`.
 */
export function normalizeTag(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const tag = input
    .trim()
    .toLowerCase()
    .replace(INVALID_TAG_CHARS, '')
    .slice(0, MAX_TAG_LENGTH);
  return tag.length > 0 ? tag : null;
}

/** A parsed plus address: the normalised form, its base, and its tag. */
export interface ParsedPlusAddress {
  /** Full normalised address (`you+news@host`). */
  address: string;
  /**
   * Same address with everything from the first `+` on removed, or null when the
   * local part starts with `+` (there is no usable base to fall back to).
   */
  base: string | null;
  /** Normalised tag, or null when there is no tag / no usable base / wildcard. */
  tag: string | null;
}

/**
 * Splits a plus address at the FIRST `+` of the local part and normalises the
 * tag. The full address is still returned: resolution tries it as an exact
 * alias/account before falling back to `base` (exact-match-first).
 *
 * Examples (domain `host`): `you+news@host` -> base `you@host`, tag `news`;
 * `you+@host` -> base `you@host`, no tag; `you@host` -> no base, no tag;
 * `*@host` -> no base, no tag; `you+forms@host` -> base `you@host`, no tag
 * (reserved form category ignored).
 */
export function parsePlusAddress(address: unknown): ParsedPlusAddress | null {
  const normalized = normalizeAddress(address);
  if (!normalized) return null;
  const parts = splitAddress(normalized);
  if (!parts || parts.localPart === '*') {
    return {address: normalized, base: null, tag: null};
  }
  const plus = parts.localPart.indexOf('+');
  if (plus === -1) return {address: normalized, base: null, tag: null};

  const baseLocal = parts.localPart.slice(0, plus);
  const normalizedTag = normalizeTag(parts.localPart.slice(plus + 1));
  // `forms` / `form-*` are reserved for form notifications. Ignore the tag
  // (the base address still resolves normally) so external plus-addressed mail
  // cannot file itself under the Forms categories.
  const tag = isReservedFormTag(normalizedTag) ? null : normalizedTag;
  // `+news@host` has no usable base: keep it a plain (exact-match) address, not a
  // plus address, so no tag leaks onto a literal `+news@` alias/account.
  if (baseLocal.length === 0) return {address: normalized, base: null, tag: null};
  return {address: normalized, base: `${baseLocal}@${parts.domain}`, tag};
}

interface ActiveAccount {
  id: string;
  email: string;
}

function activeAccountById(id: string): ActiveAccount | null {
  const row = db
    .prepare('SELECT id, email FROM accounts WHERE id = ? AND COALESCE(disabled, 0) = 0 LIMIT 1')
    .get(id) as unknown as ActiveAccount | undefined;
  return row ?? null;
}

function activeAccountByAddress(address: string): ActiveAccount | null {
  const row = db
    .prepare(
      `SELECT id, email FROM accounts
        WHERE lower(email) = lower(?) AND COALESCE(disabled, 0) = 0
        LIMIT 1`,
    )
    .get(address) as unknown as ActiveAccount | undefined;
  return row ?? null;
}

/** The account's Inbox id, or null when the account vanished/disabled. */
/**
 * Turns an alias row into a target. A pinned mailbox must still belong to the
 * account; when it does not (stale row, deleted folder) delivery falls back to
 * the account's Inbox instead of bouncing a message we could deliver.
 */
function targetForAlias(row: AliasRow, via: ResolutionVia): ResolvedRecipient | null {
  const account = activeAccountById(row.account_id);
  if (!account) return null;

  let mailboxId = row.mailbox_id;
  if (mailboxId) {
    const mailbox = db
      .prepare('SELECT id FROM mailboxes WHERE id = ? AND account_id = ?')
      .get(mailboxId, account.id) as unknown as {id: string} | undefined;
    if (!mailbox) mailboxId = null;
  }
  return {
    accountId: account.id,
    mailboxId: mailboxId ?? inboxMailboxId(account.id),
    via,
    address: row.address,
    aliasAddress: row.address,
  };
}

/**
 * Exact alias, then exact account address, for one already-normalised address.
 * This is the per-address half of the resolution order; callers try the full
 * address first and the plus-stripped base second.
 */
function exactRecipient(normalized: string): ResolvedRecipient | null {
  const exact = findAliasByAddress(normalized);
  if (exact) {
    const target = targetForAlias(exact, 'alias');
    if (target) return target;
  }

  const account = activeAccountByAddress(normalized);
  if (account) {
    return {
      accountId: account.id,
      mailboxId: inboxMailboxId(account.id),
      via: 'account',
      address: normalized,
    };
  }
  return null;
}

/** Attaches the requested plus tag to a resolved copy. */
function withTag(target: ResolvedRecipient, tag: string | null): ResolvedRecipient {
  return tag ? {...target, tag} : target;
}

/**
 * Resolves one SMTP/API recipient to the account and mailbox that should store
 * it. Returns null when the address does not belong here (the SMTP listener
 * answers 550 for that; the aliases API never returns null, it validates).
 */
export function resolveRecipient(address: unknown): ResolvedRecipient | null {
  const parsed = parsePlusAddress(address);
  if (!parsed) return null;

  // 1. Exact-match-first: the full address may itself be an alias/account, and
  //    that always beats stripping the tag (`you+news@` can be routed on purpose).
  const exact = exactRecipient(parsed.address);
  if (exact) return withTag(exact, parsed.tag);

  // 2. Then the plus-stripped base (`you+news@` -> `you@`), alias before account.
  if (parsed.base) {
    const base = exactRecipient(parsed.base);
    if (base) return withTag(base, parsed.tag);
  }

  // 3. Catch-all for the domain, still remembering the tag (catch-all mail keeps
  //    its category: `anything+news@domain` -> tag `news`).
  const parts = splitAddress(parsed.address);
  if (parts && isReceivingDomain(parts.domain)) {
    const catchAll = findCatchAllForDomain(parts.domain);
    if (catchAll) {
      const target = targetForAlias(catchAll, 'catch-all');
      if (target) return withTag(target, parsed.tag);
    }
  }

  return null;
}

/**
 * Resolves a list of recipients, dropping ones without a route and de-duplicating
 * copies that land in the same mailbox (one copy per mailbox, like a real MTA).
 * When several recipients share one copy, the copy carries the union of their
 * plus tags (`you+a@` + `you@b@` -> one message tagged `a` and `b`).
 */
export function resolveRecipients(addresses: readonly string[]): ResolvedTarget[] {
  const byCopy = new Map<string, ResolvedTarget>();
  for (const address of addresses) {
    const target = resolveRecipient(address);
    if (!target) continue;
    const {tag, ...copy} = target;
    const key = `${copy.accountId}\u0000${copy.mailboxId}`;
    const existing = byCopy.get(key);
    if (existing) {
      if (tag && !existing.tags.includes(tag)) existing.tags.push(tag);
      continue;
    }
    byCopy.set(key, {...copy, tags: tag ? [tag] : []});
  }
  return [...byCopy.values()];
}
