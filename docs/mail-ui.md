# Mail UI: Gmail-style list, multi-select, pagination and mobile

This document covers the mail-list work added for the feedback:

> „nu putem selecta email-uri (gen checkbox, daca tinem apasat shift) si nu e
> optimizat nici pentru mobil, daca selectam un email sa avem mail-ul dupa pe
> toata fereastra cu back etc.”
>
> „sa avem in settings optiune sa nu mai avem 2 coloane (mail-uri + content), sa
> afisam exact ca la gmail”
>
> „avem paginare sau load more?”

Delivered as one coherent list experience:

1. **Multi-select + bulk actions** — row checkboxes, Shift-click ranges,
   select-all/indeterminate, a selection action bar and one batch endpoint.
2. **Layout preference (Settings → Mail)** — per-account `gmail` (default:
   single full-width, Gmail-like list; a conversation opens full-width with
   Back) or `split` (classic list + reading pane).
3. **Pagination / Load more** — 50-message pages with `total`, `hasMore`, a
   "Showing X of Y messages" footer and a Load more button.
4. **Mobile / tablet master/detail** — off-canvas sidebar drawer, condensed
   topbar, full-width list, content-area reader (topbar/sidebar kept) with a prominent Back, full-screen
   compose, usable actions and no horizontal overflow at 390px.

Screenshots (in `docs/screens/`):

| File | Shows |
| --- | --- |
| [`mail-gmail.png`](screens/mail-gmail.png) | Default Gmail layout at 1440×900: single full-width list, Gmail-like rows (checkbox slot, star, avatar, sender, subject, preview, time, category chips), sidebar kept, 50 of 55 loaded. |
| [`mail-load-more.png`](screens/mail-load-more.png) | The list footer: "Showing 50 of 55 messages" + **Load more**, calendar/paperclip row icons. |
| [`mail-gmail-reader.png`](screens/mail-gmail-reader.png) | Gmail layout: a conversation opened in the content area (topbar + sidebar kept) with a prominent **Back** button (no reading-pane column). |
| [`mail-multiselect.png`](screens/mail-multiselect.png) | Multi-select: indeterminate select-all, "5 selected", action bar (Mark read / Mark unread / Star / Unstar / Move to / Delete / Clear), highlighted picked rows. |
| [`mobile-mail-list.png`](screens/mobile-mail-list.png) | 390×844 Gmail list: hamburger, condensed topbar, full-width search, always-visible checkboxes + stars, full-width rows. |
| [`mobile-mail-loadmore.png`](screens/mobile-mail-loadmore.png) | Mobile list footer + Load more. |
| [`mobile-mail-select.png`](screens/mobile-mail-select.png) | Mobile multi-select: selected row, "1 selected" bar fitting the viewport. |
| [`mobile-mail-reader.png`](screens/mobile-mail-reader.png) | Mobile content-area reader (topbar kept): **Back** first in the toolbar, wrapped actions, HTML iframe, attachment chip. |
| [`mobile-drawer.png`](screens/mobile-drawer.png) | Off-canvas sidebar drawer (Compose, folders, categories, workspace, close button, backdrop). |
| [`compose-resize.png`](screens/compose-resize.png) | Desktop compose/reply window resized from its top-left accent outer curve (bottom-right anchored, fields + footer pinned). |
| [`mail-split.png`](screens/mail-split.png) | Classic **split** layout (list + reading pane) with two rows selected: row select boxes are vertically centred in their cards, like Gmail rows. |
| [`trash-empty-list.png`](screens/trash-empty-list.png) | Trash list (Gmail layout): the Empty Trash bar sits under the list header so Trash can be emptied without opening a message. |
| [`trash-empty-confirm.png`](screens/trash-empty-confirm.png) | In-app Empty Trash confirmation: count + mailbox, irreversibility warning, danger confirm and Cancel. |
| [`mobile-compose.png`](screens/mobile-compose.png) | Full-window compose with usable To/Cc/Bcc/Subject/body and pinned Send/attachments footer (resize curve hidden). |
| [`mobile-mail-dark.png`](screens/mobile-mail-dark.png) | Dark theme: Back/action buttons and plain-text reader body readable on dark surfaces. |
| [`tablet-mail.png`](screens/tablet-mail.png) | 768×1024 tablet: single-pane Gmail list with hamburger; opening a mail uses the same content-area reader. |

The older split-layout screenshots ([`mail-html.png`](screens/mail-html.png),
[`mail-avatars.png`](screens/mail-avatars.png), [`dark-mail.png`](screens/dark-mail.png),
… ) are still produced by their smokes with the account pinned to `split`; see
[`mail-view.md`](mail-view.md) for HTML rendering and sender avatars.

---

## 1. Layout preference — Settings → Mail

### Contract: `GET/PUT /api/settings/mail`

Per-account (per-mailbox) preference, stored in a lazily created
`account_mail_prefs(account_id TEXT PRIMARY KEY, layout TEXT NOT NULL, updated_at INTEGER NOT NULL)`
table (`app/src/server/mail/prefs.ts`). No migration step is needed; the table
is created on first read/write, and an account without a row uses the default.

```
GET /api/settings/mail        (session, acting account; mailboxes.read)
PUT /api/settings/mail        {layout: 'gmail' | 'split'}   (session, acting account)

200 {layout: 'gmail' | 'split', defaults: {layout: 'gmail'}, updatedAt: number | null}
    updatedAt is epoch ms of the last save; null while the account still uses defaults.
```

- **Default is `gmail`** for every account (also existing ones, so the user's
  requested single-column view is what they get after deploy; `split` is opt-in).
- Validation: invalid JSON → 400 `invalid_json`; non-object body → 400
  `invalid_body`; `layout` missing/not `gmail`/`split` → 400 `invalid_layout`
  with a message naming both valid values. A no-op save (same layout) still
  bumps `updatedAt`.
- Permission on `PUT`: the account's own session, owner/admin, or any session
  holding effective `read_write`/`manage` on the acting account (account-wide
  grant or a folder-scoped write grant — the same `hasAnyWriteAccess` rule as
  mail writes). Read-only grants answer the shared 403
  `{error: 'forbidden', reason: 'read_only', required: 'read_write', message}`
  and the stored layout is untouched. `GET` works for any session that can read
  mail (so Settings can show the current value even for read-only access).
- The acting account is resolved exactly like the rest of the mail API (session
  + signed `morrow_account` switch cookie); switching the topbar mailbox
  switches the pref, like themes/appearance.
- Errors always use `{error, message}`; non-2xx statuses. The Settings → Mail
  view (task-59) renders `message` on Save errors.

### Client behaviour (`Mail.tsx`)

- On mount / account switch: read `GET /api/settings/mail`, cache the result in
  `localStorage` under `dino-mail:mail-layout:<accountId>` (and `:acting` before
  the account list resolves) so a reload paints the saved layout without a
  flash. The server remains the source of truth.
- Live update: listens for the `window` event **`dino-mail:mail-prefs-changed`**
  with `detail: {layout}` (dispatched by Settings after a successful save) and
  applies it immediately without reload; also refetches on window `focus`
  (another tab / Settings save).
- Switching layout closes any open Gmail reader; the list effect restarts at
  page 1. `split` → `gmail` leaves the last-opened row highlighted but hides the
  reading pane; `gmail` → `split` lets the reading pane auto-open the newest
  conversation.
- An older server without `/api/settings/mail` falls back to the cached/default
  `gmail`.

### Gmail layout (default)

- **One column**: on desktop the shell sidebar and topbar stay; the list takes
  the whole remaining content width and there is no reading-pane column. On
  phones/tablets the list is the only column.
- **Gmail-like rows** (`.mailcard.gmail-row`): flat rows with a hairline
  separator instead of cards, containing, left to right:
  1. **checkbox** (reserved slot; revealed on hover/focus/selection; always
     visible on touch),
  2. **star** button (`.rowstar`; outline → filled with the theme's warning
     colour; toggles the whole conversation through the batch endpoint and
     never opens the reader),
  3. **sender avatar** (the existing sender-avatar resolution: internal
     identity image → Gravatar → favicon → initials; see `mail-view.md`),
  4. **sender** (bold when unread), **subject** (bold when unread), **preview**,
     **category chips** (plus-addressing / manual categories, up to 3),
     "N messages"/"Starred"/folder tags,
  5. right-aligned **time/date**, preceded by **calendar** and **paperclip**
     icons when the stored MIME has a calendar part / a non-inline attachment.
- **Unread emphasis**: bold sender + subject, `--unread-bg` tint; the old blue
  dot is omitted in Gmail rows (kept in split rows).
- **Toolbar** (`.listhead`): select-all checkbox, list title, loaded
  conversation count, category chip + clear ×, acting-account pill, refresh.
  In selection mode the title area switches to "N selected" (+ "M messages"
  when a thread has several loaded copies), a spacer and **Clear**.
- **Opening a conversation**: clicking any row (or pressing its checkbox then
  the row) replaces the list with the reader **inside the app content area** —
  the shell topbar and sidebar stay visible and usable, the list is hidden
  (still mounted), and the reader fills the remaining space with a prominent
  accent **Back** button as the first reader action. Back (or Escape) restores
  the list; folder, search, loaded pages, scroll position and multi-select
  selection are all preserved. The reader keeps every existing feature: HTML
  iframe, sender avatars, attachment chips, Reply/Forward prefill, star,
  mark-unread, archive/trash, move menu, category add/remove, Empty Trash (same
  in-app confirmation as the Trash list bar).
- **Browser Back** is not wired to the reader (the SPA router owns history);
  the UI Back button and Escape are the supported ways back. See limitations.

### Compose / Reply / Forward window: resize from the top-left corner

- **Desktop (`.composer-wrap` + `.composer`, bottom-right docked)**: the compose
  window — New message, **Reply**, **Forward**, and Draft — is wrapped in
  `.composer-wrap` and carries a `button.composer-resize` at its top-left
  corner. The handle draws an **outer accent curve** (`path.composer-resize-arc`,
  1.5px `var(--accent)`, 2px on hover/focus/drag, with a thin `var(--surface)`
  halo so it reads on both light and dark scrims) ~4px outside the 16px rounded
  corner; the 40×40 transparent hit area has `cursor: nwse-resize`.
- **Drag behaviour**: press and drag the curve — moving left/up grows width and
  height, moving right/down shrinks them; the **bottom-right corner stays
  anchored** (overlay is `align-items:flex-end; justify-content:flex-end` with
  the 24px gutter). Pointer capture keeps the drag alive outside the arc; while
  dragging, text selection is suppressed and the cursor stays `nwse-resize`.
- **Bounds**: minimum **380×360**; maximum = viewport minus the 48px overlay
  gutter (e.g. 1392×852 at 1440×900). Window resize clamps an open window.
- **Fields/footer**: `.composer` is a flex column; `.cb` scrolls when the window
  is short, the footer (Send/Save draft/Attach/Discard) stays pinned, and the
  textarea grows with the window.
- **Persistence**: the size is stored in `localStorage` under
  `dino-mail:compose-size:v1` and restored for the next compose/reply/forward
  (clamped to the current viewport). **Double-click** the curve or press
  **Home/0** on it to reset to the default 520px card (auto height); keyboard
  **←/→/↑/↓** nudge by 16px (Shift = 40px). The handle has
  `aria-label="Resize message window"` and a title tooltip.
- **Phones (≤900px)**: compose stays the full-window sheet; the resize curve and
  button are `display:none`, and the wrapper/composer are forced to 100%×100%.
  Shared `ComposeDialog` means Reply and Forward get the exact same behaviour.

### Split layout

- Unchanged desktop three-pane layout: list + reading pane (and sidebar), reader
  auto-opens the newest conversation, row click opens it in the pane, Back is
  not shown. Gmail-only extras (row star, row icons, category chips in rows,
  flat rows) are not rendered.
- **Selection boxes are vertically centred**: split rows top-align avatar + text
  (the classic card), so the row checkbox uses `align-self: center` — it sits in
  the vertical middle of the card (also for 3-line rows and on mobile split),
  matching the Gmail rows (`align-items: center`). The header select-all stays
  centred in the 48px list header; the checkbox keeps its slot so hovering /
  entering selection mode never shifts the row text.
- On phones/tablets (`≤900px`) split still uses the single-column list and the
  content-area master/detail reader with Back (topbar kept) — both layouts have
  the same mobile navigation.

---

## 2. Multi-select and bulk actions

### Selection model

- **Unit of selection = visible row = conversation (thread)**. Selection is a
  `Set<threadId>` plus one **anchor** thread id. This matches what the list
  renders (one row per thread) and what the reader treats as one conversation.
- **Expanding to messages**: a bulk action sends every *loaded* message of the
  selected conversations (`group.items.map(item => item.id)`). The list's
  loaded window is at most 100 messages today (paged 50 by 50), so a selection
  always stays under the server's 200-id cap; the client also trims/dedupes
  defensively. A thread's all-loaded messages are acted on (e.g. mark read marks
  the whole loaded thread; star stars all loaded copies).
- **Plain checkbox click**: toggles that row and makes it the anchor.
- **Shift-click** on a checkbox **or on a row body**: adds the contiguous
  visible range from the last anchor to the clicked row (inclusive), preserving
  earlier selection outside the range (union). Without an anchor the clicked
  row becomes the anchor and is selected. Shift-clicking a row never opens the
  reader.
- **Header select-all**: selects all *loaded* rows; shows indeterminate
  (`input.indeterminate` + `aria-checked="mixed"`) for a partial selection; a
  second click clears. "Select all" does **not** mean every message in the
  folder beyond the loaded pages (see limitations).
- **Row click**: plain click still opens the conversation (full-window in Gmail
  and on mobile; in the pane in split desktop). A click on the checkbox or star
  stops propagation.
- **Selection highlight**: selected rows get `.picked` (tinted background,
  info-coloured left edge). The last-opened row keeps `.sel` (the old highlight)
  independently.
- Selection is cleared on: folder / category / search / account / layout change,
  any list reload (refresh / reloadKey / version), after a bulk action succeeds,
  Clear button, and **Escape** when no content-area reader is open and no text
  field, select, overlay/palette/modal owns the key. Escape in the reader closes
  the reader first. A failed bulk action keeps the selection (so it can be
  retried) and shows the error in the list.
- **Read-only selections**: if any selected message lives in a folder the
  session cannot write, every bulk button is disabled and a "Read-only
  selection" hint appears. Move targets that are read-only or that already
  contain every selected message are disabled; Delete is disabled when all
  selected messages are already in Trash.
- **Keyboard**: every checkbox is a real `<input type="checkbox">` with an
  `aria-label` (`Select conversation from …`, select-all label), focused via
  Tab and toggled with Space; row checkboxes have a ≥24px hit target, 30px+ on
  touch. Action buttons are real buttons with titles/aria labels.

### Action bar

Rendered below the list head when a selection exists (`role="toolbar"`,
`aria-label="Actions for the selected conversations"`):

| Control | Batch action | Notes |
| --- | --- | --- |
| `N selected` (+ `M messages`) | — | `role="status" aria-live="polite"` |
| Mark read | `read` | rows update in place; sidebar/tag counts refresh |
| Mark unread | `unread` | in-place update avoids the reader's auto-mark-read (an open split reader is not re-fetched) |
| Star | `star` | sets all loaded copies flagged; in-place + sidebar refresh |
| Unstar | `unstar` | in Starred view the row leaves the list → reload |
| Move to ▾ | `move` + `folder` | native `<select>`; lists visible writable folders; current target disabled |
| Delete | `delete` | moves to Trash (never hard delete); disabled in/for Trash rows |
| Clear | — | clears selection; also `Esc` |

After **flag** actions (read/unread/star/unstar) the list and open thread are
updated in place and counts/tags are refreshed (`onFoldersChanged`), so the
loaded pages and scroll position are preserved and an open thread is not
re-opened. After **move/delete** the loaded window is re-read (see §3), rows
that left disappear, and on mobile/Gmail the content-area reader is closed.

Row-star (Gmail rows) uses the same batch endpoint with `star`/`unstar` on the
row's loaded messages and updates the row/sidebar in place; in the Starred view
un-starring reloads so the row disappears.

### Batch API — `POST /api/mail/batch`

```
POST /api/mail/batch        (session; acting account; needs read_write)
{ "action": "read" | "unread" | "star" | "unstar" | "move" | "delete" | "archive" | "spam" | "trash",
  "ids": ["<message-id>", ...],        // 1..200, duplicates collapse
  "folder": "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash"   // move only
}

200 { "ok": true, "action": "...", "affected": 3, "changed": 2,
      "ignored": 1, "ignoredIds": ["..."], "folder": "archive",   // folder present for moving actions
      "account": "adrian@mail.staticlabs.ro" }
400 { "error": "invalid_json" | "invalid_body" | "invalid_action" | "invalid_ids" | "invalid_folder", "message": "..." }
403 { "error": "forbidden", "reason": "read_only" | "folder_read_only" | "folder_not_granted", "message": "...", ... }
401 { "error": "unauthenticated" }
```

- **Actions**: `read`/`unread` set `seen`; `star`/`unstar` set `flagged`;
  `move` moves to `folder`; `archive`, `spam`, `trash` are shorthand moves to
  those folders; `delete` is the same as `trash` (mail is never dropped by a
  batch — the only hard delete stays `DELETE /api/mail/trash`, owner/admin only).
- **Validation**: JSON/object/action, `ids` must be an array of 1..200 non-empty
  strings; duplicates collapse in request order; `move` requires a real folder
  (not `starred`); invalid values answer 400 before any store lookup.
- **Permissions** mirror the single-message routes, per message:
  - a read-only session (account-wide `read`, or folder-grantee with no write)
    gets the shared 403 `read_only` up front, before ids are resolved;
  - flag actions and `delete`/`trash` need `read_write` on the folder the
    message currently lives in;
  - `move`/`archive`/`spam` need `read_write` on the source folder **and** the
    destination (`folder_not_granted` / `folder_read_only` otherwise);
  - a message in a folder the session cannot see is treated as not found and
    counted in `ignored` (never revealed or touched) — same as
    `GET /api/mail/message/:id` for folder-scoped grantees;
  - a visible message in a read-only folder rejects the **whole** request with
    403 `folder_read_only` **before** any write (no partial batch); the response
    carries `messageId`.
- **Truthfulness / cross-account**: `ids` not belonging to the acting account
  (unknown or another account's) are ignored and returned in `ignoredIds`;
  they can never be modified. `affected` = selected messages the action applied
  to (including ones already in the desired state); `changed` = ones that
  actually changed (flag flipped or folder moved); `ignored` = count of ignored
  ids. Repeating an action is idempotent: `affected` stays, `changed` becomes 0.
- **Transactions**: all writes (and CONDSTORE side-table updates) for one batch
  run in a single `BEGIN IMMEDIATE` SQLite transaction; an exception rolls the
  whole batch back. (A 403 is detected before the transaction/writes start.)
- **CONDSTORE / QRESYNC**:
  - flag changes bump the message's mod-sequence only when the effective flag
    actually changed (RFC 7162 §3.1; idempotent repeats do not bump) — the same
    rule as the single flags route (which now also bumps on real changes) and
    the category routes;
  - moves/delete mirror the single-message move route and keep the IMAP side
    tables in step: the source mailbox records the expunged UID with a fresh
    mod-seq (`imap_expunge_history`, so `VANISHED (EARLIER)`/`CHANGEDSINCE`
    replay sees it and HIGHESTMODSEQ advances), and the moved message gets a
    fresh mod-seq in the destination mailbox. (Before this change web moves left
    the mod-seq row pointing at the old mailbox.)
- **Tests**: `app/scripts/mail-batch-smoke.mjs` covers validation, the 200 cap,
  duplicate ids, read/unread + star/unstar idempotency and mod-seq bumps, move
  (fresh UID, archive/spam/trash/delete shorthand, CONDSTORE/QRESYNC sync),
  mixed source folders, cross-account ids, the signed acting-account switch,
  account-wide read-only 403, folder-scoped read/write permissions (including
  no-partial-write and ungranted-destination 403) and "delete without Trash
  granted".

---

## 2b. Emptying Trash (from the list and the reader)

- **List entry point**: the Trash folder gets a bar directly under the list
  header (`[data-trash-bar]`, `.trashbar`) whenever `total > 0` — note "Messages
  here are deleted forever." + `Empty Trash` button (`[data-action="empty-trash"]`).
  It is present in Gmail and split layouts, desktop and mobile (wraps at 390px),
  so emptying Trash no longer requires opening a message (in the Gmail layout the
  reader toolbar was the only place the button existed before).
- **Reader entry point**: the reader toolbar's `Empty Trash`
  (`[data-action="empty-trash-reader"]`) is kept and opens the same confirmation.
- **In-app confirmation** (`Modal name="empty-trash"`, `[data-modal="empty-trash"]`):
  centered card titled **Empty Trash?** with the mailbox subtitle, the exact
  count ("Permanently delete N messages from Trash of …?"), a warning that
  attachments and categories are removed permanently, the server error inline
  if the request fails (`role="alert"`), a red danger **Empty Trash** confirm
  (`[data-action="confirm-empty-trash"]`) and **Cancel**
  (`[data-action="cancel-empty-trash"]`). Backdrop/Escape close it unless a
  request is in flight; buttons are disabled while emptying (`Emptying…`).
  This replaces `window.confirm`, which browsers/installs may suppress.
- **What confirm does**: `DELETE /api/mail/trash` (owner/admin `mailboxes.write`,
  acting account only) hard-deletes every message whose mailbox role is `trash`
  (plus its tags/IMAP flag & modseq rows), then `refreshAll()` refreshes the list
  and folder counts (sidebar Trash badge → 0), clears any selection and closes
  the reader; the bar disappears and the Trash empty state shows. Cancel leaves
  everything untouched.
- **Tests**: `app/scripts/mail-select-mobile-smoke.mjs` → `[empty trash from the
  Trash list]`: list bar geometry/copy, in-app modal (centered, count/mailbox,
  danger confirm + Cancel), Cancel keeps all rows/total, confirm empties Trash +
  hides bar + resets sidebar count to 0, reader-toolbar entry uses the same modal
  and closes the reader, mobile 390px bar + modal fit and confirm empties Trash.

---

## 3. Pagination / "Load more"

### API — `GET /api/mail/list`

```
GET /api/mail/list?folder=inbox&tag=ops&limit=50&offset=0

200 { "folder": "inbox", "items": [...],
      "total": 189, "limit": 50, "offset": 0, "hasMore": true }
```

- `limit`: integer 1..200; **omitted defaults to 100** (the old hard cap, so
  older clients/agents keep their exact behaviour). `offset`: integer ≥ 0,
  default 0. Invalid values → 400 `invalid_limit` / `invalid_offset`.
- `total` is counted with the same folder/tag/permission scope as the page
  (`countByFolder`), so it is exact for tag filters, Starred and folder-scoped
  grantees (a folder-only grantee's total only counts granted folders and
  `hasMore` is computed against that total).
- `hasMore = offset + items.length < total`.
- **Stable ordering**: `ORDER BY received_at DESC, id DESC` (tiebreaker added to
  `listByFolder`, Starred and search), so equal timestamps cannot duplicate or
  skip a row across pages.
- Applies to every folder view including `starred`, `tag` filters and custom
  `limit`/`offset` on the same request; `GET /api/mail/tags` is unchanged.
- **Search** (`GET /api/mail/search`) stays capped at 100 hits and is not
  paginated; the UI footer says "N matches" (and notes the newest-100 cap when
  it applies).
- **Tests**: `app/scripts/mail-list-prefs-smoke.mjs` seeds 107 messages (105
  plain + attachment + calendar invite), and checks the default 100 cap,
  `{total, limit, offset, hasMore}`, 40/40/27 concatenation with no dup/skip,
  offset past the end, limit/offset validation, a forced `received_at` tie
  (id DESC tiebreaker), tag and Starred pagination, Archive/Inbox totals, and
  folder-scoped totals (ungranted folders excluded, `total` counted only over
  granted folders). It also covers the `/api/settings/mail` contract in §1.

### Client behaviour

- Initial page request: `limit=50&offset=0`; the response's `total`, `offset`
  and `hasMore` are kept. A server without the new fields falls back to one
  capped page (`total = items.length`, `hasMore = false`).
- **Footer** (`.listfoot`, under the rows): `Showing X of Y messages` (e.g.
  "Showing 50 of 189 messages"), a **Load more** button when `hasMore`, a
  disabled "Loading…" state while fetching, and an inline error + **Retry** on
  failure. For search it shows "N matches". Small folders show "Showing 2 of 2
  messages" (no Load more).
- **Load more** requests `offset = items.length`, `limit = 50`, de-duplicates by
  message id and appends. `groupByThread` re-runs over the combined list, so a
  conversation split across the page boundary **merges into its existing row**
  (its "N messages" tag grows; no duplicate row). `hasMore` comes from the
  server; an empty page stops the loop. A view key guards against a
  folder/search/layout change landing while a page is in flight.
- **Refresh keeps the loaded window**: `refreshAll()` (refresh button, reader
  star/move/delete, bulk move/delete, Empty Trash) re-reads `limit = min(200,
  max(50, loadedMessages))` from offset 0 and replaces the list, so "Load more"
  pages survive a star/move/delete instead of dropping back to page 1. Reader
  flag actions update in place without any list fetch.
- **Resets**: folder / category / search / account / layout change and
  `version` bumps (compose send/drafts) restart at offset 0, clear selection,
  close the reader (mobile/Gmail) and scroll the list to the top. Search and
  category changes also reset pagination.
- Refresh failure clears the list and shows the error (same as before); a
  Load-more failure keeps the loaded rows and shows Retry in the footer.
- Works in both layouts: Gmail footer is centered under the full-width list;
  split footer sits under the narrow list pane; mobile footer is reachable by
  scrolling the list (and `mobile-mail-loadmore.png` shows it).

### Limits

- "Select all" and Shift-ranges apply to **loaded rows** only; messages beyond
  the loaded pages are not selected (the server cap of 200 ids and the UI's
  loaded-window size are both documented).
- A refresh of a list with **more than 200 loaded messages** re-reads the newest
  200 and drops the rest back to page 1's `hasMore` state (the server's max
  `limit` is 200); the UI requests 50 per page, so this only matters after
  loading 5+ pages and then refreshing.
- Search is capped at 100 hits (no pagination) — unchanged from before.
- Threads are grouped client-side over the loaded messages; a thread whose
  messages span the page boundary shows the messages from the newest page until
  Load more brings the older ones in, then merges. (The reader always loads the
  whole thread from `GET /api/mail/thread/:threadId`.)

---

## 4. Mobile / tablet responsive shell

Breakpoint: **`max-width: 900px`** for the shell (sidebar drawer, condensed
topbar, full-screen compose), the Mail list/reader split and the other screens'
safe gutters. Above 900px the desktop layout applies (with Gmail or split Mail).
`matchMedia('(max-width: 900px)')` in `Mail.tsx` mirrors the CSS breakpoint so
the reader/auto-select logic agrees with the styles.

### App shell (`App.tsx` + `styles.css`)

- **Topbar**: hamburger (`Open navigation`, `aria-controls="app-sidebar"`,
  `aria-expanded`), brand, compact account switcher (truncated email, unread
  count hidden; chevron kept), avatar/account menu; the search field moves to a
  second full-width row on the mail screen (`--mb-menu-top` positions the
  account dropdown as a viewport-fitting sheet); the Command-palette button is
  hidden at ≤900px and a "Command palette" row is available in the drawer.
- **Sidebar → off-canvas drawer**: fixed left panel (`min(84vw, 310px)`, above
  the mail reader, below the palette), transform slide-in, backdrop; closes on
  backdrop click, Escape, any nav/Compose click, and whenever the route or
  folder/category changes. Touch targets are 40px; a mobile-only header shows
  brand + close (×); Compose and "Command palette" move into the drawer.
- **Compose** (`.overlay.compose-overlay.on .composer`): full-window sheet at
  ≤900px — scrollable fields/body, pinned footer with Send/Save/Attach/Discard,
  safe-area padding; the desktop resize curve is hidden (`.composer-resize
  {display:none}` and `.composer-wrap` forced to 100%×100%); Send still
  validates To and stores the Sent copy. On desktop the same dialog is resizable
  from its top-left accent outer curve (see "Compose / Reply / Forward window").
- **Other screens at 390px**: light gutters for `.adminhead`, `.chips`,
  `.roster`, `.forms-roster`, `.quicklinks`; the existing overflow containers
  keep wide tables/calendars scrollable inside their pane instead of widening
  the page. Tested (no document-level horizontal overflow) on `/calendar`,
  `/admin`, `/admin/forms`, `/admin/accounts`, `/admin/domains`, `/settings`,
  `/booking`.

### Mail on phones/tablets (`mail-mobile.css`, `mail-view.css`)

- **List**: full width (390px), cards compacted in split (`padding 10px`,
  radius 18), Gmail rows flat and full-bleed; checkboxes and row stars always
  visible and ≥24px/34px hit targets; category chips wrap. Toolbar wraps; the
  acting-account pill is hidden; refresh stays right-aligned.
- **Row tap → content-area reader**: `.list.reader-open` is hidden and
  `.reader.open` is an in-flow flex child (`position: relative`) inside the
  shell, so the **topbar stays visible** and on desktop the **sidebar stays
  visible**; background `--surface` (nearly opaque over a workspace background),
  own vertical scroll below the topbar, sticky reader toolbar, **Back** as the
  first action (accent-filled, 34px tall), actions wrap
  (`Mark unread`, star, archive, trash, Move select, Reply, Forward, Empty
  Trash), meta rows wrap, subject 17px, plain body full width, HTML iframe full
  width and auto-height (`max-height: none`, no nested scroll), attachments
  `min(320px, 100%)`. The list stays mounted underneath: Back restores scroll,
  selection, loaded pages and the footer state; Escape closes the reader too.
- **List state on Back**: folder/search/account/layout unchanged, `cards`
  scrollTop preserved, multi-select selection + action bar preserved, loaded
  pages + footer preserved, selected row still highlighted. Opening a mail never
  clears the multi-select selection (so you can go back and act on it).
- **Reader actions**: on phones the reader's Trash/Archive/Move actions close the
  reader and return to the list; Mark unread / star stay in the reader.
- **Gmail vs split on mobile**: both use the same single-column list +
  content-area reader with Back (topbar kept, list hidden). On split mobile,
  Gmail-only row extras (row star, row icons, category chips in rows) are
  absent; Mark read/unread, Move, Delete, Load more and the reader all work in
  both.
- **Dark themes**: selection bar uses `--muted`/`--ink`, action buttons
  `--surface`/`--ink`, picked rows `--active` + `--info` edge, checkboxes
  `--accent`/`--on-accent`, Back `--accent`/`--on-accent`, reader `--surface`.
  `mail-select-mobile-smoke.mjs` computes WCAG contrast for these in Dark on
  desktop and mobile (≥ 4.5:1) and asserts dark surfaces.
- **Safe areas**: topbar/drawer/reader/backdrop use `env(safe-area-inset-*)`
  where relevant (`viewport-fit=cover` is already set in `index.html`).

---

## 5. Tests, screenshots and regressions

### New scripts

| Script | What it covers |
| --- | --- |
| `app/scripts/mail-batch-smoke.mjs` | `POST /api/mail/batch`: validation/cap/dupes, permissions (read-only, folder-scoped read/write, ungranted destination, no partial write), cross-account/acting-account isolation, idempotency, mixed folders, CONDSTORE + QRESYNC on flags/moves. |
| `app/scripts/mail-list-prefs-smoke.mjs` | `GET /api/mail/list` pagination (limit/offset/total/hasMore, tiebreaker, tag/Starred/folder totals, folder-scoped totals, invalid values, list MIME flags) and `GET/PUT /api/settings/mail` (defaults, validation, persistence, per-account/acting-account, read-only 403, folder-scoped write). |
| `app/scripts/mail-select-mobile-smoke.mjs` | Headless Chrome (1440×900, 390×844 touch @2x, 768×1024): Gmail default layout, Gmail rows/icons/star/reader+Back, Load more + thread merge + footer, full multi-select (Shift ranges on checkbox and row, select-all/indeterminate, all bulk actions, Clear, Esc, category/search/folder resets), split layout (event switch, PUT+reload, pagination, bulk, reader pane), per-account layouts via topbar switcher, **desktop compose resize** (accent outer-curve handle geometry, drag grow/shrink with bottom-right anchored, 380×360 min, viewport-gutter max, localStorage persistence, double-click reset, keyboard arrows/Home, Reply uses the same window), **Empty Trash from the Trash list** (bar + in-app confirm modal: cancel keeps, confirm empties + counts reset, reader entry, 390px mobile), **split checkbox centring** (row select box centre == card centre on desktop + mobile split, header select-all centred), mobile Gmail (list, Load more, reader+Back state preservation, multi-select, search, drawer, compose full-window + handle hidden + send, dark contrast, split still content-area), 390px overflow audit for calendar/admin/forms/accounts/domains/settings/booking, tablet Gmail + split. Generates the 16 screenshots above (`compose-resize.png`, `mail-split.png`, `trash-empty-list.png`, `trash-empty-confirm.png` included). |

Run from `app/` after `pnpm build`:

```bash
node scripts/mail-batch-smoke.mjs
node scripts/mail-list-prefs-smoke.mjs
node scripts/mail-select-mobile-smoke.mjs
```

`mail-select-mobile-smoke.mjs` needs Chrome (`CHROME_PATH` override; default
macOS path) and a built `dist/client`. It seeds 55 messages over real SMTP,
including a thread whose root is on page 2 and reply on page 1, an HTML mail
with an attachment and a `.ics` calendar invite.

### Regressions

Run with the built client (`pnpm build` first):

```bash
node scripts/mail-view-ui-smoke.mjs
node scripts/appearance-ui-smoke.mjs
node scripts/tag-ui-smoke.mjs
node scripts/forms-ui-smoke.mjs
node scripts/calendar-ui-smoke.mjs
node scripts/branding-ui-smoke.mjs
node scripts/admin-ui-smoke.mjs
# server smokes
node scripts/mail-view-smoke.mjs
node scripts/tags-manual-smoke.mjs
node scripts/tags-smoke.mjs
node scripts/imap-keywords-smoke.mjs
```

Because the default layout is now **Gmail**, the two existing reader-focused UI
smokes — `mail-view-ui-smoke.mjs` (HTML/avatar/reader tests) and
`appearance-ui-smoke.mjs` (dark/background reader audits) — pin the test
accounts to `split` via `PUT /api/settings/mail {layout:'split'}` before Chrome
loads `/mail`, so they keep exercising the list + reading-pane layout and its
screenshots. `tag-ui-smoke.mjs` runs in the default Gmail layout and opens the
reader by clicking rows; it passes unchanged. The Gmail layout, layout setting
and event are covered by `mail-select-mobile-smoke.mjs`.

---

## 6. Limitations and notes

- **"Select all" = loaded rows** (all loaded pages of the current view), not the
  whole folder; Shift ranges are contiguous over loaded rows; there is no
  cross-page range. Virtualisation is not used (the list holds at most a few
  hundred rows; the server caps one page at 200 ids).
- **Thread-level bulk actions** apply to the thread's loaded messages only. A
  thread may have older messages on an unloaded page or in another folder; the
  reader still loads the whole thread when opened. Row-star similarly acts on
  the loaded copies of the row.
- **Row attachment/calendar icons** are a cheap MIME-header heuristic
  (`Content-Disposition: attachment`, `text/calendar`, `BEGIN:VCALENDAR`) over
  the stored raw mail, not a full MIME parse per row. Inline images and
  `Content-Disposition: inline` parts do not count; a mail with an attachment
  part that omits `Content-Disposition: attachment` may not show the paperclip
  in the list (the reader's attachment chips remain authoritative).
- **HTML mail in dark themes**: the iframe keeps a **light email canvas**
  (`#ffffff`, dark default text) regardless of the shell theme, and the email's
  own `<style>`/body background is applied after the base sheet so authored
  designs keep their background and colours (see `mail-view.md`). The **Plain
  text** toggle stays available.
- **Browser Back / history** does not close the content-area reader (the SPA
  router owns history); use the Back button or Escape. Deep-linking a message
  is not added.
- **Refresh window cap**: refreshing a list with >200 loaded messages re-reads
  the newest 200 (then `hasMore` lets you load more again).
- **Search** is capped at 100 hits and not paginated (`GET /api/mail/search`
  unchanged); "Load more" is therefore hidden for search results.
- **Move timing / CONDSTORE**: web-API moves (single and batch) now record a
  source expunge and a destination mod-seq; IMAP clients that are already
  selected on the source mailbox update on their next poll/FETCH rather than
  via a pushed EXPUNGE (no IDLE notification is emitted by web actions; this
  was already true for single-message moves).
- **Read-only grantees** cannot save the layout (`PUT` → 403 `read_only`); they
  still read the current Gmail/split layout and see the default fallback. A
  folder-scoped `read_write` grantee can save the acting account's layout (mail
  write access), which does not expose any mail data.
- **Mobile drawer** has no focus trap/`inert` on the background; it closes on
  Escape, backdrop and navigation. `prefers-reduced-motion` is not special-cased
  for the 0.2s drawer slide.
- **Drag-select** and touch long-press selection are not implemented; tap
  checkboxes (or Shift-click with a hardware keyboard/pointer) are the ways to
  select.
- The Gmail row keeps the existing compact `time` format (`HH:MM` today, `d MMM`
  otherwise) rather than Gmail's full date/thread columns; "N messages" marks
  threads. No pagination controls beyond Load more (no numbered pages).
- No database migration is required: `account_mail_prefs` is lazy and defaults
  to `gmail`; the list response is additive (`total/limit/offset/hasMore`,
  `hasAttachments/hasCalendar`).

## 7. Deploy notes

- No new env vars, no schema migration, no new dependencies. Rebuild the client
  and server (`pnpm build` / the Docker image) and redeploy as usual; the
  production host is `https://mail.staticlabs.ro` (lead deploys).
- After deploy every existing account starts in the **Gmail** layout (default).
  Users can switch to split in **Settings → Mail** (`/settings?view=mail`,
  built against the same `/api/settings/mail` contract); the choice is saved
  per mailbox in `account_mail_prefs`.
- Existing API consumers: `GET /api/mail/list` without `limit`/`offset` still
  returns at most 100 rows exactly as before; only additive fields are new.
  `GET /api/mail/search`, tags, threads, attachments, send, IMAP and agent APIs
  are unchanged.
- The Settings → Mail view dispatches `dino-mail:mail-prefs-changed` after a
  successful save; Mail also refetches on mount/account switch/focus, so the
  event is an optimisation, not a requirement.
- Rollback: the new endpoint/table/list fields are additive and the UI defaults
  to Gmail; reverting the deploy restores the old split-only behaviour with the
  saved `split`/`gmail` rows ignored. No data cleanup is needed.
