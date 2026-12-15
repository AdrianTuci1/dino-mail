# Outbound mail

DinoMail sends mail through one of three providers, chosen in **Admin → Sending**
(or, as a fallback, through environment variables):

| Provider | What it does | Needs |
| --- | --- | --- |
| `local` | Saves a copy to the Sent mailbox and stops there. Dev default, no network. | nothing |
| `resend` | Sends through the [Resend](https://resend.com) HTTP API. | a Resend API key, a verified domain |
| `smtp` | Sends through any SMTP relay via nodemailer (STARTTLS or implicit TLS). | an SMTP URL with credentials |

Provider settings live in the SQLite file (`MAIL_DB_PATH`) and are read before
the environment. Saved values win; unset values fall back to
`SEND_PROVIDER` / `RESEND_API_KEY` / `SMTP_URL` / `MAIL_FROM`; if nothing is set
the app uses `local` with the seeded account address. That means an existing
deployment configured only through env keeps working unchanged.

## Where settings are stored

The send code creates one table lazily on first use (the shared `db.ts` schema
is untouched):

```sql
CREATE TABLE send_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider TEXT,             -- local | resend | smtp
  resend_api_key TEXT,       -- raw key, never returned by the API
  smtp_url TEXT,             -- e.g. smtps://user:pass@smtp.example.com:465
  from_address TEXT,
  domain TEXT,               -- domain used for verification/DNS
  verified_at INTEGER,       -- last successful Resend verification (ms)
  updated_at INTEGER NOT NULL
);
```

The raw credentials are needed to call the providers. They are **never**
returned or logged: API responses expose the key only as `****abcd` (last four
characters) and the SMTP URL with its password replaced by `****`.

## Configure in the UI

Open `/admin` and click **Sending** in the header. Sending is a wide centered
overlay (all controls below, the DNS records panel and the Resend links live
inside it); the Admin root itself stays compact with quicklinks, action buttons
and the Mailboxes list/drawer. **Resend domains** and **Resend API keys** are
also one click away in the **Quicklinks** row on the Admin root and the Domains
header.

1. Pick the provider.
2. Fill in the from address (`you@example.com`).
3. Resend: paste the API key. SMTP: paste `smtps://user:password@host:465`.
4. **Save**.
5. **Verify** asks Resend for the domain status (DKIM/SPF are checked by
   Resend). With SMTP there is nothing to verify — use **Send test** instead.
6. **Create DNS records** fetches the records Resend wants for the domain and
   either creates them in Cloudflare (when configured) or lists them with copy
   buttons for manual setup.

**Send test** sends a short message to the account address with the current
provider. `local` records a Sent copy; `resend`/`smtp` really deliver it, so you
should receive the mail at `ADMIN_EMAIL`.

## Sender identity, signature and avatar

Every account can send as a brand: a From display name, a signature/footer and a
profile image. Edit them in **Settings → Sender identity & signature**; the
resolved identity is applied to every outbound path that goes through the send
pipeline:

- the web composer (`POST /api/mail/send`, `POST /api/mail/send-with-attachments`),
- the Agent API send and reply (`POST /api/agent/send`, `POST /api/agent/reply`),
- SMTP submission from Apple Mail / any MUA,
- calendar invitations and cancellations,
- the admin **Send test** button and invite/reset link emails.

The footer is appended when the message is sent. The composer and drafts never
contain it, so a draft stays clean until it is actually sent.

### Storage and precedence

Identity lives in a lazily created `account_identity` table (the shared
`db.ts` schema is untouched):

```sql
CREATE TABLE account_identity (
  account_id TEXT PRIMARY KEY,
  display_name TEXT,        -- NULL = use MAIL_FROM_NAME; '' = explicitly no name
  signature_text TEXT,      -- NULL = use MAIL_SIGNATURE_TEXT; '' = no signature
  avatar_mime TEXT,         -- image/png | image/jpeg | image/webp
  avatar_bytes BLOB,        -- ≤ 512 KiB
  updated_at INTEGER        -- bumps on every save; versions the avatar URL
);
```

Resolution for the sending account (`accountId`, or the seeded default account
when a caller has none, e.g. the admin test send):

1. the stored row's column when it is set (an explicit `''` clears the env
   default for that account);
2. otherwise `MAIL_FROM_NAME` / `MAIL_SIGNATURE_TEXT` from the environment;
3. otherwise empty: no From display name, no footer.

Editing follows the same acting-account rules as the other account settings: a
member edits their own account's identity; an owner/admin edits the account
selected in the mailbox switcher. A member cannot edit a shared account's
branding, even with a `read_write` grant.

### From header

When a display name is configured, every outbound message uses it:

| Sink | Value |
| --- | --- |
| Resend payload | `from: "Display Name <you@example.com>"` (quoted when the name has RFC 5322 specials) |
| nodemailer (SMTP relay) | same `from` string; nodemailer encodes non-ASCII names |
| Stored Sent MIME (`messages.raw`) | `From: Display Name <you@example.com>`, ASCII-specials quoted, non-ASCII RFC 2047 encoded |
| Sent row | `messages.from_name` = display name (or `Me` when none); `messages.from_email` = the address |

The address itself is still resolved exactly as before (acting account's email,
or the configured `from_address`). Examples of raw `From` headers:

```text
From: Staticlabs <adrian@mail.staticlabs.ro>
From: "Staticlabs, Inc." <adrian@mail.staticlabs.ro>          (ASCII specials -> quoted-string)
From: =?UTF-8?B?U3RhdGljbGFicyDDiXF1aXBl?= <adrian@mail.staticlabs.ro>   (non-ASCII -> RFC 2047)
From: adrian@mail.staticlabs.ro                               (no display name: unprefixed, as before)
```

Only the display name is RFC 2047 encoded; the `<address>` stays literal so the
address parser finds it. The web reader and IMAP `ENVELOPE` therefore show the
display name as the sender of the Sent copy.

### Text footer

When `signatureText` is non-empty, the plain-text body gets the standard
signature block appended:

```text
<original body>

-- 
Staticlabs
https://staticlabs.ro
hello@staticlabs.ro
```

That is `\n\n-- \n<signatureText>` (the `-- ` signature separator; in the
quoted-printable MIME stored in `messages.raw` it appears as `--=20`). Newlines
inside the signature are kept. It is skipped when the body already ends with the
same block, so an Apple Mail signature that already carries it is never signed
twice. An empty (or whitespace-only) signature adds nothing.

### HTML footer

When the message already has an HTML part, the HTML body gets a branded block —
inserted before `</body>` for a full HTML document, appended for a fragment:

```html
<div data-dino-mail-signature style="margin-top:24px;padding-top:14px;border-top:1px solid #E7E7E9;color:#5C5C5E;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:1.5;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
    <tr>
      <td style="vertical-align:top;padding:0 12px 0 0;">
        <img src="https://mail.example.com/api/branding/avatar?v=1797365898798" width="44" height="44" alt="Staticlabs" style="display:block;width:44px;height:44px;border-radius:8px;border:0;outline:none;text-decoration:none;" />
      </td>
      <td style="vertical-align:top;">
        <div style="font-weight:700;color:#141414;font-size:14px;line-height:1.35;">Staticlabs</div>
        <div style="margin-top:3px;">Staticlabs<br>https://staticlabs.ro<br>hello@staticlabs.ro</div>
      </td>
    </tr>
  </table>
</div>
```

- `src` is `${APP_URL}/api/branding/avatar?v=<updated_at>`. Set `APP_URL` in
  production (the same variable used for links); when it is unset the sender
  falls back to `http://localhost:<PORT>`.
- The `<img>` is rendered only when an avatar exists. Without one the block is
  the bold display name + signature lines only (no table).
- The first line is the bold display name; the signature lines follow,
  HTML-escaped and joined with `<br>`. All styles are inline — no external CSS,
  no `<style>` block — and the avatar/text pair uses a presentation table for
  Gmail / Apple Mail / Outlook compatibility.
- HTML exists only when a caller sends an HTML part: Apple Mail rich-text
  submission and API sends that pass `html`. Text-only sends — the web
  composer, plain Agent API sends and calendar invitations — get the text
  footer only and no `<img>`.
- A display name with no signature and no avatar changes only the From header;
  no footer is added.
- With nothing configured (no display name, no signature, no avatar) the
  message's text, HTML and From are byte-for-byte what they were before this
  feature existed, which is why existing accounts and plain events keep working.

### Public avatar endpoint

`GET /api/branding/avatar` is unauthenticated on purpose: email clients load
`<img src="…/api/branding/avatar?v=…">` without cookies.

- `200` raw image bytes with `Content-Type: image/png|image/jpeg|image/webp`,
  `Cache-Control: public, max-age=31536000, immutable`, a strong content-hash
  `ETag`, `Last-Modified` and `X-Content-Type-Options: nosniff`.
- `If-None-Match` / `If-Modified-Since` answer `304`; `HEAD` returns headers only.
- `404` JSON when no profile image has been uploaded.
- The URL carries no account id, so this is one installation-wide image: the
  default (seeded) account's avatar when it has one, otherwise the most recently
  updated avatar. A multi-brand installation therefore shares one public logo
  even though display names/signatures are per account.

Uploads are validated server-side: PNG/JPEG/WebP only, the declared type must
match the bytes' magic number, and the decoded image must be ≤ 512 KiB
(`400 invalid_avatar`, `413 avatar_too_large`). Display names are ≤ 120
characters on one line (control characters rejected, so no header injection);
signature text is ≤ 4000 characters. Saving bumps `updated_at`, so replacing
the image changes the `?v=` URL and busts caches.

### Sender avatars in Gmail and Apple Mail

Be honest about what "profile image" can mean in a mail client:

- The logo we control is the one **inside the message** (the HTML signature
  `<img>` above) and the **web app's** profile image (topbar + Settings).
- The avatar shown **next to the sender** in Gmail's or Apple Mail's message
  list is controlled by the client, not by the message. For unknown senders it
  is usually initials or a generic silhouette, or the recipient's own contact
  photo for that address.
- A brand logo in Gmail/Apple Mail for an unknown sender requires **BIMI**
  (Brand Indicators for Message Identification) on the sending domain plus a
  **Verified Mark Certificate (VMC)** from an authorized CA. Without BIMI + VMC,
  clients do not fetch our `/api/branding/avatar` for the sender avatar; our
  signature image and the web app still show the logo.
- Many clients also block remote images by default until the recipient allows
  them; the avatar `<img>` may show as a placeholder there, while the bold
  display name and signature text remain visible.

## Sending from Apple Mail

Apple Mail (and any MUA) sends through the authenticated submission listener,
not through Resend directly: the client authenticates with an app password over
TLS (`SUBMISSION_PORT` 587 + STARTTLS, or `SUBMISSION_TLS_PORT` 465 implicit),
and the server relays the message through the provider selected in Admin →
Sending. With `resend`, the From address must be on a Resend-verified domain —
the submission listener uses the authenticated account's address, so make sure
the account domain is the one verified in Resend. Sent copies are filed in that
account's Sent folder. See `docs/imap.md#submission-tls-smtp-for-apple-mail`.

### Resend API key permissions

Resend lets a key be restricted to **sending only**. A send-only key is enough
for outbound mail (the From address and account signature/logo are applied to
what Resend sends) but **Verify**, **Create DNS records** and the Resend domains
list need a key with domain access — create a full-access key in Resend → API
Keys and save it in the **Admin → Sending** overlay (the key is masked, never
returned raw). The Sending overlay has **Quicklinks** for Resend domains / API
keys and links to `resend.com/domains` and to each domain so you land on the
exact Resend page; for Cloudflare, the **Cloudflare DNS** quicklink on the Admin
root and Domains header opens the exact zone DNS page (`CLOUDFLARE_ACCOUNT_ID` +
`CLOUDFLARE_ZONE_ID`, or the domain's own zone id), and each domain under Admin
→ Domains also has **Open Cloudflare ↗**.

## Resend setup

1. Create an account at <https://resend.com> and add your sending domain under
   **Domains**. Use a subdomain such as `mail.example.com` if you do not want to
   touch the apex.
2. Create an API key under **API Keys**. A "Sending access" key is enough; the
   key must be allowed to read domains for **Verify**/**DNS records** to work.
3. In **Admin → Sending**, select `resend`, save the key and a from address on
   that domain (`noreply@mail.example.com`).
4. Click **Verify**. Until the DNS records exist Resend reports the domain as
   `pending`/`not_started`.
5. Add the DNS records:
   - **Automatic (Cloudflare DNS):** set `CLOUDFLARE_API_TOKEN` and
     `CLOUDFLARE_ZONE_ID`, restart, then click **Create DNS records**.
   - **Manual:** click **Create DNS records** and copy each row into your DNS
     host (SPF `TXT`, DKIM `TXT` at `resend._domainkey`, DMARC `TXT` at
     `_dmarc`, and the feedback `MX` when Resend returns one).
6. Re-run **Verify** until the domain shows `verified`, then send a test.

### Cloudflare token

Create an API token at <https://dash.cloudflare.com/profile/api-tokens> with
the **Edit zone DNS** template, scoped to the zone that hosts the sending
domain. The zone id is shown on the zone's overview page (right column).

Auto-DNS is deliberately conservative:

- Only missing records are created (`POST`), existing records are never edited.
- A record with the same type/name and exactly the same content is skipped, so
  running it twice is safe.
- A record with the same type/name but different content is reported as a
  **conflict** in the UI and left untouched — resolve it by hand.
- If the Cloudflare call fails, the endpoint still returns the records list (with
  a warning) so they can be added manually.

## Generic SMTP relay

Any SMTP relay works: Postmark, Amazon SES, Mailgun, SendGrid, Fastmail,
your own Postfix, etc.

```env
SEND_PROVIDER=smtp
SMTP_URL=smtps://USER:PASSWORD@smtp.example.com:465
MAIL_FROM=noreply@example.com
```

- `smtps://` uses implicit TLS (usually port 465); `smtp://` uses STARTTLS
  (usually port 587). URL-encode special characters in the password
  (`@` → `%40`, `:` → `%3A`).
- For SES, the SMTP username/password are the SMTP credentials, not the IAM
  keys. For Mailgun, it is the SMTP user and password from the domain page.
- The from address must be on a domain the relay is allowed to send for
  (SPF/DKIM/DMARC configured at the relay or your own DNS).
- Click **Send test**; the reply includes the provider message id.

## Environment fallback

| Variable | Meaning |
| --- | --- |
| `SEND_PROVIDER` | `local` (default), `resend` or `smtp`. |
| `RESEND_API_KEY` | Resend API key used when none is saved in the UI. |
| `SMTP_URL` | Relay URL used when none is saved in the UI. |
| `MAIL_FROM` | From address used when none is saved in the UI (defaults to `ADMIN_EMAIL`). |
| `MAIL_FROM_NAME` | Default From display name when an account has no saved identity override (≤120 chars). |
| `MAIL_SIGNATURE_TEXT` | Default signature/footer text when an account has no saved identity override (≤4000 chars; newlines kept). |
| `CLOUDFLARE_API_TOKEN` | Enables automatic DNS record creation. |
| `CLOUDFLARE_ZONE_ID` | Cloudflare zone that hosts the sending domain. |

Values saved in **Admin → Sending** take precedence over these variables; the
UI shows the source (`db` / `env` / `default`) under the form.

## API

All endpoints are same-origin JSON on the Node server.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/send/status` | Effective provider, whether it is configured, masked key, domain, verification. |
| GET | `/api/send/config` | Saved/effective settings; the key is masked (`****1234`). |
| PUT | `/api/send/config` | Save settings. Omit `resend_api_key`/`smtp_url` to keep them, or send `clear_resend_api_key: true` / `clear_smtp_url: true` to delete. Echoing a masked value back is treated as "keep". |
| POST | `/api/send/verify` | Calls Resend `GET /domains`, returns per-domain status, updates `domain`/`verified_at`. `400 no_api_key` when no key is stored. |
| POST | `/api/send/test` | Sends a test message to the account address (or `{"to": "..."}`). |
| POST | `/api/send/dns` | Returns/creates Resend's DNS records. `400 no_api_key` without a key, `400 domain_not_found` when the domain is not in Resend. |
| POST | `/api/mail/send` | Composer endpoint, unchanged: `{"to","subject","text","html?"}` → `200 {"provider","id","messageId?"}`. |
| GET | `/api/settings/identity` | Session. The acting account's sender identity: `{displayName, signatureText, avatarUrl, hasAvatar, defaults: {displayName, signatureText}, updatedAt}`. `avatarUrl` is `APP_URL/api/branding/avatar?v=<updatedAt>` or `null`. |
| PUT | `/api/settings/identity` | Session. Body `{displayName?, signatureText?, avatar?}` where `avatar` is `{mimeType, contentBase64}` or `null`. Validates (≤120 chars name on one line, ≤4000 chars signature, PNG/JPEG/WebP ≤512 KiB) and returns the same shape as GET. `400 invalid_display_name` / `invalid_signature` / `invalid_avatar`, `413 avatar_too_large`. Sending `avatar: null` removes the image; `''` clears a name/signature. |
| GET | `/api/branding/avatar` | **Public, no session.** Raw profile image bytes with `Content-Type`, long `Cache-Control`, `ETag` and `Last-Modified`; `304` on conditional requests; `404` when none. Used as the `<img>` in HTML signatures. |

Examples:

```bash
curl -s localhost:3000/api/send/status
curl -s localhost:3000/api/send/config
curl -s -X PUT localhost:3000/api/send/config \
  -H 'content-type: application/json' \
  -d '{"provider":"resend","resend_api_key":"re_xxx","from_address":"noreply@example.com"}'
curl -s -X POST localhost:3000/api/send/verify
curl -s -X POST localhost:3000/api/send/dns
curl -s -X POST localhost:3000/api/send/test

# sender identity (session cookie required; acting account unless switched)
curl -s localhost:3000/api/settings/identity
curl -s -X PUT localhost:3000/api/settings/identity \
  -H 'content-type: application/json' \
  -d '{"displayName":"Staticlabs","signatureText":"Staticlabs\nhttps://staticlabs.ro"}'

# public profile image (no cookie; email clients fetch this)
curl -sI localhost:3000/api/branding/avatar
```

`configured` in `/api/send/status` is `true` only for `resend`/`smtp` with
credentials; `local` is reported as `configured: false` (with `ready: true`)
because nothing leaves the machine.

## Troubleshooting

- **`400 no_api_key` on verify/DNS** — save a Resend key in the UI (or set
  `RESEND_API_KEY`) first. This is the expected response in dev.
- **`Resend rejected the API key`** — revoked/full-access key, or a key that
  cannot read domains. Create a new key.
- **Domain stays `pending`** — DNS has not propagated or a record is wrong;
  compare the record values with the list from **Create DNS records**.
- **`send_failed` from the composer** — look at the `detail` field: usually a
  missing key/URL, an unverified Resend domain, or an SMTP auth error.
- **Mail goes nowhere with `local`** — expected: `local` only writes to the
  Sent mailbox. Pick `resend` or `smtp` to deliver.
- **Signature or display name missing from a sent message** — identity is
  resolved for the *sending* account: check **Settings → Sender identity &
  signature** while that account is selected (or set `MAIL_FROM_NAME` /
  `MAIL_SIGNATURE_TEXT`). HTML footers (with the logo) only apply when the
  message has an HTML part; the web composer sends text-only, so it gets the
  plain-text signature.
- **`/api/branding/avatar` returns 404** — no profile image is uploaded (or it
  was removed); the HTML footer then renders without the `<img>`.
- **Logo is inside the message but not next to the sender in Gmail** — expected:
  sender avatars for unknown senders are client-controlled and need BIMI + a
  Verified Mark Certificate (see "Sender avatars in Gmail and Apple Mail").
- **`413 avatar_too_large`** — resize the profile image to ≤512 KiB in PNG,
  JPEG or WebP.
