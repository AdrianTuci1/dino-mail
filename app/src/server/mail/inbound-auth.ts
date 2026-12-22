/**
 * Inbound SMTP authentication: SPF, DKIM, and DMARC verification via `mailauth`.
 *
 * Evaluates external messages arriving on port 25 before they are stored:
 *   - DMARC fail with `p=reject` -> 550 5.7.1 reject
 *   - Unauthenticated `From:` claiming a local domain -> 550 5.7.1 reject
 *   - DMARC fail with `p=quarantine` or malformed/missing From -> route to Spam
 *   - Prepends `Received-SPF` and `Authentication-Results` headers to stored mail
 *
 * Loopback connections (127.0.0.1 / ::1) are skipped by default so local dev and
 * smoke tests continue to work; set `SMTP_IN_AUTH_CHECK=1` to force checks on
 * loopback or `SMTP_IN_AUTH_CHECK=0` to disable checks entirely.
 *
 * Node-only (uses `mailauth` + `node:dns` + `node:sqlite`).
 */

import {hostname} from 'node:os';
import {authenticate} from 'mailauth';
import {db} from './db.js';
import {normalizeRemoteIp} from './connection-limit.js';

const AUTH_TIMEOUT_MS = 10_000;

export interface InboundAuthInput {
  ip: string;
  helo?: string;
  mailFrom?: string;
  mta?: string;
}

export type InboundAuthOutcome =
  | {
      action: 'accept' | 'spam';
      authHeaders: string | null;
      summary: string;
    }
  | {
      action: 'reject';
      code: number;
      message: string;
      summary: string;
    };

interface MailauthDkimResult {
  signingDomain?: string;
  status?: {result?: string};
}

interface MailauthResult {
  headers?: string;
  dkim?: {
    headerFrom?: string[];
    results?: MailauthDkimResult[];
  };
  spf?: {
    status?: {result?: string};
  };
  dmarc?:
    | false
    | {
        policy?: string;
        status?: {result?: string};
        info?: string;
      };
  dmarcSkipReason?: string;
}

function isLoopbackIp(ip: string): boolean {
  const normalized = normalizeRemoteIp(ip);
  return normalized === '' || normalized === '127.0.0.1' || normalized === '::1';
}

function localDomains(): Set<string> {
  const owned = new Set<string>();
  const accounts = db
    .prepare('SELECT email FROM accounts WHERE COALESCE(disabled, 0) = 0')
    .all() as unknown as Array<{email: string}>;
  for (const row of accounts) {
    const at = row.email.lastIndexOf('@');
    if (at > 0) owned.add(row.email.slice(at + 1).toLowerCase());
  }
  try {
    const domains = db
      .prepare('SELECT name FROM domains WHERE receiving = 1')
      .all() as unknown as Array<{name: string}>;
    for (const row of domains) {
      if (row.name) owned.add(row.name.toLowerCase());
    }
  } catch {
    // `domains` table may not exist in minimal/test databases.
  }
  return owned;
}

function mtaHostname(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const appUrl = process.env.APP_URL;
  if (appUrl) {
    try {
      return new URL(appUrl).hostname;
    } catch {
      // Ignore malformed APP_URL and fall back to OS hostname.
    }
  }
  return hostname();
}

function extractDomain(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  return address.slice(at + 1).trim().toLowerCase();
}

function hasPassingLocalAuth(result: MailauthResult, domain: string): boolean {
  if (result.dmarc && result.dmarc.status?.result === 'pass') return true;
  if (result.spf?.status?.result === 'pass') return true;
  const dkimResults = result.dkim?.results ?? [];
  return dkimResults.some(
    entry => entry.status?.result === 'pass' && entry.signingDomain?.toLowerCase() === domain,
  );
}

/**
 * Verifies SPF, DKIM, and DMARC on an inbound SMTP message and decides whether
 * to accept into the target mailbox, quarantine into Spam, or reject at SMTP.
 */
export async function verifyInboundAuth(
  raw: Buffer,
  input: InboundAuthInput,
): Promise<InboundAuthOutcome> {
  const mode = process.env.SMTP_IN_AUTH_CHECK;
  if (mode === '0') {
    return {action: 'accept', authHeaders: null, summary: 'auth-check disabled'};
  }
  const ip = normalizeRemoteIp(input.ip);
  if (isLoopbackIp(ip) && mode !== '1') {
    return {action: 'accept', authHeaders: null, summary: 'skipped (loopback)'};
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: MailauthResult;
  try {
    const authPromise = authenticate(raw, {
      ip,
      ...(input.helo ? {helo: input.helo} : {}),
      ...(input.mailFrom ? {sender: input.mailFrom} : {}),
      mta: mtaHostname(input.mta),
    }) as Promise<MailauthResult>;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS/auth verification timed out')), AUTH_TIMEOUT_MS);
    });
    result = await Promise.race([authPromise, timeoutPromise]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[smtp-auth] verification error, accepting without rejection: ${reason}`);
    return {action: 'accept', authHeaders: null, summary: `auth-error (${reason})`};
  } finally {
    if (timer) clearTimeout(timer);
  }

  const authHeaders = typeof result.headers === 'string' && result.headers.length > 0 ? result.headers : null;
  const spfStatus = result.spf?.status?.result ?? 'none';
  const dkimPass = (result.dkim?.results ?? []).some(entry => entry.status?.result === 'pass');
  const dmarcStatus = result.dmarc === false ? `skip:${result.dmarcSkipReason ?? 'unknown'}` : (result.dmarc?.status?.result ?? 'none');
  const summary = `spf=${spfStatus}, dkim=${dkimPass ? 'pass' : 'fail/none'}, dmarc=${dmarcStatus}`;

  if (result.dmarc === false) {
    return {action: 'spam', authHeaders, summary};
  }

  if (result.dmarc?.status?.result === 'fail') {
    const policy = result.dmarc.policy?.toLowerCase();
    if (policy === 'reject') {
      return {
        action: 'reject',
        code: 550,
        message: '5.7.1 Message rejected by DMARC policy',
        summary,
      };
    }
    if (policy === 'quarantine') {
      return {action: 'spam', authHeaders, summary};
    }
  }

  // Reject unauthenticated messages that claim to come from one of our own domains.
  const owned = localDomains();
  const headerFrom = result.dkim?.headerFrom ?? [];
  for (const address of headerFrom) {
    const domain = extractDomain(address);
    if (domain && owned.has(domain) && !hasPassingLocalAuth(result, domain)) {
      return {
        action: 'reject',
        code: 550,
        message: '5.7.1 Unauthenticated sender for local domain',
        summary: `${summary}, local-domain-spoof=${domain}`,
      };
    }
  }

  return {action: 'accept', authHeaders, summary};
}
