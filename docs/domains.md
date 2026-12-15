# Domains

How to make DinoMail receive mail for a domain: add the domain, publish four DNS
records, verify them, then create mailboxes.

The screen lives at **Admin → Domains** (`/admin/domains`) and the API at
`/api/domains`. Adding a domain generates its own RSA-2048 DKIM key pair; the
private key is stored in the local SQLite store and never returned by the API.

## Screen layout and URLs

Domains is split into two separate views on the same `/admin/domains` route, so
there is no permanent right-hand side panel and no ambiguity about which domain
an action applies to:

- **List** (`/admin/domains`): header with title, count, a one-line subtitle and
  **Refresh** / **Add domain**; a **Quicklinks** row (Cloudflare DNS, Resend
  domains, Resend API keys); filter chips with counts (All / Verified / Pending)
  and a summary line; then a compact table. Each row is a real link (with a
  **Manage** affordance) to the domain's detail view.
- **Detail** (`/admin/domains?domain=<id>`): starts with **← Back to Domains**,
  names the domain and its status, and shows everything in one place — the MX /
  SPF / DKIM / DMARC records with **Copy**, **Copy all** and **Open Cloudflare ↗**,
  the setup details (MX target, DKIM selector, zone id with the env fallback,
  added / verified), plus **Apply records**, **Check DNS**, **Open Cloudflare ↗**
  and **Delete domain**. The header actions and the records card carry the same
  Cloudflare link.

The detail view is a real URL: reload, deep links and browser Back/Forward all
work, and the explicit **← Back to Domains** button returns to the list. Adding
a domain opens its detail view so the generated records are immediately visible.
Deleting a domain asks for confirmation in a centered modal; the modal states
that DNS records are not changed and existing mailboxes/messages are kept.

| Role | Can do |
| --- | --- |
| `owner` | everything: add, apply, verify, delete |
| `admin` | view domains and their records (read only) |
| `member`, `viewer` | no access |

The API enforces this with the matrix in `app/src/server/roles.ts`
(`domains.read`, `domains.write`); the screen only hides buttons for display.

## 1. Prerequisites

- The server's mail hostname `mail.<your-domain>` must resolve (A/AAAA) to this
  machine, and inbound SMTP must reach it (port 25 in production, `SMTP_IN_PORT`
  in dev). The domains feature creates the MX record that points to
  `mail.<your-domain>`; it does **not** create the A/AAAA record, because the
  server does not know its own public IP.
- Optional, for one-click DNS: `CLOUDFLARE_API_TOKEN` (DNS:Edit on the zone) and
  `CLOUDFLARE_ZONE_ID` (or a per-domain `zone_id` entered when adding a domain,
  which also covers extra zones). Without them, the records are shown for manual
  setup. `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_ZONE_ID` also build the exact
  Cloudflare DNS dashboard quicklink (`https://dash.cloudflare.com/<account>/<zone>/dns/records`);
  `GET /api/domains` exposes both ids (never the token) as `cloudflare_account_id`
  and `cloudflare_zone_id`, and the zone falls back to the env value when a row's
  own `zone_id` is empty — e.g. the live `staticlabs.ro` row, added before
  per-domain zone capture.
- For Resend-managed outbound, a Resend API key with domain access (not
  send-only) is needed for Verify / Create DNS records; see `docs/send.md`.
- The domain's DNS zone must already exist at your DNS host (Cloudflare or
  otherwise). DinoMail never creates zones.

## 2. Add the domain

1. Go to **Admin → Domains** and click **+ Add domain** (or open
   `/admin/domains?add=1`, which is where the **Add domain** action on the Admin
   root navigates). The form opens in a centered overlay; the empty state has an
   **Add domain** button too.
2. Enter the bare hostname (`example.com` — no `http://`, path or trailing dot).
   Optionally fill the Cloudflare zone id; otherwise the API captures
   `CLOUDFLARE_ZONE_ID` at add time.
3. Click **Add domain** in the modal footer. Validation errors stay inside the
   modal; the DKIM key pair is generated on the server when the domain is saved.
   On success the new domain opens in its separate detail view
   (`/admin/domains?domain=<id>`) with the four generated records ready to copy;
   publish them, then click **Check DNS**.

Equivalent API call (dev, with `AUTH_DISABLED=1`):

```bash
curl -s -X POST localhost:3000/api/domains \
  -H 'content-type: application/json' \
  -d '{"hostname":"example.com"}'
```

Invalid hostnames return `400 invalid_hostname`; adding the same hostname twice
returns `409 domain_exists`.

## Multiple domains

There is no limit on receiving domains: add each one under **Admin → Domains**
(one row each, with its own DKIM key, MX/SPF/DKIM/DMARC records, and optional
Cloudflare zone id). Inbound routing works per domain: an alias or `*@domain`
catch-all can deliver mail for any added domain into an existing account.

Mailboxes can live on any added domain: in the **Admin → New mailbox** overlay, fill
**Domain** with the added hostname (leave it empty for the primary domain). The
address is then `local@that-domain`, receives mail once its MX points here and
`Apply records` (or manual DNS) has published its records, and can log in to
IMAP/Apple Mail like any other account.

For outbound, each account sends From its own address; the sending provider must
be allowed to send for that domain — with Resend, add and verify the domain in
your Resend account. **Verify** in Admin → Sending lists every domain on the
Resend account and their status; **Create DNS records** targets the domain
configured in the sending settings.

In-app deep links: the Admin root and the Domains list carry a **Quicklinks**
row — **Cloudflare DNS** (the exact zone DNS page when
`CLOUDFLARE_ACCOUNT_ID` and either the row's `zone_id` or `CLOUDFLARE_ZONE_ID` are
known, otherwise `https://dash.cloudflare.com/`), **Resend domains** and
**Resend API keys**. Each domain's detail view keeps its own **Open Cloudflare ↗**
links (header and records card), which use the same `zone_id ??
cloudflare_zone_id` fallback, and the Sending modal links to **Open Resend ↗** /
the individual Resend domains.

## 3. Publish the DNS records

Open a domain from the list (**Manage** / click the row) to see the generated
records in its detail view. For a NEW `example.com` with the default selector
`dinomail`:

| Purpose | Type | Name | Content | TTL |
| --- | --- | --- | --- | --- |
| MX | MX | `@` | `mail.example.com` (priority 10) | 3600 |
| SPF | TXT | `@` | `v=spf1 mx ~all` | 3600 |
| DKIM | TXT | `dinomail._domainkey` | `v=DKIM1; k=rsa; p=<RSA-2048 public key>` | 3600 |
| DMARC | TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@example.com` | 3600 |

Names in the UI are relative to the zone; the API also returns the fully
qualified name in each record's `fqdn` field. Every row has a copy button, and
**Copy all** copies the whole set as `type<TAB>name<TAB>content`.

The selector is stored per domain (`domains.dkim_selector`) when the domain is
added. Domains created before the DinoMail rename keep their stored selector
(usually the old default `morrow`) and its published DNS record; only new
domains default to `dinomail`. Pass `dkim_selector` explicitly to choose another
valid selector.

### Option A — automatic (Cloudflare)

With `CLOUDFLARE_API_TOKEN` + a zone id (per domain or `CLOUDFLARE_ZONE_ID`), the
**Apply records** button on the domain detail view creates the missing records
in Cloudflare. It is safe to click twice:

- records that already have exactly the wanted content are skipped;
- records with the same type + name but different content are reported as
  **conflicts** and are never overwritten;
- nothing is edited or deleted.

The response says what happened, e.g.
`Cloudflare DNS updated (created 4). Existing records were not modified.`

```bash
curl -s -X POST localhost:3000/api/domains/<id>/apply
```

If Cloudflare is configured but unreachable/unauthorized, the response comes
back `200` with a `warning` and the manual instructions, so the UI can fall back
to hand entry.

### Option B — manual

Without Cloudflare credentials, **Apply records** returns `{mode: "manual", records,
instructions}` and the detail view shows the manual instructions plus a
`manual` badge. Add the four records at your DNS host exactly as shown (most
hosts want the relative `name`; Cloudflare's dashboard also accepts the full
name). Do not replace an existing record that has different content — check it
by hand first.

## 4. Verify

Click **Check DNS** on the domain detail view (or `POST /api/domains/<id>/verify`;
the response is shown inline in the records card and in the notice). The server
resolves the domain's MX with Node's `dns/promises` and compares it with
`mail.<domain>`:

- match → `verified_at` is stored, the domain shows the green **verified** badge
  and the response explains what the resolver saw;
- no match / NXDOMAIN → `verified_at` is cleared (the badge returns to
  **pending**) and the response lists the MX records the resolver actually
  returned (if any) plus the expected host.

Verification checks MX only. SPF/DKIM/DMARC correctness is not re-checked; the
records are generated, so if MX matches, the rest is normally propagation.

DNS propagation can take a few minutes. Re-run **Check DNS** after changing DNS.

## 4b. Delete a domain

**Delete domain** lives in the detail view's danger-zone card. It opens a
centered confirmation naming the domain and explaining that the stored DKIM key
pair is removed, DNS records at your provider are **not** changed, and existing
mailboxes/messages are kept. Cancelling keeps the domain on its detail view;
confirming deletes it, returns to the list and shows a notice. The action is
owner-only (read-only admins see a note instead of the delete card).

## 5. Create mailboxes

With the domain verified, create mailboxes for it under **Admin → Mailboxes**
(or the mailbox API once per-account routing lands). Receiving still needs the
inbound/routing work described in *Gaps* below: today MX only points mail at the
server.

## API reference

All endpoints are session-guarded; the roles above apply.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/domains` | — | `{items, total, cloudflare_configured, cloudflare_account_id, cloudflare_zone_id}` (ids come from env; never a token) |
| POST | `/api/domains` | `{hostname, zone_id?, dkim_selector?}` | `201 {domain, records}` |
| DELETE | `/api/domains/:id` | — | `{ok, deleted}` |
| GET | `/api/domains/:id/records` | — | `{domain, records, apply_mode, cloudflare_configured, instructions}` |
| POST | `/api/domains/:id/apply` | — | `{mode, domain, records, created, skipped, conflicts, detail, instructions}` (Cloudflare mode adds `warning` on failure) |
| POST | `/api/domains/:id/verify` | — | `{verified, expected, actual, error, checked_at, verified_at, domain, message}` |

The domain object never contains the DKIM private key: it exposes
`has_private_key`, `dkim_selector`, `mx_target` and `can_apply` instead.

Sample record object:

```json
{
  "purpose": "MX",
  "type": "MX",
  "name": "@",
  "fqdn": "example.com",
  "value": "mail.example.com",
  "ttl": 3600,
  "priority": 10,
  "description": "Receive mail for example.com at mail.example.com."
}
```

## Storage

One table, created lazily with `CREATE TABLE IF NOT EXISTS` on the shared SQLite
file (`MAIL_DB_PATH`, via `db` from `server/mail/db.ts`):

```
domains(id, hostname UNIQUE, zone_id, dkim_selector,
        dkim_private_key, dkim_public_key, verified_at, created_at)
```

`verified_at` is `NULL` until Check DNS passes. The DKIM keys are PEM (PKCS#8
private, SPKI public); the private key is server-only. Deleting a domain drops
its key pair — DNS records are left alone on purpose.

## Server wiring

The router is exported from `app/src/server/domains/routes.ts`. `app.ts` mounts it
at the root because the route paths already start with `/api/domains`:

```ts
import {domainsRoutes} from './domains/routes.js';
app.route('/', domainsRoutes);
```

Mount it after `app.route('/api', authRoutes)` and before `app.notFound(...)`.
It is Node-only (SQLite, crypto, DNS), like the rest of the API.

## Gaps / not implemented

- **Inbound routing per domain**: the SMTP/IMAP side does not read the `domains`
  table yet, so there is no per-domain recipient validation or mailbox mapping.
  The MX record only delivers mail to this server; wiring SMTP recipients to
  mailboxes is separate work.
- **No A/AAAA record** is created for `mail.<domain>`; it must already resolve to
  this server (or be added by hand alongside the four records).
- **Check DNS is MX-only**: it does not validate SPF, DKIM or DMARC contents, and it
  does not use Cloudflare's propagation status.
- **DKIM signing per domain**: the key pair is generated and stored here, but the
  outbound path (`server/mail/send`, `server/mail/dkim.ts`) signs with the
  `DKIM_*` environment configuration, not with the per-domain key yet.
- **Cloudflare scope**: apply writes to the zone id stored/configured for the
  domain; it assumes the token can edit that zone. No zone creation, no
  proxied/TTL tuning, no key rotation UI.
