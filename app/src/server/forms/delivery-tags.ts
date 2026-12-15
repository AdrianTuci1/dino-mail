/**
 * Ingest-side link between a delivered message and Forms: decides whether a
 * local copy is a form notification and which categories to attach.
 *
 * Called by `mail/ingest.ts` only when the raw MIME carries the
 * `X-DinoMail-Form-Tag` header, so ordinary mail never touches the forms table.
 * The guard lives in `inbox-tag.ts` (`formTagsForDelivery`); this module only
 * looks up the facts it needs (form row by public token, recipient resolution,
 * owner account email).
 */

import {normalizeAddress} from '../mail/aliases.js';
import {resolveRecipient} from '../mail/routing.js';
import {formTagsForDelivery} from './inbox-tag.js';
import {findFormAccount, getFormRowByToken} from './store.js';

export interface DeliveredFormHeaders {
  /** `X-DinoMail-Form-Tag` header value, when present. */
  tag: string | null;
  /** `X-DinoMail-Form` header value, when present. */
  token: string | null;
}

/**
 * Categories for one delivered copy of a form notification, or `[]` when the
 * headers are missing/invalid/forged or the form's tagging is disabled.
 *
 * Guard (all must hold):
 *   1. `X-DinoMail-Form-Tag` normalises to a tag and `X-DinoMail-Form` names an
 *      existing form;
 *   2. that tag equals the form's currently configured `inbox_tag`;
 *   3. the form's recipient resolves to the account this copy is delivered to
 *      (external recipients never resolve → never tagged);
 *   4. the From address is the form owner account's email (the identity
 *      `sendMail` uses for notifications).
 *
 * When it passes, the tags are `forms` + the form's configured tag (deduped if
 * the tag is `forms`).
 */
export function resolveFormDeliveryTags(
  headers: DeliveredFormHeaders,
  delivery: {accountId: string; fromAddress: string | null | undefined},
): string[] {
  if (headers.tag === null || headers.tag.trim().length === 0) return [];
  const token = (headers.token ?? '').trim();
  if (token.length === 0 || token.length > 128) return [];
  const form = getFormRowByToken(token);
  if (!form) return [];
  const recipient = resolveRecipient(form.recipient_address);
  const owner = findFormAccount(form.account_id);
  return formTagsForDelivery({
    headerTag: headers.tag,
    headerToken: token,
    form,
    deliveredAccountId: delivery.accountId,
    resolvedAccountId: recipient?.accountId ?? null,
    ownerAddress: owner?.email ?? null,
    fromAddress: delivery.fromAddress ? normalizeAddress(delivery.fromAddress) : null,
  });
}
