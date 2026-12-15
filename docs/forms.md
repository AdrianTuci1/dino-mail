# Forms

Public form endpoints, stored submissions and **Reply via email** in DinoMail.

A static site (e.g. `staticlabs.ro/contact`) posts to a public endpoint such as
`https://mail.staticlabs.ro/api/forms/contact`. DinoMail:

1. accepts the post **without a session** (the token in the URL is the credential),
2. enforces per-form CORS, a `_gotcha` honeypot and an IP-based rate limit,
3. stores the submission (optional per form),
4. emails the form's recipient through the normal send pipeline (branding From +
   signature footer) with **Reply-To = visitor** so replying from the inbox or
   Apple Mail answers the visitor, and
5. surfaces the submission in **Admin → Forms → Submissions**, where you can read
   it and send a reply email from the UI.
6. files each notification under **Mail → Categories** as `forms` + the form's
   own **inbox category** (default `form-<public token>`, e.g. `form-contact`),
   so one form's notifications can be read separately from the rest of the
   Inbox without any rule or filter setup.

There is intentionally **no public hosted form page** (`/f/<token>`) yet: the
site owns the form markup and posts to the endpoint. A copy-ready embed snippet
is shown in the editor.

![Admin → Forms](screens/forms.png)

![Submission detail + reply](screens/forms-submission.png)

![Mail → Categories filtered by form-contact](screens/forms-categories.png)

*Implementation: [`app/src/server/forms/**`](../app/src/server/forms/) (server),
[`app/src/client/screens/Forms.tsx`](../app/src/client/screens/Forms.tsx) +
[`app/src/client/forms-api.ts`](../app/src/client/forms-api.ts) (UI),
[`app/scripts/forms-smoke.mjs`](../app/scripts/forms-smoke.mjs) and
[`app/scripts/forms-ui-smoke.mjs`](../app/scripts/forms-ui-smoke.mjs) (tests).*

---

## Data model

Two lazily created, idempotent tables (`server/forms/schema.ts`, created on first
use like aliases and send config):

```sql
CREATE TABLE forms (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,          -- acting account that owns the form
  name TEXT NOT NULL,
  public_token TEXT NOT NULL UNIQUE, -- random >= 32 URL-safe chars, or custom slug ("contact")
  recipient_address TEXT NOT NULL,   -- validated email (account/alias/external)
  allowed_origins TEXT NOT NULL DEFAULT '', -- newline-separated scheme://host[:port] or "*"
  success_redirect TEXT,             -- http(s) URL or NULL
  email_field TEXT NOT NULL DEFAULT 'email',
  inbox_tag TEXT,                    -- notification category; NULL -> form-<token>, '' = disabled
  active INTEGER NOT NULL DEFAULT 1,
  store_submissions INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE form_submissions (
  id TEXT PRIMARY KEY,
  form_id TEXT NOT NULL,
  account_id TEXT NOT NULL,          -- denormalised owner (scoping + cascade source)
  data_json TEXT NOT NULL,           -- flat submitted fields, insertion order
  visitor_email TEXT,                -- required on the public endpoint; NULL for legacy rows
  visitor_name TEXT,                 -- from name / full_name / nume when present
  ip TEXT,                           -- clientIp() (X-Forwarded-For first hop)
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  read_at INTEGER,                   -- NULL = unread
  replied_at INTEGER,                -- latest reply sent from Admin → Forms
  reply_message_id TEXT              -- messages.id of the latest reply's Sent copy
);
```

- **`inbox_tag` migration.** Existing installs get the column lazily
  (`ALTER TABLE forms ADD COLUMN inbox_tag TEXT`, same pattern as
  `messages.body_html`) and every row with `NULL` is backfilled on first use
  with `form-<public_token>` normalised as a category (`contact` →
  `form-contact`), so the live form gets `form-contact` on deploy without a
  manual migration. An explicit `''` means "auto-tagging disabled" and is never
  overwritten by the backfill. `effectiveInboxTag()` also falls back to the
  derived default when a row is still `NULL`, so even a read before the backfill
  sees the right category.
- **Ownership / scoping.** Forms and submissions belong to the **acting account**
  (`morrow_account` switch cookie, resolved by `actingAccount`). Every admin
  query is scoped by `account_id`; another account's ids answer 404 exactly like
  unknown ids. Owner/admin can switch accounts; other roles never pass
  `requireRole('admin.access')` and get 401/403.
- **Tokens.** Default: 24 random bytes base64url (32 URL-safe chars, unguessable,
  unique). Optional custom token/slug at create time: `^[a-z0-9][a-z0-9-]{1,40}$`
  (e.g. `contact`), unique across forms (409 `token_taken`). Tokens are
  URL-safe and matched exactly; unknown and inactive tokens both answer 404.
- **Cascade.** Deleting a form deletes its submissions (`DELETE` runs in a
  transaction). There is no soft delete; the UI asks for confirmation.

## Public API — `/api/forms/:token`

No session, no cookie. Mounted in the shared Hono app; **this router is the only
CORS surface in the product** (no global CORS middleware was added).

### `OPTIONS /api/forms/:token` (preflight)

| Case | Response |
| --- | --- |
| unknown/inactive token | `404 {error:"not_found"}` (no CORS headers) |
| `Origin` matches (or `*`) | `204`, `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type`, `Access-Control-Max-Age: 600`, `Allow: POST, OPTIONS` |
| `Origin` present, not allowed | `403 {error:"origin_not_allowed"}` with **no** CORS headers |
| no `Origin` | `204` with `Allow: POST, OPTIONS` |

Preflights are not rate-limited.

### `POST /api/forms/:token`

Accepts `application/json` and `application/x-www-form-urlencoded`
(`charset` parameter ignored); anything else → `415 unsupported_media_type`.

**Flat fields.** JSON must be an object of flat string/number/boolean values
(`null` is treated as `""`); urlencoded values are strings (duplicate keys: first
wins). Nested objects/arrays → `400 invalid_field`. Limits:

| Limit | Value | Error |
| --- | --- | --- |
| body size | 64 KB (streamed, not buffered whole) | `400 body_too_large` |
| fields | 50 (excluding `_gotcha`) | `400 too_many_fields` |
| key | 1–100 printable chars, no surrounding spaces | `400 invalid_field` |
| value | 5000 chars | `400 field_too_long` (with `field`) |

**Honeypot.** If `_gotcha` is non-empty (string with non-whitespace, non-zero
number, or `true`) the request **pretends to succeed**: `200 {ok:true}` for JSON
/ `Accept: application/json` (or `303` in browser form-post mode, mirroring the
success response so a bot cannot tell), and nothing is stored or sent. Honeypot
requests do not consume the rate limit. `_gotcha` is never stored or emailed.

**Rate limit.** Sliding window per `form id + client IP` (`clientIp`: first
`X-Forwarded-For` hop, else `local`):

- **5 submissions per minute**
- **20 submissions per hour**

The 6th in a minute returns `429`:

```json
{"error":"rate_limited","message":"Too many submissions. Please try again in a little while.","retryAfterSeconds":37}
```

with `Retry-After: 37` and the CORS headers of an allowed origin. Denied
attempts are not recorded; accepted requests count, including ones that later
fail email validation (so a spammer cannot probe for free). The limiter is
in-memory per process (see [Gaps](#gaps-and-limitations)).

**Visitor email.** Required for every real submission:

- the form's configured `email_field` (default `email`) is authoritative when
  present and non-empty — if it is present but invalid, the request is rejected
  even when `email` is valid;
- when the configured field is absent/empty and `email_field != "email"`, the
  `email` field is accepted as a fallback;
- missing or invalid → `400 {error:"invalid_email"}`.

Address validation is practical (`local@domain`, local part from the alias
rules, valid domain labels, single-label domains like `localhost` accepted for
dev; catch-all wildcards rejected). The canonical lowercased address is stored
as `visitor_email`, used as `Reply-To`, and used as the reply recipient.
`visitor_name` comes from the first non-empty of `name`, `full_name`, `nume`
(max 200 chars).

**Request flow order:**

1. token → active form, else 404 (unknown and inactive are indistinguishable);
2. `Origin` must match `allowed_origins` (or `*`), else 403 with no CORS headers;
3. Content-Type check; body read with 64 KB cap; parse/normalise flat fields;
4. honeypot check;
5. rate limit;
6. visitor email/name extraction;
7. form account lookup;
8. store submission when `store_submissions=1`;
9. **always** send the notification via `sendMail` (unless honeypot) — even when
   `store_submissions=0`;
10. respond.

**Response rules — JSON wins over redirect.**

| Request | `success_redirect` | Response |
| --- | --- | --- |
| JSON body (`Content-Type: application/json`) | set or unset | `200 {"ok":true,"submissionId":"…"}` (`submissionId` only when stored) |
| urlencoded + `Accept` lists `application/json` (or `+json`) | set or unset | `200 {"ok":true,"submissionId":"…"}` — **no redirect** |
| urlencoded + non-JSON `Accept` (browser form post, e.g. `text/html,…`, or no `Accept`) | set | `303` with `Location: <success_redirect>`, empty body |
| urlencoded + non-JSON `Accept` | unset | `200 {"ok":true,"submissionId":"…"}` |

Honeypot requests follow the same response matrix without `submissionId`.
`success_redirect` is validated at save time (`http://` or `https://`, ≤ 2000
chars, no `javascript:`).

A notification send failure after storing returns `502`:

```json
{"error":"send_failed","message":"The form could not be delivered right now. Please try again later."}
```

The stored submission is kept (visible in Admin → Forms); a visitor retry may
therefore create a duplicate — the form is still delivered/recorded.

**Errors** (all JSON `{error, message}`; `field` included where helpful):
`400 invalid_json | invalid_body | invalid_field | too_many_fields | field_too_long | body_too_large | invalid_email`,
`403 origin_not_allowed`, `404 not_found`, `405 method_not_allowed` (`Allow: POST, OPTIONS`),
`415 unsupported_media_type`, `429 rate_limited` (+ `Retry-After`),
`500 form_misconfigured`, `502 send_failed`.

### CORS

Configured per form as `allowed_origins`: comma/newline list stored, API
array of `scheme://host[:port]` or `*`. Entries are normalised to
`URL.origin` (lowercase host, default port dropped, no path/query/hash/
credentials); an origin with a path (`https://staticlabs.ro/contact`) is
rejected at save (`400 invalid_origins`).

- Request `Origin` allowed → `Access-Control-Allow-Origin: <request origin>` +
  `Vary: Origin` on **every** response after the origin check (success, 400, 429,
  502, 303, preflight). `*` allows any origin and also echoes the request origin
  (rather than a literal `*`) plus `Vary: Origin`.
- `Origin` present but not allowed → `403` with **no** CORS headers on POST and
  preflight; nothing is stored or sent.
- **No `Origin` header** (curl, server-to-server, same-origin non-CORS) is not
  blocked, even when the allow-list is empty. CORS is a browser guard, not
  authentication: the unguessable token is the credential.
- Empty `allowed_origins` = no cross-origin browser posts allowed (a browser
  `Origin` gets 403); server-to-server posts still work.
- `Vary: Origin` is always set on `/api/forms/*` responses (404 included).
- No other API route carries `Access-Control-Allow-Origin`; `/api/admin/forms`,
  `/api/health`, `/api/me`, etc. remain same-origin.

### Embed snippet

Shown in the editor with a Copy button; generated from the endpoint and the
configured `email_field`:

```html
<form action="https://mail.staticlabs.ro/api/forms/contact" method="post">
  <label>Name <input name="name" type="text" required></label>
  <label>Email <input name="email" type="email" required></label>
  <label>Message <textarea name="message" rows="4" required></textarea></label>
  <!-- honeypot: real visitors leave this empty -->
  <input name="_gotcha" tabindex="-1" autocomplete="off"
         style="position:absolute;left:-9999px" aria-hidden="true">
  <button type="submit">Send</button>
</form>
```

A browser form post uses `application/x-www-form-urlencoded` and a `text/html`
`Accept`, so with a `success_redirect` it gets a `303` to the thank-you page.
To get JSON back on a form post, prefer `fetch` with
`Accept: application/json`; JSON wins even when a redirect is configured.

### Live staticlabs.ro integration

The site posts to the fixed endpoint `https://mail.staticlabs.ro/api/forms/contact`:

```js
const response = await fetch('https://mail.staticlabs.ro/api/forms/contact', {
  method: 'POST',
  headers: {
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
  },
  body: new URLSearchParams({
    name,
    email,
    company,
    message,
    _gotcha: '',                 // honeypot: real visitors leave this empty
    source: 'staticlabs.ro/contact',
  }),
});
// any 2xx is success; JSON requests always get 200 {ok:true} even if a
// success_redirect is configured (JSON wins over the redirect).
```

Create the form in **Admin → Forms → New form** (or the admin API) with:

| Field | Value |
| --- | --- |
| Name | `Contact staticlabs.ro` (becomes the notification subject: `New form submission: Contact staticlabs.ro — <visitor email>`) |
| Recipient | `hello@staticlabs.ro` (or any account/alias/external address) |
| Public token | `contact` |
| Allowed origins | `https://staticlabs.ro` and `https://www.staticlabs.ro` (one per line) |
| Success redirect | optional; e.g. `https://staticlabs.ro/contact` (ignored for JSON requests) |
| Email field | `email` |
| Inbox category | `form-contact` (default `form-<public token>`) |
| Active / Store submissions | on |

A local development origin such as `http://localhost:5174` can be added to the
same list when testing the site locally; remove it for production. All submitted
fields are kept in the submission and listed in the notification (`Name`,
`Email`, `Company`, `Message`, `Source`).

**Production status (2026-12-15):** the live form already exists in
Admin → Forms as *Contact staticlabs.ro* (`public_token` = `contact`, recipient
`hello@staticlabs.ro`, allowed origins `https://staticlabs.ro` +
`https://www.staticlabs.ro`, success redirect `https://staticlabs.ro/contact`,
email field `email`, active + store on, inbox category `form-contact` —
backfilled lazily on first use after this feature's deploy; see
[Production steps for the live `contact` form](#production-steps-for-the-live-contact-form)).
The reworked React site
(`staticaugust/lonai`, route `/contact`) already posts exactly this payload;
the old live staticlabs.ro build still posts to `/api/contact`, so the live site
needs the new build deployed before the browser form works in production. The
flow was verified end-to-end locally against `http://localhost:4174/contact`
(added as a temporary allowed origin, then removed): submit → stored
submission → notification to `hello@staticlabs.ro` with `Reply-To` = visitor →
reply from Admin → Forms delivered to the visitor.

No reverse-proxy/Caddy change is needed: the CORS headers are produced by the
app and Caddy already forwards `/api/*` to it. Set `APP_URL=https://mail.staticlabs.ro`
so the admin API's `endpoint` matches production (the UI always builds the
endpoint from `location.origin` for display/copy).

## Notification email

Sent through `sendMail` with the **form owner's** identity
(`{accountId: form.account_id, fromAddress: account.email}`), so the normal
sender identity applies: From display name (DB identity or `MAIL_FROM_NAME`
fallback), text signature (`\n\n-- \n…`) and HTML brand block when the message
has HTML. **Reply-To is additive**: it is set to the visitor address and does
not change From or the footer.

| Header | Value |
| --- | --- |
| From | `"<Display Name>" <account email>` (plain address when no display name) |
| To | `form.recipient_address` |
| Reply-To | visitor email (normalised) |
| Subject | `New form submission: <form name> — <visitor email>` |
| `X-DinoMail-Form-Tag` | effective inbox category (e.g. `form-contact`); omitted when tagging is disabled |
| `X-DinoMail-Form` | form `public_token` (guard: which form sent the notification) |
| `X-DinoMail-Form-Group` | always `forms` (aggregate category; informational) |
| Body | text part + HTML part (HTML lets the branding footer render) |

Text body example (from `scripts/forms-smoke.mjs`):

```text
New submission for "Contact staticlabs.ro" from Ana Popescu <ana@example.com>.

Name: Ana Popescu
Email: ana@example.com
Company: ACME SRL
Message: Hello there, I would like a quote.
Second line.
Source: staticlabs.ro/contact

--
Submitted: 2026-12-15 20:51 UTC
Form: Contact staticlabs.ro
IP: 198.51.100.5
Origin: https://staticlabs.ro

Reply to this email to answer Ana Popescu <ana@example.com> directly.

--
Staticlabs — software that ships.
https://staticlabs.ro
```

Field labels are humanized keys (`full_name` → `Full name`, `company` →
`Company`, `source` → `Source`); values are listed in submission order. The HTML
part is an inline-styled summary table (values HTML-escaped, newlines → `<br>`)
followed by the metadata line and reply hint; `sendMail` appends the branded
`<div data-dino-mail-signature>` footer.

## Reply-To and custom headers in the send pipeline

`Outgoing` (`server/mail/send/index.ts`) gained an optional `replyTo?: string`:

| Path | How `replyTo` travels |
| --- | --- |
| Resend | `reply_to` in the `POST /emails` JSON payload (omitted when unset) |
| nodemailer (SMTP relay) | `replyTo` message option (omitted when unset) |
| Stored Sent raw MIME | `Reply-To:` header (newlines flattened, RFC 2047-encoded when non-ASCII, long comma lists folded at commas); omitted when unset |

Every existing caller (composer, Agent API send/reply, Apple Mail submission,
calendar invites, test send) is unchanged: no `replyTo` → no `Reply-To` header
and no payload field. The forms notification is the only caller that sets it.
The HTML/plain footer applied by `prepareOutgoing` is unaffected.

### Custom headers (`Outgoing.headers`)

`Outgoing` also gained `headers?: Record<string, string>`. It is additive and
off by default: callers that omit it send byte-for-byte what they sent before.
When present it travels on every path:

| Path | How `headers` travels |
| --- | --- |
| Resend | `headers` object in the `POST /emails` JSON payload (omitted when empty) |
| nodemailer (SMTP relay) | `headers` message option (omitted when empty) |
| Stored Sent raw MIME | real `Name: value` header lines, after the standard headers (and before `MIME-Version`), so IMAP/Apple Mail read them back |

`sanitizeCustomHeaders()` (`send/mime.ts`) runs before every path, so a value
can never inject or override headers:

- names must be RFC 5322 field names (`[A-Za-z0-9!#$%&'*+\-.^_`{|}~]+`, ≤ 78
  chars); invalid names are dropped;
- reserved headers owned by the pipeline (`From`, `Sender`, `To`, `Cc`, `Bcc`,
  `Subject`, `Reply-To`, `Message-ID`, `In-Reply-To`, `References`, `Date`,
  `MIME-Version`, `Content-*`, `Return-Path`, `Received`, `DKIM-Signature`) are
  dropped, so a custom header can never rewrite the envelope/threading;
- CR/LF/TAB in values is flattened to spaces (header injection is impossible),
  values are capped at 1000 chars, empty values are dropped;
- duplicates are case-insensitive, first wins; at most 20 custom headers.

Only the forms notification sets `headers` today. The guards and the ingest side
are described in [Separate inbox / categories](#separate-inbox--categories).

## Separate inbox / categories

Form notifications are ordinary emails delivered to the form's recipient, so
they used to land mixed into that account's Inbox. Each form now has an **inbox
category** (`inbox_tag`): notifications are tagged under **Mail → Categories**
with

1. **`forms`** — the aggregate category for every form notification, and
2. **`inbox_tag`** — the form's own category, e.g. `form-contact`.

The sidebar (Mail → Categories) therefore shows both "all form mail" (`forms`)
and one entry per form (`form-contact`, `form-support`, …). Clicking a category
filters the list to only the messages carrying it — no rules, filters or folders
to configure. Categories are the same `message_tags` rows used by plus
addressing (`you+news@host` → `news`) and manual categories, so they also appear
as IMAP keywords and can be removed with the existing category UI/API.

### Default and configuration

- **Default:** `form-<public_token>`, normalised like any category (lowercase,
  `[a-z0-9._-]`, max 32 chars). `contact` → `form-contact`. A random 32-char
  token becomes `form-<first 27 chars>` (still unique in practice).
- **Editable:** `inbox_tag` in the Forms editor ("Inbox category") and in the
  admin API (`POST`/`PATCH /api/admin/forms`). Accepted input is normalised
  (`Form-Draft!` → `form-draft`); longer than 32 chars or no valid character →
  `400 invalid_inbox_tag`. Two forms may share a category on purpose (e.g. all
  forms on one site under `website`); they still also carry `forms`.
- **Disable tagging:** set `inbox_tag` to `""` (clear the field and save an
  existing form). Notifications then omit `X-DinoMail-Form-Tag` and ingest adds
  no category. On **create**, an omitted `inbox_tag` (or an empty UI field)
  derives `form-<token>`; send `""` explicitly to create a disabled form via the
  API.
- **Rotating the token** keeps the stored `inbox_tag` (the category does not
  silently change).
- **Migration:** the column is added lazily and existing rows are backfilled
  with `form-<token>`; the "Tag existing notifications" button (below) files
  notifications that were delivered before the deploy.

### Notification headers and the ingest guard

The notification sets three custom headers via `Outgoing.headers`:

| Header | Value | Purpose |
| --- | --- | --- |
| `X-DinoMail-Form-Tag` | the form's effective `inbox_tag` (omitted when disabled) | tells ingest this is a tagged form notification and which category it belongs to |
| `X-DinoMail-Form` | the form's `public_token` | identifies the form for the guard |
| `X-DinoMail-Form-Group` | `forms` | aggregate category name (informational; ingest always uses `forms`) |

On the inbound side, `mail/ingest.ts` reads those headers from the **raw MIME**
header block (case-insensitive names, RFC 5322 folding unfolded, first
occurrence; it does not decode RFC 2047 because our own pipeline writes ASCII)
and, only when `X-DinoMail-Form-Tag` is present, asks
`forms/delivery-tags.ts` → `resolveFormDeliveryTags()`. The tags are applied to
the stored copy's `message_tags` rows alongside any plus-addressing tags of the
RCPT (deduped).

**Guard — all of these must hold, otherwise the message is stored untagged:**

1. `X-DinoMail-Form-Tag` normalises to a non-empty category;
2. `X-DinoMail-Form` names an **existing form** (`public_token` exact match);
3. the header tag **equals the form's currently configured `inbox_tag`**
   (tampered/stale tag headers are ignored — the applied category always comes
   from the form row, never from the header);
4. the form's `recipient_address` **resolves to the account the copy is
   delivered to** (`resolveRecipient()`): account address, exact alias, or
   catch-all route. External recipients never resolve, so their notifications
   are never tagged even if delivered locally;
5. the message's **From address equals the form owner account's email** (the
   identity `sendMail` uses for notifications).

When the guard passes, the delivered copy gets `forms` + the form's
`inbox_tag` (deduped when the tag is `forms`). When it fails — missing header,
plain mail, forged/tampered header, unknown token, external form recipient,
disabled tagging, wrong sender — nothing changes and the message is stored like
any other mail. Messages without `X-DinoMail-Form-Tag` never touch the forms
tables.

**Spoofing limitation (honest):** this guard is header/DB based, not
cryptographic. Our inbound SMTP listener does not verify SPF/DKIM/DMARC. An
attacker who can send mail that *passes as the form owner's From address* and
forges both `X-DinoMail-Form` (a public token, visible in the site's HTML) and
the matching `X-DinoMail-Form-Tag` could make a message appear under that form's
category in the owner's Inbox. The worst outcome is a wrong category label on an
already-delivered message (no data exposure, no deletion, no reply): categories
only filter the owner's own mailbox. Real protection is the MTA's SPF/DKIM/DMARC
checks on the From domain (Resend signs outbound notifications), plus the fact
that the tag must match the form configuration. Removing a bogus category is
the existing `DELETE /api/mail/tags/:tag` (or the chip × in the reader).

**Provider survival:** Resend supports custom `headers`, nodemailer sends them,
and the stored Sent copy keeps them; the loopback test in `forms-smoke.mjs`
delivers the notification raw MIME through the real local SMTP listener and
asserts the headers and `message_tags` survive end to end. If a provider ever
stripped custom headers, ingest would simply add no tags (the message still
arrives) — the "Tag existing notifications" action below is the fallback: it
re-files already-delivered notifications by sender + subject, without needing
the headers. (There is no automatic re-tag on read; run the button or
`tag-existing`.)

### Tagging existing notifications

Notifications delivered before the deploy (or through a provider that stripped
the headers) can be filed retroactively from **Admin → Forms → Tag existing
notifications**, or:

```
POST /api/admin/forms/:id/tag-existing
```

It scans the **recipient account's** mailboxes (all folders except Sent and
Drafts) for messages where

- `from_email` = the form owner account's email (what `sendMail` uses for
  notifications), **and**
- the subject starts with `New form submission: <form name> — ` **or** the raw
  MIME carries `X-DinoMail-Form: <public_token>` (for notifications of a form
  that was renamed after they were sent).

Every match gets `forms` + the form's current `inbox_tag` via
`INSERT OR IGNORE INTO message_tags` (and IMAP CONDSTORE modseq is bumped). The
response reports `matched` (all matching messages, already-tagged included) and
`tagged` (messages that gained at least one new row), so the action is
**idempotent**: a second call answers `tagged: 0` and changes nothing.

```json
{"ok": true, "tagged": 2, "matched": 4, "tags": ["forms", "form-contact"],
 "inbox_tag": "form-contact", "account": "adrian@mail.staticlabs.ro", "reason": null}
```

No-op cases still answer `200 ok: true` with `tagged: 0`, `matched: 0` and a
`reason`:

- `"external_recipient"` — the recipient is an external address, so there is no
  local mailbox to scan (`account: null`); the form's notifications are still
  sent with the headers, but nothing local is tagged;
- `"inbox_tag_disabled"` — the form has `inbox_tag: ""`; set a category first
  (the button then searches by sender + subject).

Unknown/foreign forms answer `404 not_found`; missing session `401`.

### UI

- **Forms list:** each row shows the form's category badge (e.g. `form-contact`,
  or `no category` when disabled) next to the hint **Mail → Categories**.
- **Form editor:** a new **Inbox category** field (below Recipient) with the
  normalisation rules and the `forms` + per-form category explanation.
- **Actions:** **Tag existing notifications** next to Save changes; the notice
  reports how many notifications were newly tagged, that they were already
  tagged (idempotent), that none matched, that the recipient is external, or
  that tagging is disabled.
- **Reading:** Mail → Categories (sidebar) lists `forms` and each form's
  category with counts/unread; clicking one filters the list to just that
  form's notifications (plus-addressing and manual categories are unchanged).

### Production steps for the live `contact` form

1. Deploy this tree (lead does the deploy). On the first Forms request the
   `forms.inbox_tag` column is added and the existing `contact` row is
   backfilled with `form-contact`; no manual SQL is needed. Verify:
   `GET /api/admin/forms` → the form has `"inbox_tag": "form-contact"`.
2. Either submit the live form (or wait for the next real submission) and check
   the notification in the **recipient account's** Inbox (the categories belong
   to the account that receives the notification: for `hello@staticlabs.ro` the
   Mail → Categories sidebar of that account; owner/admin can switch accounts to
   see it) → **Mail → Categories** shows `forms` and `form-contact`; clicking
   `form-contact` filters to it. Inspect the raw message headers if needed:
   `X-DinoMail-Form-Tag: form-contact`, `X-DinoMail-Form: contact`,
   `X-DinoMail-Form-Group: forms`.
3. Tag the notifications that were already in the inbox before the deploy:
   Admin → Forms → select **Contact staticlabs.ro** → **Tag existing
   notifications** (or `POST /api/admin/forms/<id>/tag-existing` with the admin
   session). Expect `matched` = every notification of that form currently in
   the inbox (e.g. 3) and `tagged` = how many were not yet tagged; a second
   call answers `tagged: 0` (idempotent).
4. Verify **Mail → Categories** lists `forms` + `form-contact`, and
   `GET /api/mail/list?folder=inbox&tag=form-contact` returns exactly the
   contact notifications.
5. To change the category later (e.g. `website-contact`), edit **Inbox
   category** and Save: new notifications use the new category; click **Tag
   existing notifications** again to add the new category to the old ones (the
   old `form-contact` tag is not removed automatically — remove it from Mail →
   Categories or the reader chip if you want a clean rename).

Notes: the contact form's recipient must be a local account/alias for tagging
to apply (an external recipient gets the headers but nothing local);
`hello@staticlabs.ro` resolves via the owner account/alias in production and in
the tests. If the form is renamed, notifications sent before the rename are
matched by the `X-DinoMail-Form` token header (new ones) or keep their old
subject; re-running `tag-existing` after a rename only finds messages with the
new subject prefix or the token header.

## Admin API

All routes need a session with `admin.access` (owner/admin) and operate on the
**acting account**. Errors are JSON `{error, message}`; unknown/foreign ids are
`404 not_found`. Request bodies are JSON.

### Forms

```
GET    /api/admin/forms
POST   /api/admin/forms
PATCH  /api/admin/forms/:id
DELETE /api/admin/forms/:id
POST   /api/admin/forms/:id/rotate-token
POST   /api/admin/forms/:id/tag-existing
```

`GET` → `200`:

```json
{
  "items": [{
    "id": "cf79…",
    "name": "Contact staticlabs.ro",
    "public_token": "contact",
    "endpoint": "https://mail.staticlabs.ro/api/forms/contact",
    "recipient_address": "adrian@mail.staticlabs.ro",
    "allowed_origins": ["https://staticlabs.ro", "https://www.staticlabs.ro"],
    "success_redirect": "https://staticlabs.ro/thanks",
    "email_field": "email",
    "inbox_tag": "form-contact",
    "active": true,
    "store_submissions": true,
    "created_at": 1797367657063,
    "updated_at": 1797367657063,
    "submissions": {"total": 3, "unread": 2}
  }],
  "total": 1
}
```

`endpoint` is built from `APP_URL` when set, else the request origin; the UI
shows `${location.origin}/api/forms/<token>`.

`POST` accepts:

```json
{
  "name": "Contact staticlabs.ro",
  "recipient_address": "adrian@mail.staticlabs.ro",
  "allowed_origins": ["https://staticlabs.ro", "https://www.staticlabs.ro"],
  "success_redirect": "https://staticlabs.ro/thanks",
  "email_field": "email",
  "inbox_tag": "form-contact",
  "active": true,
  "store_submissions": true,
  "public_token": "contact"
}
```

- `name` required, 1–120 chars, single line (it becomes the notification/reply
  subject, so control characters/line breaks are rejected); `recipient_address` required, valid email
  (catch-all wildcards rejected; any external address accepted);
  `allowed_origins` optional (array or comma/newline string, ≤ 20, bare origins
  or `*`); `success_redirect` optional http(s) URL or `null`; `email_field`
  optional simple key (`[A-Za-z][A-Za-z0-9_-]{0,63}`, default `email`);
  `inbox_tag` optional string: normalised category for notifications (`''` =
  disabled; omitted = `form-<public token>`); see
  [Separate inbox / categories](#separate-inbox--categories);
  `active` / `store_submissions` booleans (default `true`).
- `public_token` (alias `slug`) optional: custom token validated as
  `^[a-z0-9][a-z0-9-]{1,40}$` and checked for uniqueness; duplicate → `409
  token_taken`; invalid → `400 invalid_public_token`; omit for a random 32-char
  token. Send at most one of `public_token`/`slug` (if both are non-empty they
  must agree).
- → `201 {"item": <FormView>}`.

`PATCH /:id` — any subset of the writable fields except `public_token` (token
changes go through rotate). Validation errors: `invalid_name`, `invalid_recipient`,
`invalid_origins`, `invalid_redirect`, `invalid_email_field`, `invalid_inbox_tag`,
`invalid_active`, `invalid_store_submissions`. → `200 {"item": <FormView>}`.
`inbox_tag: ""` disables auto-tagging; omitting it leaves the category unchanged.

`DELETE /:id` — deletes the form and cascades its submissions. →
`200 {"ok":true,"deleted":"<id>"}`; `404` when unknown/foreign.

`POST /:id/rotate-token` — replaces the token with a fresh random 32-char token
(the old endpoint stops working immediately; the custom slug is not restored
automatically). → `200 {"item": <FormView>}`.

`POST /:id/tag-existing` — tags the notifications already in the recipient's
mailbox with `forms` + the form's current `inbox_tag`; idempotent. Response:

```json
{"ok": true, "tagged": 2, "matched": 4, "tags": ["forms", "form-contact"],
 "inbox_tag": "form-contact", "account": "adrian@mail.staticlabs.ro", "reason": null}
```

`tagged` counts messages that gained at least one category; `matched` counts
every matching message (already-tagged included). No-ops answer `200` with
`tagged: 0`, `matched: 0` and `reason: "external_recipient"` (external
recipient, `account: null`) or `"inbox_tag_disabled"`. Unknown/foreign forms →
`404 not_found`. Matching rules and idempotency: see
[Tagging existing notifications](#tagging-existing-notifications).

### Recipient suggestions

`GET /api/admin/forms/recipients` → `200`:

```json
{
  "items": [
    {"address":"adrian@mail.staticlabs.ro","label":"Adrian","kind":"account","selectable":true,"detail":"Mailbox · owner · personal · active"},
    {"address":"hello@staticlabs.ro","label":"Staticlabs","kind":"account","selectable":true,"detail":"Mailbox · member · personal · active"},
    {"address":"support@mail.staticlabs.ro","label":"adrian@mail.staticlabs.ro","kind":"alias","selectable":true,"detail":"Alias → adrian@mail.staticlabs.ro"},
    {"address":"*@staticlabs.ro","label":"Catch-all · staticlabs.ro","kind":"catch_all","selectable":false,"detail":"Routes all mail for staticlabs.ro to adrian@mail.staticlabs.ro; cannot be a form recipient."}
  ],
  "domains": ["mail.staticlabs.ro", "staticlabs.ro"],
  "external_allowed": true,
  "note": "Pick a mailbox or alias, or type any external email address (e.g. hello@staticlabs.ro). Catch-all rules (*@domain) are listed for reference and cannot be used as a form recipient."
}
```

Every account address (including mailboxes created on added domains) and every
exact alias is a selectable suggestion; catch-all rules (`*@domain`) are listed
for reference with `selectable:false`; any external email can always be typed.
The editor uses an `<input list>` datalist over the selectable suggestions.

### Submissions

```
GET   /api/admin/forms/submissions?form_id=&limit=&offset=
GET   /api/admin/forms/submissions/:id
PATCH /api/admin/forms/submissions/:id          {read?: boolean}
POST  /api/admin/forms/submissions/:id/reply    {text, html?}
```

`GET /api/admin/forms/submissions` — newest first (`created_at DESC, rowid
DESC`), scoped to the acting account. `form_id` optional (unknown/foreign →
404); `limit` default 50, max 100; `offset` default 0; non-numeric → `400
invalid_limit` / `invalid_offset`. → `200`:

```json
{
  "items": [{
    "id": "5fb2…",
    "form_id": "cf79…",
    "form_name": "Contact staticlabs.ro",
    "visitor_email": "ana@example.com",
    "visitor_name": "Ana Popescu",
    "preview": "Hello there, I would like a quote. Second line.",
    "created_at": 1797367657083,
    "read": false,
    "replied": false,
    "read_at": null,
    "replied_at": null
  }],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

`preview` prefers a message-like field (`message`, `mesaj`, `comments`, `body`,
`details`, `notes`, `text`, `description`, `subject`, `subiect`), else the
remaining values joined, whitespace collapsed and truncated to 160 chars.

`GET /api/admin/forms/submissions/:id` — `GET` does **not** mark the submission
read (the UI PATCHes `read:true` when a row is opened). → `200 {"item": <SubmissionDetail>}`:

```json
{
  "item": {
    "id": "5fb2…",
    "form_id": "cf79…",
    "form_name": "Contact staticlabs.ro",
    "visitor_email": "ana@example.com",
    "visitor_name": "Ana Popescu",
    "preview": "…",
    "created_at": 1797367657083,
    "read": true,
    "read_at": 1797367860000,
    "replied": true,
    "replied_at": 1797367861000,
    "account_id": "74a0…",
    "ip": "198.51.100.5",
    "user_agent": "…",
    "data": {"name": "Ana Popescu", "email": "ana@example.com", "company": "ACME SRL", "message": "…", "source": "staticlabs.ro/contact"},
    "fields": [
      {"key": "name", "label": "Name", "value": "Ana Popescu"},
      {"key": "email", "label": "Email", "value": "ana@example.com"},
      {"key": "company", "label": "Company", "value": "ACME SRL"},
      {"key": "message", "label": "Message", "value": "…"},
      {"key": "source", "label": "Source", "value": "staticlabs.ro/contact"}
    ],
    "form": {"id": "cf79…", "name": "Contact staticlabs.ro", "recipient_address": "adrian@mail.staticlabs.ro", "email_field": "email"},
    "reply_quote": "Original form submission — Contact staticlabs.ro\nFrom: Ana Popescu <ana@example.com>\nSubmitted: 2026-12-15 20:51 UTC\n\nName: Ana Popescu\n…",
    "reply_message_id": "eb4f…",
    "reply": {
      "id": "eb4f…",
      "message_id": "<eb4f…@mail.staticlabs.ro>",
      "subject": "Re: Contact staticlabs.ro",
      "text": "Hi Ana,\n\nThanks for reaching out…\n\n---\nOriginal form submission — …",
      "to": ["ana@example.com"],
      "sent_at": 1797367861000
    }
  }
}
```

`reply_quote` is the canonical quoted-original block (the same string the
notification's submission data formats). `reply` joins `messages` by
`reply_message_id` (the Sent copy of the **latest** reply); `null` before any
reply. `reply_message_id` is `messages.id` of that Sent copy — the same value
the reply endpoint returns as `id`.

`PATCH /api/admin/forms/submissions/:id` — `{"read": true|false}`.
`true` sets `read_at` (preserving an existing timestamp); `false` clears it.
Non-boolean → `400 invalid_request`. → `200 {"item": <SubmissionDetail>}`.

`POST /api/admin/forms/submissions/:id/reply` — `{"text": "…", "html": "…"}`:
`text` required (≤ 100000 chars); `html` optional (≤ 500000 chars). Validation:

- `404 not_found` — unknown/foreign submission;
- `400 no_visitor_email` — submission has no visitor address (legacy/manual rows);
- `400 empty_reply` — blank text, or only the quoted original/a `---` separator
  with nothing typed above it;
- `400 invalid_text` / `invalid_html` — wrong type/too long.

→ `200`:

```json
{"ok": true, "provider": "local", "id": "eb4f…", "messageId": "<eb4f…@mail.staticlabs.ro>", "replied_at": 1797367861000}
```

### Reply behaviour

- **From:** the acting account (`{accountId, fromAddress: account.email}`), so the
  sender identity (display name + signature footer) applies exactly like the
  composer. **No Reply-To** is set on the reply (the visitor is already the To).
- **To:** `submission.visitor_email`. **Subject:** `Re: <form name>` (never
  `Re: Re:` if the form name already starts with it).
- **Body:** `text` + quoted original. The UI prefills the reply box with
  `\n\n---\n` + `reply_quote`; the admin types above it. The server strips the
  quote to check there is real reply text, and:
  - if the text already contains the canonical `reply_quote`, it is sent once
    (the exact UI flow);
  - if the caller left it out (or removed it), the server appends
    `\n\n---\n` + `reply_quote` once.
  Multi-line values stay as submitted (line 2+ not `>`-quoted); the separator is
  `\n\n---\n`.
- **HTML:** when `html` is supplied, the quoted original is appended as an
  escaped `<pre>` block if the canonical quote (HTML-escaped) is not already in
  the HTML; `sendMail` then appends the branded HTML footer. The UI sends text
  only, so UI replies are text/plain + the text signature.
- **Sent copy:** `sendMail` stores the reply in the acting account's Sent
  mailbox exactly like any other send (raw MIME, UID, body_text, attachments API
  compatible).
- **Submission update:** `read_at = COALESCE(read_at, now)`, `replied_at = now`,
  `reply_message_id = <Sent copy id>`. Replying again overwrites these three
  with the latest reply; older replies stay in Sent but are no longer linked
  from the submission detail.
- Provider failures return the send error (e.g. `502 send_failed` /
  `400 not_configured`); the submission is not marked replied.

### Example: create the live `contact` form

Through the UI: **Admin → Forms → New form**, name `Contact staticlabs.ro`,
recipient `adrian@mail.staticlabs.ro`, token `contact`, origins
`https://staticlabs.ro` + `https://www.staticlabs.ro`, email field `email`,
active + store on, Save.

Or with the admin API (session cookie from a signed-in owner/admin):

```bash
curl -s -X POST https://mail.staticlabs.ro/api/admin/forms \
  -b "morrow_session=$MORROW_SESSION" \
  -H 'content-type: application/json' \
  -d '{
    "name": "Contact staticlabs.ro",
    "recipient_address": "adrian@mail.staticlabs.ro",
    "allowed_origins": ["https://staticlabs.ro", "https://www.staticlabs.ro"],
    "success_redirect": "https://staticlabs.ro/thanks",
    "email_field": "email",
    "public_token": "contact"
  }'
```

Check the public endpoint (a saved submission appears in the form's inbox):

```bash
curl -s -X POST https://mail.staticlabs.ro/api/forms/contact \
  -H 'Origin: https://staticlabs.ro' \
  -H 'Accept: application/json' \
  -H 'Content-Type: application/x-www-form-urlencoded;charset=UTF-8' \
  --data 'name=Test+Visitor&email=test@example.com&company=Test&message=Hello&source=staticlabs.ro%2Fcontact&_gotcha=' \
  -D -
# HTTP/1.1 200 OK
# access-control-allow-origin: https://staticlabs.ro
# vary: Origin
# {"ok":true,"submissionId":"…"}
```

## UI — Admin → Forms

Route `/admin/forms` (`FormsScreen`), sidebar **Admin → Forms** (between Mailboxes
and Accounts) and command-palette row **Admin · Forms**. `/admin` remains
Mailboxes, `/admin/domains` and `/admin/accounts` are unchanged.

- **Tabs.** `Forms` / `Submissions` (unread count badge).
- **Forms tab.** Rows: name + `/api/forms/<token>` path, recipient, submissions
  count/unread, active/inactive badge, and the form's inbox-category badge
  (`form-contact`, or `no category`) with a **Mail → Categories** hint.
  Selecting a row opens the editor panel on the right:
  - name, recipient (input with a datalist of selectable accounts/aliases; any
    external address can be typed), **Inbox category** (the category
    notifications are filed under: `forms` + this tag; empty on a new form uses
    `form-<public token>`, clearing it on a saved form disables tagging),
    allowed origins textarea (one per line), success redirect, email field,
    Active and Store submissions checkboxes;
  - **New form** also offers an optional Public token field (e.g. `press`) and
    defaults the recipient to the first selectable suggestion;
  - **Save changes** / **Create form**, **Tag existing notifications** (files
    older notifications under `forms` + the form category; idempotent; reports
    external recipients / disabled category), **Delete** (two-step: Delete →
    Confirm delete, warning that submissions are removed), **Rotate token**;
  - for saved forms: **Public endpoint** (`${location.origin}/api/forms/<token>`)
    with Copy, and **Embed snippet** with Copy (posts urlencoded, hidden
    `_gotcha`, configured email field);
  - notices for save/rotate/delete/copy outcomes and server validation errors.
- **Submissions tab.** Filter by form (All forms / one form), newest first, one
  row per submission: unread dot, visitor name + email, preview, form badge,
  short time, `replied` badge. Clicking a row marks it read (optimistic list/count
  update + `PATCH {read:true}`) and opens the detail panel:
  - visitor name/email, form, replied badge, metadata (Received, IP, Form,
    Replied, Reply subject, user agent);
  - field table (humanized label + value, newlines preserved);
  - **Reply via email**: textarea prefilled with `\n\n---\n` + quoted original;
    Send is disabled until non-whitespace text is typed **above** the quote
    (`---` separator lines do not count). Sending calls the reply endpoint,
    shows a notice (`Reply sent to <email>`), refreshes the detail and list, and
    shows the `replied` state; the box resets to a fresh quote-only prefill and
    the button becomes **Send another reply**;
  - rows without `visitor_email` show a dashed "No visitor email…" state instead
    of the reply box.
- Layout follows the existing admin look (flat `.mtable` rows + `.drawer`
  panel, `.chips` tabs, Lucide icons); the list/editor grid collapses to one
  column at ≤ 1200px. Checked at 1280 and 1440 with no horizontal overflow.

## Tests

```bash
cd app
pnpm typecheck
pnpm build
node scripts/forms-smoke.mjs        # API + CORS + mail + provider Reply-To paths
node scripts/forms-ui-smoke.mjs     # headless Chrome, real login, screenshots
```

`forms-smoke.mjs` (disposable server, real auth, `SEND_PROVIDER=local` plus a
throwaway SMTP sink and a stubbed-Resend child process) covers: auth, recipients
(added domain, alias, catch-all, external), admin create/patch validation,
custom token/slug + conflicts, random token, CORS preflight/POST/wildcard/
disallowed/no-Origin, the live-site contract (token `contact`, urlencoded +
`Accept: application/json` + redirect → `200`), JSON-wins vs `303` browser
redirect, honeypot (JSON/urlencoded/browser), payload limits, unknown/inactive
404, per-IP rate limit (`429` + `Retry-After`), stored fields, notification
(To/Reply-To/From/subject/body/HTML/branding), list/filter/pagination/detail/
read, reply (validation, quote-once, no Reply-To, Sent copy, replied state,
html path, no-email 400), acting-account isolation, delete cascade, rotate,
Reply-To on the SMTP wire, `reply_to` in the Resend payload (omitted when unset),
raw MIME `Reply-To`, and CORS scope (no ACAO elsewhere). A small tsx child
also unit-checks both rate-limit windows with a synthetic clock (5/min and
20/hour, `Retry-After`, denied attempts not recorded) and the `Reply-To` header
formatter (plain, folded list, non-ASCII RFC 2047, CRLF flattening).

Inbox categories are covered end to end as well: default `form-<token>` for
custom and random tokens; `inbox_tag` create/PATCH normalisation (`Form-Draft!`
→ `form-draft`), `invalid_inbox_tag` (non-string, > 32 chars, symbol-only),
`""` disabling and omission keeping the value; notification headers
(`X-DinoMail-Form-Tag` / `X-DinoMail-Form` / `X-DinoMail-Form-Group`);
`sanitizeCustomHeaders` (reserved names refused, CRLF flattened, duplicates
dropped, value cap) and custom headers on the SMTP wire, in the Resend payload
and in the stored Sent raw MIME; loopback delivery of the real notification raw
MIME through the local SMTP listener (contact + alias `support@` recipients)
producing `message_tags` `forms` + `form-contact` / `form-support`, folded and
lowercase headers, plain mail, disabled tagging, external-recipient form,
forged sender, tampered tag header, missing/unknown token; `GET /api/mail/tags`
counts, `GET /api/mail/list?folder=inbox&tag=form-contact|forms|form-support`
filtering, and a non-notification reply carrying no `X-DinoMail-*` headers;
`tag-existing` tagging old-style notifications (matched/tagged counts, subject +
sender matching, same-subject wrong-sender decoy untouched, Sent copies never
tagged, alias recipient resolution, external/disabled no-ops, 401/404,
idempotent second call); and a legacy-DB child that creates a pre-migration
`forms` table without `inbox_tag` and proves the lazy `ALTER TABLE` + backfill
to `form-contact`.

`forms-ui-smoke.mjs` drives `/admin/forms`: nav/list/editor, datalist, copy
endpoint, Inbox category field + list tag badge, create with custom token
`press` (default `form-press`), edit + store toggle, invalid-category error,
save `press-media`, **Tag existing notifications** (2 old contact notifications
tagged, second click idempotent, external recipient no-op, local no-match),
`/mail` Categories sidebar + clicking `form-contact` filtering to only contact
notifications, rotate (old token 404, category kept), two-step delete,
submissions list/unread dots/filter, auto-read on open, prefill + disabled Send,
reply typed above the quote → Replied state + Sent copy checks, `/admin`,
`/admin/domains`, `/admin/accounts`, `/mail` back-compat, command palette, and
1280/1440 layout. Screenshots: `docs/screens/forms.png` (editor with Inbox
category), `docs/screens/forms-submission.png`, `docs/screens/forms-replied.png`,
`docs/screens/forms-categories.png` (Mail → Categories filtered by
`form-contact`).

Regression smokes to run alongside: `tags-smoke.mjs`, `tags-manual-smoke.mjs`,
`tag-ui-smoke.mjs` (categories, filtering, manual chips), `imap-smoke.mjs`
(keywords), `branding-smoke.mjs` (composer/agent/calendar branding still passes
with `replyTo`/`headers` absent), `submission-tls-smoke.mjs`,
`calendar-invites-smoke.mjs`.

## Gaps and limitations

- **No CAPTCHA / Turnstile.** Spam protection is the `_gotcha` honeypot + per-IP
  rate limit + CORS allow-list only; a determined scripted client can still
  submit (it can omit `Origin` and rotate IPs). Turnstile/reCAPTCHA verification
  is not implemented.
- **No public hosted form page.** Only the JSON/urlencoded API exists; the site
  embeds its own form (`/f/<token>` is not built).
- **In-memory rate limit.** Counters live in the server process: they reset on
  restart and are not shared across processes/replicas (the Worker has a single
  Durable Object, so one instance). Denied attempts are not recorded.
- **No global CORS.** Only `/api/forms/*` is cross-origin; everything else stays
  same-origin. Requests without `Origin` are never blocked by CORS (by design);
  the token URL is what protects the endpoint. Keep form tokens out of public
  logs/repos if you do not want third parties posting to them.
- **Visitor email is required** (so Reply-To and Reply always work). A form that
  only wants name/phone cannot be submitted without an email unless the
  `email_field` points at a field that holds one.
- **Notification failure after store.** The submission is stored before the
  notification send; if the provider fails the caller gets `502` and a retry may
  create a duplicate. There is no outbox/retry queue.
- **Email validation is practical, not full RFC 5322.** Lowercased `local@domain`
  with alias-style local part and valid labels; quoted local parts, IDN/UTF-8
  local parts and display-name forms (`Ana <a@b.c>`) are rejected.
- **Reply tracking is latest-only.** `replied_at`/`reply_message_id` point at the
  latest reply; earlier replies remain in Sent but the submission detail shows
  only the latest. Reply emails are new messages (`Re: <form name>`) — there is no
  `In-Reply-To`/`References` linkage and no thread in the visitor's client.
- **No attachments/CC/BCC/HTML UI.** UI replies are plain text (+ text
  signature); the API accepts `html` for scripted callers, and the notification
  is text + HTML. Attachments are not supported on forms or replies.
- **One recipient per form.** Use an alias/catch-all or an external address; there
  is no multi-recipient list. Catch-all rules (`*@domain`) are rejected as
  recipients.
- **No custom field labels or ordering config.** Labels are humanized keys and
  order is submission order. All fields are stored/emailed (no per-field
  "don't store/email" switch), except `_gotcha`.
- **No submission export, edit, delete-single, or search.** List pagination is
  API-only (`limit`/`offset`); the UI loads the latest 100. Deleting a form
  removes all its submissions irreversibly.
- **No live updates.** Submissions/forms refresh on tab switch, after actions
  (open/read/reply/save/delete/rotate) and via the Submissions tab's Refresh
  button; there is no polling or push, so a new submission appears after a
  refresh/re-entry.
- **Custom token only at create.** `PATCH` cannot rename a token; `rotate-token`
  generates a random token (to return to a fixed slug, create a new form and
  delete the old one). PATCH ignores `public_token`/`slug`.
- **`replyTo` is pipeline-only.** The composer and Agent API do not expose a
  Reply-To field; only the forms notification sets it.
- **Categories are capped at 32 chars and share one namespace.** `inbox_tag`
  uses `normalizeTag` (`[a-z0-9._-]`, max 32) like every other category, so a
  random-token default is `form-<first 27 chars>` and categories are global per
  account: a user's `forms`/`form-contact` categories could collide with
  plus-addressing or manual categories named the same (they are the same rows).
  Two forms can share one category intentionally. Tagging only applies to
  **local** recipients; external recipients get the headers but nothing is
  tagged locally.
- **Tagging is header/DB guarded, not cryptographic.** Ingest trusts
  `X-DinoMail-Form*` only when the token names an existing form, the tag matches
  the form's configuration, the form recipient resolves to the delivered
  account and From equals the form owner account — but the inbound SMTP listener
  does not verify SPF/DKIM/DMARC, so a sender able to forge the owner's From and
  headers could add a mislabel to the owner's own inbox (see
  [Spoofing limitation](#notification-headers-and-the-ingest-guard)). Run
  SPF/DKIM/DMARC on the sender domain (Resend does this in production).
- **No automatic retro-tagging.** Notifications delivered before the feature (or
  through a provider that strips custom headers) are not re-tagged on read; run
  **Tag existing notifications** / `POST /api/admin/forms/:id/tag-existing`.
  Matching uses the owner's From + the current form name subject prefix (or the
  token header); after a form rename, older notifications sent without headers
  keep the old subject and are not matched by the new name.
- **Changing the category does not move/retag old mail automatically.** New
  notifications use the new category; `tag-existing` adds the new category to
  old notifications (old category rows stay until removed via Mail → Categories
  or the reader chip). Rotating a token keeps the stored category.
- **No per-form folder or separate "Inbox" view.** Categories are tags on the
  recipient's Inbox messages (the same mechanism as plus-addressing categories),
  not a real mailbox: the messages still live in the recipient's Inbox, appear
  in the unfiltered list and count towards Inbox unread counts. IMAP clients see
  them as keywords (`$forms`, `$form-contact` style tag atoms) via the existing
  keyword layer.
- **Forms are per acting account**, gated by `admin.access`; shared-mailbox
  grants (`mailbox_access`) do not extend Forms access to members/viewers.
- **No per-domain/site management** beyond the form's own allow-list; the live
  `contact` form must be created after deploy (the tree carries the code, not
  the production row).
