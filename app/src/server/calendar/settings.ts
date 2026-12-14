/**
 * Per-account calendar settings: the public booking timezone and slug.
 *
 * One row per account in `calendar_settings` (see schema.ts), created lazily on
 * first read with the install defaults (`APP_TIMEZONE` for the grid, the
 * `BOOKING_SLUG` env var or `adrian` for the page). The owner changes them from
 * `/calendar` (`GET`/`PATCH /api/calendar/settings`); the public booking routes
 * read the owning account's row when a link does not pin `?tz=`/`?slug=`.
 *
 * The row is the source of truth once written, so an install can move its
 * booking page to another IANA zone without editing env vars or redeploying.
 * Node-only (node:sqlite), like the rest of the calendar store.
 */

import {db} from '../mail/db.js';
import './schema.js';
import {APP_TIMEZONE, isValidTimeZone} from './time.js';

/** Default public booking slug when neither the row nor the env sets one. */
export const DEFAULT_BOOKING_SLUG = 'adrian';
const MAX_SLUG = 64;

/** `booking_slug` shape: lower-case letters/digits, single interior hyphens. */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export interface CalendarSettings {
  accountId: string;
  /** IANA zone the public booking grid and created booking events use. */
  bookingTimezone: string;
  /** URL slug of the public booking page/API. */
  bookingSlug: string;
  /** Last write, UTC epoch milliseconds. */
  updatedAt: number;
}

/** Raw row shape of the `calendar_settings` table. */
interface SettingsRow {
  account_id: string;
  booking_timezone: string;
  booking_slug: string;
  updated_at: number;
}

/** `BOOKING_SLUG` (trimmed, non-empty), else the built-in default. Node-only. */
export function envBookingSlug(): string {
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.BOOKING_SLUG?.trim();
  return value && value.length > 0 ? value : DEFAULT_BOOKING_SLUG;
}

/** True when `slug` is acceptable for the public booking path. */
export function isValidBookingSlug(slug: string): boolean {
  return slug.length <= MAX_SLUG && SLUG_PATTERN.test(slug);
}

function toSettings(row: SettingsRow): CalendarSettings {
  return {
    accountId: row.account_id,
    bookingTimezone: row.booking_timezone,
    bookingSlug: row.booking_slug,
    updatedAt: row.updated_at,
  };
}

function readRow(accountId: string): SettingsRow | undefined {
  return db
    .prepare(
      'SELECT account_id, booking_timezone, booking_slug, updated_at FROM calendar_settings WHERE account_id = ?',
    )
    .get(accountId) as unknown as SettingsRow | undefined;
}

/**
 * The account's settings, creating the row with install defaults on first use.
 * A row written by an older build (blank/invalid values) is repaired in place so
 * a bad value can never take the public booking routes down.
 */
export function getCalendarSettings(accountId: string): CalendarSettings {
  const row = readRow(accountId);
  if (row) {
    const needsRepair =
      !isValidTimeZone(row.booking_timezone) || !isValidBookingSlug(row.booking_slug);
    if (!needsRepair) return toSettings(row);
    const repaired: SettingsRow = {
      account_id: accountId,
      booking_timezone: isValidTimeZone(row.booking_timezone)
        ? row.booking_timezone
        : APP_TIMEZONE,
      booking_slug: isValidBookingSlug(row.booking_slug) ? row.booking_slug : envBookingSlug(),
      updated_at: Date.now(),
    };
    db.prepare(
      `UPDATE calendar_settings
          SET booking_timezone = ?, booking_slug = ?, updated_at = ?
        WHERE account_id = ?`,
    ).run(
      repaired.booking_timezone,
      repaired.booking_slug,
      repaired.updated_at,
      accountId,
    );
    return toSettings(repaired);
  }

  const created: SettingsRow = {
    account_id: accountId,
    booking_timezone: APP_TIMEZONE,
    booking_slug: envBookingSlug(),
    updated_at: Date.now(),
  };
  db.prepare(
    `INSERT INTO calendar_settings (account_id, booking_timezone, booking_slug, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id) DO NOTHING`,
  ).run(created.account_id, created.booking_timezone, created.booking_slug, created.updated_at);
  // A concurrent request may have inserted first; re-read so both see one row.
  return toSettings(readRow(accountId) ?? created);
}

/** The public booking timezone an account advertises unless a link pins `?tz=`. */
export function resolveBookingTimezone(accountId: string): string {
  return getCalendarSettings(accountId).bookingTimezone;
}

/** The public booking slug an account answers on. */
export function resolveBookingSlug(accountId: string): string {
  return getCalendarSettings(accountId).bookingSlug;
}

export interface CalendarSettingsPatch {
  bookingTimezone?: string;
  bookingSlug?: string;
}

/** Validates + writes a partial update. Assumes fields were already parsed. */
export function updateCalendarSettings(
  accountId: string,
  patch: CalendarSettingsPatch,
): CalendarSettings {
  const current = getCalendarSettings(accountId);
  const next: SettingsRow = {
    account_id: accountId,
    booking_timezone: patch.bookingTimezone ?? current.bookingTimezone,
    booking_slug: patch.bookingSlug ?? current.bookingSlug,
    updated_at: Date.now(),
  };
  db.prepare(
    `UPDATE calendar_settings
        SET booking_timezone = ?, booking_slug = ?, updated_at = ?
      WHERE account_id = ?`,
  ).run(next.booking_timezone, next.booking_slug, next.updated_at, accountId);
  return toSettings(next);
}

/** JSON shape of the settings endpoint. */
export function toApiSettings(settings: CalendarSettings): {
  accountId: string;
  bookingTimezone: string;
  bookingSlug: string;
  updatedAt: string;
} {
  return {
    accountId: settings.accountId,
    bookingTimezone: settings.bookingTimezone,
    bookingSlug: settings.bookingSlug,
    updatedAt: new Date(settings.updatedAt).toISOString(),
  };
}
