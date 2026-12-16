# IMAP

DinoMail ships a self-contained IMAP4rev1 server so Apple Mail, iPhone and any
other IMAP client can read the local mail store directly — no external IMAP
provider involved. It runs in the Node runtime only (it uses `node:sqlite`),
over the same SQLite file as the web UI and inbound SMTP.

Source layout:

| File | Role |
| --- | --- |
| `app/src/server/mail/imap.ts` | listeners (implicit TLS / plain / STARTTLS), command dispatch, mailboxes, FETCH, STORE, SEARCH, APPEND, MOVE, EXPUNGE, IDLE, CONDSTORE, QRESYNC, STARTTLS |
| `app/src/server/mail/imap/parser.ts` | command framing (literals) and argument tokenizer |
| `app/src/server/mail/auth-rate-limit.ts` | shared in-memory auth-failure throttle (IMAP + SMTP submission) |
| `app/src/server/mail/connection-limit.ts` | per-IP connection caps for the raw-TCP mail listeners |
| `app/src/server/mail/imap/mime.ts` | MIME parser over the stored raw message |
| `app/src/server/mail/imap/envelope.ts` | RFC 3501 ENVELOPE + date formatting |
| `app/src/server/mail/imap/bodystructure.ts` | BODY / BODYSTRUCTURE |
| `app/src/server/mail/imap/sort.ts` | RFC 5256 SORT and THREAD (ORDEREDSUBJECT / REFERENCES) |
| `app/src/server/mail/imap/condstore.ts` | RFC 7162 CONDSTORE mod-sequence tables and helpers |
| `app/src/server/mail/imap/qresync.ts` | RFC 7162 QRESYNC per-mailbox expunge history (UID + mod-sequence) |

Every IMAP connection serves exactly the account it authenticates, using that
account's web password or a revocable **app password** (Admin → App passwords).
`LOGIN` and `AUTHENTICATE PLAIN` (with `SASL-IR`, which Apple Mail uses) are
supported; other `AUTHENTICATE` mechanisms are not implemented. When a
certificate is configured, both are refused until the connection has upgraded
with STARTTLS or arrived over implicit TLS (see [TLS](#tls)).

## Capabilities

The greeting and the `CAPABILITY` response advertise:

```
IMAP4rev1 UIDPLUS MOVE IDLE NAMESPACE UNSELECT ID SORT
THREAD=ORDEREDSUBJECT THREAD=REFERENCES CONDSTORE ENABLE SPECIAL-USE LITERAL+
[QRESYNC] [AUTH=PLAIN SASL-IR] [LOGINDISABLED] [STARTTLS]
```

`QRESYNC` is only advertised when the expunge-history side table can be
created; otherwise the server degrades to the CONDSTORE-only behaviour
described below.

`AUTH=PLAIN SASL-IR` is only advertised in the non-authenticated state on a
connection that is already protected (implicit TLS or after STARTTLS), or when
no certificate is configured (plaintext dev mode). On a STARTTLS-capable plain
listener before the upgrade, the server advertises `LOGINDISABLED` instead and
refuses `LOGIN`/`AUTHENTICATE` with `NO [PRIVACYREQUIRED] Use STARTTLS`.

`STARTTLS` is only present on a plain listener with a configured certificate,
and only before the TLS handshake.

| Capability | Status | Notes |
| --- | --- | --- |
| IMAP4rev1 | yes | LIST/SELECT/FETCH/STORE/SEARCH/APPEND/COPY/EXPUNGE/CLOSE/CHECK/NOOP/LOGOUT/NAMESPACE |
| UIDPLUS | yes | `APPENDUID`, `COPYUID`, `UID EXPUNGE` |
| MOVE | yes | messages are copied then expunged; `COPYUID` returned |
| IDLE | yes | 1 s poll of the selected mailbox; unsolicited `EXISTS`/`EXPUNGE` |
| NAMESPACE | yes | flat namespace, delimiter `/` |
| UNSELECT | yes | |
| ID | yes | server name/version/vendor |
| ENABLE | yes | `CONDSTORE` and `QRESYNC` (QRESYNC implies CONDSTORE) |
| SORT | yes | `ARRIVAL`, `DATE`, `FROM`, `SIZE`, `SUBJECT`, each with `REVERSE`; `UID SORT` |
| THREAD=ORDEREDSUBJECT, THREAD=REFERENCES | yes | RFC 5256 base-subject rules, references graph; `UID THREAD` |
| CONDSTORE | yes (subset) | `MODSEQ`, `HIGHESTMODSEQ`, `CHANGEDSINCE`, `STORE UNCHANGEDSINCE` + `MODIFIED`, `ENABLE CONDSTORE` |
| STARTTLS | yes (when configured) | plain listener only, rejected without a certificate |
| LOGINDISABLED | yes (when configured) | advertised pre-TLS on a STARTTLS-capable listener; cleared after the upgrade |
| LITERAL+ | yes | non-synchronizing literals; still bounded by the pre-auth/post-auth literal caps |
| SPECIAL-USE | yes | `\Sent`, `\Drafts`, `\Archive`, `\Junk`, `\Trash` on `LIST` |
| QRESYNC / VANISHED | yes | `ENABLE QRESYNC`, `SELECT/EXAMINE (QRESYNC …)`, `VANISHED`/`VANISHED (EARLIER)`, `UID FETCH … (CHANGEDSINCE n VANISHED)`; see [QRESYNC](#qresync-rfc-7162-32) |
| UTF8=ACCEPT / UTF-8 mailbox names | no | mailbox names are ASCII (`Inbox`, `Sent`, `Drafts`, `Archive`, `Trash`, custom names) |
| I18NLEVEL=1 | not advertised | SORT/THREAD string order is case-insensitive Unicode code-unit order |
| AUTH=PLAIN, SASL-IR, LOGIN | yes | `LOGIN` and `AUTHENTICATE PLAIN` (with or without initial response); other mechanisms return `NO [AUTHENTICATIONFAILED]` |
| COMPRESS, QUOTA, ACL, METADATA, THREAD other algorithms | no | |

## TLS

Two transports are supported; the server picks one (or both) from the
environment. The certificate is a PEM key/cert pair:

| Variable | Meaning |
| --- | --- |
| `IMAP_PORT` | IMAP listener port (dev default `1143`; production `993` for IMAPS, `143` for STARTTLS) |
| `IMAP_TLS_KEY` | path to the PEM private key (optional) |
| `IMAP_TLS_CERT` | path to the PEM certificate/chain (optional) |
| `IMAP_TLS_MODE` | `implicit` (default when a cert is configured), `starttls`, `both`, `off` |
| `IMAP_TLS_PORT` | implicit TLS port used by `both` (default `993`) |
| `IMAP_STARTTLS` | friendly alias: `1`/`true` means `IMAP_TLS_MODE=starttls` |

Behaviour by mode:

| Mode | Listener | STARTTLS | Use it for |
| --- | --- | --- | --- |
| `implicit` (default) | TLS from the first byte on `IMAP_PORT` | no (already TLS) | classic IMAPS on 993, simplest Apple Mail setup |
| `starttls` | plain TCP on `IMAP_PORT` | advertised, upgraded on `STARTTLS` | port 143 with opportunistic/required STARTTLS |
| `both` | plain+STARTTLS on `IMAP_PORT`, implicit TLS on `IMAP_TLS_PORT` | yes on the plain port | serve 143 and 993 from one process |
| `off` | plain TCP, no TLS even with certs | no | localhost/dev |

Notes:

- With no `IMAP_TLS_KEY`/`IMAP_TLS_CERT`, IMAP is plain TCP and `STARTTLS` is
  neither advertised nor accepted (`NO [UNAVAILABLE]`).
- A configured but unreadable key/cert fails startup on purpose: silently
  falling back to plaintext would expose credentials.
- `STARTTLS` is only valid before authentication and only once. After the
  tagged `OK` the server sends nothing until the TLS handshake, so clients that
  check for plaintext injection (as imapflow does) accept it. Capabilities are
  recomputed after the upgrade — `STARTTLS` is no longer advertised, and
  `AUTH=PLAIN SASL-IR` replaces `LOGINDISABLED`.
- **Credentials are refused on a plaintext STARTTLS listener.** When a
  certificate is configured, a connection that has not upgraded (or did not
  arrive over implicit TLS) advertises `LOGINDISABLED` and no
  `AUTH=PLAIN`/`SASL-IR`; `LOGIN` and `AUTHENTICATE` answer
  `NO [PRIVACYREQUIRED] Use STARTTLS`. Implicit TLS (993) and post-STARTTLS
  connections authenticate normally. Apple Mail uses 993 or upgrades 143 first.
- With **no certificate** (or `IMAP_TLS_MODE=off`), the server keeps the
  plaintext dev/localhost behaviour: `AUTH=PLAIN SASL-IR` is advertised and
  `LOGIN` works without TLS. The same applies to a STARTTLS-capable listener
  when the certificate could not be loaded (mode falls back to `off`).
- The TLS handshake after `STARTTLS` (and the implicit TLS handshake) has a
  30-second deadline; unauthenticated plaintext sockets get the pre-auth
  timeout described under [Security limits and throttling](#security-limits-and-throttling).

Example — IMAPS on 993 (Apple Mail default):

```bash
IMAP_PORT=993
IMAP_TLS_KEY=/etc/morrow/imap.key
IMAP_TLS_CERT=/etc/morrow/imap.crt
# IMAP_TLS_MODE=implicit is the default
```

Example — STARTTLS on 143 and IMAPS on 993 from one process:

```bash
IMAP_PORT=143
IMAP_TLS_PORT=993
IMAP_TLS_KEY=/etc/morrow/imap.key
IMAP_TLS_CERT=/etc/morrow/imap.crt
IMAP_TLS_MODE=both
```

## Submission TLS (SMTP for Apple Mail)

The authenticated submission listener (`submission.ts`) uses the same certificate
model as IMAP. With a certificate configured it offers STARTTLS on
`SUBMISSION_PORT` (587 in production) and a second implicit-TLS listener on
`SUBMISSION_TLS_PORT` (465), which is what Apple Mail expects for outgoing mail.
Without a certificate it keeps the old plaintext behaviour for localhost/private
networks.

| Variable | Meaning |
| --- | --- |
| `SUBMISSION_PORT` | plain/STARTTLS submission listener (dev `2587`; production `587`) |
| `SUBMISSION_TLS_KEY` / `SUBMISSION_TLS_CERT` | PEM pair; fall back to `IMAP_TLS_KEY`/`IMAP_TLS_CERT` so one mail-hostname certificate covers IMAP and submission |
| `SUBMISSION_TLS_MODE` | `both` (default with a cert: STARTTLS on `SUBMISSION_PORT` + implicit TLS on `SUBMISSION_TLS_PORT`), `starttls`, `implicit` (implicit TLS only; no plaintext listener), `off` |
| `SUBMISSION_TLS_PORT` | implicit-TLS port used by `both`/`implicit` (default `465`) |
| `SMTP_TLS_KEY` / `SMTP_TLS_CERT` | optional cert for the inbound listener on port 25; it advertises STARTTLS but never requires it (fall back to IMAP certs too) |

Notes:

- When TLS is available, AUTH is refused before the upgrade (`allowInsecureAuth`
  is off, plus a defensive check in `onAuth`), so credentials never cross the
  network in clear text. Clients that skip STARTTLS get a `538` reply instead
  of a login prompt.
- In `implicit` mode the plaintext listener is **not started at all**: a port
  that cannot upgrade must never accept credentials. Only
  `SUBMISSION_TLS_PORT` (465) listens; clients must use implicit TLS. `both`
  keeps 587 for STARTTLS and 465 for implicit TLS; `starttls` serves only the
  STARTTLS listener.
- Without certificates the listener allows plaintext AUTH, as before, and logs
  `no STARTTLS`. A configured but unreadable certificate is treated as absent
  and logged; the listener stays plain rather than failing startup.
- Submitted mail is sent through the configured outbound provider (`resend`,
  `smtp`, `local`) and the Sent copy is stored in the **authenticated account's**
  Sent folder, with the account's email as From — so Resend sees the account
  address as sender, and multi-account Apple Mail installations keep their own
  Sent.

Example — 587 STARTTLS + 465 implicit TLS, reusing the IMAP certificate:

```bash
IMAP_PORT=143
IMAP_TLS_PORT=993
IMAP_TLS_MODE=both
IMAP_TLS_KEY=/etc/morrow/mail.key
IMAP_TLS_CERT=/etc/morrow/mail.crt

SUBMISSION_PORT=587
SUBMISSION_TLS_PORT=465
SUBMISSION_TLS_MODE=both        # SUBMISSION_TLS_KEY/CERT fall back to IMAP_TLS_*
SMTP_IN_PORT=25
SMTP_TLS_KEY=/etc/morrow/mail.key
SMTP_TLS_CERT=/etc/morrow/mail.crt
```

## Security limits and throttling

The mail listeners are reachable from the internet, so they bound
authentication attempts, connections and protocol frame sizes. Counters are
process-local (one process owns the SQLite store) and reset on restart. Every
limit has a default and, where useful, an environment override.

### Authentication brute-force throttle

`mail/auth-rate-limit.ts` is shared by IMAP (`LOGIN` / `AUTHENTICATE PLAIN`) and
SMTP submission (`AUTH PLAIN` / `LOGIN`):

| Counter | Key | Limit | First lockout |
| --- | --- | --- | --- |
| Per account | remote IP + normalised username | 10 failures / 5 min | 5 min |
| Per source | remote IP (all usernames) | 50 failures / 5 min | 5 min |

- Reaching a limit locks the key. Lockouts double on each subsequent lockout
  for the same key (5, 10, 20, 40 min … capped at 1 hour). A successful
  authentication clears both the IP+username and the IP counters (including the
  lockout level).
- Locked attempts are refused before any scrypt verification runs: IMAP answers
  `NO [UNAVAILABLE] Too many failed attempts`; SMTP submission answers
  `454 4.7.0 Too many failed authentication attempts, try again later`. A
  correct password is also refused while the key is locked; attempts during a
  lockout do not extend it.
- The key is shared across protocols: an IMAP lockout also blocks submission for
  the same IP + username, and vice versa. Unknown usernames and wrong passwords
  produce the same generic error (and the same hashing cost).
- `AUTH_DISABLED=1` (the dev-only IMAP bypass) skips the limiter along with
  password verification; never set it on an internet-facing deployment.
- There is no Redis/SQLite backing: a restart clears the counters, and multiple
  processes would count separately (not supported — one process owns
  `MAIL_DB_PATH`).

### IMAP connection, timeout and framing limits

| Limit | Default | Override | Behaviour when exceeded |
| --- | --- | --- | --- |
| Total connections | 200 | `IMAP_MAX_CONNECTIONS` | `* BYE [UNAVAILABLE] Too many connections`, then close (Node's hard cap is one above so the first excess gets the BYE) |
| Concurrent connections per IP | 12 | `IMAP_MAX_CONNECTIONS_PER_IP` | `* BYE [UNAVAILABLE] Too many connections`, then close |
| Unauthenticated lifetime | 90 s | `IMAP_PREAUTH_TIMEOUT_MS` | `* BYE [UNAVAILABLE] Pre-authentication timeout`, then close |
| STARTTLS / implicit TLS handshake | 30 s | — | socket destroyed |
| Command line length | 128 KiB | `IMAP_MAX_LINE_BYTES` | `* BAD Command line too long`, then close |
| Literal size before authentication | 8 KiB | `IMAP_MAX_LITERAL_PREAUTH_BYTES` | tagged `BAD Literal too large`, then close |
| Literal size after authentication | 32 MiB | `IMAP_MAX_LITERAL_BYTES` | tagged `BAD Literal too large`, then close |

- The total and per-IP caps are shared by the plain/STARTTLS and implicit-TLS
  listeners. Apple Mail normally holds several connections (typically 4-6), so
  12 leaves headroom; a connection above either cap is rejected with the same
  `BYE` before the IMAP session starts (on implicit TLS the `BYE` is sent
  inside TLS). `net.Server.maxConnections` is set one above the total cap so the
  first excess connection can be answered cleanly; anything beyond is dropped.
- The pre-auth deadline starts at connect, restarts when a STARTTLS handshake
  completes, and is cleared on successful authentication. Established and IDLE
  connections have no idle timeout (Apple Mail keeps IDLE open).
- Literal caps are checked at the `{n}` marker **before** any literal bytes are
  retained. The connection closes after the tagged `BAD` (or untagged `* BAD`
  when no safe tag can be echoed), so bytes a client already pipelined cannot
  desynchronise the stream. Before authentication only small literals (LOGIN
  arguments etc.) are accepted; after authentication the cap rises to 32 MiB so
  normal `APPEND`s work (SMTP accepts up to 25 MiB; attachment parsing caps at
  25 MiB).
- Pipelined command bursts are capped at 512 queued commands; beyond that the
  connection gets `* BYE [UNAVAILABLE] Too many pipelined commands`.
- Pathologically nested parenthesized argument lists are refused as malformed
  (`* BAD Malformed command`, then close) instead of recursing, and SEARCH
  `NOT`/`OR`/list evaluation is depth-bounded as well.
- With a certificate configured, plaintext `LOGIN`/`AUTHENTICATE` is refused
  before STARTTLS (see [TLS](#tls)); with no certificate or
  `IMAP_TLS_MODE=off`, these caps still apply but credentials may be sent in
  clear text for localhost/dev use.

### Inbound SMTP (port 25) limits

`mail/smtp.ts` accepts mail from other MTAs, so it bounds connection and message
volume per source. Inbound mail still never requires TLS or AUTH, and recipient
resolution (exact alias → account → plus-stripped base → catch-all, `550` for
unknown recipients) is unchanged.

| Limit | Default | Override | Behaviour |
| --- | --- | --- | --- |
| Total connections | 200 | `SMTP_IN_MAX_CONNECTIONS` | smtp-server `maxClients` refuses with `421` |
| Concurrent connections per IP | 20 | `SMTP_IN_MAX_CONNECTIONS_PER_IP` | `421 4.7.0 Too many connections from this IP, try again later` |
| Messages per IP | 60 per 10 min | `SMTP_IN_RATE_LIMIT_MAX`, `SMTP_IN_RATE_LIMIT_WINDOW_MS` | `451 4.7.0 Too many messages from this IP, try again later` (temporary failure so a legitimate MTA retries) |

- The message budget is a sliding window per remote IP; rejected messages do not
  extend it. `SMTP_IN_RATE_LIMIT_MAX=0` disables the message limit (connection
  caps still apply).
- No SPF/DKIM/DMARC verification is performed on inbound mail, and the form
  header guard is not a substitute for it (see [`forms.md`](forms.md)); these
  limits are volume controls only.

### SMTP submission connection limits

`mail/submission.ts` caps concurrent connections per source as well:

| Limit | Default | Override | Behaviour |
| --- | --- | --- | --- |
| Total connections | 200 | `SUBMISSION_MAX_CONNECTIONS` | smtp-server `maxClients` refuses with `421` |
| Concurrent connections per IP | 12 | `SUBMISSION_MAX_CONNECTIONS_PER_IP` | `421 4.7.0 Too many connections from this IP, try again later` |

The per-IP budget is shared between the STARTTLS and implicit-TLS listeners.
smtp-server's idle timeout (1 minute by default) still closes stalled
connections.

## Apple Mail / iPhone settings

Create an app password first: open `/admin` (Admin → **App passwords**), label
it `Apple Mail`, press **Create password** and copy the value — it is shown
once. The account's web password also works, but an app password can be revoked
without changing the login.

### macOS Mail

1. **Mail → Add Account… → Other Mail Account… → Continue.**
2. Name, Email Address = `ADMIN_EMAIL` (e.g. `you@example.com`).
   Password = the app password created above.
3. If Mail cannot guess the settings, choose **IMAP** and fill in:

   | Field | Value |
   | --- | --- |
   | Account type | IMAP |
   | Mail Server | the host running DinoMail (e.g. `mail.example.com`) |
   | User Name | the full address, e.g. `you@example.com` (or `you` — the local part is accepted) |
   | Password | app password (or the web password) |
   | Port | `993` with **Use TLS/SSL** checked (implicit TLS) — or `143` with STARTTLS |

   The SMTP (outgoing) side uses the authenticated submission listener, not the
   inbound SMTP port: host = same host, **port `465` with TLS/SSL checked**
   (implicit TLS) or **port `587` with STARTTLS** (TLS/SSL unchecked, "Use
   STARTTLS" / automatic). The server needs a certificate for submission
   (`SUBMISSION_TLS_*`, falling back to `IMAP_TLS_*`); see "Submission TLS"
   above. The listener relays through the configured outbound provider (Resend,
   SMTP relay or local) and saves the Sent copy in your account.
4. Save. The INBOX should appear; Drafts/Sent/Trash/Archive are matched by
   special-use attributes advertised in `LIST`.

### iPhone / iPad

**Settings → Mail → Accounts → Add Account → Other → Add Mail Account**, then
under **Incoming Mail Server**: Host Name = the server, User Name = full
address, Password = app password; **Outgoing Mail Server**: same host, port
`465` (SSL) or `587` (STARTTLS), same user/app password. IMAP port 993 with SSL
for implicit TLS (or 143 with STARTTLS). iOS enables IDLE automatically.

### Thunderbird (reference)

Incoming: IMAP, host, port 993 (SSL/TLS) or 143 (STARTTLS), normal password
(with app password), user = full address. Outgoing: SMTP, same host, port 587
(STARTTLS) or 465 (SSL/TLS), normal password with the app password.

## CONDSTORE (RFC 7162) behaviour

- Every message has a positive mod-sequence (`imap_message_modseq`); each
  mailbox has a monotonic counter (`imap_mailbox_modseq`). Both tables are
  created lazily by the IMAP layer, so `mail/db.ts` is untouched.
- Values are persisted and only ever increase, across restarts too. Flag
  changes (including the implicit `\Seen` from a non-PEEK `BODY[]` fetch) bump
  the message's MODSEQ; setting an already-set flag does not.
- `SELECT`/`EXAMINE` always returns `* OK [HIGHESTMODSEQ n]`, and
  `STATUS (HIGHESTMODSEQ)` is supported. Switching mailboxes emits
  `* OK [CLOSED]` first.
- `FETCH ... (MODSEQ)` returns `MODSEQ (n)`. `FETCH ... (CHANGEDSINCE n)`
  only returns messages changed after `n`.
- `STORE ... (UNCHANGEDSINCE n) item flags` skips messages whose MODSEQ is
  greater than `n`, returns an untagged `FETCH ... MODSEQ (n)` for the ones it
  did change (even with `.SILENT`), and reports failures in the tagged response:
  `OK [MODIFIED 1,2] ...` when at least one message was stored, `NO [MODIFIED …]`
  when none was.
- Once a CONDSTORE enabling command has been used in a session (`ENABLE
  CONDSTORE`, `ENABLE QRESYNC`, `SELECT (CONDSTORE)`/`SELECT (QRESYNC …)`,
  `FETCH MODSEQ/CHANGEDSINCE`, `STORE UNCHANGEDSINCE`, `STATUS HIGHESTMODSEQ`),
  later untagged `FETCH` responses also include `MODSEQ` (and `UID` when the
  server emits them on its own, as RFC 7162 §3.2.4 requires).
- Mail delivered outside IMAP (inbound SMTP or the web API) has no mod-sequence
  until the mailbox is opened/queried, at which point the IMAP layer assigns
  one; its HIGHESTMODSEQ therefore jumps on the next `SELECT`/`STATUS`. It is
  not tracked per metadata item.
- Expunges advance HIGHESTMODSEQ: every permanently removed message consumes a
  fresh mod-sequence, which is also remembered in the QRESYNC expunge history.
  CONDSTORE-only clients may therefore see HIGHESTMODSEQ move without a
  matching message change — allowed, and the extra round trip RFC 7162 §3.2.1
  describes.

## QRESYNC (RFC 7162 §3.2)

QRESYNC lets a reconnecting client resynchronise a mailbox in one round trip:
a single `SELECT`/`EXAMINE` returns every flag change and every expunge since
the client's last known state. It is advertised only when the
`imap_expunge_history` table can be created (`imap/qresync.ts`); if it cannot,
the server runs as a CONDSTORE-only server and clients fall back to `UID FETCH`
/ `UID SEARCH` to discover expunged messages.

### Enablement and VANISHED responses

A client enables the extension once per connection:

```
C: a1 ENABLE QRESYNC
S: * ENABLED QRESYNC
S: a1 OK ENABLE completed
```

`ENABLE QRESYNC` (and `ENABLE QRESYNC CONDSTORE`) is a CONDSTORE enabling
command and implies it. Using the `QRESYNC` SELECT parameter or the `VANISHED`
FETCH modifier without that handshake is a tagged `BAD`. For the rest of the
connection, expunges are reported with `VANISHED` instead of `EXPUNGE` (RFC
7162 §3.2.10) — for `EXPUNGE`, `UID EXPUNGE`, `MOVE`, and messages removed by
other connections that this one discovers through `NOOP`/`IDLE`. A
QRESYNC-enabled `EXPUNGE`/`UID EXPUNGE` tagged `OK` also carries the updated
`[HIGHESTMODSEQ n]`.

### Expunge history

Every permanent removal (`EXPUNGE`, `UID EXPUNGE`, `CLOSE`, `MOVE`) reserves a
new mailbox mod-sequence and stores `(mailbox, UID, mod-sequence)` in
`imap_expunge_history`; the table is created lazily by `imap/qresync.ts`, so
`mail/db.ts` is untouched. `CLOSE` records the history but sends no untagged
responses, as RFC 3501 requires.

### SELECT/EXAMINE parameters

```
C: a2 SELECT INBOX (QRESYNC (67890007 90060115194045000 41:211,214:541
                            (5000,7500 15000,22500)))
S: * 100 EXISTS
S: * 0 RECENT
S: * OK [UIDVALIDITY 1] UIDs valid
S: * OK [UIDNEXT 600] Predicted next UID
S: * OK [HIGHESTMODSEQ 90060115205545359] Highest mod-sequence
S: * VANISHED (EARLIER) 41,43:116,118,120:211,214:540
S: * 49 FETCH (UID 117 FLAGS (\Seen \Answered) MODSEQ (90060115194045001))
S: a2 OK [READ-WRITE] SELECT completed
```

- Syntax: `QRESYNC (uidvalidity modseq [known-uids [seq-match-data]])`. A
  UIDVALIDITY mismatch disables the incremental replay: the normal SELECT
  response still completes, and the client notices the new UIDVALIDITY and
  resynchronises fully (RFC 7162 §3.2.5).
- All arguments are validated before the mailbox switches, so a malformed
  parameter answers `BAD` and leaves the previous selection intact.
- `known-uids` restricts the replay to UIDs the client already knows; when it
  is omitted the server behaves as if `1:<UIDNEXT-1>` was given.
- `seq-match-data` is the parenthesized message-number/UID pair list from RFC
  7162 §3.2.5.2. Matching pairs raise the lowest UID reported in
  `VANISHED (EARLIER)`, so a client that already knows a prefix of the mailbox
  skips expunges it has seen.
- Response order: normal SELECT/EXAMINE untagged data first, then
  `VANISHED (EARLIER)`, then `FETCH (UID … FLAGS … MODSEQ …)` for messages
  changed after `modseq` (VANISHED must precede FETCH so message numbers stay
  meaningful).
- After the handshake, FETCH responses the server generates on its own include
  both `UID` and `MODSEQ` (RFC 7162 §3.2.4).

### UID FETCH … VANISHED

```
C: a3 UID FETCH 300:500 (FLAGS) (CHANGEDSINCE 12345 VANISHED)
S: * VANISHED (EARLIER) 300:310,405,411
S: * 1 FETCH (UID 404 FLAGS (\Seen) MODSEQ (65402))
S: a3 OK UID FETCH completed
```

The `VANISHED` modifier is only valid on `UID FETCH`, only together with
`CHANGEDSINCE`, and only after `ENABLE QRESYNC`; otherwise the server answers
`BAD`. If the client's mod-sequence is older than the oldest remembered
expunge, all remembered expunges in the requested set are reported, as RFC 7162
§3.2.6 requires.

### QRESYNC limits / gaps

- The history is append-only and never pruned: a long-lived mailbox accumulates
  one row per expunged message and there is no retention setting.
- Expunges that happened before `imap_expunge_history` was created (i.e. before
  this feature was deployed) cannot be replayed with VANISHED; a client whose
  cache predates the table rediscovers them through its full resync path
  (`UID SEARCH` / `UID FETCH`).
- One mod-sequence per expunged message (not one per EXPUNGE command).
- `NOMODSEQ` is never sent: every mailbox supports persistent mod-sequences.
- Flag changes made by other sessions are not pushed unsolicited over IDLE;
  `IDLE` carries `EXISTS`/`VANISHED` only. A QRESYNC client picks flag changes
  up with `UID FETCH … (CHANGEDSINCE n)` or on its next `SELECT/EXAMINE
  (QRESYNC …)`.

### Other CONDSTORE/QRESYNC limits

- `SEARCH MODSEQ` criterion and the `MODSEQ` search-response suffix.
- Per-item mod-sequences (flags vs. annotations): one value per message.

## Keywords (message categories)

Message categories — plus-addressing tags (`you+news@host` → `news`) and the tags
a user adds/removes by hand in the reader — are exposed as IMAP keywords. The
keyword is the normalised category name: trimmed, lowercased, restricted to
`[a-z0-9._-]`, at most 32 chars (`normalizeTag` in `server/mail/routing.ts`).
Those characters are legal in an IMAP atom, so the tag itself is the keyword.

**Reserved form categories.** The aggregate category `forms` and every
`form-*` category belong to the Forms module. Plus-addressing never assigns
them: `you+forms@host` and `you+form-contact@host` resolve to `you@host` with
**no tag**, so external mail cannot file itself under the Forms categories.
Real form notifications still get `forms` + the form's category from the
trusted header guard (`X-DinoMail-Form*`, see
[`forms.md`](forms.md#separate-inbox--categories)), and users/IMAP clients can
still add or remove reserved names explicitly like any other category.

| Command | Behaviour |
| --- | --- |
| `FETCH … FLAGS` | includes every category of the message as a keyword, sorted |
| `SELECT` / `EXAMINE` | `* FLAGS (…)` lists system flags plus every keyword in use in that mailbox; `PERMANENTFLAGS` includes `\*` |
| `SEARCH KEYWORD <tag>` / `UNKEYWORD <tag>` | case-insensitive match on `message_tags`; works for `UID SEARCH`; system flags are never reported as keywords |
| `STORE +FLAGS (…)` | a keyword atom creates the `message_tags` row; system flags untouched |
| `STORE -FLAGS (…)` | deletes the row; system flags untouched |
| `STORE FLAGS (…)` | replaces the keyword set (RFC 3501 semantics: unlisted keywords are dropped) |
| `APPEND … (flags)` | keyword atoms become categories of the appended copy |
| `COPY` / `MOVE` | category rows travel with the copy; source rows removed on MOVE/EXPUNGE |

Categories changed outside IMAP (reader/API) bump the message's CONDSTORE
mod-sequence, so `UID FETCH … (FLAGS) (CHANGEDSINCE <modseq>)` sees them.

Limits: `$`/punctuation in a STORE keyword is stripped by the tag normaliser
(`$Forwarded` → `forwarded`); a keyword that normalises to nothing is ignored.
A category whose name equals a system flag (`seen`, `flagged`, `draft`,
`deleted`, `answered`, `recent`) is treated as that system flag by STORE.
Renaming is delete+add.

## SORT and THREAD (RFC 5256)

Commands:

```
SORT (sort-criteria) charset search-criteria     # * SORT 1 3 2
UID SORT (sort-criteria) charset search-criteria
THREAD algorithm charset search-criteria         # * THREAD (2)(3 6 (4 23)(44 7 96))
UID THREAD algorithm charset search-criteria
```

- Sort keys: `ARRIVAL` (INTERNALDATE), `DATE` (Date header, INTERNALDATE
  fallback), `FROM` (addr-mailbox of the first From address), `SIZE`
  (RFC822.SIZE), `SUBJECT` (RFC 5256 base subject). `REVERSE` prefixes a single
  key; ties fall back to mailbox order (sequence number).
- Charsets: `US-ASCII` and `UTF-8` (any other charset is `NO [BADCHARSET …]`).
- Base subject: `Re:`/`Fw:`/`Fwd:` prefixes, `[blob]` leaders, trailing
  `(fwd)` and `[fwd: …]` wrappers are stripped per RFC 5256 §2.1, so
  `Project Alpha`, `Re: Project Alpha` and `RE: Project Alpha` group together.
- `THREAD ORDEREDSUBJECT`: groups by base subject, orders threads by the sent
  date of their first message.
- `THREAD REFERENCES`: builds the parent/child graph from `References` /
  `In-Reply-To` (normalized Message-IDs), creates/prunes dummy nodes, merges
  top-level threads that share a base subject, and orders siblings by sent
  date. Missing references point to non-matching messages, so those become
  dummy ancestors and are pruned.
- Only matching messages are returned; the untagged data is empty
  (`* SORT` / `* THREAD`) when nothing matches.

Known simplifications relative to the full RFC:

- Collation is case-insensitive Unicode code-unit order, not the mandatory
  `i;unicode-casemap` collation (I18NLEVEL=1 is not advertised). ASCII subjects
  and addresses sort as expected; non-ASCII ordering may differ slightly.
- RFC 2047 encoded words in subjects/addresses are not decoded before collating
  or threading (headers are stored as received). Messages with the same encoded
  subject still group correctly because the comparison is case-insensitive.
- Not implemented sort keys: `CC`, `TO` (return `BAD` for unsupported keys).

## Testing recipe

The server is safe to run against a disposable DB and ports:

```bash
cd app

# self-signed cert for STARTTLS
openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
  -keyout /tmp/imap.key -out /tmp/imap.crt -subj "/CN=127.0.0.1" \
  -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"

PORT=3402 IMAP_PORT=1246 SMTP_IN_PORT=2728 MAIL_DB_PATH=./data/test-imap.db \
  IMAP_TLS_KEY=/tmp/imap.key IMAP_TLS_CERT=/tmp/imap.crt \
  IMAP_TLS_MODE=starttls AUTH_DISABLED=1 \
  node --import tsx src/server/node.ts
```

With a certificate configured, `LOGIN`/`AUTHENTICATE` over the plaintext port
are refused until STARTTLS (`NO [PRIVACYREQUIRED]`). `AUTH_DISABLED=1` is the
dev-only bypass: after the client upgrades with STARTTLS,
`LOGIN you@localhost <anything>` works. Without `AUTH_DISABLED`, use an app
password (or the web password). With no certificate (or `IMAP_TLS_MODE=off`),
the dev bypass works over plaintext too.

A TLS-capable client can verify STARTTLS (imapflow: `secure: false`,
`doSTARTTLS: true`, `tls: {rejectUnauthorized: false}` for the self-signed
cert), SORT/THREAD (`SORT (SUBJECT) UTF-8 ALL`, `THREAD REFERENCES UTF-8 ALL`),
and CONDSTORE (`client.fetch(..., {changedSince})`,
`client.messageFlagsAdd(..., {unchangedSince})`).

For QRESYNC with imapflow, create the connection with `qresync: true` (it then
issues `ENABLE QRESYNC` on connect), remember `mailbox.uidValidity` and
`mailbox.highestModseq` from the first `mailboxOpen`, and reopen with
`client.mailboxOpen('INBOX', {uidValidity, changedSince: highestModseq})` after
another connection expunges something: the `expunge` events for the replay have
`vanished: true, earlier: true`, and `client.fetch(range, query, {uid: true,
changedSince})` exercises the `UID FETCH … VANISHED` modifier. A client created
without `qresync: true` must keep seeing plain `EXPUNGE` responses and plain
`SELECT (CONDSTORE)`; `app/scripts/imap-smoke.mjs` covers those base paths
against port `1144`.

`app/scripts/mail-security-smoke.mjs` is the self-contained suite for the
hardening described in [Security limits and throttling](#security-limits-and-throttling):
pre-TLS `LOGINDISABLED`/`[PRIVACYREQUIRED]` behaviour with a self-signed cert,
STARTTLS + implicit TLS (143/993 paths), submission `both`/`starttls`/`implicit`
modes, auth brute-force lockout and reset, per-IP connection caps, IMAP
pre-auth timeout, literal/line limits, inbound SMTP message rate limiting,
reserved form tags in plus addressing, and synthetic-clock unit checks. Run it
with `node scripts/mail-security-smoke.mjs`.

## Operational notes

- `IMAP_PORT`, `SMTP_IN_PORT`, `SUBMISSION_PORT`, `SUBMISSION_TLS_PORT`, the
  `*_TLS_*` certificate variables and `SMTP_TLS_*` are read by
  `mail/imap.ts`, `mail/smtp.ts` and `mail/submission.ts` respectively;
  `MAIL_DB_PATH` points at the SQLite file. The limit/throttle overrides
  (`IMAP_*`, `SMTP_IN_*`, `SUBMISSION_MAX_CONNECTIONS*`) are read by the same
  modules when their listener starts; see
  [Security limits and throttling](#security-limits-and-throttling).
- The selected mailbox is polled once per second for `IDLE`; there is no push
  from SMTP to IMAP.
- Each IMAP connection is scoped to its authenticated account; running two
  processes against the same SQLite file is not supported (the auth-throttle
  and connection counters are process-local too).
- Mailboxes: `Inbox` (advertised as `INBOX`), `Sent`, `Drafts`, `Archive`,
  `Spam` (advertised as `\Junk`), `Trash` are auto-created on demand; `CREATE`
  makes additional flat mailboxes. `DELETE`/`RENAME` are not implemented.
