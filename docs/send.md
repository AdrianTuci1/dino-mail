# Outbound mail

Morrow sends mail through one of three providers, chosen in **Admin → Sending**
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

Open `/admin` and scroll to **Sending**.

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

## Sending from Apple Mail

Apple Mail (and any MUA) sends through the authenticated submission listener,
not through Resend directly: the client authenticates with an app password over
TLS (`SUBMISSION_PORT` 587 + STARTTLS, or `SUBMISSION_TLS_PORT` 465 implicit),
and the server relays the message through the provider selected in Admin →
Sending. With `resend`, the From address must be on a Resend-verified domain —
the submission listener uses the authenticated account's address, so make sure
the account domain is the one verified in Resend. Sent copies are filed in that
account's Sent folder. See `docs/imap.md#submission-tls-smtp-for-apple-mail`.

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
