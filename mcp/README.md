# DinoMail MCP server

A standalone [Model Context Protocol](https://modelcontextprotocol.io) server that
exposes DinoMail mail and calendar to an LLM agent over **stdio**. It is a thin,
dependency-light bridge to the [Agent API](../app/docs/agent-api.md): every tool
maps to one documented `/api/agent/*` endpoint, so the server cannot do more than
the token you give it allows.

* Plain ESM JavaScript, **no build step** — `node index.mjs` is the whole program.
* Fifteen tools: read mail, search, attachment download, reply, send (both with
  attachments), flags, move, delete (Trash or permanent), calendar read/write.
* Config is environment-only: `MORROW_URL` + `MORROW_TOKEN` (Bearer `mm_…`).
* Never writes the protocol on stderr; stdout is JSON-RPC only.

## Requirements

* Node.js **20+** (tested on Node 26).
* A running DinoMail app reachable over HTTP(S) — the VPS/Docker target or
  `pnpm dev` locally (API on `http://127.0.0.1:3000`).
* An **agent token** created in the app: **Settings → Agent access** (see
  [Create a token](#create-a-token)).

## Install

The server lives in `mcp/` and has its own `package.json`; it is not part of the
app build.

```bash
cd mcp
pnpm install          # or: npm install
```

There is nothing to compile. Verify the entry point:

```bash
node index.mjs --help
node index.mjs --version
```

## Configure

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `MORROW_URL` | no | `http://127.0.0.1:3000` | Base URL of the DinoMail app (no trailing `/api`). |
| `MORROW_TOKEN` | **yes** | — | Agent token from Settings → Agent access, `mm_…`. |
| `MORROW_TIMEOUT_MS` | no | `30000` | Per-request timeout for Agent API calls. |

The server refuses to start without a token and prints a short hint:

```
[dino-mail-mcp] MORROW_TOKEN is not set.
Create a token in the DinoMail app under Settings → Agent access, then expose it to this server:
  MORROW_TOKEN=mm_… node index.mjs
Set MORROW_URL too when the app is not on http://127.0.0.1:3000.
```

Run it by hand to check the connection:

```bash
cd mcp
MORROW_URL=https://mail.example.com MORROW_TOKEN=mm_… node index.mjs
# stderr: [dino-mail-mcp] v0.3.0 → https://mail.example.com (token mm_abcd…)
# stderr: [dino-mail-mcp] stdio transport ready
```

### Create a token

1. Sign in to DinoMail, open **Settings → Agent access**.
2. Create a token, label it per client (`Claude Desktop`, `Cursor`, …) and pick
   scopes: `read`, `send`, `calendar`, `calendar.write`, `delete`. **Use `read`
   only** unless the agent must write mail; add `calendar.write` for calendar
   changes and `delete` only for a token that may permanently drop messages.
3. Copy the plaintext token **once** — only a SHA-256 hash is stored, so it can
   never be shown again. Revoke it in the same screen; revocation is immediate.

## Tools

| Tool | Scope | Agent API endpoint | What it does |
| --- | --- | --- | --- |
| `whoami` | `read` | `GET /api/agent/me` | Account id/email/name + token scopes. Call first. |
| `list_folders` | `read` | `GET /api/agent/folders` | Folder counts/unread (inbox, sent, drafts, archive, spam, trash, starred). |
| `search_messages` | `read` | `GET /api/agent/messages` | Newest-first list/search; `folder`, `q`, `tag`, `limit`, `offset`; returns `total`. |
| `get_message` | `read` | `GET /api/agent/messages/:id` | Full message: text/HTML body, headers, attachment metadata. |
| `get_attachment` | `read` | `GET /api/agent/messages/:id/attachments[/:index]` | Metadata + `contentBase64` payload of one attachment. Cap 8 MiB decoded; `metadataOnly` skips the payload. |
| `get_thread` | `read` | `GET /api/agent/threads/:threadId` | Conversation, oldest first; accepts a thread id, message id or Message-ID. |
| `reply_to_message` | `send` | `POST /api/agent/reply` | Threaded reply to the original sender; server sets `In-Reply-To`/`References` and stores Sent. Optional `attachments` (max 10 files / 5 MiB decoded). |
| `send_message` | `send` | `POST /api/agent/send` | New message (`to`, `cc?`, `bcc?`, `subject`, `text`, `html?`, `attachments?`), stores Sent. |
| `set_flags` | `send` | `POST /api/agent/messages/:id/flags` | `seen` and/or `flagged`. |
| `move_message` | `send` | `POST /api/agent/messages/:id/move` | Move to inbox/sent/drafts/archive/spam/trash. |
| `delete_message` | `send` / `delete` | `DELETE /api/agent/messages/:id[?permanent=1]` | Trash by default; `permanent: true` drops the row and needs the explicit `delete` scope. |
| `list_calendar_events` | `calendar` | `GET /api/agent/calendar/events` | Expanded occurrences in a window (`from`, `to`, ISO-8601). |
| `create_event` | `calendar.write` | `POST /api/agent/calendar/events` | Create an event/series (`title`, `startsAt`, `endsAt`, `description?`, `location?`, `timezone?`, `allDay?`, `rrule?`, `exdates?`, `rdates?`). |
| `update_event` | `calendar.write` | `PATCH /api/agent/calendar/events/:id` | Partial update; `null` clears `description`/`location`/`rrule`. |
| `delete_event` | `calendar.write` | `DELETE /api/agent/calendar/events/:id` | Delete an event; a series master deletes the whole series. |

Attachment limits are the same as the app's own reader/composer: a download is
capped at **8 MiB decoded** per attachment and a send/reply accepts at most
**10 files / 5 MiB decoded total**. The tools validate the send limits before the
HTTP call and both limits come back as MCP tool errors (`413 …`) when exceeded.

Results are compact single-line JSON text blocks. A non-2xx Agent API answer
becomes an MCP tool error (`isError: true`) whose text carries the HTTP status,
the stable `error` code and the server's `message`, e.g.:

```
DinoMail API error (HTTP 403, insufficient_scope): This agent token does not have the "send" scope.
```

## Client configuration

Every host below runs the same command with the same two environment variables;
only the config file format differs.

The env var names `MORROW_URL`, `MORROW_TOKEN` and `MORROW_TIMEOUT_MS` are kept
from before the Morrow → DinoMail rename. Config keys and `serverName` below
use the technical identifier `dino-mail` (matching the package name; the brand
is DinoMail); an existing host config that still says `morrow` keeps working
(only its tool namespace stays `mcp__morrow__*`).

### Claude Desktop

Config file: `~/Library/Application Support/Claude/claude_desktop_config.json` on
macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows. Merge into the
existing `mcpServers` object and restart Claude Desktop:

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

Project config `.cursor/mcp.json` (or global `~/.cursor/mcp.json`), same shape.
Reload the window and enable the server in **Cursor Settings → MCP**:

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

Cursor asks for approval before each tool call by default.

### DeepSeek Harness (DSH)

DSH does **not** read Claude/Cursor `mcpServers` JSON. It loads MCP servers
through its bundled `@deepseek-ai/dsh-mcp-client` plugin, configured from a small
**configuration-only plugin bundle** (a directory with a `package.json` and a
`cordis.patch.yml`). This snippet follows the `@deepseek-ai/dsh-mcp-client`
README shipped with DSH 0.2.2-rc.5; the stdio form of that bundle is:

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

Then install that directory with **Plugins → Add plugin** (or `plugin_manager`
`install_bundle` with the directory as `target`) and reopen the session. The
tools appear as `mcp__dino-mail__whoami`, `mcp__dino-mail__search_messages`, ….

Notes for DSH specifically:

* Ambient credential-like variables (`*KEY*`, `*PASSWORD*`, `*SECRET*`,
  `*TOKEN*`, `DSH_*`) are scrubbed from the spawned process, so `MORROW_TOKEN`
  must be set explicitly in `env`. The `!!js process.env.MORROW_TOKEN` form reads
  it from the harness environment instead of copying the secret into the bundle;
  if you put the literal token in the YAML, treat the bundle file as a secret.
* A configuration-only bundle needs a localized display name/description and an
  icon for the Plugins list; the two files above are the functional minimum.
* `serverName` becomes the tool namespace (`mcp__dino-mail__*`) and must be unique
  among the profile's MCP servers.

## Security

* Tokens are per account and scope-limited (`read`, `send`, `calendar`,
  `calendar.write`, `delete`); the Agent API has no cookie fallback and no
  account switching. A token cannot read another account's mail, and a permanent
  delete requires a token explicitly created with `delete`.
* Prefer a **read-only** token for assistants that only summarize/search mail.
  Use one token per client so revoking one does not break the others. Revoke
  stale tokens in Settings → Agent access — the next request fails immediately.
* Tokens are bearer credentials: use HTTPS for any non-local `MORROW_URL` and
  never commit a token or paste it into a shared config file. This server logs
  only the first 7 characters (`mm_abcd…`).
* The server inherits the Agent API's limits: no IMAP/SMTP credentials, no admin
  or settings endpoints, no drafts, bounded attachment transfer (8 MiB per
  download, 10 files / 5 MiB per send), and the per-token rate limit (default
  60/minute, 1000/hour — surfaced as an MCP error on 429).
* Agent tokens are stored hashed (SHA-256) in DinoMail; the plaintext exists only
  in your MCP config.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `MORROW_TOKEN is not set` on startup | Add the token to the host's `env` block; hosts do not inherit your shell. |
| `HTTP 401, invalid_token` / `revoked_token` | Token mistyped, created on another app instance, or revoked. Mint a new one. |
| `HTTP 403, insufficient_scope` | The tool needs a scope the token lacks — e.g. `reply_to_message` needs `send`. Mint a token with the scope or use a read-only token for reads. |
| `Could not reach DinoMail … fetch failed` | Wrong `MORROW_URL` (include `http://`/`https://`, no `/api` suffix) or the app is down. |
| Tools missing in the host | Check the host's MCP log; run the command by hand from the config's `command`/`args`. Node errors such as `Cannot find module` mean `pnpm install` was not run in `mcp/`. |
| `HTTP 400, not_repliable` | The original message has no usable sender/Message-ID; use `send_message` instead. |
| `HTTP 413, attachment_too_large` | The download exceeds the 8 MiB decoded cap; fetch that file in the web app. |
| `HTTP 413, attachments_too_large` / `too_many_attachments` | The send/reply exceeds 10 files or 5 MiB decoded total. |
| `HTTP 403, insufficient_scope` on a permanent delete | The token lacks `delete`; mint one with it or use the default Trash delete. |
| `HTTP 429, rate_limited` | Per-token rate limit hit; wait for Retry-After and retry. |

## Development

```bash
cd mcp
pnpm install
node --check index.mjs            # syntax
node index.mjs --help
# and a manual stdio smoke test with any MCP client / the SDK Client transport.
```

The tool surface is intentionally one-to-one with `app/docs/agent-api.md`; when
that document changes, update `index.mjs` and this table together. Tested against
a fresh DinoMail instance with real auth: stdio `initialize`, `tools/list`, every
`tools/call` (including attachment upload/download byte-equality, calendar CRUD,
permanent delete and MCP error mapping), the read-only-token 403 path, the
missing-token startup error and Agent API error mapping.
