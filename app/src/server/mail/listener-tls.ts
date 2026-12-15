/**
 * TLS material for the mail protocol listeners (SMTP submission and inbound
 * SMTP). IMAP has its own loader in imap.ts; this helper keeps the new
 * listeners consistent and lets them reuse the IMAP certificate, because a
 * deployment normally serves one mail hostname.
 *
 * Environment (per listener prefix, e.g. `SUBMISSION` or `SMTP`):
 *   <PREFIX>_TLS_KEY / <PREFIX>_TLS_CERT   PEM paths; fall back to IMAP_TLS_*
 *   <PREFIX>_TLS_MODE                       off | implicit | starttls | both
 *
 * Mode meanings:
 *   both       plain listener offers STARTTLS + a second implicit-TLS listener
 *              (this is the default when certificates exist)
 *   starttls   plain listener offers STARTTLS only
 *   implicit   implicit TLS listener only (plain listener stays as before)
 *   off        no TLS; plaintext only (the pre-TLS behaviour)
 *
 * Inbound SMTP on port 25 only ever uses STARTTLS (an implicit-TLS port 25
 * would break every other MTA); its mode is therefore treated as on/off.
 */

import {readFileSync} from 'node:fs';

export type ListenerTlsMode = 'off' | 'implicit' | 'starttls' | 'both';

export interface ListenerTlsConfig {
  mode: ListenerTlsMode;
  key: string;
  cert: string;
}

function readPair(keyVar: string, certVar: string): {key: string; cert: string} | null {
  const keyPath = process.env[keyVar];
  const certPath = process.env[certVar];
  if (!keyPath || !certPath) return null;
  try {
    return {key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8')};
  } catch (error) {
    console.error(
      `[tls] cannot read ${keyVar}/${certVar}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export function loadListenerTls(prefix: 'SUBMISSION' | 'SMTP'): ListenerTlsConfig | null {
  const pair =
    readPair(`${prefix}_TLS_KEY`, `${prefix}_TLS_CERT`) ?? readPair('IMAP_TLS_KEY', 'IMAP_TLS_CERT');
  if (!pair) return null;

  const modeVar = `${prefix}_TLS_MODE`;
  const raw = (process.env[modeVar] ?? '').trim().toLowerCase();
  let mode: ListenerTlsMode;
  if (raw === '') mode = 'both';
  else if (raw === 'off' || raw === 'none') mode = 'off';
  else if (raw === 'implicit' || raw === 'tls' || raw === 'ssl') mode = 'implicit';
  else if (raw === 'starttls') mode = 'starttls';
  else if (raw === 'both') mode = 'both';
  else {
    console.error(`[${prefix.toLowerCase()}] unknown ${modeVar}="${raw}", falling back to both`);
    mode = 'both';
  }
  return mode === 'off' ? null : {...pair, mode};
}

/** True when the plain listener should advertise/accept STARTTLS. */
export function startTlsEnabled(tls: ListenerTlsConfig | null): boolean {
  return tls !== null && (tls.mode === 'both' || tls.mode === 'starttls');
}

/** True when a separate implicit-TLS listener should be started. */
export function implicitTlsEnabled(tls: ListenerTlsConfig | null): boolean {
  return tls !== null && (tls.mode === 'both' || tls.mode === 'implicit');
}
