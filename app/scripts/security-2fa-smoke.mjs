#!/usr/bin/env node
/**
 * End-to-end smoke test for two-factor authentication (TOTP + recovery codes).
 *
 * Starts a DISPOSABLE server (own ports + own SQLite file, real setup/login,
 * SEND_PROVIDER=local) on the built client (`pnpm build`, served from
 * dist/client) and drives the real HTTP API:
 *
 *   setup       /api/auth/2fa/status and /2fa/setup require a session and the
 *               CURRENT password (owner included); wrong password -> 401
 *               invalid_password; no pending enrolment is armed until enabled;
 *               otpauth URI has the documented shape; 10 recovery codes returned
 *   enable      wrong TOTP -> 401 invalid_code; valid TOTP -> {ok:true};
 *               status flips to enabled; enabling again -> 409 already_enabled
 *   normal login  an account without 2FA still gets the same password-only
 *               login payload + session (2FA does not break ordinary sign-in)
 *   step-up     login with 2FA returns {twoFactorRequired, challenge} and NO
 *               session cookie; forged/expired/superseded challenges are
 *               rejected; a wrong code returns 401 invalid_code + attemptsLeft;
 *               5 wrong codes retire the challenge (429); a valid TOTP starts a
 *               session; replaying the same TOTP code on a new challenge is
 *               rejected; the shared login limiter rate-limits /2fa/verify by IP
 *   recovery    10 codes, salted-hash-only storage, single use: a code works
 *               once (case/hyphen-insensitive), then is rejected; regeneration
 *               needs password + code and invalidates the old set
 *   disable     requires password + code; wrong password/code rejected; valid
 *               TOTP (or a recovery code) disables, signs out other sessions
 *               while this browser keeps a fresh session; normal login returns
 *   admin reset admin cannot reset the owner (owner_protected); members are
 *               forbidden; self-reset is refused; owner resets a non-owner:
 *               2FA + challenges deleted, target sessions revoked, password and
 *               app passwords kept; reset is idempotent
 *   no bypass   admin password set keeps 2FA (login still asks for the second
 *               step and mustChangePassword survives); reset-link redemption and
 *               invite redemption never start a session while 2FA is enabled
 *   worker      `pnpm build:worker` still bundles the shared app (skip with
 *               SKIP_WORKER_BUILD=1)
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/security-2fa-smoke.mjs
 */

import {createHmac, randomBytes} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import net from 'node:net';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `security-2fa-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const OWNER_EMAIL = 'owner@example.test';
const OWNER_PASSWORD = 'owner-pass-1234';
const ADMIN_PASSWORD = 'admin-pass-1234';
const MEMBER_PASSWORD = 'member-pass-1234';
const VICTIM_PASSWORD = 'victim-pass-1234';

const STEP_MS = 30_000;
const TOTP_PERIOD_SECONDS = 30;

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix = detail === undefined ? '' : `: ${String(detail).slice(0, 600)}`;
  failures.push(`${name}${suffix}`);
  console.log(`  FAIL ${name}${suffix}`);
  return false;
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function freePorts(count) {
  const ports = new Set();
  while (ports.size < count) ports.add(await freePort());
  return [...ports];
}

async function waitForHttp(url, timeoutMs = 60000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`server did not become ready: ${lastError}`);
}

function sessionCookieFrom(response) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = /morrow_session=([^;]+)/.exec(value);
    if (match) return `${SESSION_COOKIE}=${match[1]}`;
  }
  return null;
}

function hasSessionCookie(response) {
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  return values.some(value => /morrow_session=/.test(value));
}

// ---------------------------------------------------------------------------
// Independent TOTP helper (base32 + RFC 4226/6238). Validated against the RFC
// 6238 SHA-1 test vector below, so it also cross-checks the server's TOTP.
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input) {
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/[\s-]+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotp(secretBase32, step) {
  const key = base32Decode(secretBase32);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function stepNow() {
  return Math.floor(Date.now() / STEP_MS);
}

function codeAtStep(secret, step) {
  return hotp(secret, step);
}

/** The code for the previous step: valid in the ±1 window and leaves the current step unused. */
function previousStepCode(secret) {
  const step = stepNow() - 1;
  return codeAtStep(secret, step);
}

async function sleepUntilNextStep() {
  const next = (Math.floor(Date.now() / STEP_MS) + 1) * STEP_MS;
  await sleep(Math.max(0, next - Date.now()) + 100);
}

/** A 6-digit value that is not the code for any step in the current ±1 window. */
function wrongTotpCode(secret) {
  const window = new Set(
    [-1, 0, 1].map(offset => codeAtStep(secret, stepNow() + offset)),
  );
  for (let candidate = 0; candidate < 1000; candidate += 1) {
    const code = String(candidate).padStart(6, '0');
    if (!window.has(code)) return code;
  }
  return '000000';
}

async function main() {
  // The independent helper must reproduce the RFC 6238 SHA-1 vector (T=59,
  // 8 digits 94287082 -> 6-digit 287082) before it can be trusted to check the
  // server's codes.
  check(
    'smoke TOTP helper matches the RFC 6238 SHA-1 test vector (T=59 -> 287082)',
    hotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1) === '287082',
    hotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1),
  );

  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(
    `disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`,
  );

  const env = {...process.env};
  delete env.AUTH_DISABLED;
  delete env.IMAP_TLS_MODE;
  delete env.IMAP_STARTTLS;
  delete env.IMAP_TLS_KEY;
  delete env.IMAP_TLS_CERT;
  Object.assign(env, {
    PORT: String(httpPort),
    SMTP_IN_PORT: String(smtpPort),
    IMAP_PORT: String(imapPort),
    SUBMISSION_PORT: String(submissionPort),
    MAIL_DB_PATH: DB_PATH,
    ADMIN_EMAIL: OWNER_EMAIL,
    ADMIN_NAME: 'Owner',
    SESSION_SECRET,
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    MAIL_FROM: OWNER_EMAIL,
    RESEND_API_KEY: '',
    SMTP_URL: '',
  });

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/node.ts'], {
    cwd: APP_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  const collect = chunk => {
    serverLog += chunk.toString();
    if (serverLog.length > 200000) serverLog = serverLog.slice(-100000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));

  let db = null;
  let stage = 'boot';
  let ownerTotp = null;
  try {
    await waitForHttp(`${appUrl}/api/health`);
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const api = async (
      pathname,
      {method = 'GET', body, cookie, headers = {}, ip = '198.51.100.1'} = {},
    ) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (ip) requestHeaders['x-forwarded-for'] = ip;
      if (body !== undefined && !requestHeaders['content-type']) {
        requestHeaders['content-type'] = 'application/json';
      }
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, headers: response.headers, response};
    };

    /** Logs in with email/password and returns the response + session cookie. */
    async function passwordLogin(email, password, ip) {
      const result = await api('/api/auth/login', {
        method: 'POST',
        body: {email, password},
        ip,
      });
      return {...result, cookie: sessionCookieFrom(result.response)};
    }

    function accountRow(email) {
      const row = db.prepare('SELECT id, email, role, first_login FROM accounts WHERE email = ?').get(email);
      requireCondition(row, `account row missing for ${email}`);
      return row;
    }

    function lastUsedStep(accountId) {
      const row = db
        .prepare('SELECT last_used_step FROM account_totp WHERE account_id = ?')
        .get(accountId);
      return row ? row.last_used_step : null;
    }

    function totpRow(accountId) {
      return db
        .prepare('SELECT secret, enabled, last_used_step, recovery_codes FROM account_totp WHERE account_id = ?')
        .get(accountId);
    }

    function challengeCount(accountId) {
      return db.prepare('SELECT COUNT(*) AS count FROM totp_challenges WHERE account_id = ?').get(accountId).count;
    }

    /** A code for the current step, or the next step if `last_used_step` already spent it. */
    async function loginTotp(accountId, secret) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const current = stepNow();
        const last = lastUsedStep(accountId);
        const minStep = last === null ? current - 1 : last + 1;
        const step = Math.max(current, minStep);
        if (step > current + 1) {
          await sleepUntilNextStep();
          continue;
        }
        return {step, code: codeAtStep(secret, step)};
      }
      throw new Error('could not compute a usable login TOTP code');
    }

    /** Step-up code: current step, or the last spent step if it is newer (still ±1). */
    async function stepUpTotp(accountId, secret) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const current = stepNow();
        const last = lastUsedStep(accountId);
        const step = Math.max(current, last ?? current);
        if (step > current + 1) {
          await sleepUntilNextStep();
          continue;
        }
        return codeAtStep(secret, step);
      }
      throw new Error('could not compute a usable step-up TOTP code');
    }

    /**
     * Enables 2FA with the previous-step code (valid in the ±1 window, leaving
     * the current step unspent so the next login can use the current code).
     * Retries once if the 30s boundary flipped mid-request.
     */
    async function enableWithTotp(accountId, secret, cookie, ip) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = stepNow();
        const step = current - 1;
        const result = await api('/api/auth/2fa/enable', {
          method: 'POST',
          cookie,
          body: {code: codeAtStep(secret, step)},
          ip,
        });
        if (result.status === 200) return result;
        if (result.status === 401 && result.body?.error === 'invalid_code' && stepNow() > current) {
          continue;
        }
        return result;
      }
      throw new Error('enable retry loop exhausted');
    }

    async function createMailbox(ownerCookie, localPart, name) {
      const created = await api('/api/admin/mailboxes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {localPart, name},
      });
      requireCondition(
        created.status === 201,
        `mailbox ${localPart}: HTTP ${created.status} ${JSON.stringify(created.body)}`,
      );
      return {id: created.body.item.id, email: created.body.item.address};
    }

    async function adminSetPassword(actorCookie, accountId, newPassword) {
      const result = await api(`/api/admin/accounts/${accountId}/password`, {
        method: 'POST',
        cookie: actorCookie,
        body: {newPassword},
      });
      requireCondition(
        result.status === 200,
        `admin set password ${accountId}: HTTP ${result.status} ${JSON.stringify(result.body)}`,
      );
      return result;
    }

    // =========================================================================
    stage = 'seed';
    console.log('\n[0] Seed: owner + admin/member/victim accounts');
    // =========================================================================
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Owner'},
    });
    requireCondition(setup.status === 200, `owner setup failed: ${JSON.stringify(setup.body)}`);

    const ownerPasswordLogin = await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.2');
    requireCondition(
      ownerPasswordLogin.status === 200 && ownerPasswordLogin.cookie,
      `owner password login failed: ${JSON.stringify(ownerPasswordLogin.body)}`,
    );
    let ownerCookie = ownerPasswordLogin.cookie;
    check(
      'password-only login (2FA off) returns the classic payload and a session',
      ownerPasswordLogin.body?.id &&
        ownerPasswordLogin.body?.email === OWNER_EMAIL &&
        ownerPasswordLogin.body?.role === 'owner' &&
        ownerPasswordLogin.body?.mustChangePassword === false &&
        ownerPasswordLogin.body?.twoFactorRequired === undefined,
      JSON.stringify(ownerPasswordLogin.body),
    );
    const ownerRow = accountRow(OWNER_EMAIL);

    const adminAccount = await createMailbox(ownerCookie, 'admin', 'Security admin');
    const memberAccount = await createMailbox(ownerCookie, 'member', 'Member');
    const victimAccount = await createMailbox(ownerCookie, 'victim', 'Lost device');
    const resetVictim = await createMailbox(ownerCookie, 'resetvictim', 'Reset victim');
    const inviteVictim = await createMailbox(ownerCookie, 'invitevictim', 'Invite victim');
    db.prepare("UPDATE accounts SET role = 'admin' WHERE id = ?").run(adminAccount.id);

    await adminSetPassword(ownerCookie, adminAccount.id, ADMIN_PASSWORD);
    await adminSetPassword(ownerCookie, memberAccount.id, MEMBER_PASSWORD);
    await adminSetPassword(ownerCookie, victimAccount.id, VICTIM_PASSWORD);
    for (const account of [adminAccount, memberAccount, victimAccount]) {
      db.prepare('UPDATE accounts SET first_login = 0 WHERE id = ?').run(account.id);
    }

    const adminLogin = await passwordLogin(adminAccount.email, ADMIN_PASSWORD, '198.51.100.3');
    requireCondition(adminLogin.status === 200 && adminLogin.cookie, `admin login failed: ${JSON.stringify(adminLogin.body)}`);
    const adminCookie = adminLogin.cookie;

    // =========================================================================
    stage = 'setup';
    console.log('\n[1] Status + setup require a session and the current password');
    // =========================================================================
    {
      const noAuthStatus = await api('/api/auth/2fa/status');
      check(
        'GET /api/auth/2fa/status without a session -> 401 unauthenticated',
        noAuthStatus.status === 401 && noAuthStatus.body?.error === 'unauthenticated',
        JSON.stringify({status: noAuthStatus.status, body: noAuthStatus.body}),
      );

      const noAuthSetup = await api('/api/auth/2fa/setup', {method: 'POST', body: {password: OWNER_PASSWORD}});
      check(
        'POST /api/auth/2fa/setup without a session -> 401 unauthenticated',
        noAuthSetup.status === 401 && noAuthSetup.body?.error === 'unauthenticated',
        JSON.stringify({status: noAuthSetup.status, body: noAuthSetup.body}),
      );

      const initialStatus = await api('/api/auth/2fa/status', {cookie: ownerCookie});
      check(
        'status starts disabled: {enabled:false, pending:false, recoveryCodesRemaining:0}',
        initialStatus.status === 200 &&
          initialStatus.body?.enabled === false &&
          initialStatus.body?.pending === false &&
          initialStatus.body?.recoveryCodesRemaining === 0,
        JSON.stringify(initialStatus.body),
      );

      const missingPassword = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
      });
      check(
        'setup without a password -> 400 invalid_request',
        missingPassword.status === 400 && missingPassword.body?.error === 'invalid_request',
        JSON.stringify({status: missingPassword.status, body: missingPassword.body}),
      );

      const wrongPassword = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: 'not-the-owner-password'},
      });
      check(
        'setup with the wrong current password (owner included) -> 401 invalid_password',
        wrongPassword.status === 401 && wrongPassword.body?.error === 'invalid_password',
        JSON.stringify({status: wrongPassword.status, body: wrongPassword.body}),
      );

      const setupResult = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD},
      });
      ownerTotp = setupResult.body;
      check(
        'setup with the current password -> 200 {secret, otpauthUri, recoveryCodes[10]}',
        setupResult.status === 200 &&
          typeof ownerTotp?.secret === 'string' &&
          /^[A-Z2-7]{32}$/.test(ownerTotp.secret) &&
          Array.isArray(ownerTotp?.recoveryCodes) &&
          ownerTotp.recoveryCodes.length === 10 &&
          ownerTotp.recoveryCodes.every(code => /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(code)),
        JSON.stringify({status: setupResult.status, body: setupResult.body}),
      );
      check(
        'otpauth URI uses the documented TOTP parameters + DinoMail issuer/label',
        typeof ownerTotp?.otpauthUri === 'string' &&
          ownerTotp.otpauthUri.startsWith(`otpauth://totp/DinoMail:${OWNER_EMAIL}?`) &&
          ownerTotp.otpauthUri.includes(`secret=${ownerTotp.secret}`) &&
          ownerTotp.otpauthUri.includes('issuer=DinoMail') &&
          ownerTotp.otpauthUri.includes('algorithm=SHA1') &&
          ownerTotp.otpauthUri.includes('digits=6') &&
          ownerTotp.otpauthUri.includes(`period=${TOTP_PERIOD_SECONDS}`),
        ownerTotp?.otpauthUri,
      );

      const pendingStatus = await api('/api/auth/2fa/status', {cookie: ownerCookie});
      check(
        'after setup the enrolment is PENDING, not enabled (login still needs only the password)',
        pendingStatus.status === 200 &&
          pendingStatus.body?.enabled === false &&
          pendingStatus.body?.pending === true &&
          pendingStatus.body?.recoveryCodesRemaining === 10,
        JSON.stringify(pendingStatus.body),
      );

      // Nothing in the API response or the DB stores plaintext recovery codes.
      const storedRow = totpRow(ownerRow.id);
      const storedCodes = JSON.parse(storedRow?.recovery_codes ?? '[]');
      check(
        'recovery codes are stored as salted SHA-256 hashes only, never plaintext',
        storedRow?.enabled === 0 &&
          storedCodes.length === 10 &&
          storedCodes.every(entry => /^sha256\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/.test(entry)) &&
          storedCodes.every(entry => !ownerTotp.recoveryCodes.some(code => entry.includes(code.replace('-', '')))),
        JSON.stringify({enabled: storedRow?.enabled, entries: storedCodes.length}),
      );

    }

    // =========================================================================
    stage = 'enable';
    console.log('\n[2] Enable: wrong TOTP rejected, pending secret confirmed with a valid code');
    // =========================================================================
    {
      const wrongEnable = await api('/api/auth/2fa/enable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {code: wrongTotpCode(ownerTotp.secret)},
      });
      check(
        'enable with a wrong TOTP -> 401 invalid_code',
        wrongEnable.status === 401 && wrongEnable.body?.error === 'invalid_code',
        JSON.stringify({status: wrongEnable.status, body: wrongEnable.body}),
      );

      const stillPending = await api('/api/auth/2fa/status', {cookie: ownerCookie});
      check(
        'a wrong enable code does not arm the account',
        stillPending.body?.enabled === false && stillPending.body?.pending === true,
        JSON.stringify(stillPending.body),
      );

      const enable = await enableWithTotp(ownerRow.id, ownerTotp.secret, ownerCookie, '198.51.100.4');
      check(
        'enable with a valid TOTP -> 200 {ok:true}',
        enable.status === 200 && enable.body?.ok === true,
        JSON.stringify({status: enable.status, body: enable.body}),
      );

      const enabledStatus = await api('/api/auth/2fa/status', {cookie: ownerCookie});
      check(
        'status reports enabled after confirmation',
        enabledStatus.body?.enabled === true &&
          enabledStatus.body?.pending === false &&
          enabledStatus.body?.recoveryCodesRemaining === 10 &&
          typeof enabledStatus.body?.confirmedAt === 'number',
        JSON.stringify(enabledStatus.body),
      );

      const enableAgain = await api('/api/auth/2fa/enable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {code: previousStepCode(ownerTotp.secret)},
      });
      check(
        'enable when already enabled -> 409 already_enabled',
        enableAgain.status === 409 && enableAgain.body?.error === 'already_enabled',
        JSON.stringify({status: enableAgain.status, body: enableAgain.body}),
      );

      const setupAgain = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD},
      });
      check(
        'setup when already enabled -> 409 already_enabled (never silently replaces a live secret)',
        setupAgain.status === 409 && setupAgain.body?.error === 'already_enabled',
        JSON.stringify({status: setupAgain.status, body: setupAgain.body}),
      );

      const row = totpRow(ownerRow.id);
      check(
        'enrolment is enabled=1 with confirmed_at and a spent last_used_step',
        row?.enabled === 1 && row?.last_used_step !== null && row.last_used_step <= stepNow(),
        JSON.stringify(row),
      );
    }

    // =========================================================================
    stage = 'normal';
    console.log('\n[3] 2FA off: a normal account still signs in with password only');
    // =========================================================================
    let memberCookie = null;
    {
      const login = await passwordLogin(memberAccount.email, MEMBER_PASSWORD, '198.51.100.5');
      check(
        'member (no 2FA) login -> classic payload + session, no challenge',
        login.status === 200 &&
          login.body?.id === memberAccount.id &&
          login.body?.email === memberAccount.email &&
          login.body?.role === 'member' &&
          login.body?.mustChangePassword === false &&
          login.body?.twoFactorRequired === undefined &&
          typeof login.cookie === 'string',
        JSON.stringify(login.body),
      );
      memberCookie = login.cookie;
      const me = await api('/api/me', {cookie: memberCookie});
      check('member session works right after password-only login', me.status === 200 && me.body?.email === memberAccount.email, JSON.stringify(me.body));
    }

    // =========================================================================
    stage = 'step-up';
    console.log('\n[4] Login step-up: challenge (no session), attempts, replay, IP rate limit');
    // =========================================================================
    let ownerSessionCookie = null;
    let ownerUsedCode = null;
    let ownerUsedStep = null;
    {
      // --- challenge instead of session ------------------------------------
      const challengeLogin = await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.21');
      check(
        'login with 2FA -> 200 {twoFactorRequired:true, challenge}, NO session cookie',
        challengeLogin.status === 200 &&
          challengeLogin.body?.twoFactorRequired === true &&
          typeof challengeLogin.body?.challenge === 'string' &&
          challengeLogin.body.challenge.length >= 20 &&
          challengeLogin.body?.id === undefined &&
          !hasSessionCookie(challengeLogin.response),
        JSON.stringify({status: challengeLogin.status, body: challengeLogin.body, cookie: hasSessionCookie(challengeLogin.response)}),
      );
      const challenge = challengeLogin.body.challenge;

      const meNoSession = await api('/api/me');
      check('no session is created before the second step (/api/me -> 401)', meNoSession.status === 401, JSON.stringify(meNoSession.body));

      const missingChallenge = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {code: '123456'},
        ip: '198.51.100.21',
      });
      check(
        'verify without a challenge -> 400 invalid_request',
        missingChallenge.status === 400 && missingChallenge.body?.error === 'invalid_request',
        JSON.stringify({status: missingChallenge.status, body: missingChallenge.body}),
      );

      const forgedChallenge = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: 'forged-challenge-value-that-is-long-enough', code: '123456'},
        ip: '198.51.100.21',
      });
      check(
        'verify with a forged challenge -> 401 invalid_challenge',
        forgedChallenge.status === 401 && forgedChallenge.body?.error === 'invalid_challenge',
        JSON.stringify({status: forgedChallenge.status, body: forgedChallenge.body}),
      );

      const textPlain = await api('/api/auth/2fa/verify', {
        method: 'POST',
        headers: {'content-type': 'text/plain'},
        body: {challenge, code: '123456'},
        ip: '198.51.100.21',
      });
      check(
        'verify requires application/json (login-CSRF/form guard) -> 415',
        textPlain.status === 415 && textPlain.body?.error === 'unsupported_media_type',
        JSON.stringify({status: textPlain.status, body: textPlain.body}),
      );

      // --- wrong code + attemptsLeft ---------------------------------------
      const freshChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.23')
      ).body;
      requireCondition(freshChallenge?.challenge, 'no challenge for wrong-code test');
      const wrong1 = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: freshChallenge.challenge, code: wrongTotpCode(ownerTotp.secret)},
        ip: '198.51.100.23',
      });
      check(
        'wrong code -> 401 invalid_code with attemptsLeft:4 and no session',
        wrong1.status === 401 &&
          wrong1.body?.error === 'invalid_code' &&
          wrong1.body?.attemptsLeft === 4 &&
          !hasSessionCookie(wrong1.response),
        JSON.stringify({status: wrong1.status, body: wrong1.body, cookie: hasSessionCookie(wrong1.response)}),
      );

      // --- valid TOTP starts a session -------------------------------------
      const loginCode = await loginTotp(ownerRow.id, ownerTotp.secret);
      const valid = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: freshChallenge.challenge, code: loginCode.code},
        ip: '198.51.100.23',
      });
      ownerSessionCookie = sessionCookieFrom(valid.response);
      ownerUsedCode = loginCode.code;
      ownerUsedStep = loginCode.step;
      check(
        'valid TOTP verify -> 200 login payload + session cookie (id/email/role/mustChangePassword)',
        valid.status === 200 &&
          valid.body?.id === ownerRow.id &&
          valid.body?.email === OWNER_EMAIL &&
          valid.body?.role === 'owner' &&
          valid.body?.mustChangePassword === false &&
          valid.body?.twoFactorRequired === undefined &&
          typeof ownerSessionCookie === 'string',
        JSON.stringify({status: valid.status, body: valid.body}),
      );
      const me = await api('/api/me', {cookie: ownerSessionCookie});
      check('the session from verify is a real session (/api/me -> 200)', me.status === 200 && me.body?.email === OWNER_EMAIL, JSON.stringify(me.body));

      // --- replay of the same TOTP on a new challenge -----------------------
      const replayChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.24')
      ).body;
      const replay = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: replayChallenge.challenge, code: ownerUsedCode},
        ip: '198.51.100.24',
      });
      check(
        'replaying the TOTP code used for a login -> 401 invalid_code (last_used_step replay guard)',
        replay.status === 401 &&
          replay.body?.error === 'invalid_code' &&
          replay.body?.attemptsLeft === 4 &&
          !hasSessionCookie(replay.response) &&
          lastUsedStep(ownerRow.id) === ownerUsedStep,
        JSON.stringify({status: replay.status, body: replay.body, lastUsed: lastUsedStep(ownerRow.id)}),
      );

      // --- a newer code still works on that challenge -----------------------
      // (the challenge survived the replay attempt; a newer code completes it)
      const newerCode = await loginTotp(ownerRow.id, ownerTotp.secret);
      const replayRetry = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: replayChallenge.challenge, code: newerCode.code},
        ip: '198.51.100.24',
      });
      const retryCookie = sessionCookieFrom(replayRetry.response);
      check(
        'a fresh code still completes the same challenge after one wrong attempt',
        replayRetry.status === 200 && typeof retryCookie === 'string',
        JSON.stringify({status: replayRetry.status, body: replayRetry.body}),
      );
      ownerUsedCode = newerCode.code;
      ownerUsedStep = newerCode.step;

      // --- superseding a challenge ------------------------------------------
      const firstChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.25')
      ).body;
      const secondChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.25')
      ).body;
      const superseded = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: firstChallenge.challenge, code: '000000'},
        ip: '198.51.100.25',
      });
      check(
        'a newer login challenge supersedes the previous one -> old challenge 401 invalid_challenge',
        superseded.status === 401 && superseded.body?.error === 'invalid_challenge',
        JSON.stringify({status: superseded.status, body: superseded.body}),
      );

      // --- expiry -----------------------------------------------------------
      db.prepare('UPDATE totp_challenges SET expires_at = ? WHERE account_id = ?').run(
        Date.now() - 1000,
        ownerRow.id,
      );
      const expired = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: secondChallenge.challenge, code: '000000'},
        ip: '198.51.100.25',
      });
      check(
        'an expired challenge -> 401 invalid_challenge',
        expired.status === 401 && expired.body?.error === 'invalid_challenge',
        JSON.stringify({status: expired.status, body: expired.body}),
      );

      // --- 5 wrong codes retire the challenge (IP .26, only 5 failures) -----
      const capChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.26')
      ).body;
      const capWrongCode = wrongTotpCode(ownerTotp.secret);
      let capResults = [];
      for (let index = 0; index < 5; index += 1) {
        capResults.push(
          await api('/api/auth/2fa/verify', {
            method: 'POST',
            body: {challenge: capChallenge.challenge, code: capWrongCode},
            ip: '198.51.100.26',
          }),
        );
      }
      check(
        'wrong-code attempts count down 4,3,2,1 and the 5th retires the challenge with 429',
        capResults.slice(0, 4).every((result, index) => result.status === 401 && result.body?.attemptsLeft === 4 - index) &&
          capResults[4]?.status === 429 &&
          capResults[4]?.body?.error === 'too_many_attempts' &&
          capResults[4]?.body?.attemptsLeft === 0,
        JSON.stringify(capResults.map(result => ({status: result.status, body: result.body}))),
      );
      const afterCap = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: capChallenge.challenge, code: '000000'},
        ip: '198.51.100.27',
      });
      check(
        'the retired challenge rejects any further attempt -> 401 invalid_challenge',
        afterCap.status === 401 && afterCap.body?.error === 'invalid_challenge',
        JSON.stringify({status: afterCap.status, body: afterCap.body}),
      );

      // --- shared login limiter applies to /2fa/verify by IP ----------------
      // Exhaust 10 failures for IP .28 with wrong passwords on /api/auth/login.
      for (let index = 0; index < 10; index += 1) {
        await api('/api/auth/login', {
          method: 'POST',
          body: {email: OWNER_EMAIL, password: 'wrong-password'},
          ip: '198.51.100.28',
        });
      }
      const limitedLogin = await api('/api/auth/login', {
        method: 'POST',
        body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
        ip: '198.51.100.28',
      });
      check(
        'existing login limiter still answers 429 too_many_attempts for a password login',
        limitedLogin.status === 429 && limitedLogin.body?.error === 'too_many_attempts',
        JSON.stringify({status: limitedLogin.status, body: limitedLogin.body}),
      );

      // Create a challenge from a clean IP, then verify from the limited IP.
      const cleanChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.29')
      ).body;
      const validForLimit = await loginTotp(ownerRow.id, ownerTotp.secret);
      const limitedVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: cleanChallenge.challenge, code: validForLimit.code},
        ip: '198.51.100.28',
      });
      check(
        'a rate-limited IP gets 429 too_many_attempts on /2fa/verify even with a valid code',
        limitedVerify.status === 429 &&
          limitedVerify.body?.error === 'too_many_attempts' &&
          !hasSessionCookie(limitedVerify.response),
        JSON.stringify({status: limitedVerify.status, body: limitedVerify.body}),
      );
      const cleanVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: cleanChallenge.challenge, code: validForLimit.code},
        ip: '198.51.100.29',
      });
      const cleanCookie = sessionCookieFrom(cleanVerify.response);
      check(
        'the same challenge still works from an unlimited IP (limiter is per IP)',
        cleanVerify.status === 200 && typeof cleanCookie === 'string',
        JSON.stringify({status: cleanVerify.status, body: cleanVerify.body}),
      );
      ownerUsedCode = validForLimit.code;
      ownerUsedStep = validForLimit.step;
    }

    // =========================================================================
    stage = 'recovery';
    console.log('\n[5] Recovery codes: single use, normalization, regenerate');
    // =========================================================================
    let regeneratedCodes = null;
    {
      const recoveryChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.31')
      ).body;
      // Lowercase + no hyphen must still match (normalization).
      const firstCode = ownerTotp.recoveryCodes[0];
      const recoveryVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {
          challenge: recoveryChallenge.challenge,
          code: firstCode.toLowerCase().replace('-', ''),
        },
        ip: '198.51.100.31',
      });
      const recoveryCookie = sessionCookieFrom(recoveryVerify.response);
      check(
        'a recovery code works once (case/hyphen-insensitive) and starts a session',
        recoveryVerify.status === 200 &&
          recoveryVerify.body?.email === OWNER_EMAIL &&
          typeof recoveryCookie === 'string',
        JSON.stringify({status: recoveryVerify.status, body: recoveryVerify.body}),
      );

      const afterUse = await api('/api/auth/2fa/status', {cookie: ownerCookie});
      check(
        'using a recovery code decrements recoveryCodesRemaining (10 -> 9)',
        afterUse.body?.recoveryCodesRemaining === 9,
        JSON.stringify(afterUse.body),
      );

      const reuseChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.32')
      ).body;
      const reuse = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: reuseChallenge.challenge, code: firstCode},
        ip: '198.51.100.32',
      });
      check(
        'the same recovery code is rejected the second time -> 401 invalid_code',
        reuse.status === 401 && reuse.body?.error === 'invalid_code' && reuse.body?.attemptsLeft === 4,
        JSON.stringify({status: reuse.status, body: reuse.body}),
      );

      const malformedChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.32')
      ).body;
      const malformed = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: malformedChallenge.challenge, code: 'NOT-A-CODE'},
        ip: '198.51.100.32',
      });
      check(
        'a malformed recovery code -> 401 invalid_code',
        malformed.status === 401 && malformed.body?.error === 'invalid_code',
        JSON.stringify({status: malformed.status, body: malformed.body}),
      );

      // --- regenerate: password + code, old codes die ------------------------
      const regenWrongPassword = await api('/api/auth/2fa/recovery-codes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: 'nope', code: '000000'},
      });
      check(
        'regenerate with the wrong password -> 401 invalid_password',
        regenWrongPassword.status === 401 && regenWrongPassword.body?.error === 'invalid_password',
        JSON.stringify({status: regenWrongPassword.status, body: regenWrongPassword.body}),
      );

      const regenWrongCode = await api('/api/auth/2fa/recovery-codes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD, code: wrongTotpCode(ownerTotp.secret)},
      });
      check(
        'regenerate with a wrong code -> 401 invalid_code',
        regenWrongCode.status === 401 && regenWrongCode.body?.error === 'invalid_code',
        JSON.stringify({status: regenWrongCode.status, body: regenWrongCode.body}),
      );

      const regenCode = await stepUpTotp(ownerRow.id, ownerTotp.secret);
      const regenerate = await api('/api/auth/2fa/recovery-codes', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD, code: regenCode},
      });
      regeneratedCodes = regenerate.body?.recoveryCodes;
      check(
        'regenerate with password + TOTP -> 200 with 10 fresh recovery codes',
        regenerate.status === 200 &&
          Array.isArray(regeneratedCodes) &&
          regeneratedCodes.length === 10 &&
          regeneratedCodes.every(code => /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(code)) &&
          regeneratedCodes.every(code => !ownerTotp.recoveryCodes.includes(code)),
        JSON.stringify({status: regenerate.status, body: regenerate.body}),
      );
      const afterRegen = await api('/api/auth/2fa/status', {cookie: ownerCookie});
      check(
        'status after regeneration reports 10 codes remaining',
        afterRegen.body?.recoveryCodesRemaining === 10,
        JSON.stringify(afterRegen.body),
      );

      // An unused code from the OLD set is now dead.
      const oldCode = ownerTotp.recoveryCodes.find(code => code !== firstCode);
      const oldChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.33')
      ).body;
      const oldCodeTry = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: oldChallenge.challenge, code: oldCode},
        ip: '198.51.100.33',
      });
      check(
        'regeneration invalidates the previous recovery-code set -> old code 401 invalid_code',
        oldCodeTry.status === 401 && oldCodeTry.body?.error === 'invalid_code',
        JSON.stringify({status: oldCodeTry.status, body: oldCodeTry.body}),
      );
    }

    // =========================================================================
    stage = 'disable';
    console.log('\n[6] Disable: password + code required, other sessions revoked, normal login returns');
    // =========================================================================
    {
      const validStepUp = await stepUpTotp(ownerRow.id, ownerTotp.secret);

      const missingCode = await api('/api/auth/2fa/disable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD},
      });
      check(
        'disable without a code -> 400 invalid_request',
        missingCode.status === 400 && missingCode.body?.error === 'invalid_request',
        JSON.stringify({status: missingCode.status, body: missingCode.body}),
      );

      const wrongPassword = await api('/api/auth/2fa/disable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: 'not-the-password', code: validStepUp},
      });
      check(
        'disable with the wrong password -> 401 invalid_password',
        wrongPassword.status === 401 && wrongPassword.body?.error === 'invalid_password',
        JSON.stringify({status: wrongPassword.status, body: wrongPassword.body}),
      );

      const wrongDisableCode = await api('/api/auth/2fa/disable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD, code: wrongTotpCode(ownerTotp.secret)},
      });
      check(
        'disable with the wrong code -> 401 invalid_code',
        wrongDisableCode.status === 401 && wrongDisableCode.body?.error === 'invalid_code',
        JSON.stringify({status: wrongDisableCode.status, body: wrongDisableCode.body}),
      );

      // A second live session (from the recovery-code verify above) must be
      // revoked by disable, while the browser issuing disable keeps working.
      const otherChallenge = (
        await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.35')
      ).body;
      const otherVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: otherChallenge.challenge, code: regeneratedCodes[0]},
        ip: '198.51.100.35',
      });
      const otherSession = sessionCookieFrom(otherVerify.response);
      requireCondition(otherVerify.status === 200 && otherSession, 'could not create second owner session');

      const disable = await api('/api/auth/2fa/disable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD, code: validStepUp},
      });
      const freshOwnerCookie = sessionCookieFrom(disable.response);
      check(
        'disable with password + valid TOTP -> 200 {ok:true}',
        disable.status === 200 && disable.body?.ok === true,
        JSON.stringify({status: disable.status, body: disable.body}),
      );
      const statusAfterDisable = await api('/api/auth/2fa/status', {cookie: freshOwnerCookie});
      check(
        'status is disabled and the 2FA row + challenges are gone',
        statusAfterDisable.status === 200 &&
          statusAfterDisable.body?.enabled === false &&
          statusAfterDisable.body?.pending === false &&
          totpRow(ownerRow.id) === undefined &&
          challengeCount(ownerRow.id) === 0,
        JSON.stringify({status: statusAfterDisable.body, challengeCount: challengeCount(ownerRow.id)}),
      );

      const freshMe = await api('/api/me', {cookie: freshOwnerCookie});
      const oldMe = await api('/api/me', {cookie: ownerCookie});
      const otherMe = await api('/api/me', {cookie: otherSession});
      check(
        'disable keeps this browser signed in (fresh session) and revokes every other session',
        freshMe.status === 200 &&
          includeOwner(freshMe.body) &&
          oldMe.status === 401 &&
          otherMe.status === 401,
        JSON.stringify({fresh: freshMe.status, old: oldMe.status, other: otherMe.status}),
      );
      function includeOwner(body) {
        return body?.email === OWNER_EMAIL;
      }
      ownerCookie = freshOwnerCookie;

      const normalAgain = await passwordLogin(OWNER_EMAIL, OWNER_PASSWORD, '198.51.100.36');
      check(
        'after disable, login is password-only again (no challenge)',
        normalAgain.status === 200 &&
          normalAgain.body?.twoFactorRequired === undefined &&
          normalAgain.body?.email === OWNER_EMAIL &&
          typeof normalAgain.cookie === 'string',
        JSON.stringify({status: normalAgain.status, body: normalAgain.body}),
      );
      ownerCookie = normalAgain.cookie;

      const disableAgain = await api('/api/auth/2fa/disable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD, code: '000000'},
      });
      check(
        'disable when not enabled -> 409 not_enabled',
        disableAgain.status === 409 && disableAgain.body?.error === 'not_enabled',
        JSON.stringify({status: disableAgain.status, body: disableAgain.body}),
      );
    }

    // =========================================================================
    stage = 're-enable';
    console.log('\n[7] Re-enrol, then disable with a recovery code (accepted alternative to TOTP)');
    // =========================================================================
    {
      const reSetup = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD},
      });
      requireCondition(reSetup.status === 200, `re-setup failed: ${JSON.stringify(reSetup.body)}`);
      const reEnable = await enableWithTotp(ownerRow.id, reSetup.body.secret, ownerCookie, '198.51.100.41');
      requireCondition(reEnable.status === 200, `re-enable failed: ${JSON.stringify(reEnable.body)}`);
      const reDisable = await api('/api/auth/2fa/disable', {
        method: 'POST',
        cookie: ownerCookie,
        body: {password: OWNER_PASSWORD, code: reSetup.body.recoveryCodes[3]},
      });
      const reCookie = sessionCookieFrom(reDisable.response);
      check(
        'disable accepts a recovery code (password + recovery code) -> 200 and removes 2FA',
        reDisable.status === 200 &&
          reDisable.body?.ok === true &&
          typeof reCookie === 'string' &&
          totpRow(ownerRow.id) === undefined,
        JSON.stringify({status: reDisable.status, body: reDisable.body}),
      );
      ownerCookie = reCookie ?? ownerCookie;
    }

    // =========================================================================
    stage = 'admin-reset';
    console.log('\n[8] Admin reset: owner protection, self-reset, sessions revoked, credentials kept');
    // =========================================================================
    {
      // Enrol the victim, open a session, and mint an app password to keep.
      const victimLogin = await passwordLogin(victimAccount.email, VICTIM_PASSWORD, '198.51.100.51');
      requireCondition(victimLogin.status === 200 && victimLogin.cookie, `victim login failed: ${JSON.stringify(victimLogin.body)}`);
      const victimSetup = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: victimLogin.cookie,
        body: {password: VICTIM_PASSWORD},
      });
      requireCondition(victimSetup.status === 200, `victim setup failed: ${JSON.stringify(victimSetup.body)}`);
      const victimEnable = await enableWithTotp(victimAccount.id, victimSetup.body.secret, victimLogin.cookie, '198.51.100.51');
      requireCondition(victimEnable.status === 200, `victim enable failed: ${JSON.stringify(victimEnable.body)}`);

      const victimChallenge = (
        await passwordLogin(victimAccount.email, VICTIM_PASSWORD, '198.51.100.52')
      ).body;
      requireCondition(victimChallenge?.twoFactorRequired === true, 'victim login did not require 2FA');
      const victimCode = await loginTotp(victimAccount.id, victimSetup.body.secret);
      const victimVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: victimChallenge.challenge, code: victimCode.code},
        ip: '198.51.100.52',
      });
      const victimCookie = sessionCookieFrom(victimVerify.response);
      requireCondition(victimVerify.status === 200 && victimCookie, `victim 2FA login failed: ${JSON.stringify(victimVerify.body)}`);

      const victimAppPassword = await api('/api/app-passwords', {
        method: 'POST',
        cookie: victimCookie,
        body: {label: 'Phone (kept through reset)'},
        ip: '198.51.100.52',
      });
      requireCondition(victimAppPassword.status === 201, `victim app password failed: ${JSON.stringify(victimAppPassword.body)}`);

      // Admin UI data: /api/accounts carries twoFactorEnabled.
      const accountsBefore = await api('/api/accounts', {cookie: ownerCookie});
      const victimSummaryBefore = accountsBefore.body?.items?.find(item => item.id === victimAccount.id);
      check(
        'GET /api/accounts reports twoFactorEnabled:true for the enrolled account',
        accountsBefore.status === 200 && victimSummaryBefore?.twoFactorEnabled === true,
        JSON.stringify(victimSummaryBefore),
      );

      const memberReset = await api(`/api/admin/accounts/${victimAccount.id}/2fa/reset`, {
        method: 'POST',
        cookie: memberCookie,
        body: {},
        ip: '198.51.100.53',
      });
      check(
        'a member may not reset 2FA -> 403 forbidden',
        memberReset.status === 403 && memberReset.body?.error === 'forbidden',
        JSON.stringify({status: memberReset.status, body: memberReset.body}),
      );

      const adminResetOwner = await api(`/api/admin/accounts/${ownerRow.id}/2fa/reset`, {
        method: 'POST',
        cookie: adminCookie,
        body: {},
        ip: '198.51.100.53',
      });
      check(
        'a non-owner admin cannot reset the owner account -> 403 owner_protected',
        adminResetOwner.status === 403 && adminResetOwner.body?.error === 'owner_protected',
        JSON.stringify({status: adminResetOwner.status, body: adminResetOwner.body}),
      );

      const ownerSelfReset = await api(`/api/admin/accounts/${ownerRow.id}/2fa/reset`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
        ip: '198.51.100.53',
      });
      check(
        'self-reset through the admin endpoint is refused for the owner -> 403 self_reset_forbidden',
        ownerSelfReset.status === 403 && ownerSelfReset.body?.error === 'self_reset_forbidden',
        JSON.stringify({status: ownerSelfReset.status, body: ownerSelfReset.body}),
      );

      const adminSelfReset = await api(`/api/admin/accounts/${adminAccount.id}/2fa/reset`, {
        method: 'POST',
        cookie: adminCookie,
        body: {},
        ip: '198.51.100.53',
      });
      check(
        'self-reset through the admin endpoint is refused for an admin -> 403 self_reset_forbidden',
        adminSelfReset.status === 403 && adminSelfReset.body?.error === 'self_reset_forbidden',
        JSON.stringify({status: adminSelfReset.status, body: adminSelfReset.body}),
      );

      const ownerResetVictim = await api(`/api/admin/accounts/${victimAccount.id}/2fa/reset`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
        ip: '198.51.100.54',
      });
      check(
        'owner resets a non-owner: 200 {ok:true, hadTwoFactor:true, wasEnabled:true, sessionsRevoked>=1}',
        ownerResetVictim.status === 200 &&
          ownerResetVictim.body?.ok === true &&
          ownerResetVictim.body?.id === victimAccount.id &&
          ownerResetVictim.body?.email === victimAccount.email &&
          ownerResetVictim.body?.hadTwoFactor === true &&
          ownerResetVictim.body?.wasEnabled === true &&
          ownerResetVictim.body?.sessionsRevoked >= 1,
        JSON.stringify({status: ownerResetVictim.status, body: ownerResetVictim.body}),
      );

      const victimRowAfter = totpRow(victimAccount.id);
      const victimChallengesAfter = challengeCount(victimAccount.id);
      const victimMeAfter = await api('/api/me', {cookie: victimCookie});
      check(
        'reset deletes the enrolment + challenges and revokes the target session',
        victimRowAfter === undefined &&
          victimChallengesAfter === 0 &&
          victimMeAfter.status === 401,
        JSON.stringify({row: victimRowAfter, challenges: victimChallengesAfter, me: victimMeAfter.status}),
      );

      const resetAgain = await api(`/api/admin/accounts/${victimAccount.id}/2fa/reset`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
        ip: '198.51.100.54',
      });
      check(
        'reset is idempotent for an account without 2FA -> 200 hadTwoFactor:false, sessionsRevoked:0',
        resetAgain.status === 200 &&
          resetAgain.body?.ok === true &&
          resetAgain.body?.hadTwoFactor === false &&
          resetAgain.body?.wasEnabled === false &&
          resetAgain.body?.sessionsRevoked === 0,
        JSON.stringify({status: resetAgain.status, body: resetAgain.body}),
      );

      const victimPasswordLogin = await passwordLogin(victimAccount.email, VICTIM_PASSWORD, '198.51.100.55');
      check(
        'after reset the target signs in with its unchanged password and no second factor',
        victimPasswordLogin.status === 200 &&
          victimPasswordLogin.body?.twoFactorRequired === undefined &&
          typeof victimPasswordLogin.cookie === 'string',
        JSON.stringify({status: victimPasswordLogin.status, body: victimPasswordLogin.body}),
      );
      const victimAppList = await api('/api/app-passwords', {
        cookie: victimPasswordLogin.cookie,
        ip: '198.51.100.55',
      });
      check(
        'reset keeps the target password and app passwords (only sessions + 2FA are cleared)',
        victimAppList.status === 200 &&
          victimAppList.body?.items?.some(item => item.label === 'Phone (kept through reset)'),
        JSON.stringify(victimAppList.body),
      );

      const accountsAfter = await api('/api/accounts', {cookie: ownerCookie});
      const victimSummaryAfter = accountsAfter.body?.items?.find(item => item.id === victimAccount.id);
      check(
        'GET /api/accounts reports twoFactorEnabled:false after the reset',
        victimSummaryAfter?.twoFactorEnabled === false,
        JSON.stringify(victimSummaryAfter),
      );

      // A non-owner admin can reset a member too (only the owner is protected).
      const adminResetVictim = await api(`/api/admin/accounts/${victimAccount.id}/2fa/reset`, {
        method: 'POST',
        cookie: adminCookie,
        body: {},
        ip: '198.51.100.56',
      });
      check(
        'a non-owner admin may reset a non-owner account -> 200 {ok:true}',
        adminResetVictim.status === 200 && adminResetVictim.body?.ok === true,
        JSON.stringify({status: adminResetVictim.status, body: adminResetVictim.body}),
      );
    }

    // =========================================================================
    stage = 'no-bypass';
    console.log('\n[9] Password set / reset link never bypass 2FA; mustChangePassword survives');
    // =========================================================================
    {
      // Create resetvictim, admin sets a temporary password (first_login=1).
      const tempPassword = 'temp-pass-1234';
      await adminSetPassword(ownerCookie, resetVictim.id, tempPassword);
      const tempLogin = await passwordLogin(resetVictim.email, tempPassword, '198.51.100.61');
      check(
        'admin-set temporary password still returns mustChangePassword:true on password-only login',
        tempLogin.status === 200 && tempLogin.body?.mustChangePassword === true && typeof tempLogin.cookie === 'string',
        JSON.stringify({status: tempLogin.status, body: tempLogin.body}),
      );

      // Enrol 2FA for resetvictim while signed in.
      const rvSetup = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: tempLogin.cookie,
        body: {password: tempPassword},
      });
      requireCondition(rvSetup.status === 200, `resetvictim setup failed: ${JSON.stringify(rvSetup.body)}`);
      const rvEnable = await enableWithTotp(resetVictim.id, rvSetup.body.secret, tempLogin.cookie, '198.51.100.61');
      requireCondition(rvEnable.status === 200, `resetvictim enable failed: ${JSON.stringify(rvEnable.body)}`);

      // Choose a real password via the forced-change endpoint.
      const chosenPassword = 'chosen-pass-1234';
      const forcedChange = await api('/api/admin/accounts/me/password', {
        method: 'POST',
        cookie: tempLogin.cookie,
        body: {oldPassword: tempPassword, newPassword: chosenPassword},
        ip: '198.51.100.61',
      });
      check(
        'forced password change (self, oldPassword) works with 2FA enabled',
        forcedChange.status === 200 && forcedChange.body?.ok === true,
        JSON.stringify({status: forcedChange.status, body: forcedChange.body}),
      );

      // Admin sets ANOTHER temporary password: sessions end, first_login=1,
      // 2FA remains. The next login must still pass the second step and must
      // report mustChangePassword after it.
      const tempPassword2 = 'temp-pass-5678';
      await adminSetPassword(ownerCookie, resetVictim.id, tempPassword2);
      check(
        'admin password set keeps the 2FA enrolment (cannot reset it away)',
        totpRow(resetVictim.id)?.enabled === 1,
        JSON.stringify(totpRow(resetVictim.id)),
      );

      const temp2Login = await passwordLogin(resetVictim.email, tempPassword2, '198.51.100.62');
      check(
        'login with admin-set temp password + 2FA -> challenge, no session, no mustChange leak',
        temp2Login.status === 200 &&
          temp2Login.body?.twoFactorRequired === true &&
          temp2Login.body?.mustChangePassword === undefined &&
          typeof temp2Login.cookie !== 'string',
        JSON.stringify({status: temp2Login.status, body: temp2Login.body}),
      );

      const rvCode = await loginTotp(resetVictim.id, rvSetup.body.secret);
      const rvVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: temp2Login.body.challenge, code: rvCode.code},
        ip: '198.51.100.62',
      });
      const rvSession = sessionCookieFrom(rvVerify.response);
      check(
        'valid TOTP after admin password set returns mustChangePassword:true (forced change still runs)',
        rvVerify.status === 200 &&
          rvVerify.body?.mustChangePassword === true &&
          typeof rvSession === 'string' &&
          typeof rvVerify.body?.twoFactorRequired === 'undefined',
        JSON.stringify({status: rvVerify.status, body: rvVerify.body}),
      );
      const rvMe = await api('/api/me', {cookie: rvSession});
      check(
        '/api/me stays 403 password_change_required until the new password is chosen',
        rvMe.status === 403 && rvMe.body?.error === 'password_change_required',
        JSON.stringify({status: rvMe.status, body: rvMe.body}),
      );

      // Reset link: the new password is stored, but redemption must not start
      // a session while 2FA is enabled.
      const resetLink = await api(`/api/admin/accounts/${resetVictim.id}/password-reset`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
        ip: '198.51.100.63',
      });
      requireCondition(resetLink.status === 201 && resetLink.body?.token, `reset link failed: ${JSON.stringify(resetLink.body)}`);
      const resetPassword = 'reset-pass-1234';
      const redeem = await api('/api/auth/reset-password', {
        method: 'POST',
        body: {token: resetLink.body.token, password: resetPassword},
        ip: '198.51.100.63',
      });
      check(
        'reset-link redemption with 2FA -> {twoFactorRequired:true, challenge}, NO session cookie',
        redeem.status === 200 &&
          redeem.body?.twoFactorRequired === true &&
          typeof redeem.body?.challenge === 'string' &&
          !hasSessionCookie(redeem.response) &&
          redeem.body?.id === undefined,
        JSON.stringify({status: redeem.status, body: redeem.body, cookie: hasSessionCookie(redeem.response)}),
      );
      const oldSessionAfterReset = await api('/api/me', {cookie: rvSession});
      check(
        'reset-link redemption revokes the target sessions (old forced-change session -> 401)',
        oldSessionAfterReset.status === 401,
        JSON.stringify(oldSessionAfterReset.body),
      );

      const redeemCode = await loginTotp(resetVictim.id, rvSetup.body.secret);
      const redeemVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: redeem.body.challenge, code: redeemCode.code},
        ip: '198.51.100.64',
      });
      const redeemSession = sessionCookieFrom(redeemVerify.response);
      check(
        'the reset-link challenge still requires the TOTP; success starts the session',
        redeemVerify.status === 200 &&
          redeemVerify.body?.email === resetVictim.email &&
          redeemVerify.body?.mustChangePassword === false &&
          typeof redeemSession === 'string',
        JSON.stringify({status: redeemVerify.status, body: redeemVerify.body}),
      );
      const redeemMe = await api('/api/me', {cookie: redeemSession});
      check('the session from the reset-link 2FA step works (/api/me -> 200)', redeemMe.status === 200 && redeemMe.body?.email === resetVictim.email, JSON.stringify(redeemMe.body));

      const oldPasswordLogin = await passwordLogin(resetVictim.email, tempPassword2, '198.51.100.65');
      check(
        'the old temporary password no longer signs in after the reset',
        oldPasswordLogin.status === 401 && oldPasswordLogin.body?.error === 'invalid_credentials',
        JSON.stringify({status: oldPasswordLogin.status, body: oldPasswordLogin.body}),
      );
      const newPasswordLogin = await passwordLogin(resetVictim.email, resetPassword, '198.51.100.66');
      check(
        'the reset password is accepted at login and still asks for the second factor',
        newPasswordLogin.status === 200 &&
          newPasswordLogin.body?.twoFactorRequired === true &&
          typeof newPasswordLogin.cookie !== 'string',
        JSON.stringify({status: newPasswordLogin.status, body: newPasswordLogin.body}),
      );

      // --- invite redemption follows the same rule ---------------------------
      const inviteTemp = 'invite-temp-1234';
      const inviteChosen = 'invite-chosen-1234';
      await adminSetPassword(ownerCookie, inviteVictim.id, inviteTemp);
      db.prepare('UPDATE accounts SET first_login = 0 WHERE id = ?').run(inviteVictim.id);
      const ivLogin = await passwordLogin(inviteVictim.email, inviteTemp, '198.51.100.67');
      requireCondition(ivLogin.status === 200 && ivLogin.cookie, `invitevictim login failed: ${JSON.stringify(ivLogin.body)}`);
      const ivSetup = await api('/api/auth/2fa/setup', {
        method: 'POST',
        cookie: ivLogin.cookie,
        body: {password: inviteTemp},
      });
      requireCondition(ivSetup.status === 200, `invitevictim setup failed: ${JSON.stringify(ivSetup.body)}`);
      const ivEnable = await enableWithTotp(inviteVictim.id, ivSetup.body.secret, ivLogin.cookie, '198.51.100.67');
      requireCondition(ivEnable.status === 200, `invitevictim enable failed: ${JSON.stringify(ivEnable.body)}`);

      const inviteLink = await api(`/api/admin/accounts/${inviteVictim.id}/invite`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {},
        ip: '198.51.100.68',
      });
      requireCondition(inviteLink.status === 201 && inviteLink.body?.token, `invite link failed: ${JSON.stringify(inviteLink.body)}`);
      const inviteRedeem = await api('/api/auth/accept-invite', {
        method: 'POST',
        body: {token: inviteLink.body.token, password: inviteChosen},
        ip: '198.51.100.68',
      });
      check(
        'invite redemption with 2FA -> {twoFactorRequired:true, challenge}, NO session cookie',
        inviteRedeem.status === 200 &&
          inviteRedeem.body?.twoFactorRequired === true &&
          typeof inviteRedeem.body?.challenge === 'string' &&
          !hasSessionCookie(inviteRedeem.response) &&
          inviteRedeem.body?.id === undefined,
        JSON.stringify({status: inviteRedeem.status, body: inviteRedeem.body, cookie: hasSessionCookie(inviteRedeem.response)}),
      );
      const ivCode = await loginTotp(inviteVictim.id, ivSetup.body.secret);
      const ivVerify = await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: {challenge: inviteRedeem.body.challenge, code: ivCode.code},
        ip: '198.51.100.69',
      });
      const ivSession = sessionCookieFrom(ivVerify.response);
      check(
        'the invite challenge completes with TOTP and yields a working session',
        ivVerify.status === 200 &&
          ivVerify.body?.email === inviteVictim.email &&
          typeof ivSession === 'string' &&
          (await api('/api/me', {cookie: ivSession})).status === 200,
        JSON.stringify({status: ivVerify.status, body: ivVerify.body}),
      );
    }

    // =========================================================================
    stage = 'worker';
    if (process.env.SKIP_WORKER_BUILD !== '1') {
      console.log('\n[10] Worker build (pnpm build:worker)');
      const build = spawnSync('pnpm', ['build:worker'], {
        cwd: APP_DIR,
        env: {...process.env},
        encoding: 'utf8',
        timeout: 180000,
      });
      const output = `${build.stdout ?? ''}\n${build.stderr ?? ''}`;
      check(
        'pnpm build:worker exits 0 (2FA code bundles for Workers)',
        build.status === 0,
        output.slice(-1500),
      );
      check(
        'worker bundle was written to dist/worker',
        existsSync(path.join(APP_DIR, 'dist/worker')),
        'dist/worker missing',
      );
    } else {
      console.log('\n[10] Worker build skipped (SKIP_WORKER_BUILD=1)');
    }
  } catch (error) {
    failures.push(`[${stage}] ${error?.stack ?? error}`);
    console.error(`\nFAILED at stage ${stage}:`, error);
    if (serverLog) console.error('--- server log tail ---\n' + serverLog.slice(-6000));
  } finally {
    try {
      db?.close();
    } catch {
      // already closed
    }
    child.kill('SIGTERM');
    const exit = await Promise.race([exited, sleep(5000).then(() => ({timeout: true}))]);
    if (exit?.timeout) child.kill('SIGKILL');
    rmSync(DATA_DIR, {recursive: true, force: true});
  }

  console.log('');
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} check(s) failed`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log('All 2FA smoke checks passed.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
