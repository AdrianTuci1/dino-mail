/**
 * Per-form inbox category (`inbox_tag`): the tag notification emails are filed
 * under in Mail → Categories, so one form's mail can be read separately from
 * everything else in the Inbox.
 *
 * A form has one editable category, defaulting to `form-<public_token>`
 * (normalised with `normalizeTag`, e.g. `contact` → `form-contact`). Every
 * notification is tagged with that category **and** the aggregate `forms`
 * category, so the sidebar shows both "all form mail" and one entry per form.
 *
 * Notification emails carry three custom headers (see public-routes.ts):
 *
 *   X-DinoMail-Form-Tag:   <inbox_tag>      (only when tagging is enabled)
 *   X-DinoMail-Form:       <public_token>   (guard: which form sent this)
 *   X-DinoMail-Form-Group: forms            (aggregate category, informational)
 *
 * Ingest (`mail/ingest.ts` → `resolveFormDeliveryTags`) trusts those headers
 * only when the token names an existing form whose recipient resolves to the
 * delivered account, the From address is that form owner's account address, and
 * the header tag equals the form's currently configured tag. The tags applied
 * always come from the form configuration — the header is a trigger, not an
 * arbitrary tag injector. Spoofing is still possible for a sender who can forge
 * both the From header and the X-DinoMail-* headers (our inbound SMTP does not
 * verify SPF/DKIM); see docs/forms.md "Separate inbox / categories".
 *
 * Kept free of route/store imports so schema.ts, validation and ingest can all
 * use it without cycles.
 */

import {MAX_TAG_LENGTH, normalizeTag} from '../mail/routing.js';

/** Aggregate category carrying every form notification of an account. */
export const FORM_GROUP_TAG = 'forms';

/** Same cap as every other category (`normalizeTag`); longer input is rejected. */
export const MAX_INBOX_TAG_LENGTH = MAX_TAG_LENGTH;

export const FORM_TAG_HEADER = 'X-DinoMail-Form-Tag';
export const FORM_TOKEN_HEADER = 'X-DinoMail-Form';
export const FORM_GROUP_HEADER = 'X-DinoMail-Form-Group';

/** The subset of a form row the tag helpers need. */
export interface InboxTagSource {
  public_token: string;
  /** NULL = legacy row (derive default); '' = tagging explicitly disabled. */
  inbox_tag?: string | null;
}

/**
 * Default category of a form: `form-<public_token>` normalised like any other
 * tag (`form-` + a 32-char random token is truncated to 32 chars). Always
 * non-empty: `form-` is valid tag material on its own.
 */
export function defaultInboxTag(publicToken: string): string {
  return normalizeTag(`form-${publicToken}`) ?? 'form';
}

/**
 * Category notifications of this form are tagged with, or null when tagging is
 * disabled. A NULL column (row predating the migration) falls back to the
 * derived default so the live `contact` form is tagged even before the
 * backfill runs.
 */
export function effectiveInboxTag(form: InboxTagSource): string | null {
  if (form.inbox_tag === null || form.inbox_tag === undefined) {
    return defaultInboxTag(form.public_token);
  }
  return normalizeTag(form.inbox_tag);
}

/**
 * Custom headers for a form notification. `X-DinoMail-Form-Tag` is omitted when
 * tagging is disabled; the token + group headers stay so ingest can still
 * recognise the message (and the group is always `forms`).
 */
export function notificationFormHeaders(form: InboxTagSource): Record<string, string> {
  const headers: Record<string, string> = {};
  const tag = effectiveInboxTag(form);
  if (tag !== null) headers[FORM_TAG_HEADER] = tag;
  headers[FORM_TOKEN_HEADER] = form.public_token;
  headers[FORM_GROUP_HEADER] = FORM_GROUP_TAG;
  return headers;
}

/**
 * Tags to attach to one delivered notification copy, or `[]` when the headers
 * do not pass the guard. Pure decision given the form row and delivery facts;
 * the DB lookup lives in `delivery-tags.ts`.
 */
export function formTagsForDelivery(input: {
  headerTag: string | null;
  headerToken: string | null;
  form: (InboxTagSource & {account_id: string}) | null;
  /** Account the copy is being delivered to. */
  deliveredAccountId: string;
  /** Account the form's recipient resolves to (the delivered account), or null. */
  resolvedAccountId: string | null;
  /** Account that owns the form (its address is the notification From). */
  ownerAddress: string | null;
  /** From address of the delivered message. */
  fromAddress: string | null;
}): string[] {
  const {form} = input;
  if (form === null) return [];
  const headerTag = normalizeTag(input.headerTag ?? '');
  if (headerTag === null) return [];
  if ((input.headerToken ?? '').trim().length === 0) return [];
  const configured = effectiveInboxTag(form);
  // The header must echo the form's current category: a tampered/forged tag is
  // ignored, and the applied tags always come from the form configuration.
  if (configured === null || headerTag !== configured) return [];
  // The notification must belong to the account it is delivered to: the form's
  // recipient resolves to that account (external recipients never resolve, so
  // they are never tagged).
  if (input.resolvedAccountId === null || input.resolvedAccountId !== input.deliveredAccountId) return [];
  // ...and it must come from the form owner's account (the identity sendMail
  // uses for notifications). A different From is not a form notification.
  const ownerEmail = normalizeAddressForCompare(input.ownerAddress);
  const fromEmail = normalizeAddressForCompare(input.fromAddress);
  if (ownerEmail === null || fromEmail === null || ownerEmail !== fromEmail) return [];
  return configured === FORM_GROUP_TAG ? [FORM_GROUP_TAG] : [FORM_GROUP_TAG, configured];
}

function normalizeAddressForCompare(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed.includes('@') || /\s/.test(trimmed)) return null;
  return trimmed;
}
