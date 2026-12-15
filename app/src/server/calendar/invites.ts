/**
 * iTIP invitation mail: REQUEST on create/update, CANCEL on delete and for
 * attendees dropped by an edit, delivered through the existing sendMail
 * pipeline (so it uses the operator's provider — Resend in production, local
 * Sent copy in dev — and inherits the Sent-copy + attachment handling).
 *
 * Everything here is **best-effort**: the calendar write has already happened
 * before a send is attempted, each message is wrapped in its own try/catch, and
 * the caller gets `{sent, failed}` email counts to show in the UI. A provider
 * outage therefore never turns a successful event write into an error.
 *
 * One email goes to all recipients of a delivery (To list), with the acting
 * account as sender/ORGANIZER (`{accountId, fromAddress: account.email}`), an
 * `.ics` attachment (`text/calendar`) and a short text body with date, time and
 * timezone. Create/update REQUEST mail uses `invite.ics`; CANCEL mail uses
 * `cancel.ics`.
 *
 * `events.email_note` (the organizer's optional "Invitation note") is appended
 * to the plain-text body only — after the description on an invitation, and
 * before the attachment hint on a cancellation — so it reaches invitees in both
 * directions without changing the iCalendar `DESCRIPTION` (which stays the event
 * description) or the iTIP semantics.
 */

import {findAccountById} from '../auth/accounts.js';
import {defaultAccount} from '../mail/db.js';
import {sendMail} from '../mail/send/index.js';
import {buildInviteIcs, type InviteOrganizer} from './ics.js';
import type {EventRow} from './schema.js';
import {readAttendees} from './store.js';
import {APP_TIMEZONE, dateKey, formatTime, parseDateKey} from './time.js';

export type {InviteOrganizer} from './ics.js';

type InviteMethod = 'REQUEST' | 'CANCEL';

/** Result counts added to the calendar write response as `invites`. */
export interface InviteSummary {
  /** Invitation/cancellation emails accepted by the send pipeline. */
  sent: number;
  /** Emails that failed to send; the event write itself still succeeded. */
  failed: number;
}

/** Attachment filename per method; both are `text/calendar`. */
const ATTACHMENT_FILENAME: Record<InviteMethod, string> = {
  REQUEST: 'invite.ics',
  CANCEL: 'cancel.ics',
};

/** Lower-case, trimmed, deduped email list (stored attendees are already clean). */
function normalizeEmails(emails: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const entry of emails) {
    const email = entry.trim().toLowerCase();
    if (email.length > 0) seen.add(email);
  }
  return [...seen];
}

/** The acting account as ORGANIZER and From. */
function organizerFor(accountId: string): InviteOrganizer {
  const account = findAccountById(accountId) ?? defaultAccount;
  return {email: account.email, name: account.name ?? null};
}

/** A title can reach the Subject header; flatten newlines like the MIME builder does. */
function cleanTitle(title: string): string {
  return title.replace(/[\r\n]+/g, ' ').trim();
}

/** `Thursday, 17 December 2026` for a `YYYY-MM-DD` key (zone-independent). */
function formatDayKey(key: string): string {
  const parts = parseDateKey(key);
  if (!parts) return key;
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
}

/** Human "when" line: date/time/timezone, or a date range for all-day events. */
function formatWhen(row: EventRow): string {
  const timeZone = row.timezone || APP_TIMEZONE;
  if (row.all_day === 1) {
    const startKey = dateKey(row.starts_at, timeZone);
    // `ends_at` is exclusive midnight; -1ms lands on the last covered day.
    const lastKey = dateKey(Math.max(row.starts_at, row.ends_at - 1), timeZone);
    const label =
      startKey === lastKey
        ? formatDayKey(startKey)
        : `${formatDayKey(startKey)} – ${formatDayKey(lastKey)}`;
    return `${label} (all day, ${timeZone})`;
  }
  const day = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  }).format(row.starts_at);
  return `${day}, ${formatTime(row.starts_at, timeZone)}–${formatTime(row.ends_at, timeZone)} (${timeZone})`;
}

/** Short plain-text body: date/time/timezone, organizer and (for requests) details. */
function textBody(row: EventRow, organizer: InviteOrganizer, method: InviteMethod): string {
  const title = cleanTitle(row.title);
  const organizerLabel = organizer.name
    ? `${organizer.name} <${organizer.email}>`
    : organizer.email;
  const when = formatWhen(row);

  if (method === 'CANCEL') {
    const lines = [
      `This event has been cancelled: ${title}`,
      '',
      `When: ${when}`,
      `Organizer: ${organizerLabel}`,
    ];
    const note = row.email_note?.trim();
    if (note) lines.push('', `Note: ${note}`);
    lines.push(
      '',
      'The cancellation is attached as an iCalendar file (METHOD:CANCEL). Open it to remove the event from your calendar.',
    );
    return lines.join('\n');
  }

  const lines = [`You're invited: ${title}`, '', `When: ${when}`];
  if (row.location && row.location.trim().length > 0) {
    lines.push(`Where: ${row.location.trim()}`);
  }
  if (row.rrule && row.rrule.trim().length > 0) {
    lines.push(`Repeats: ${row.rrule.trim()}`);
  }
  lines.push(`Organizer: ${organizerLabel}`);
  if (row.description && row.description.trim().length > 0) {
    lines.push('', row.description.trim());
  }
  const note = row.email_note?.trim();
  if (note) {
    lines.push('', `Note: ${note}`);
  }
  lines.push(
    '',
    'The invitation is attached as an iCalendar file (METHOD:REQUEST). Open it to add the event to your calendar.',
  );
  return lines.join('\n');
}

interface Delivery {
  method: InviteMethod;
  /** Event fields as they should appear in the ICS (before/after an edit). */
  row: EventRow;
  /** iTIP SEQUENCE to publish. */
  sequence: number;
  /** Recipients listed in To and as ATTENDEE lines. */
  recipients: readonly string[];
}

/**
 * Sends each delivery as one email and counts successes/failures. Never throws:
 * a failed delivery is logged and reported in the summary so the already-written
 * event stays the source of truth.
 */
async function deliver(accountId: string, deliveries: readonly Delivery[]): Promise<InviteSummary> {
  let sent = 0;
  let failed = 0;
  if (deliveries.length === 0) return {sent, failed};

  let organizer: InviteOrganizer;
  try {
    organizer = organizerFor(accountId);
  } catch (error) {
    console.error('[calendar] could not resolve the organizing account for invitations:', error);
    return {sent: 0, failed: deliveries.length};
  }

  for (const delivery of deliveries) {
    const recipients = normalizeEmails(delivery.recipients);
    if (recipients.length === 0) continue;
    try {
      const ics = buildInviteIcs({
        row: delivery.row,
        organizer,
        attendees: recipients,
        method: delivery.method,
        sequence: delivery.sequence,
      });
      const subjectPrefix = delivery.method === 'CANCEL' ? 'Cancelled' : 'Invitation';
      await sendMail(
        {
          to: recipients.join(', '),
          subject: `${subjectPrefix}: ${cleanTitle(delivery.row.title)}`,
          text: textBody(delivery.row, organizer, delivery.method),
          attachments: [
            {
              filename: ATTACHMENT_FILENAME[delivery.method],
              mimeType: 'text/calendar',
              contentBase64: Buffer.from(ics, 'utf8').toString('base64'),
            },
          ],
        },
        {accountId, fromAddress: organizer.email},
      );
      sent += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[calendar] ${delivery.method} email to ${recipients.join(', ')} failed: ${message}`,
      );
    }
  }
  return {sent, failed};
}

/**
 * Last-resort wrapper: even an unexpected error while building the messages (or
 * counting recipients) must never reject into the route, because the event
 * write that triggered it has already succeeded.
 */
async function safeDeliver(
  accountId: string,
  deliveries: readonly Delivery[],
): Promise<InviteSummary> {
  try {
    return await deliver(accountId, deliveries);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = Math.max(1, deliveries.length);
    console.error(`[calendar] invitation delivery aborted (${failed} email(s)): ${message}`);
    return {sent: 0, failed};
  }
}

/**
 * New event with attendees: one REQUEST (SEQUENCE 0) to every invitee. Returns
 * `{sent: 0, failed: 0}` when the event has no attendees (no email is sent).
 */
export async function sendCreateInvites(accountId: string, row: EventRow): Promise<InviteSummary> {
  const attendees = normalizeEmails(readAttendees(row.attendees));
  if (attendees.length === 0) return {sent: 0, failed: 0};
  return safeDeliver(accountId, [
    {method: 'REQUEST', row, sequence: row.sequence ?? 0, recipients: attendees},
  ]);
}

/**
 * Edited event: a REQUEST carrying the new SEQUENCE goes to the current
 * attendees (old invitees that remain + newly added ones); attendees dropped by
 * the edit get a CANCEL with the same new SEQUENCE so their calendar removes
 * the event. `row` is the post-edit state and already carries the bumped
 * sequence; `previousAttendees` is the list before the edit.
 */
export async function sendUpdateInvites(
  accountId: string,
  row: EventRow,
  previousAttendees: readonly string[],
): Promise<InviteSummary> {
  const previous = normalizeEmails(previousAttendees);
  const current = normalizeEmails(readAttendees(row.attendees));
  const removed = previous.filter(email => !current.includes(email));
  const sequence = row.sequence ?? 0;
  const deliveries: Delivery[] = [];
  if (current.length > 0) {
    deliveries.push({method: 'REQUEST', row, sequence, recipients: current});
  }
  if (removed.length > 0) {
    deliveries.push({method: 'CANCEL', row, sequence, recipients: removed});
  }
  return safeDeliver(accountId, deliveries);
}

/**
 * Deleted event (or whole series): one CANCEL to every attendee. The event row
 * is already gone, so the SEQUENCE published is the last stored one + 1 —
 * otherwise a client that saw the final REQUEST could reject the cancellation
 * as stale.
 */
export async function sendDeleteInvites(accountId: string, row: EventRow): Promise<InviteSummary> {
  const attendees = normalizeEmails(readAttendees(row.attendees));
  if (attendees.length === 0) return {sent: 0, failed: 0};
  return safeDeliver(accountId, [
    {method: 'CANCEL', row, sequence: (row.sequence ?? 0) + 1, recipients: attendees},
  ]);
}
