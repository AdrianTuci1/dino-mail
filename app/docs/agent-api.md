# Agent API (MCP / HTTP agents)

A small, stable JSON API for MCP servers and other agents. It is **per account**,
**scope-limited**, **revocable** and **rate limited**. Agents can read mail, list
and download attachments, reply and send (with attachments), set flags/move
messages, move to Trash, read the calendar, create/edit/delete calendar events,
and — only with the explicit `delete` scope — permanently delete a message. They
cannot manage aliases, domains, accounts, mailboxes or settings and cannot switch
accounts.

Status: **v3** adds attachment reads (metadata + a bounded base64 download) and
attachments on send/reply. The v2 scopes (`calendar.write`, `delete`) and their
endpoints are unchanged and are listed below so one document covers the whole
surface.

The base path is `/api/agent`. All responses are JSON.

---

## 1. Authentication

Every request carries a bearer token minted from **Settings → Agent access** (or
`POST /api/agent-tokens`, see §2):

```http
Authorization: Bearer mm_v24q5y_p8kVvvWLy4RwuPBxu0ZG0ujBcWzjxa3CMWmA
```

* Tokens start with `mm_` (32 random bytes, base64url; 46 characters total).
* The plaintext is **shown once** at creation. Only its **SHA-256 hash** is stored,
  so it can never be recovered or listed again.
* Tokens are **per account**: the token's owner account is the acting account for
  every call. There is no account switching and no cookie is consulted.
* Tokens are **scoped**: `read`, `send`, `calendar`, `calendar.write`, `delete`.
* Tokens are **revocable**: revoking sets `revoked_at`, and the next request with
  that token gets `401 {"error":"revoked_token"}`.
* A token owned by a **disabled account** gets `401 {"error":"account_disabled"}`.
* Every `/api/agent/*` request counts against the token's **rate limit** (§6).

### Scopes

| Scope            | Grants                                                                     |
| ---------------- | -------------------------------------------------------------------------- |
| `read`           | `GET /me`, `GET /folders`, `GET /messages`, `GET /messages/:id`, `GET /messages/:id/attachments`, `GET /messages/:id/attachments/:index`, `GET /threads/:threadId` |
| `send`           | `POST /reply`, `POST /send` (both accept inline attachments), `POST /messages/:id/flags`, `POST /messages/:id/move`, `DELETE /messages/:id` (move to Trash) |
| `calendar`       | `GET /calendar/events`                                                     |
| `calendar.write` | `POST /calendar/events`, `PATCH /calendar/events/:id`, `DELETE /calendar/events/:id` |
| `delete`         | `DELETE /messages/:id?permanent=1` (the only permanent delete)              |

A token may hold several scopes. `send` covers the mail writes (reply/send with
or without attachments, flags/move and the default Trash delete); it does not
imply `read`. Read endpoints — including the attachment metadata list and
download — require `read` even for a `send` token. `calendar.write` does not
imply `calendar`: grant both for an agent that reads and writes the calendar.
`delete` covers only the permanent delete; moving to Trash still needs `send`.

### Error JSON

Every error has exactly this shape:

```json
{"error":"invalid_folder","message":"folder must be one of: inbox, sent, drafts, archive, spam, trash, starred."}
```

| HTTP | `error`              | Meaning                                              |
| ---- | -------------------- | ---------------------------------------------------- |
| 400  | `invalid_request`    | Body/field validation failed.                        |
| 400  | `invalid_json`       | Body was not a JSON object.                          |
| 400  | `invalid_folder`     | `folder` is not a known folder key.                  |
| 400  | `invalid_tag`        | `tag` is not a plus-addressing category.             |
| 400  | `invalid_limit` / `invalid_offset` | Pagination bounds are invalid.          |
| 400  | `invalid_range`      | Calendar `from`/`to` are malformed or out of bounds; or `endsAt` is not after `startsAt`. |
| 400  | `invalid_scopes`     | Token creation: no valid scope supplied.             |
| 400  | `invalid_recipient`  | `to`/`cc`/`bcc` contains a non-address.              |
| 400  | `invalid_permanent`  | `?permanent=` is neither `1`/`true` nor `0`/`false`. |
| 400  | `invalid_title` / `invalid_starts_at` / `invalid_ends_at` / `invalid_description` / `invalid_location` / `invalid_timezone` / `invalid_all_day` / `invalid_rrule` / `invalid_exdates` / `invalid_rdates` | A calendar event field is invalid (same codes as the session calendar API). |
| 400  | `invalid_body`       | A calendar PATCH sent no updatable fields.           |
| 400  | `not_repliable`      | Original message has no sender or no Message-ID.     |
| 400  | `invalid_attachments` / `invalid_attachment` | The `attachments` list is not an array of `{filename, mimeType, contentBase64}`, or one item is malformed / not valid base64. |
| 400  | `not_configured`     | The selected send provider has no credentials.       |
| 401  | `unauthorized`       | No `Authorization` header.                           |
| 401  | `invalid_token`      | Unknown or malformed bearer token.                   |
| 401  | `revoked_token`      | The token was revoked.                               |
| 401  | `account_disabled`   | The token owner's account is disabled.               |
| 403  | `insufficient_scope` | Token lacks the scope; body also has `required` + `scopes`. |
| 404  | `not_found`          | No such message/thread/event/token in this account.  |
| 404  | `attachment_not_found` | The message exists but has no attachment at that index. |
| 413  | `payload_too_large`  | Request body over 2 MB (8 MB on `/send` and `/reply`, which carry base64 attachments). |
| 413  | `attachment_too_large` | One downloaded attachment decodes to more than 8 MiB (use the web reader's raw download). |
| 413  | `attachments_too_large` / `too_many_attachments` | Send/reply attachments exceed 5 MiB decoded total or 10 files. |
| 422  | `attachment_parse_failed` | The stored MIME could not be parsed to extract the attachment. |
| 429  | `rate_limited`       | Token exhausted its per-minute/per-hour budget; body has `retryAfter`, `limit`, `window` and a `Retry-After` header (§6). |
| 500  | `internal_error`     | Unexpected server error.                             |
| 502  | `send_failed`        | The provider rejected the outbound message.          |

The 403 body is:

```json
{"error":"insufficient_scope","message":"This agent token does not have the \"calendar.write\" scope.","required":"calendar.write","scopes":["read","send","calendar"]}
```

The 429 body is:

```json
{"error":"rate_limited","message":"Rate limit exceeded: at most 3 requests per minute per token. Retry in 42 seconds.","retryAfter":42,"limit":3,"window":"minute"}
```

---

## 2. Token lifecycle (browser session, not bearer)

These endpoints are **cookie-authenticated** (the signed-in browser session): a
person mints and revokes the tokens that agents then use. They are what Settings →
"Agent access" calls. The token owner is the signed-in account; an owner/admin may
target the account they switched to in the app, while a member can only manage
their own account's tokens.

### `GET /api/agent-tokens`

Lists the account's tokens. **The secret is never returned here** (only a hash is
stored); revoked rows are kept for audit.

```bash
curl -s -b cookies.txt http://localhost:3000/api/agent-tokens
```

```json
{
  "items": [
    {
      "id": "087fcf2c-f893-42e5-bc57-3bb23b36fb4e",
      "label": "MCP test",
      "scopes": ["read", "send", "calendar"],
      "createdAt": 1797204463872,
      "lastUsedAt": 1797204486606,
      "revokedAt": null,
      "active": true
    },
    {
      "id": "ea171d1e-8d69-43bf-9023-bb899b5cefa6",
      "label": "read only",
      "scopes": ["read"],
      "createdAt": 1797204489857,
      "lastUsedAt": 1797204492798,
      "revokedAt": 1797204495242,
      "active": false
    }
  ]
}
```

### `POST /api/agent-tokens`

Body: `{label?, scopes?}` — `label` defaults to `"Agent token"` (max 120 chars).
`scopes` is a non-empty subset of `read`, `send`, `calendar`, `calendar.write`,
`delete` (unknown values are ignored, duplicates collapsed). **Omitted `scopes`
means the v1 triple `read, send, calendar`**, never the destructive v2 scopes.
The response contains the plaintext `token` **once**.

```bash
# v1 token (read/send/calendar)
curl -s -b cookies.txt -H 'content-type: application/json' \
  -d '{"label":"MCP test","scopes":["read","send","calendar"]}' \
  http://localhost:3000/api/agent-tokens

# v2 token that may write the calendar and permanently delete messages
curl -s -b cookies.txt -H 'content-type: application/json' \
  -d '{"label":"Full agent","scopes":["read","send","calendar","calendar.write","delete"]}' \
  http://localhost:3000/api/agent-tokens
```

`201 Created`:

```json
{
  "id": "087fcf2c-f893-42e5-bc57-3bb23b36fb4e",
  "label": "MCP test",
  "scopes": ["read", "send", "calendar"],
  "createdAt": 1797204463872,
  "lastUsedAt": null,
  "revokedAt": null,
  "active": true,
  "token": "mm_v24q5y_p8kVvvWLy4RwuPBxu0ZG0ujBcWzjxa3CMWmA"
}
```

`400 invalid_scopes` lists the accepted values in `message` and `validScopes`:

```json
{"error":"invalid_scopes","message":"scopes must be a non-empty array of: read, send, calendar, calendar.write, delete.","validScopes":["read","send","calendar","calendar.write","delete"]}
```

> **UI gap (v2):** `Settings.tsx` (client) still renders checkboxes for `read`,
> `send` and `calendar` only, so `calendar.write` and `delete` can be granted
> through this endpoint but not from the Settings screen. The Settings checkboxes
> need a UI owner; nothing else does — `POST /api/agent-tokens` accepts the new
> scopes today.

### `DELETE /api/agent-tokens/:id`

Revokes one token (sets `revoked_at`; idempotent — revoking twice keeps the first
timestamp). Requests using the token fail immediately.

```bash
curl -s -b cookies.txt -X DELETE \
  http://localhost:3000/api/agent-tokens/ea171d1e-8d69-43bf-9023-bb899b5cefa6
```

```json
{"ok":true,"id":"ea171d1e-8d69-43bf-9023-bb899b5cefa6","revokedAt":1797204495242}
```

`404` when the id is unknown or belongs to another account:
`{"error":"not_found","message":"No such agent token for this account."}`

### `DELETE /api/agent-tokens`

Revokes **every active token** of the account.

```json
{"ok":true,"revoked":3}
```

---

## 3. Mail reads (scope `read`)

### `GET /api/agent/me`

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/agent/me
```

```json
{
  "account": {
    "id": "d460add0-5798-48d8-9e86-f3b029cd2e45",
    "email": "owner@test.local",
    "name": "Owner"
  },
  "scopes": ["read", "send", "calendar"]
}
```

`name` falls back to the email address when the account has no display name.

### `GET /api/agent/folders`

Returns a bare array of folders with message/unread counts. The seven keys are
`inbox`, `sent`, `drafts`, `archive`, `spam`, `trash` and the cross-folder
`starred` view.

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/agent/folders
```

```json
[
  {"key":"inbox","name":"Inbox","count":3,"unread":2},
  {"key":"sent","name":"Sent","count":3,"unread":0},
  {"key":"drafts","name":"Drafts","count":0,"unread":0},
  {"key":"archive","name":"Archive","count":1,"unread":0},
  {"key":"spam","name":"Spam","count":0,"unread":0},
  {"key":"trash","name":"Trash","count":0,"unread":0},
  {"key":"starred","name":"Starred","count":1,"unread":0}
]
```

### `GET /api/agent/messages`

Query parameters (all optional):

| Name     | Default | Notes                                                        |
| -------- | ------- | ------------------------------------------------------------ |
| `folder` | `inbox` | one of the seven folder keys                                 |
| `limit`  | `25`    | 1–100 (values over 100 are clamped)                          |
| `offset` | `0`     | non-negative integer                                         |
| `q`      | —       | free text over sender, subject, preview, body; max 500 chars |
| `tag`    | —       | plus-addressing category (`you+news@host` → `news`)          |

Order is newest first. `total` counts every message matching the same filters,
before `limit`/`offset`. `folder=starred` is the cross-folder flagged view; each
item still reports its real `folder`. `folder` on an item is the folder the copy
currently lives in.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:3000/api/agent/messages?folder=inbox&limit=25&offset=0&q=project&tag=news'
```

```json
{
  "items": [
    {
      "id": "26cd237a-c994-41f0-9ddd-24cee0278d13",
      "threadId": "<orig-1@example.com>",
      "from": {"name": "Jane Doe", "email": "jane@example.com"},
      "to": ["owner@test.local"],
      "subject": "Project update",
      "preview": "Hi owner, Here is the project update. The launch is on track. Thanks, Jane",
      "receivedAt": 1797204474794,
      "unread": true,
      "flagged": false,
      "folder": "inbox",
      "tags": []
    }
  ],
  "total": 1
}
```

Notes:

* `receivedAt` is epoch **milliseconds** (UTC).
* `from.name` is `null` when the sender had no display name; `from.email` is `""`
  when unknown. `to` is always an array.
* `threadId` is the Message-ID of the conversation root (or the message's own id
  when it has none).

### `GET /api/agent/messages/:id`

The full message. `bodyHtml` is parsed from the stored raw MIME on demand (bounded
to 25 MB and a few thousand MIME parts); it is `null` for text-only mail.
`attachments` is the lean v1 metadata list (`index`, `filename`, `mimeType`,
`size`); use `GET /messages/:id/attachments` for the full metadata (including
`sha256`/`disposition`) and `GET /messages/:id/attachments/:index` to download the
bytes.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/agent/messages/26cd237a-c994-41f0-9ddd-24cee0278d13
```

```json
{
  "id": "26cd237a-c994-41f0-9ddd-24cee0278d13",
  "threadId": "<orig-1@example.com>",
  "from": {"name": "Jane Doe", "email": "jane@example.com"},
  "to": ["owner@test.local"],
  "subject": "Project update",
  "preview": "Hi owner, Here is the project update. The launch is on track. Thanks, Jane",
  "receivedAt": 1797204474794,
  "unread": true,
  "flagged": false,
  "folder": "inbox",
  "tags": [],
  "cc": [],
  "bodyText": "Hi owner,\n\nHere is the project update. The launch is on track.\n\nThanks,\nJane",
  "bodyHtml": "<p>Hi owner,</p><p>Here is the project update. The launch is on track.</p>",
  "headers": {
    "messageId": "<orig-1@example.com>",
    "inReplyTo": null,
    "references": []
  },
  "attachments": [
    {"index": 0, "filename": "report.csv", "mimeType": "text/csv", "size": 12}
  ]
}
```

* `headers.messageId` / `headers.inReplyTo` are `null` when absent.
* `headers.references` is the ordered list of Message-IDs from the `References`
  header (always an array).
* `attachments[].index` is the stable 0-based index used by the reader/IMAP; use
  it with `GET /messages/:id/attachments/:index` to download the bytes. The full
  metadata (including `sha256` and `disposition`) comes from the attachment list
  endpoint below; this detail endpoint keeps the lean v1 shape.
* `404 {"error":"not_found","message":"No such message in this account."}` when the
  id is unknown or belongs to another account.

### `GET /api/agent/messages/:id/attachments`

Metadata for every attachment part of one message — the same list the web reader
shows. The storage layer is consulted first: when ingest/composer stored the part
the answer comes from the content-addressed catalog (no MIME parse); messages
without catalog links (legacy mail, a switched attachment backend) fall back to
parsing the canonical raw MIME, so indexes, filenames and types match the reader.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/agent/messages/26cd237a-c994-41f0-9ddd-24cee0278d13/attachments
```

```json
{
  "messageId": "26cd237a-c994-41f0-9ddd-24cee0278d13",
  "items": [
    {
      "index": 0,
      "filename": "report.csv",
      "mimeType": "text/csv",
      "size": 12,
      "sha256": "4d1c9c3e0d0f6f0a5a0e8a6e1c2b3d4e5f60718293a4b5c6d7e8f9012345678",
      "disposition": "attachment"
    }
  ],
  "count": 1
}
```

* `index` is the stable 0-based part index (identical in the store, the raw
  fallback and IMAP), `sha256` is the lowercase hex content address of the
  decoded bytes, `disposition` is the part's `Content-Disposition` (`attachment`,
  `inline`) or `null`.
* A message with no attachments answers `{"items":[],"count":0}`.
* `404 not_found` when the id is unknown or belongs to another account.

### `GET /api/agent/messages/:id/attachments/:index`

One attachment with its decoded bytes, standard-base64 encoded (no `data:`
prefix). **Cap: 8 MiB of decoded content per download** — above that the call is
`413 attachment_too_large` (the JSON payload would otherwise double in size; the
web reader's `?download=1` raw stream is session-only, so oversized parts cannot
be fetched by an agent token).

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/agent/messages/26cd237a-c994-41f0-9ddd-24cee0278d13/attachments/0
```

```json
{
  "messageId": "26cd237a-c994-41f0-9ddd-24cee0278d13",
  "index": 0,
  "filename": "report.csv",
  "mimeType": "text/csv",
  "size": 12,
  "sha256": "4d1c9c3e0d0f6f0a5a0e8a6e1c2b3d4e5f60718293a4b5c6d7e8f9012345678",
  "disposition": "attachment",
  "contentBase64": "YSxiLGMKMSwyLDMK"
}
```

* `contentBase64` decodes to exactly the stored part bytes; `size` and `sha256`
  describe those decoded bytes, so a client can verify the round trip.
* Prefers the configured attachment store, falls back to parsing the raw MIME
  when the catalog link or the stored payload is missing.
* `404 not_found` for an unknown message, `404 attachment_not_found` for an index
  with no part, `422 attachment_parse_failed` when the stored MIME cannot be
  parsed, and `413` with `filename`/`size`/`maxSize` above the cap.

### `GET /api/agent/threads/:threadId`

Accepts the stored thread id, any message id, or any Message-ID header (URL-encode
angle brackets/brackets: `%3Corig-1%40example.com%3E`). Messages are ordered
**oldest first**. Each message uses the list-item shape above (no body), so a
thread read is cheap.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:3000/api/agent/threads/%3Corig-1%40example.com%3E'
```

```json
{
  "threadId": "<orig-1@example.com>",
  "count": 2,
  "messages": [
    {
      "id": "26cd237a-c994-41f0-9ddd-24cee0278d13",
      "threadId": "<orig-1@example.com>",
      "from": {"name": "Jane Doe", "email": "jane@example.com"},
      "to": ["owner@test.local"],
      "subject": "Project update",
      "preview": "Hi owner, Here is the project update. The launch is on track. Thanks, Jane",
      "receivedAt": 1797204474794,
      "unread": true,
      "flagged": false,
      "folder": "inbox",
      "tags": []
    },
    {
      "id": "9e698e0e-299a-4f0e-831a-8c8b9313ddcd",
      "threadId": "<orig-1@example.com>",
      "from": {"name": "Me", "email": "owner@test.local"},
      "to": ["jane@example.com"],
      "subject": "Re: Project update",
      "preview": "Thanks Jane, noted. The MCP agent replied here.",
      "receivedAt": 1797204480000,
      "unread": false,
      "flagged": false,
      "folder": "sent",
      "tags": []
    }
  ]
}
```

---

## 4. Writing mail (scopes `send` / `delete`)

### `POST /api/agent/send`

Body: `{to, cc?, bcc?, subject, text, html?, attachments?}`. Uses the **same send
pipeline as the web composer** (stored provider config → env → `local`;
Resend/SMTP/local) and always stores a Sent copy.

Both `POST /send` and `POST /reply` carry the token account's **sender identity**:
the From display name and the signature/footer configured in **Settings → Sender
identity & signature** (or the `MAIL_FROM_NAME` / `MAIL_SIGNATURE_TEXT` env
fallbacks), applied by the shared `mail/send/identity.ts` helpers. Response
shapes are unchanged; an account with no identity behaves exactly as before.
Details, raw MIME examples and the HTML footer: `docs/send.md#sender-identity-signature-and-avatar`.

`attachments` is the composer's inline shape, with the composer's limits:

```json
{"attachments": [
  {"filename": "report.csv", "mimeType": "text/csv", "contentBase64": "YSxiLGMK"}
]}
```

* At most **10 files** and **5 MiB of decoded bytes in total** per message.
* `filename` is sanitized with the same helper the reader uses, `mimeType`
  defaults to `application/octet-stream`, and content must be standard base64
  (whitespace is stripped; a `data:` prefix is not accepted).
* Over the caps: `413 too_many_attachments` / `413 attachments_too_large`.
  Malformed entries: `400 invalid_attachment` (the whole list is rejected).
* The parts go into the outgoing MIME **and** the content-addressed attachment
  store; after the Sent copy is written the parts are linked to it with the same
  catalog helpers the web composer uses, so `GET /messages/:id/attachments`
  serves them without re-parsing the Sent MIME. Storing is best-effort (like the
  composer): the Sent copy's raw MIME stays canonical.
* The request body cap for send/reply is **8 MB** (enough for 5 MiB decoded as
  base64 plus the envelope); plain mutations stay at 2 MB.

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"to":"friend@example.com","cc":"boss@example.com","subject":"Hello from the agent","text":"Sent by an MCP agent.","html":"<p>Sent by an MCP agent.</p>","attachments":[{"filename":"report.csv","mimeType":"text/csv","contentBase64":"YSxiLGMKMSwyLDMK"}]}' \
  http://localhost:3000/api/agent/send
```

```json
{
  "provider": "local",
  "id": "3ca25cfb-a6c9-44b6-a0cc-f97e1fa1a5a5",
  "messageId": "<3ca25cfb-a6c9-44b6-a0cc-f97e1fa1a5a5@test.local>",
  "attachmentCount": 1
}
```

* `provider` is `local` | `resend` | `smtp` (the effective provider).
* `id` is the `messages.id` of the stored Sent copy (usable with `GET /messages/:id`).
* `messageId` is the RFC 5322 Message-ID of the Sent copy, or `null` when the
  provider returned none.
* `attachmentCount` is the number of attachments accepted and linked
  (`0` for an attachment-free send; the field is always present in v3).
* Recipient validation and provider errors use `invalid_recipient` /
  `not_configured` / `send_failed`.

### `POST /api/agent/reply`

Body: `{messageId, text, html?, attachments?}`. Replies to the **original sender**
(`from.email` of that message), sets `In-Reply-To` to the original Message-ID and
appends the original Message-ID to `References`, prefixes the subject with `Re: `
only when it is not already an `Re:` subject, and stores a Sent copy in the same
thread. `attachments` has the identical shape and the same 10 files / 5 MiB
decoded limits as `POST /send`; the parts are written into the reply MIME and
linked to the Sent copy.

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"messageId":"26cd237a-c994-41f0-9ddd-24cee0278d13","text":"Thanks Jane, noted.","attachments":[{"filename":"notes.txt","mimeType":"text/plain","contentBase64":"aGVsbG8K"}]}' \
  http://localhost:3000/api/agent/reply
```

```json
{
  "id": "9e698e0e-299a-4f0e-831a-8c8b9313ddcd",
  "messageId": "<671707ef-badc-4423-8dc1-5295d9e7ad74@test.local>",
  "attachmentCount": 1
}
```

The Sent reply's attachments are then readable through the same endpoints:

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/agent/messages/9e698e0e-299a-4f0e-831a-8c8b9313ddcd/attachments/0
```

Reading the stored reply (`GET /api/agent/messages/:id`) then shows the threading:

```json
{
  "id": "9e698e0e-299a-4f0e-831a-8c8b9313ddcd",
  "threadId": "<orig-1@example.com>",
  "from": {"name": "Me", "email": "owner@test.local"},
  "to": ["jane@example.com"],
  "subject": "Re: Project update",
  "folder": "sent",
  "headers": {
    "messageId": "<671707ef-badc-4423-8dc1-5295d9e7ad74@test.local>",
    "inReplyTo": "<orig-1@example.com>",
    "references": ["<orig-1@example.com>"]
  },
  "attachments": []
}
```

and `GET /api/agent/threads/<orig-1@example.com>` returns both messages
(`count: 2`). An original without a Message-ID (or without a usable sender)
answers `400 not_repliable`.

`from.name` is the account's sender-identity display name when one is configured
(and `Me` otherwise); the Sent copy's raw MIME carries the same display name in
its `From` header and the signature footer in its text/HTML body.

### `POST /api/agent/messages/:id/flags`

Body: at least one of `{seen?: boolean, flagged?: boolean}`.

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"seen":true,"flagged":true}' \
  http://localhost:3000/api/agent/messages/900ae5d5-5ced-4cdf-a8f6-f0b418496fbf/flags
```

```json
{"ok":true,"id":"900ae5d5-5ced-4cdf-a8f6-f0b418496fbf","seen":true,"flagged":true}
```

### `POST /api/agent/messages/:id/move`

Body: `{folder}` — one of `inbox`, `sent`, `drafts`, `archive`, `spam`, `trash`
(not `starred`; `trash` is how an agent "deletes"). Moving gives the copy a fresh
per-folder UID, exactly like the web app.

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"folder":"archive"}' \
  http://localhost:3000/api/agent/messages/900ae5d5-5ced-4cdf-a8f6-f0b418496fbf/move
```

```json
{"ok":true,"id":"900ae5d5-5ced-4cdf-a8f6-f0b418496fbf","folder":"archive"}
```

### `DELETE /api/agent/messages/:id`

One endpoint, two very different outcomes:

| Request                          | Scope    | Effect                                                      |
| -------------------------------- | -------- | ----------------------------------------------------------- |
| `DELETE /messages/:id`           | `send`   | Move to **Trash** (the web app's default; nothing is lost)  |
| `DELETE /messages/:id?permanent=1` | `delete` | Permanently remove the message row and its side rows        |

`?permanent` accepts `1`/`true` (drop) and `0`/`false` (Trash); anything else is
`400 invalid_permanent`. **The permanent form is refused with
`403 insufficient_scope` unless the token has the `delete` scope**, and a message
id that belongs to another account answers `404 not_found` — never a cross-account
delete.

Move to Trash (default, scope `send`):

```bash
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/agent/messages/900ae5d5-5ced-4cdf-a8f6-f0b418496fbf
```

```json
{"ok":true,"id":"900ae5d5-5ced-4cdf-a8f6-f0b418496fbf","folder":"trash","deleted":false}
```

Permanent delete (scope `delete`): the `messages` row is deleted and, best effort,
the rows that describe that copy — plus-addressing `message_tags`, IMAP
`imap_message_flags`/`imap_message_modseq`, composer `draft_meta` and the storage
layer's `message_attachments` links. Content-addressed attachment blobs are **not**
deleted (they are deduplicated and owned by the storage layer). Idempotent:
deleting an already-deleted id answers `404`.

```bash
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  'http://localhost:3000/api/agent/messages/900ae5d5-5ced-4cdf-a8f6-f0b418496fbf?permanent=1'
```

```json
{"ok":true,"id":"900ae5d5-5ced-4cdf-a8f6-f0b418496fbf","deleted":true}
```

A token without `delete` gets the normal 403 shape:

```json
{"error":"insufficient_scope","message":"This agent token does not have the \"delete\" scope.","required":"delete","scopes":["read","send"]}
```

---

## 5. Calendar (scopes `calendar` / `calendar.write`)

### `GET /api/agent/calendar/events?from&to`

Reuses the calendar occurrence expansion (recurring events are expanded, detached
occurrence overrides applied). `from`/`to` are optional ISO-8601 instants; they
default to now −365 days … now +730 days, the window must be ≤ 10 years and
`from` must be before `to`.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:3000/api/agent/calendar/events?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z'
```

```json
{
  "items": [
    {
      "id": "e7d0a41c-9db4-4324-855c-de234b9cc298",
      "location": null,
      "createdAt": "2026-12-13T23:28:09.847Z",
      "rrule": null,
      "exdates": [],
      "rdates": [],
      "uid": "e7d0a41c-9db4-4324-855c-de234b9cc298@morrow",
      "title": "Agent sync",
      "description": null,
      "startsAt": "2026-12-20T10:00:00.000Z",
      "endsAt": "2026-12-20T11:00:00.000Z",
      "allDay": false,
      "timezone": "Europe/Bucharest",
      "recurring": false,
      "occurrenceStart": "2026-12-20T10:00:00.000Z",
      "modified": false
    }
  ]
}
```

Instants are ISO-8601 UTC strings; `uid` is stable per occurrence. The `@morrow`
suffix is a legacy identifier kept across the Dino-Mail rename so existing
events and clients keep matching. An invalid
window answers `400 invalid_range`.

The write endpoints below **reuse the web calendar's store and validation**:
events created by an agent are ordinary rows, so they appear in
`GET /api/agent/calendar/events`, the web calendar and the ICS feed, and the
rules are the ones documented for `POST/PATCH /api/calendar/events` (title ≤ 200,
description ≤ 4000, location ≤ 500, IANA timezone, the supported RRULE subset,
`exdates`/`rdates`, all-day events stored date-only). Times are ISO-8601 instants
(epoch milliseconds are also accepted).

### `POST /api/agent/calendar/events` (scope `calendar.write`)

Required: `title`, `startsAt`, `endsAt`. Optional: `description`, `location`,
`timezone` (default `Europe/Bucharest`), `allDay`, `rrule` (for a series),
`exdates`, `rdates`.

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"Agent sync","startsAt":"2026-12-20T10:00:00Z","endsAt":"2026-12-20T11:00:00Z","location":"Room 2","timezone":"Europe/Bucharest","rrule":"FREQ=WEEKLY;BYDAY=FR;COUNT=4"}' \
  http://localhost:3000/api/agent/calendar/events
```

`201 Created` — the created event (same shape as one `items[]` entry above; for a
series master `recurring` is `false` and the stored `rrule` is echoed):

```json
{
  "id": "e7d0a41c-9db4-4324-855c-de234b9cc298",
  "uid": "e7d0a41c-9db4-4324-855c-de234b9cc298@morrow",
  "title": "Agent sync",
  "description": null,
  "startsAt": "2026-12-20T10:00:00.000Z",
  "endsAt": "2026-12-20T11:00:00.000Z",
  "allDay": false,
  "timezone": "Europe/Bucharest",
  "location": "Room 2",
  "createdAt": "2026-12-14T01:00:00.000Z",
  "rrule": "FREQ=WEEKLY;BYDAY=FR;COUNT=4",
  "exdates": [],
  "rdates": [],
  "recurring": false,
  "occurrenceStart": "2026-12-20T10:00:00.000Z",
  "modified": false
}
```

Validation errors keep the session API's field codes (`invalid_title`,
`invalid_starts_at`, `invalid_ends_at`, `invalid_range`, `invalid_timezone`,
`invalid_all_day`, `invalid_rrule`, `invalid_exdates`, `invalid_rdates`, …) with
HTTP 400 and the standard agent error shape.

### `PATCH /api/agent/calendar/events/:id` (scope `calendar.write`)

Any subset of the create fields. `null` clears `description`/`location`/
`rrule`; sending `rrule: null` also clears `exdates`/`rdates` unless the same
PATCH sends new lists. An empty patch is `400 invalid_body`. Moving a series start
shifts detached occurrence overrides; changing the rule drops them — exactly like
the browser API.

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"Agent sync (moved)","startsAt":"2026-12-20T12:00:00Z","endsAt":"2026-12-20T13:00:00Z"}' \
  http://localhost:3000/api/agent/calendar/events/e7d0a41c-9db4-4324-855c-de234b9cc298
```

```json
{"id":"e7d0a41c-9db4-4324-855c-de234b9cc298","uid":"e7d0a41c-9db4-4324-855c-de234b9cc298@morrow","title":"Agent sync (moved)","description":null,"startsAt":"2026-12-20T12:00:00.000Z","endsAt":"2026-12-20T13:00:00.000Z","allDay":false,"timezone":"Europe/Bucharest","location":"Room 2","createdAt":"2026-12-14T01:00:00.000Z","rrule":"FREQ=WEEKLY;BYDAY=FR;COUNT=4","exdates":[],"rdates":[],"recurring":false,"occurrenceStart":"2026-12-20T12:00:00.000Z","modified":false}
```

`404 not_found` when the id is unknown or belongs to another account.

### `DELETE /api/agent/calendar/events/:id` (scope `calendar.write`)

Deletes the event. A series master deletes the whole series and its detached
occurrence overrides (same as the browser API); there is no per-occurrence delete
in v2.

```bash
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/agent/calendar/events/e7d0a41c-9db4-4324-855c-de234b9cc298
```

```json
{"ok":true,"id":"e7d0a41c-9db4-4324-855c-de234b9cc298","deleted":true}
```

`404 not_found` when the id is unknown or belongs to another account.

---

## 6. Rate limiting

Every `/api/agent/*` request is rate limited **per token** using a DB-backed
sliding window (table `agent_token_usage`, one row per accepted request). The
limits therefore survive a process restart, and two Node processes sharing the
same `mail.db` enforce one budget per token.

| Window  | Default | Env variable                |
| ------- | ------- | --------------------------- |
| minute  | 60      | `AGENT_RATE_LIMIT_PER_MIN`  |
| hour    | 1000    | `AGENT_RATE_LIMIT_PER_HOUR` |

* Both windows are checked; the request is allowed only when both have room.
* A value is a positive integer (`500`, `3`). `0` disables that window. An absent
  or malformed value keeps the default. Limits are read from Worker bindings
  first, then `process.env`, on every request.
* Requests with a missing/invalid/revoked token (401) are not counted — the
  budget belongs to a resolved token. Every authenticated request counts, even
  if it later fails validation (400/403/404).
* `/api/agent-tokens` (the session endpoints used by Settings) is **not** rate
  limited by this mechanism.
* Exhausting a window answers `429` with the standard error shape, a `retryAfter`
  in seconds, and the HTTP `Retry-After` header. `retryAfter` is the time until
  the oldest counted request leaves the window (for the window that makes you
  wait longest); retrying after that many seconds is guaranteed to succeed for
  that window.

Example — an installation with `AGENT_RATE_LIMIT_PER_MIN=3`, after three requests
in the same minute:

```bash
curl -si -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/agent/me
```

```http
HTTP/1.1 429 Too Many Requests
content-type: application/json
retry-after: 42

{"error":"rate_limited","message":"Rate limit exceeded: at most 3 requests per minute per token. Retry in 42 seconds.","retryAfter":42,"limit":3,"window":"minute"}
```

Tuning: raise `AGENT_RATE_LIMIT_PER_MIN` for chatty MCP agents, or set
`AGENT_RATE_LIMIT_PER_HOUR=0` to enforce only the minute window. The legacy
process-memory login limiter (`auth/rate-limit.ts`) is unrelated and unchanged.

---

## 7. Security notes

* **Hash at rest.** `agent_tokens.token_hash` is SHA-256 of the token; the token
  itself is never stored, never logged and never returned after creation. The
  lookup is by hash and the stored hash is compared with `timingSafeEqual`.
* **Per account, no switching.** A token resolves to exactly one account (its
  owner) on every request. There is no cookie fallback and no `morrow_account`
  switch for agents, so a token cannot read another account's mail.
* **Scopes are enforced per route.** `read` for mail reads, `send` for
  reply/send/flags/move/Trash, `calendar` for calendar reads, `calendar.write` for
  calendar event writes, `delete` for the permanent delete. A valid token without
  the scope gets `403 insufficient_scope`, never data.
* **Destructive actions are opt-in.** The agent API exposes no alias/domain/
  account/mailbox administration, no settings and no account switching. The
  default "delete" is still a move to Trash (scope `send`); permanently dropping
  a message row requires a token that was explicitly granted `delete` at
  creation. Omitted `scopes` never include it. Calendar writes are likewise
  behind the explicit `calendar.write` scope.
* **Attachments are bounded.** Downloads answer at most 8 MiB of decoded content
  as JSON and send/reply accept at most 10 files / 5 MiB decoded in total, so a
  token cannot pump arbitrarily large payloads through the API. Both limits are
  the reader/composer limits, not separate agent rules.
* **Revocation is immediate** (checked on every request via `revoked_at`).
  Disabling the owner account also invalidates its tokens.
* **Transport.** Tokens are bearer credentials: serve the app over HTTPS (set
  `APP_URL=https://…`) and treat a token like a password. The API lives on the same
  origin as the app; no CORS is enabled.
* **Rate limiting is built in** (§6): a per-token sliding window stored in SQLite,
  so a leaked token cannot exhaust the store. Put the API behind the same reverse
  proxy/edge limits as the rest of the app as defence in depth.

## 8. Threading compatibility note

`POST /api/agent/reply` writes `In-Reply-To` and `References` onto the outbound
call (Resend `headers`, nodemailer `headers`) **and** into the stored Sent copy's
raw MIME and `messages.in_reply_to`/`thread_id`, so both the recipient's client and
the local reader/IMAP see the thread. The composer's shared `sendMail` helper in
`mail/send/index.ts` does not accept custom headers (it is out of scope for the
agent work), which is why the reply path builds its outbound call in
`server/agent/reply.ts` while reusing the same `resolveSendConfig()` provider
selection/DKIM rules, the same sender-identity helpers (`resolveIdentityForSend` +
`prepareOutgoing` from `mail/send/identity.ts`, so the From display name and
signature/footer match `sendMail`), and the same Sent-copy shape.
