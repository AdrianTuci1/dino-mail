# MCP: agent access to DinoMail mail and calendar

DinoMail ships an **Agent API** (`/api/agent/*`, see
[`app/docs/agent-api.md`](../app/docs/agent-api.md)) for MCP servers and other
HTTP agents. This document covers the bundled standalone MCP server in
[`mcp/`](../mcp/README.md): a small stdio program that turns that API into fifteen
MCP tools, so Claude Desktop, Cursor, DeepSeek Harness or any other MCP host can
read mail and attachments, answer and send mail with attachments, flag/move/
delete messages, and read and write the calendar.

Design choices, upstream contract details and the developer-facing notes live in
[`mcp/README.md`](../mcp/README.md); this page is the product-level guide.

## How it works

```
MCP host (Claude Desktop / Cursor / DSH / …)
        │  MCP JSON-RPC 2.0 over stdio
        ▼
mcp/index.mjs  ──  Authorization: Bearer mm_…  ──▶  DinoMail app
                                                      /api/agent/me
                                                      /api/agent/folders
                                                      /api/agent/messages[…]
                                                      /api/agent/messages/:id/attachments[/:index]
                                                      /api/agent/threads/…
                                                      /api/agent/reply|send
                                                      /api/agent/…/flags|move
                                                      /api/agent/messages/:id (DELETE, ?permanent=1)
                                                      /api/agent/calendar/events […]

# agent tools call these endpoints with scopes:
#   read           -> mail + attachment reads
#   send           -> reply/send (with attachments), flags, move, trash
#   calendar       -> calendar reads
#   calendar.write -> create/update/delete calendar events
#   delete         -> DELETE /messages/:id?permanent=1
```

* The server is a **client** of the Agent API — it stores nothing and has no
  database. Everything the agent sees is read live from your account.
* It runs as a child process of the MCP host over stdio; **stdout is the JSON-RPC
  channel**, stderr carries logs.
* Configuration is two environment variables: `MORROW_URL` and `MORROW_TOKEN`.
* There is no build step: `node mcp/index.mjs` is enough (Node.js 20+).

## Quick start

1. **Start the app** (VPS/Docker deployment, or `cd app && pnpm dev` for a local
   instance on `http://127.0.0.1:3000`).
2. **Create an agent token**: DinoMail → **Settings → Agent access → New token**.
   Pick scopes (`read` is enough for reading; add `send` for writing mail,
   `calendar` for calendar reads, `calendar.write` for calendar changes and
   `delete` for a permanent message delete), copy the `mm_…` value — it is shown
   **once**.
3. **Install the server**:

   ```bash
   cd mcp
   pnpm install
   ```

4. **Point a client at it** (snippets below) and restart the client. Ask the
   agent to call `whoami` — it should return your account email and the token
   scopes.

## Install

```bash
cd mcp
pnpm install        # or: npm install
node index.mjs --version
```

`mcp/` has its own `package.json` (dependencies: `@modelcontextprotocol/sdk`,
`zod`); it is not part of the app build and does not need the app's
`node_modules`.

## Environment

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `MORROW_URL` | no | `http://127.0.0.1:3000` | Base URL of the DinoMail app, without `/api`. Use HTTPS off-localhost. |
| `MORROW_TOKEN` | **yes** | — | Agent token from Settings → Agent access (`mm_…`). |
| `MORROW_TIMEOUT_MS` | no | `30000` | Per-request timeout for Agent API calls. |

Without `MORROW_TOKEN` the server exits with status 1 and a hint:

```
[dino-mail-mcp] MORROW_TOKEN is not set.
Create a token in the DinoMail app under Settings → Agent access, then expose it to this server:
  MORROW_TOKEN=mm_… node index.mjs
Set MORROW_URL too when the app is not on http://127.0.0.1:3000.
```

## Tools

All fifteen tools, their required token scope and the Agent API endpoint they
call. Attachment payloads travel as standard base64 in the tool arguments and
results — the MCP host is the one dealing with files.

| Tool | Scope | Endpoint | Description |
| --- | --- | --- | --- |
| `whoami` | `read` | `GET /api/agent/me` | Account id/email/name and token scopes. |
| `list_folders` | `read` | `GET /api/agent/folders` | Folder counts + unread: inbox, sent, drafts, archive, spam, trash, starred. |
| `search_messages` | `read` | `GET /api/agent/messages` | List/search newest first. Filters: `folder` (default inbox), `q` (max 500 chars), `tag`, `limit` (1–100, default 25), `offset`. Returns items + `total`. |
| `get_message` | `read` | `GET /api/agent/messages/:id` | Full message: `bodyText`, `bodyHtml`, `headers` (`messageId`, `inReplyTo`, `references`), `attachments` metadata (`index`, `filename`, `mimeType`, `size`). |
| `get_attachment` | `read` | `GET /api/agent/messages/:id/attachments[/:index]` | Download one part as `{filename, mimeType, size, sha256, disposition, contentBase64}`. Cap **8 MiB decoded**; `metadataOnly: true` returns the descriptor without the payload. |
| `get_thread` | `read` | `GET /api/agent/threads/:threadId` | One conversation, oldest first; accepts a thread id, message id or Message-ID. |
| `reply_to_message` | `send` | `POST /api/agent/reply` | Reply to the original sender; the server sets `In-Reply-To`/`References`, prefixes `Re: ` and stores a Sent copy in the same thread. Optional `attachments` (max 10 files / 5 MiB decoded). |
| `send_message` | `send` | `POST /api/agent/send` | New message: `to`, `cc?`, `bcc?`, `subject`, `text`, `html?`, `attachments?` (max 10 files / 5 MiB decoded). Uses the app's send provider and stores Sent. |
| `set_flags` | `send` | `POST /api/agent/messages/:id/flags` | Mark read/unread (`seen`) and/or starred (`flagged`). |
| `move_message` | `send` | `POST /api/agent/messages/:id/move` | Move to inbox, sent, drafts, archive, spam or trash. |
| `delete_message` | `send` (trash) / `delete` (permanent) | `DELETE /api/agent/messages/:id[?permanent=1]` | Move to Trash by default; `permanent: true` drops the message row and needs the explicit `delete` scope. |
| `list_calendar_events` | `calendar` | `GET /api/agent/calendar/events` | Expanded calendar occurrences between `from` and `to` (ISO-8601; default last year … next two years). |
| `create_event` | `calendar.write` | `POST /api/agent/calendar/events` | Create an event or recurring series (`title`, `startsAt`, `endsAt`, `description?`, `location?`, `timezone?`, `allDay?`, `rrule?`, `exdates?`, `rdates?`). |
| `update_event` | `calendar.write` | `PATCH /api/agent/calendar/events/:id` | Partial update; `null` clears `description`/`location`/`rrule`. |
| `delete_event` | `calendar.write` | `DELETE /api/agent/calendar/events/:id` | Delete an event; deleting a series master removes the whole series. |

Limits are identical to the app's own reader/composer: **8 MiB decoded per
attachment download**, **10 files / 5 MiB decoded total per send or reply**.
Above a limit the tool answers an MCP error (`413 attachment_too_large`,
`413 attachments_too_large`/`too_many_attachments`) instead of truncating or
silently dropping data.

Tool results are compact JSON in a text block. Failures come back as MCP tool
errors (`isError: true`) that keep the Agent API's stable code and message, e.g.
`DinoMail API error (HTTP 403, insufficient_scope): This agent token does not have
the "send" scope.`

### Example exchanges

`tools/call whoami` →

```json
{"account":{"id":"…","email":"owner@test.local","name":"Owner"},"scopes":["read","send","calendar"]}
```

`tools/call search_messages` with `{"folder":"inbox","q":"project","limit":5}` →

```json
{"items":[{"id":"8d633019-…","threadId":"<orig-1@example.com>","from":{"name":"Jane Doe","email":"jane@example.com"},"to":["owner@test.local"],"subject":"Project update","preview":"Hi owner, …","receivedAt":1797204823418,"unread":true,"flagged":false,"folder":"inbox","tags":[]}],"total":1}
```

`tools/call reply_to_message` with `{"messageId":"8d633019-…","text":"Thanks Jane, noted."}` →

```json
{"id":"9364363f-…","messageId":"<4dedd8db-…@test.local>"}
```

`tools/call get_message` for that sent copy shows the threading the app wrote:

```json
{"folder":"sent","subject":"Re: Project update","headers":{"messageId":"<4dedd8db-…@test.local>","inReplyTo":"<orig-1@example.com>","references":["<orig-1@example.com>"]}}
```

`tools/call get_attachment` with `{"messageId":"8d633019-…","index":0}` returns
the descriptor and the bytes (base64):

```json
{"messageId":"8d633019-…","index":0,"filename":"report.csv","mimeType":"text/csv","size":12,"sha256":"4d1c9c3e…","disposition":"attachment","contentBase64":"YSxiLGMKMSwyLDMK"}
```

`tools/call reply_to_message` with an attachment (the host passes file bytes as
base64; the tool enforces the same 10 files / 5 MiB decoded limit as the web
composer):

```json
{"messageId":"8d633019-…","text":"Thanks Jane, the signed copy is attached.","attachments":[{"filename":"contract.pdf","mimeType":"application/pdf","contentBase64":"JVBERi0xLjQK…"}]}
```

`tools/call create_event` / `update_event` / `delete_event` (needs the
`calendar.write` scope) write through the same store as the web calendar:

```json
{"title":"Agent sync","startsAt":"2027-02-10T10:00:00Z","endsAt":"2027-02-10T11:00:00Z","rrule":"FREQ=WEEKLY;BYDAY=WE;COUNT=3"}
```

`tools/call delete_message` with `{"messageId":"8d633019-…","permanent":true}`
drops the message row — only possible with a token that has the explicit
`delete` scope; without it the call is an MCP tool error with
`403 insufficient_scope`.

## Client configuration

The command and environment are identical everywhere; each host spells its config
differently. Replace `/absolute/path/to/dino-mail/mcp/index.mjs` with the real
path and the token with your own.

The env var names (`MORROW_URL`, `MORROW_TOKEN`, `MORROW_TIMEOUT_MS`) are kept
from before the Morrow → DinoMail rename and are unchanged. Config keys and
`serverName` in the examples below use the technical identifier `dino-mail`
(matching the package name; the brand is DinoMail); an existing host config
that still says `morrow` keeps working (only its tool namespace stays
`mcp__morrow__*`).

### Claude Desktop

File: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
or `%APPDATA%\Claude\claude_desktop_config.json` (Windows). Merge into the
existing `mcpServers` object, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "dino-mail": {
      "command": "node",
      "args": ["/absolute/path/to/dino-mail/mcp/index.mjs"],
      "env": {
        "MORROW_URL": "https://mail.example.com",
        "MORROW_TOKEN": "mm_…"
      }
    }
  }
}
```

### Cursor

File: `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` globally. Same
`mcpServers` shape; reload the window and enable the server under **Cursor
Settings → MCP**:

```json
{
  "mcpServers": {
    "dino-mail": {
      "command": "node",
      "args": ["/absolute/path/to/dino-mail/mcp/index.mjs"],
      "env": {
        "MORROW_URL": "https://mail.example.com",
        "MORROW_TOKEN": "mm_…"
      }
    }
  }
}
```

### DeepSeek Harness (DSH)

DSH does not consume Claude/Cursor `mcpServers` JSON. It connects MCP servers
through its bundled `@deepseek-ai/dsh-mcp-client` plugin, declared in a
**configuration-only plugin bundle**: a directory with a `package.json` and a
`cordis.patch.yml`. Use `transport: stdio` with `command`, `args` and `env`:

`dino-mail-mcp/cordis.patch.yml`:

```yaml
- insert:
    - id: dino-mail-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dino-mail
        transport: stdio
        command: node
        args: ['/absolute/path/to/dino-mail/mcp/index.mjs']
        env:
          MORROW_URL: https://mail.example.com
          MORROW_TOKEN: !!js process.env.MORROW_TOKEN
        failOnStartupError: true
```

`dino-mail-mcp/package.json`:

```json
{
  "name": "@local/dino-mail-mcp",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

Install the directory with **Plugins → Add plugin** (or `plugin_manager`
`install_bundle` targeting the directory) and reopen the session. Tools appear
as `mcp__dino-mail__whoami`, `mcp__dino-mail__search_messages`, and so on.

DSH specifics:

* Credential-like ambient environment variables (`*KEY*`, `*PASSWORD*`,
  `*SECRET*`, `*TOKEN*`, `DSH_*`) are scrubbed from the spawned process, so
  `MORROW_TOKEN` must be listed in `env`. `!!js process.env.MORROW_TOKEN` reads
  it from the harness environment without writing the secret into the bundle;
  a literal value works too but makes the bundle file a secret.
* `serverName` is the tool namespace (`mcp__dino-mail__*`) and must be unique among
  the profile's MCP servers.
* A configuration-only bundle also needs display metadata (localized
  title/description, icon) to look complete in the Plugins list; the two files
  above are the functional minimum.

## Security

* **Scoped, per-account tokens.** A token resolves to exactly one account and
  only the scopes it was created with: `read` for mail and attachment reads,
  `send` for reply/send (with attachments)/flags/move/trash, `calendar` for
  calendar reads, `calendar.write` for calendar event writes and `delete` for the
  permanent message delete. There is no account switching and no cookie
  fallback.
* **Read-only by default is a good default.** Give summarizing/search assistants
  a `read`-only token; add `send` only when the agent must answer mail.
* **Prefer one token per client.** Revoking one token (Settings → Agent access)
  does not disturb the others, and takes effect on the next request.
* **Tokens are bearer passwords.** The app stores only their SHA-256 hash and
  shows the plaintext once; serve DinoMail over HTTPS (`APP_URL=https://…`) when
  the MCP host runs off the same machine, and never commit a token or paste it
  into a shared file. The MCP server logs just the first 7 characters.
* **Read-mostly by design.** The Agent API — and therefore this server — has no
  alias/domain/account/mailbox administration, no settings and no draft writing.
  A normal delete is a move to Trash; a permanent delete exists only for tokens
  explicitly granted `delete`. Attachment access is bounded (8 MiB per download,
  10 files / 5 MiB per send) and never exposes the attachment backend.
* The Agent API rate limits every request per token (default 60/minute,
  1000/hour; see `app/docs/agent-api.md` §6). A limited call is an MCP error, so
  the host can wait and retry. Put the app behind the same proxy/edge limits as
  the rest of DinoMail if it is internet-facing.

## Limitations

* **Attachment size caps**: downloads are limited to 8 MiB decoded per part (the
  Agent API serves JSON only, so bigger files must be fetched in the web app),
  and send/reply accept at most 10 files / 5 MiB decoded in total.
* **No drafts**: `send_message` sends immediately; `reply_to_message` stores the
  Sent copy. Draft folders are readable but not writable.
* **No per-occurrence calendar delete**: `delete_event` deletes a whole event or
  an entire recurring series.
* **Permanent delete is scope-gated**: `delete_message` moves to Trash by
  default; `permanent: true` requires a token created with the `delete` scope.
* **No account switching**: a token acts as its owner account and nothing else.
* **Rate limits apply**: the Agent API allows 60 requests/minute and 1000/hour
  per token by default; the tools surface a 429 as an MCP error, so a host should
  wait and retry.
* Requires the app to be reachable from the MCP host process (localhost counts).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `MORROW_TOKEN is not set` in the client's MCP log | Add the token to the host's `env`; MCP hosts do not inherit your shell environment. |
| `HTTP 401, invalid_token` / `revoked_token` | Recreate the token; make sure it belongs to this app instance and was not revoked. |
| `HTTP 403, insufficient_scope` | The tool needs a scope the token lacks (e.g. `send` for `reply_to_message`). Mint a token with that scope. |
| `Could not reach DinoMail … fetch failed` | Check `MORROW_URL` (scheme included, no `/api` suffix) and that the app is running. |
| Server exits with a Node error | Run the configured command by hand — usually `pnpm install` was not run in `mcp/`. |
| `HTTP 400, not_repliable` | The message has no usable sender/Message-ID; use `send_message`. |
| `HTTP 413, attachment_too_large` | The attachment is larger than the 8 MiB decoded agent download cap; fetch it in the web app instead. |
| `HTTP 413, attachments_too_large` / `too_many_attachments` | The send/reply exceeds 10 files or 5 MiB decoded total; split or shrink the files. |
| `HTTP 403, insufficient_scope` on `delete_message permanent=true` | The token lacks the `delete` scope (mint a new token with it) — or use the default Trash delete. |
| `HTTP 429, rate_limited` | The token hit its per-minute/per-hour budget; wait for the Retry-After period and retry. |

## Related docs

* [`mcp/README.md`](../mcp/README.md) — the server package: install, env, tool
  table, client config, security, troubleshooting, development notes.
* [`app/docs/agent-api.md`](../app/docs/agent-api.md) — the complete Agent API
  contract (auth, scopes, errors, request/response shapes).
* [`docs/deploy.md`](deploy.md) — deployment, HTTPS/`APP_URL`, environment.
* [`docs/architecture.md`](architecture.md) — how the app, mail store and API fit
  together.
