# Changelog

## v0.9.6.dev16 (unreleased; PR #49, 2026-12-24; supersedes unmerged dev15) — iPhone terminal paste

### Bug fixes

- The mobile keybar Paste button uses a trusted click instead of touch pointerdown
  (#14, #27) and no longer immediately refocuses xterm during native clipboard approval.
- Clipboard failures are visible, distinguish missing secure context/API, rejected
  reads and empty clipboard (#22, #27), and offer a native editable-field manual
  paste fallback with explicit confirmation and non-sensitive diagnostics.
- Clipboard reads have a 12-second application deadline; a hung read cannot
  disable Paste indefinitely. Keybar reads fall back to manual paste; desktop
  right-click failures report a toast without interrupting the terminal with a
  modal. Late promise settlement is ignored even if the manual field is open.
- Pending reads and manual buffers are scoped to the original live terminal connection,
  cleared on close or session switch, and cannot paste into a different session.
  Paste still uses xterm bracketed paste, never a raw Ctrl+V byte.
- PTY diagnostic logging identifies bracketed paste and mouse frames without logging
  the input payload.

### Deployment and verification

- Frontend cache-buster bump to 0.9.6.dev16. Run `uv sync --extra dev`, restart,
  then close/reopen or refresh existing Safari/PWA tabs before testing.
- Real iPhone iOS 27.2 validation in Safari and installed Home Screen mode remains
  outstanding. Record the diagnostic fields if a read fails; no clipboard text is
  included. The touch-event and focus hypotheses are not yet proven on hardware.


## v0.9.6.dev14 (unreleased; PR #46, 2026-12-24) — title, rename, grouped and pinned session list

### Features

- **The browser title names the open session (#44)**: `(1) box - muxplex - timebot`, so
  several muxplex tabs can be told apart. It follows switches and renames, and goes back to
  `box - muxplex` on the grid.
- **Rename from the terminal header (#32).** Every local session has a ✎ right beside its
  name: on the pills, in the folder and Other Sessions menus, and in the phone header. The
  input opens under the header instead of over the terminal. Escape cancels the rename
  without leaving the terminal. After a mouse rename you can type in the terminal straight
  away; keyboard users return to the ✎.
- **The session list is grouped by project folder (#34)**, in the same order as the header
  (most recently used first), with `(no folder)` last. With several devices, folders sit
  under their device. A scrolled list keeps its place when a folder moves to the top. With
  "Directory auto-views" off, the list is flat as before.
- **Pin the session list open (#33).** The pin beside the ‹ keeps the list open through
  session switches and clicks in the terminal, and places it beside the terminal instead of
  over it in windows narrower than 960px. It is remembered per browser. Below 600px there
  is no room for both, so the pin is hidden and ignored until the window is wider again.

### Bug fixes

- **A connection drop after renaming the open session no longer shows "Session ended."**
  The browser kept reconnecting under the old name, and the running ttyd still targeted it.
  Both now follow the rename, including one made in another browser.
- **A rename can no longer be interrupted halfway by the background refresh**, which could
  see the old name missing and stop the terminal. The renamed session also keeps its
  thumbnail and folder instead of losing them for up to two seconds.
- A session on another device no longer blocks reusing its name locally.
- The header's pills no longer overflow after a phone is turned from upright to sideways.

### Deployment

- **Server code changed: restart muxplex.** After updating, run `uv sync --extra dev`, then
  restart, then reload open muxplex tabs.

## v0.9.6.dev13 (unreleased; PR #42, 2026-11-10) — split UTF-8 characters

### Bug fixes

- **No more `�` and stray border fragments while scrolling (#41).** ttyd sends terminal
  output in chunks cut at arbitrary byte boundaries, and each chunk was decoded on its own,
  so a character split across two chunks became two or three `�`. Each `�` took a column,
  which pushed the rest of the line right of where tmux thought it was, and tmux's later
  redraw left the overshoot behind as stray `┤` / `─┤` fragments past a table's right
  edge. Wheel-scrolling a large table made it frequent. Output is now decoded as a stream,
  with one decoder per connection.

### Deployment

- **Frontend cache-buster bump to 0.9.6.dev13.** After updating, run
  `uv sync --extra dev` before restarting, then reload open muxplex tabs.

## v0.9.6.dev12 (unreleased; PR #40, 2026-11-10) — emoji cell widths

### Bug fixes

- **Tables with emoji no longer misalign in the terminal.** xterm.js 5.3 counted emoji
  such as ✅ 🔍 📊 as one column, while tmux and the programs inside it (Claude Code
  included) count two. Each emoji pulled the rest of its row one column left, so table
  borders went jagged, the emoji overlapped the next character, and redraws could leave
  stray fragments. The terminal now uses the Unicode 11 width table
  (`xterm-addon-unicode11` 0.6.0, vendored), which agrees with tmux on all but about
  110 emoji, all added after 2018 (🫠, 🛟 and similar), which still count as one
  column. Copied text was never affected.

### Deployment

- **Frontend cache-buster bump to 0.9.6.dev12.** After updating, run
  `uv sync --extra dev` before restarting, then reload open muxplex tabs.

## v0.9.6.dev11 (unreleased; PR #35, 2026-11-03) — clipboard and session identity

### Bug fixes

- **OSC 52 clipboard fidelity (#30):** decode UTF-8 payloads correctly; malformed, empty,
  and unsupported OSC 52 requests do not change the clipboard.
- **Session navigation races (#31):** serialize navigation and Back against ttyd transitions
  and bind the initial local/federated WebSocket to the server-issued connection lease.
  A delayed or stale tab cannot attach to another session's ttyd. Recovery POSTs must
  present their original lease and receive HTTP 409 without restarting ttyd if it changed
  (including alpha → beta → alpha).
- **Dead sessions have a distinct terminal reason:** a missing local tmux session
  responds with HTTP 404 on reconnect and WebSocket close code 4404, including after
  the poll clears its active state. Federated WS relays 4404 from the remote; a stale
  lease / intentional session switch still uses 4409. The browser shows "Session ended."
  for 4404 and "Session switched in another tab." for 4409.
- **Remote reconnect conflicts:** preserve an upstream HTTP 409 instead of converting
  it to 502; reject unexpected lease changes and use the nondeprecated WebSocket
  close-frame fields for forwarding.

### Deployment and interoperability

- **Frontend cache-buster bump:** the version is 0.9.6.dev11. After updating the
  server, run `uv sync --extra dev` to refresh editable package metadata before
  restarting, so `?v=0.9.6.dev11` is served. Existing already-open browser tabs
  do **not** automatically reload; close/reopen or hard-refresh them during rollout.
  Otherwise old JavaScript may retry session-agnostic sockets and replace ttyd.
- **Federation compatibility is intentionally breaking in both directions.**
  A new coordinator rejects older peers that lack a connection lease; an older
  coordinator cannot attach to a new peer's lease-guarded WebSocket. Upgrade all
  federated muxplex instances together; do not mix versions. Unmodified upstream
  `bkrabach/muxplex` instances cannot federate with this lease-enforcing fork
  until they support the same protocol. Do **not** bypass lease validation for
  compatibility: doing so reintroduces cross-session typing.
- **Same-session navigation from another device:** each new navigation (even to the
  same tmux name) issues a new lease. Other browser tabs may briefly show the
  "Session switched in another tab." overlay before polling follows the new lease.
- **Coordinator lock limitation:** the federated HTTP connect still holds the
  transition lock while waiting for the peer (client timeout 5 seconds) to
  preserve serialized navigation. Federation WebSocket handshakes now have an
  explicit 3-second open timeout; moving remote I/O outside the lock requires
  a separate ordering-safe design.

## v0.9.6.dev10 (2026-10-06) — dev build

The terminal-view header strip now shows **every project folder**, most recently used
first, and the Other Sessions dropdown is organised by folder (#24). Plan:
`docs/plans/2026-10-06-header-project-folders-plan.md`.

### Features

- **Every folder with a live session gets a 📁 pill** — not only folders with two or more
  sessions. The header's "only 2–3 folders" was never a count limit: folder pills came from
  the dashboard's auto-views, which require ≥2 sessions per folder, so single-session
  projects never got one. The strip now builds its own folder groups with no minimum. The
  dashboard's auto-view pills, the sidebar and search tags are unchanged (still ≥2), and the
  Settings → "Directory auto-views" toggle still turns folder pills off.
- **Folders are ordered most-recently-used first**, left to right, and sessions inside a
  folder likewise. `/api/sessions` (and the federation endpoint's local items) now carry
  `lastAttached` / `created` epoch seconds from tmux's `session_last_attached` /
  `session_created`, read on the **same single** `list-sessions` call — the poll cycle stays
  O(1). Every terminal connection is a fresh `tmux attach`, so switching to a session stamps
  it; launching a session counts as accessing it. Session output never reorders the strip.
- **Pills fill the strip's width**, up to the Other Sessions pill. Whatever does not fit goes
  into Other Sessions, in the same order. Other Sessions now sits **outside** the scrolling
  strip, so it can no longer be pushed off-screen (it is omitted when nothing overflows).
- **Other Sessions is a folder → session menu.** Each folder is a row (session count,
  aggregated activity dot, `›`); hovering it with a mouse — or tapping it on touch — opens a
  submenu of its sessions, with Rename (✎) on local ones. Moving diagonally into the submenu
  doesn't switch rows; a click on a row hover just opened doesn't snap it shut. Sessions with
  no known folder sit under a final "(no folder)" row.

### Bug fixes

- **Escape on an open header dropdown no longer also exits the terminal.** The dropdown's own
  Escape listener closed it first, after which the global handler saw no menu and ran
  `closeSession()` (for a local session that also sent `DELETE /api/sessions/current`).
  Escape now has one precedence chain: submenu → menu → terminal.
- Open header dropdowns are keyed by **name**, not array position, so a re-render that adds,
  removes or reorders folders can no longer silently swap an open menu's contents; pills are
  re-found by exact attribute comparison rather than a CSS selector built from the name.

## v0.9.6.dev9 (2026-09-16) — dev build

Two mobile-keybar fixes found on-device on iPhone. Both are iOS-only in effect; neither
reproduces in desktop device-emulation.

### Bug fixes

- **The terminal is now sized correctly when the software keyboard is up — the prompt is
  no longer drawn underneath the keybar** (#15). Two distinct defects, both needed:

  **The height assignment was inert.** `#terminal-container` is `flex: 1` inside a column
  flex `.terminal-wrapper`, and `flex: 1` implies `flex-basis: 0%`, which **overrides the
  `height` property** for a flex item's main size. So `container.style.height = …` — which
  *both* of the racing handlers did — never applied. The container simply grew to fill the
  wrapper, and the wrapper is sized by the **layout** viewport, which iOS does not shrink
  for the keyboard. The fit now sets **`max-height`**, which the flex algorithm does honour
  (flex items are clamped to their min/max bounds). This is fail-safe: it can only make the
  terminal smaller than the previous behaviour, never larger, so a bad measurement degrades
  toward the status quo rather than breaking desktop. `#terminal-container` had **two** owners
  racing to set its height: `terminal.js`'s `initVisualViewport` handler, written before
  the keybar existed, which subtracted a hardcoded 44px header and *nothing* for the
  keybar; and `mobile-keyboard.js`'s, which subtracted it correctly. The first ran
  synchronously, the second one animation frame later, so a single keyboard-open sized the
  container twice at two different heights and called `fit()` twice. Each `fit()` sends a
  resize down the wire to ttyd, so **tmux resized twice per keyboard event** and every TUI
  in the session redrew for an intermediate geometry about a keybar too tall — which is
  what left the prompt hidden. The two handlers also listened to different events
  (`terminal.js` to `resize` only; the keybar to `resize` *and* `scroll`), and since iOS
  signals keyboard show/hide via an `offsetTop` change as often as a resize, which handler
  "won" varied by event — making the bug look intermittent.

  `terminal.js` is now the **single owner** of terminal geometry. `mobile-keyboard.js`
  sizes nothing: it publishes `--keybar-lift` / `--keybar-height` and asks for a refit. The
  dock is synced synchronously so the keybar never lags the keyboard, while the fit is
  coalesced into one frame, so a burst of viewport events costs exactly **one** tmux
  resize. If the keybar module is absent the geometry is still correct — it just subtracts
  zero.

- **The keybar's Ctrl group now has a `Paste` key** (#14), at the left of the row beside
  `Ctrl+C`, where a thumb lands without scrolling. It is deliberately **not** labelled
  "Ctrl+V" and deliberately does **not** send one: `Ctrl+V`'s control byte is `0x16`/SYN,
  which is exactly what frontend contract #1 exists to keep off the PTY — TUI apps then
  read the *server-side* clipboard, the original "paste does nothing" bug. The key reads
  the **browser** clipboard via `_pasteFromClipboard()` and routes it through xterm's
  bracketed paste, the same path right-click already used. A test now enforces that no key
  anywhere on the bar can emit `0x16`.

### Testing

- **`test_terminal.mjs` is fully green for the first time — 64/64.** It had **27**
  long-standing failures, all from one harness gap rather than product code: the
  `#terminal-container` stub was `{ appendChild }` only, so terminal.js's module-level
  attach-once IIFEs (contract #3) threw `container.addEventListener is not a function` at
  require time. The stub now models the element properly. This was pre-existing and
  unrelated to the fixes above; it is fixed here because the geometry work needed
  terminal-side coverage that the broken harness could not host.

## v0.9.6.dev7 (2026-08-10) — dev build

### Bug fixes

- **The "Reconnecting…" fix from dev6 was insufficient — this is the real one.** In
  practice a dead session still took about five reconnect attempts and ~15 seconds to give
  up, printed `can't find session: <name>` into the terminal on every one of them, and left
  the orphaned ttyd process running afterwards. Root cause: **ttyd is a server, not a
  wrapper.** Started without `--once` it keeps listening and re-runs `tmux attach` for
  *every* client that connects, so each reconnect regenerated the doomed process — a loop
  that sustained itself entirely server-side. muxplex now kills that ttyd in the same poll
  cycle that notices its session vanished, and refuses to respawn one for a session that no
  longer exists. On the browser side, the reconnect counter no longer treats inbound data
  as proof of health: tmux's error message arrives as ordinary terminal output, so the
  *failure report* was being read as a success signal. Health is now judged by whether the
  connection actually stayed open. A dead session ends in roughly one attempt instead of
  five, with one line of error text instead of five.
- **`GET /` now sends `Cache-Control: no-cache`.** The `?v=<version>` cache-buster is
  written into `index.html`, so if that document is itself served stale the browser keeps
  requesting the old asset URLs and a version bump does nothing. Nothing was forcing it to
  revalidate.

## v0.9.6.dev6 (2026-08-09) — dev build

### Bug fixes

- **A session whose process exits no longer leaves the terminal in an endless
  "Reconnecting…".** Quitting the shell (or Claude Code, or whatever the session was
  invoked to run) destroys the tmux session, so the `tmux attach` that ttyd runs fails
  instantly and the connection can never be re-established. The terminal used to retry
  every ~15 seconds forever, with no explanation and no way back. It now recognises the
  404 that `POST /api/sessions/{name}/connect` already returns for a session that no
  longer exists — and, for federated sessions, the peer's 404 proxied as a 502 — and
  shows **"Session ended."** with a **Back to sessions** button. Reconnects are
  additionally capped at 8 attempts (~75 s), so an unrecoverable connection of any other
  kind ends with "Lost connection to this session." rather than spinning. Genuinely
  transient failures (an unreachable peer, a server restart, a network blip) still
  reconnect as before.

## v0.9.6.dev5 (2026-07-28) — dev build

Adds a mobile terminal keybar. Still a **dev/experimental** build: it also carries the
Mouse Lab harness (7 levers) from v0.9.6.dev2–dev4, which has no CHANGELOG entry because
no fix has been baked in yet. Last released version remains v0.9.5.

### Features

- **Mobile terminal keybar.** Phones and tablets get a one-row bar of terminal control
  keys the stock software keyboard doesn't offer: Esc, Tab, arrows, PgUp/PgDn, Home/End,
  Del, and a Ctrl group (Ctrl+B/A/C/D/L/R/U/W/Z/[/\\) that swaps in place. Enable it under
  **Settings → Display → Mobile terminal keybar**. The preference is **stored per browser**,
  not on the server — it is a per-device ergonomic choice, and a device-local toggle means
  turning it off on your phone can't disturb any other client or federated peer. The whole
  feature lives in `muxplex/frontend/mobile-keyboard.js` and is fail-soft: if it errors
  during init it disables itself rather than taking the terminal down with it. Arrow keys
  respect the terminal's application-cursor-keys mode, so they work in the shell and in
  full-screen TUI apps alike. Design notes:
  `docs/plans/2026-07-27-mobile-terminal-keybar.md`.

### Fixes

- **The software keyboard no longer buries the keybar.** iOS Safari does *not* shrink the
  layout viewport when the on-screen keyboard appears — it draws the keyboard *over* it.
  So a bar anchored to the bottom of the page was covered by the keyboard exactly when its
  Esc and Ctrl keys were most needed, which made the feature nearly unusable. The bar is
  now docked to the **visual** viewport: it measures how much the keyboard is covering
  (`innerHeight - (visualViewport.height + offsetTop)`) and lifts itself by that amount, so
  it rides directly above the keyboard and returns to the gutter when the keyboard closes.
  It also stops reserving space for the home-indicator gutter while the keyboard is up (the
  keyboard already covers it), and it watches the visual viewport's *scroll* events as well
  as resizes — iOS reports the keyboard appearing as a scroll as often as a resize, and
  without that the bar lagged behind it.
- **Rounded display corners no longer swallow the outer keys.** The bar sits in the
  home-indicator gutter, where a rounded-corner display puts part of the first and last
  key behind the corner arc — physically nonexistent screen, so those taps did nothing.
  The bar now insets its sides past the arc and gives the outermost keys extra width.

## v0.9.5 (2026-06-19)

Actually fixes the "returning to the terminal selects a huge block of text" bug
(v0.9.4's focus-based approach didn't). Root cause found by reverse-engineering xterm.

### Fixes

- **Returning to a terminal no longer drags a giant selection from a stale anchor.** The
  real cause (confirmed in the vendored xterm.js 5.3.0 source): xterm extends a selection
  from its stored anchor on *every* `mousemove` and **never checks whether a mouse button
  is actually held** — it only tears the drag down on `mouseup`. So if a `mouseup` never
  reaches the page (button released outside the window, or the window blurred mid-drag),
  the drag becomes a "zombie": its document `mousemove` listener stays live, and simply
  moving the pointer back toward your next click — with no button down — extends a huge
  selection from the old anchor to the cursor *before any click happens*. v0.9.4 tried to
  fix this on `mousedown` / focus state, but the damage is done on a buttonless mousemove,
  and focus state proved unreliable (`focusin` can fire before `mousedown`; focus may
  never move at all). The fix is now **focus-independent**: we track whether a drag may be
  open and, the instant a `mousemove` arrives with `e.buttons === 0` (no button physically
  down) while a drag is supposedly open, we recognize the zombie and kill it in capture
  phase — *before* xterm's handler can extend it — via `clearSelection()`, which fully
  tears down the anchor and xterm's own listeners. A real `mouseup` clears the latch, so
  normal completed selections are untouched. Still left-button / single-click /
  non-mouse-tracking only, and never injects events into a TUI's mouse stream. The
  unreliable focus-tracking + first-click-reset logic from v0.9.4 was removed.

## v0.9.4 (2026-06-18)

Returning focus to a terminal no longer drags a selection from a stale point.

### Fixes

- **The first click after a terminal regains focus is a clean reset, not a stale
  drag.** xterm.js builds a selection by anchoring on mousedown and extending on every
  mousemove until mouseup — but if that mouseup never reaches the page (the window
  blurred mid-drag, or the button was released outside the window), the drag is never
  terminated and its mousemove listener stays live. Returning to the terminal and moving
  the mouse toward your next click then *extended a selection from the old anchor* to the
  new point — it looked like a click-and-drag you never made, and typing went nowhere.
  Now: losing focus (`focusout` / window `blur`) terminates any in-progress drag and
  resets all gesture state at the source, and the **first click after the terminal
  regains focus is a pure reset+focus click** — it clears any stale selection, refocuses
  so typing resumes, and performs no mouse action. A second click does real mouse work
  (selection still needs a deliberate drag past the threshold from v0.9.3). Focus is
  tracked with bubbling `focusin`/`focusout` plus window `blur` to cover alt-tab (where
  the element keeps DOM focus but the window does not). The stale-drag teardown is
  selection-mode only — it never injects a synthetic release into a full-screen TUI's
  mouse-tracking stream.

## v0.9.3 (2026-06-18)

Terminal mouse fixes: a focus-click no longer drops you into selection mode, and
right-click-to-copy never also pastes.

### Fixes

- **A plain click to focus the terminal no longer starts a text selection.** When you
  click into the browser terminal just to give the window OS focus — the constant move
  when jumping between apps — the tiniest pointer drift used to be read by xterm.js as
  the start of a text selection. Typing then appeared to "do nothing" (keystrokes went
  to a stray selection / the view sat scrolled up), and escaping meant scrolling down,
  tapping Escape once or twice, or right-clicking. Selection is now **deliberate**: a
  new `initDeliberateSelection` guard suppresses xterm's selection-extending mousemove
  (in capture phase, ahead of xterm) until the pointer drags past a ~5px threshold, so
  a click-without-drag is a pure focus click — no selection, no lost keystrokes. A real
  drag past the threshold selects normally, anchored at the press point. Double/triple-
  click word/line selection, Shift/Alt-drag, and full-screen TUIs that own the mouse
  (`mouseTrackingMode`) are all left untouched.
- **Right-click to copy a selection never also pastes.** Selecting text and right-
  clicking to copy could *also* paste that text back into the session — a race where the
  selection state sampled at right-button mousedown read `false` (a stale latch when an
  input fires `contextmenu` without a button-2 mousedown, or cross-client selection
  desync) while a selection was in fact live, so the handler fell through to the paste
  branch. The contextmenu handler now treats the gesture as copy-only when a selection
  existed at **either** mousedown **or** contextmenu time (`hadSelectionOnRightDown ||
  _term.hasSelection()`), and re-copies + clears before returning — so copy and paste
  can never both fire on one right-click. (A selection-free right-click still pastes.)

## v0.9.2 (2026-06-18)

Directory auto-grouping now spans git worktrees.

### Fixes

- **Worktree sessions group with their parent repo.** The cwd auto-grouping feature
  (the directory drop-downs in the header) keys each session on its git repo name. But
  a linked worktree — e.g. one created under `<repo>/.worktrees/<branch>` — places a
  `.git` *file* (not a directory) at its root, and the resolver stopped there and
  returned the *worktree directory's* name. So a session working in a worktree formed
  its own lonely `dir:<worktree>` group instead of joining the repo's group alongside
  the sessions in the main checkout. `resolve_git_repo` now detects the `.git`-file
  case and follows it (via the worktree gitdir's `commondir` pointer, falling back to
  stripping the conventional `worktrees/<name>` suffix) to the **main repo** name, so
  every session for a repo — main checkout and all its worktrees — lands in one
  directory group. Pure-Python, still no `git` subprocess; unparseable `.git` files
  fall back to the old per-directory name. (Backend only — the frontend grouping logic
  was already correct; it was being fed the wrong repo name.)

## v0.9.1 (2026-06-18)

Multi-browser session-sync fixes.

### Fixes

- **The sidebar now tracks the session that's actually on screen.** muxplex serves
  every browser/​tab from a single shared ttyd (one global `active_session`), so when a
  second browser on the same machine opened a different session, the first browser's
  terminal silently followed the shared ttyd — but its sidebar kept highlighting the
  *old* session, and re-clicking that stale highlight was a dead no-op (the click was
  short-circuited because the local "current session" variable still matched). The poll
  cycle now reconciles against the server's `active_session` while a session is open
  (`reconcileViewingSession`): it adopts whatever session is really being displayed so
  the sidebar highlight, header, and pills follow reality, and clicking is never stuck.
  The re-attach is client-only — it never re-issues `/connect`, so it can't kill+respawn
  the shared ttyd and disrupt the browser that made the switch. A short grace window
  after a local open prevents an in-flight state write from being read back stale and
  yanking you off the session you just clicked. (This makes all your browsers/​tabs
  *converge* on one session; independent per-browser sessions remain future work.)

- **The hover-preview overlay no longer pops for the session you're already viewing.**
  On the interactive page, hovering the active session's sidebar thumbnail (or having
  just clicked it open) showed the large light-box preview of the very session already
  filling the main viewer — redundant and distracting. `showPreview` now early-returns
  when the hovered session is the one currently displayed; previews for *other* sessions
  are unchanged. (A global on/off toggle already exists at Settings → Display → "Show
  hover preview".)

## v0.9.0 (2026-06-11)

Session-UX improvements.

### Features

- **New sessions now open straight into their terminal.** Creating a session from
  any entry point (header/​sidebar/​FAB "+" buttons) lands you in the new session's
  fullscreen terminal instead of leaving you on the grid. The previous auto-open
  silently failed for *local* sessions: the create-poll matched the new session by a
  bare name, but the backend tags every session (local included) with a canonical
  `device_id:name` `sessionKey`, so the match never succeeded and the poll always
  timed out. The poll now builds the local key from the device id (with a bare-name
  fallback) and waits generously (~120 s) for slow-to-start sessions — opening the
  moment the session appears rather than on a fixed delay.
- **Rename tmux sessions from the UI** (local sessions; v0.9 scope). A new
  `POST /api/sessions/{name}/rename` runs `tmux rename-session` and **atomically
  cascades** the rename everywhere the old name was stored — every view's membership
  list, `hidden_sessions` (legacy bare-name entries are healed to canonical form), and
  persistent state (`active_session`, `session_order`, per-session bell, the device's
  `viewing_session`). New names are validated (no empty/whitespace, no tmux-illegal
  `.`/`:`, not the reserved `dir:` auto-view prefix, no duplicates). Reachable from the
  tile/card flyout (grid **and** sidebar) and from the expanded terminal header's
  session dropdown (a ✎ control). The existing ttyd attach survives the rename, so the
  live terminal keeps running. Remote/federated rename is intentionally out of scope
  (it would leave peers' membership keys stale until the stale-key prune); the UI hides
  Rename for remote sessions.
- **View pills are now visually distinct from session pills** in both headers. User
  views carry a leading ⧉ layers glyph; auto/​directory views keep their 📁 folder
  glyph; session pills stay glyph-free capsules. Shape/glyph cue (not color) so it
  reads for color-blind users, and it doesn't disturb the width-aware pill collapse.

### Fixes

- **Readable session names in the narrow-viewport list.** When the grid collapses to a
  single-column list on very small screens, idle-tier session names were rendered in
  `--text-dim` (#4A5060) on the header background — only ~2.3:1 contrast, below WCAG AA.
  They now use `--text-muted` (~6:1): comfortably readable without the harsh glare of
  full-brightness text.

## v0.8.2 (2026-06-10)

### Fixes

- **Session pill no longer balloons across the viewport** — opening a session ran a
  FLIP "zoom" animation that pinned a tile `position:fixed` and expanded it to
  `100vw`/`100vh`. It selected the tile with a document-wide, name-only
  `querySelector('[data-session="…"]')`, but `data-session` is non-unique (it is also
  emitted on expanded-header nav-pills, tile-options buttons, view-dropdown items, and
  search rows). When the clicked session had **no grid tile in the active view**
  (a cross-view, auto-view, or "Other Sessions" pill), the first match was a header
  nav-pill `<button>` — which then got the full-viewport styles slammed onto it and
  was drawn down the left side of the screen (behind other layers, since it had no
  `z-index`). The lookup is now scoped to `#session-grid article[data-session]` **and**
  matched on `remoteId`; a header-only pill click leaves no match and the animation is
  correctly skipped instead of hijacking the pill. Leftover inline zoom styles are also
  proactively cleared once the overview is hidden. (Regression shipped with v0.7.0
  expanded-header session pills, which introduced the first header-resident
  `data-session` elements.)
- **Hover-preview click attaches the correct federated session** — the desktop
  hover-preview resolved its target session by bare **name** only
  (`find(s => s.name === name)`), so when two federated devices exposed sessions with
  the same name, clicking the preview could attach the **wrong device's** session.
  The preview now tracks the hovered tile's `remoteId` and resolves by **name +
  remoteId**, mirroring the unique `sessionKey = device_id:name` identity. The same
  unscoped name-only selector above also animated the wrong same-named tile,
  reinforcing the mismatch.

## v0.8.1 (2026-06-05)

### Fixes

- **Search multi-select checkboxes work again** — clicking a checkbox in the
  universal-search results closed the dropdown instead of toggling the selection.
  The checkbox click re-renders the results synchronously, detaching the clicked
  node before the document-level "click outside closes search" listener ran — which
  then couldn't see the click was inside the dropdown. Detached targets are now
  never treated as outside. (Bug shipped with the v0.7.3 search multi-select.)

## v0.8.0 (2026-06-05)

### Features

- **Directory auto-views** — for every project directory with **2+ live sessions**, a
  virtual view is synthesized automatically (grouping key: **git repo name**, falling
  back to the cwd top-leaf directory — so `qw-animas` running in `…/qw-bridge` groups
  with `qw-bridge`/`qw-bridge-2`, and hash-suffixed session pairs land together).
  Auto-views appear alongside user views — in the main-page pill row (dashed pills with
  a 📁 glyph), both view dropdowns, and the expanded terminal header — and filter the
  grid/sidebar exactly like a user view. They are **never persisted or synced**:
  derived state, recomputed every poll, vanishing when their sessions end (the active
  view then falls back to All Sessions automatically).
  - **Read-only by design**: no manage panel, no rename/delete, and they are never
    offered as targets in bulk add-to-view, the new-session views picker, or the
    search bulk chips. The `dir:` name prefix is reserved so a user view can never
    collide.
  - **Hidden sessions** are excluded from auto-view membership and counts.
  - **Width-aware pill priority** — user-view pills always win the header real estate:
    as the viewport narrows, auto-view pills collapse out first (they stay reachable
    via the dropdown); below 600px the existing collapse-to-dropdown behaviour is
    unchanged. The active auto-view pill is always kept visible.
  - **Expanded terminal header** — a "same directory" sibling pill group joins the
    view-based groups for the current session (deduped against them), and other
    directory groups appear as dropdown pills; directory-grouped sessions no longer
    duplicate into Other Sessions.
  - **Search integration** — auto-view names participate in tag matching: searching a
    directory/repo name surfaces all of that group's sessions, tagged with an outlined
    📁 chip.
  - **Settings → Display → "Directory auto-views"** toggle (default on) disables the
    whole feature.
- **Group-by-directory grid mode** — a third grid layout that clusters session tiles
  under alphabetical 📁 directory headers (same grouping key as auto-views, but no
  2-session minimum); sessions without path metadata (older federation remotes,
  brand-new sessions for one poll cycle) cluster under a final **Other** bucket. Works
  with or without multi-device; device badges, status tiles, view filtering, sort
  order, and select mode behave exactly as in the device-grouped mode.
- **Settings relocation** — the grid layout picker moved from Multi-Device to
  **Settings → Display → "Grid Grouping"** (`Flat` / `Group by device` / `Group by
  directory`), since directory grouping doesn't require multi-device; the "Group by
  device" option is disabled while multi-device is off. The stored key is unchanged
  (`gridViewMode`, now also `cwd`), so existing settings carry over — pick `Flat` to
  restore the previous interface exactly.

### Fixes

- A deleted-while-active user view (e.g. removed on another device) now falls back to
  All Sessions on the next poll instead of leaving a stale highlighted pill over an
  empty grid.

## v0.7.3 (2026-06-04)

### Features

- **Bulk multi-select → add to Views**, on three surfaces:
  - **Grid select mode** — a ☑ toggle in the main header makes tiles
    checkbox-selectable (click toggles a highlight instead of opening); a floating
    action bar offers `Add to View ▾` (selection kept, so the same set can go into a
    second view), `Hide`, and `Done` (Escape also exits). One settings write per action
    regardless of how many sessions are selected.
  - **Manage View panel** — checkbox changes are now **batched**: an `Apply (N)` button
    commits everything in a single update (Close discards). The panel can be opened for
    **any view directly** from Settings → Views without switching the active view first;
    rename/delete inside the panel only touch the active view when it is the one being
    managed.
  - **Search-results multi-select** — universal-search rows now carry checkboxes; with a
    selection, a footer shows `+ ViewName` chips — search a pattern, check the matches,
    one click tags them all.
  - Bulk adds preserve the add-implies-unhide invariant; bulk hide removes sessions from
    all views (same semantics as single-session operations).

## v0.7.2 (2026-06-04)

### Features

- **Universal session search** — a 🔍 control in both headers (right of the wordmark on
  the main page; right of the sidebar toggle in the terminal view). Typing drops down
  sessions matching — partially, case-insensitively — the **session name**, the **cwd
  top-leaf directory**, the **git repo name**, or a **view/tag name** (a matching view
  expands to its member sessions, each shown with the view as a tag chip). Hidden
  sessions are included with a `hidden` badge; rows show match badges (`dir:`, `repo:`),
  device badges, and activity dots. `/` focuses search on the main page (never
  intercepted inside the terminal); ArrowUp/Down + Enter navigate, Escape closes. One
  click switches to the session.
- **Session metadata for search** — `/api/sessions` (and federation payloads) now carry
  `cwd`, `cwdLeaf`, and `gitRepo` per session: the active pane's working directory is
  read with a single `tmux list-panes` call per poll cycle, and the repo name resolves
  via a memoized pure-Python `.git` walk-up (no git subprocess).

## v0.7.1 (2026-06-04)

### Features

- **New-session button in the expanded header** — the terminal view's header now has the
  same `+` control as the main page (far right, next to settings), so new sessions can be
  created without leaving the current session.
- **Views picker on session creation** — the new-session element (header `+` buttons,
  sidebar `+ New`, and the mobile FAB) now includes a Views dropdown of checkboxes, so a
  session can be assigned to one or more views/tags at creation time. The active user
  view is pre-checked (matching the previous auto-add behaviour); unchecking it is now
  possible, and all selected views are written in a single settings update.

## v0.7.0 (2026-06-04)

### Bug Fixes

- **Views appeared empty after a hard refresh (single-device mode)** — `/api/sessions`
  did not include `sessionKey`, so clients stored bare session names in view membership.
  The server's background normalize cycle then rewrote those entries to the canonical
  `device_id:name` form in `settings.json`; the in-memory SPA kept working, but after a
  page reload the frontend could no longer match canonical members against bare-name live
  sessions — views rendered empty. `/api/sessions` now tags every session with its
  canonical `sessionKey` (same form as `/api/federation/sessions`), and
  `normalize_session_keys()` dedupes entries (re-adding "lost" sessions had been creating
  exact duplicates next to their canonical siblings).

### Features

- **Session pills in the expanded (terminal) header** — the mostly-empty header above the
  terminal is now a session-level navigation strip. Left to right: a distinctly-styled pill
  for the **current session**, then one group of click-to-switch **sibling pills** per view
  the session belongs to (alphabetical, vertical-bar separators between groups, siblings in
  several of those views deduped into their first group), then a **dropdown pill per other
  view** listing its sessions (any session anywhere is 2 clicks away), and a right-aligned
  **Other Sessions** dropdown for view-less sessions. Hidden sessions are excluded
  everywhere. The strip is width-aware: each sibling group collapses into a
  `ViewName +N ▾` overflow dropdown as the viewport narrows (round-robin fair-share
  expansion as it widens — never collapsing exactly one session, since a dropdown pill is
  as wide as the pill it replaces) and is guaranteed at least one pill per view. Pills show
  amber activity dots (respecting the activity-indicator setting) and re-render each poll
  cycle behind a string-compare guard. Below 600 px the strip hides and the plain session
  name returns (mobile keeps the bottom-sheet switcher). Switching via pills does not
  change the active view. Design: `docs/plans/2026-06-04-expanded-header-session-pills-design.md`.

## v0.6.8 (2026-06-04)

### Bug Fixes

- **Ctrl+V paste never reached the terminal** — xterm.js translates Ctrl+V keydown into the
  raw `0x16` (SYN) control byte, cancels the browser event, and sends it to the PTY. TUI apps
  like Claude Code then attempt to read the *server-side* clipboard (headless/empty), so the
  browser clipboard was never pasted. The custom key handler now returns `false` for Ctrl+V —
  xterm skips its keydown translation *without* `preventDefault`, letting the browser's native
  paste event fire on xterm's hidden textarea and flow through the normal bracketed-paste path.
  No clipboard API call in this path, so no double-paste and no permission prompt.

- **Right-click now pastes the browser clipboard** — matches Windows terminal conventions
  (PuTTY, Windows Terminal). Uses `navigator.clipboard.readText()` → `_term.paste()` since no
  native paste event exists for right-click (one-time browser permission prompt).
  Shift+right-click / Ctrl+right-click still open the browser context menu as escape hatches.

- **Shift+Enter inserts a newline instead of submitting** — xterm.js sends CR for Enter
  regardless of Shift. Shift+Enter is now intercepted and sent as LF (`0x0a`, same as Ctrl+J),
  which TUI apps like Claude Code treat as "insert newline" vs CR "submit". Plain shells treat
  LF and CR identically, so behaviour elsewhere is unchanged.

### Features

- **View pills in the header** — one pill per view (All Sessions, user views, and Hidden when
  non-empty) rendered across the overview header, each with a live session count; a single
  click activates the view. The dropdown button remains as the management menu, now labelled
  "Views" on desktop. Below 600px the pills collapse and the dropdown trigger reverts to
  showing the active view name, functioning as the compact switcher exactly as before. Pills
  refresh each poll cycle with a string-compare guard to avoid needless innerHTML churn.

## v0.6.4 (2026-05-17)

### Bug Fixes

- **Empty device block still showing in grouped grid view** — Remote federation devices with
  zero tmux sessions were producing a visible "No sessions" block in the grouped grid view.
  The v0.6.3 fix targeted `renderGroupedGrid` but missed the unconditional `status:empty`
  status-tile append in `renderGrid` itself.  In grouped mode, `status:empty` tiles are now
  suppressed (`auth_failed` and `unreachable` tiles still appear in all modes).

- **`muxplex update` fails when uv/pip is installed outside PATH** — On Unraid (root user),
  macOS (user installs), and snap-packaged systems, `shutil.which("uv")` returned None even
  though uv was present at `~/.local/bin/uv`, `/snap/bin/uv`, or `/root/.local/bin/uv`.
  New helpers `_find_uv()` / `_find_pip()` probe a curated list of known install locations
  after PATH lookup fails, so the upgrade flow works on stripped-PATH environments
  (systemd, launchd, non-login SSH shells).

- **`muxplex update` exit code propagation** — Tests added to confirm that a failed install
  exits with code 1 after the `try/finally` service-recovery block runs (behaviour was
  implemented in v0.6.2; regression test coverage added here).

## v0.5.0 (2026-05-06)

### Features
- **`muxplex setup-tls --method ca`** — generate a persistent local Certificate Authority and sign a 13-month leaf TLS certificate with it. Install the CA once on each client device to get browser-trusted HTTPS for plain LAN names (`my-host`, `192.168.1.5`) without requiring Tailscale on every client and without buying a public domain. The CA persists across regenerations, so leaf rotation does **not** require re-trusting on clients. The leaf SAN auto-discovers the host's primary outbound LAN IPv4 address and the Tailscale MagicDNS name (when Tailscale is connected), in addition to the existing `<hostname>`, `<hostname>.local`, `localhost`, `127.0.0.1`, and `::1` entries. The CA cert has proper `BasicConstraints CA:TRUE pathlen:0` and `KeyUsage keyCertSign+cRLSign` extensions, so OS / browser trust stores accept it cleanly as a Root.
- **PWA install reliability** — the `ca` method specifically addresses the symptom where an installed PWA with a self-signed-cert origin gets kicked back into a regular browser tab on relaunch. With the CA installed in the OS trust store, the PWA shell stays in standalone mode across reopens.
- **New documentation** — [`docs/TRUSTING_THE_LOCAL_CA.md`](docs/TRUSTING_THE_LOCAL_CA.md) walks through CA install on Windows (PowerShell, no admin), macOS (`security` CLI), Linux (`update-ca-certificates` / `update-ca-trust`), iOS (Profile + Trust Settings), Android, and Firefox (separate trust store).

### API
- **`muxplex.tls.generate_local_ca(ca_cert_path, ca_key_path, days_valid=3650)`** — idempotent CA generator. Reuses the existing CA if both files exist; generates a new one otherwise. Returns metadata including a `regenerated` boolean.
- **`muxplex.tls.generate_leaf_signed_by_ca(ca_cert_path, ca_key_path, leaf_cert_path, leaf_key_path, hostnames, ip_addresses=None, days_valid=397)`** — generates a leaf TLS cert signed by an existing local CA. Builds proper `KeyUsage`, `ExtendedKeyUsage serverAuth`, `SubjectKeyIdentifier`, and `AuthorityKeyIdentifier` extensions, plus `SubjectAlternativeName` from the supplied DNS + IP lists.
- **`muxplex.tls._default_lan_ip()`** — returns the primary outbound IPv4 address (no actual packets sent; uses a connected UDP socket to ask the kernel which interface would route external traffic). Returns `None` on failure.
- **`muxplex.tls._default_tailnet_name()`** — returns the host's MagicDNS name from `tailscale status --self --json`, or `None` if Tailscale is unavailable / disconnected. Best-effort with a 5-second timeout.

## v0.3.5 (2026-04-14)

### Bug Fixes
- **Connection pool exhaustion fix** — replaced `setInterval` with self-scheduling `setTimeout` for both `pollSessions` and `sendHeartbeat` loops; prevents `ERR_INSUFFICIENT_RESOURCES` death spiral when federation requests time out during 2-second poll cycles

## v0.3.4 (2026-04-13)

### Bug Fixes
- **Zero-session devices visible** — devices with no tmux sessions now show a "No sessions" status tile instead of being invisible
- **Flapping prevention** — server-side cache of last-known-good federation results per remote; returns cached sessions for up to 3 consecutive failures before marking unreachable
- **Status tiles show device name** — offline/unreachable tiles display the device name instead of blank (was passing session.name which is undefined for status entries)
- **Status entries filtered from session list** — unreachable/auth_failed entries no longer render as blank session tiles in dashboard or sidebar
- **remoteId=0 falsy bug in mobile sheet** — first remote instance (index 0) now works correctly in the mobile bottom sheet session switcher

## v0.3.3 (2026-04-13)

### Bug Fixes
- **iOS/iPadOS touch scrolling** — fix touch scroll handling for Safari on iOS and iPadOS devices (PR #4, @samueljklee)

## v0.3.2 (2026-04-09)

### Bug Fixes
- **Hidden sessions filter now applies to federated sessions** -- hiding a session now hides it everywhere (local and remote), completing the federation-aware hidden sessions feature

## v0.3.1 (2026-04-08)

### Bug Fixes
- **Federation auth stale key** -- the auth middleware now reads the federation key fresh from disk on each request instead of caching it at startup; key generation and rotation no longer require a server restart
- **Settings sync silent push failures** -- the PUT response from `/api/settings/sync` is now checked; 409 (remote newer) is handled gracefully, other errors are logged

## v0.3.0 (2026-04-08)

### Features
- **Federation settings sync** -- user preferences (font size, sort order, hidden sessions, etc.) now sync across all connected muxplex servers using a P2P last-write-wins protocol with per-server timestamps; offline servers catch up automatically on reconnect
- **Heartbeat-driven bell clearing across federation** -- viewing a remote session now clears its activity bell on the remote server automatically; no more stale activity indicators for federated sessions

### Bug Fixes
- **`remoteId: 0` falsy bug** -- sessions from the first remote instance were incorrectly subject to the hidden-sessions filter due to a JavaScript falsy-0 check; fixed `!s.remoteId` to `s.remoteId == null`
- **Browser indicators ignore hidden sessions** -- tab title `(N)` count and favicon activity badge now filter through `getVisibleSessions()` so hidden sessions don't contribute to activity counts

### API
- **`GET /api/settings/sync`** -- returns syncable settings + timestamp for federation sync (Bearer token auth)
- **`PUT /api/settings/sync`** -- accepts synced settings; applies if incoming timestamp is newer (200), rejects if older (409 with local state)

## v0.2.0 (2026-04-08)

### Features
- **Server-side settings consolidation** -- all display preferences (font size, grid columns, hover delay, view mode, device badges, hover preview, activity indicator, grid view mode, sidebar state) moved from browser localStorage to server-side `settings.json`; settings now survive browser clears and are consistent per-server
- **Federation session deletion** -- kill sessions on remote devices from any muxplex client
- **Session creation error reporting** -- replaced fire-and-forget subprocess with async process that checks exit codes, surfaces stderr, and pre-flight checks the command binary on PATH
- **TTY-attach resilience** -- session commands that exit non-zero but still create the tmux session (e.g. `amplifier-workspace` which tries to attach after create) are detected and treated as success

### Bug Fixes
- **Federation key preservation on URL edit** -- editing a remote instance URL (e.g. `http://` to `https://`) no longer erases the federation key; added position-based fallback alongside the existing URL-based key restoration
- **PWA manifest auth bypass** -- added `.json` to the static extension allowlist so `/manifest.json` is not auth-gated; previously produced "Syntax error" in the browser console
- **`auto_open` toggle** -- fixed three-way key mismatch (`auto_open` vs `auto_open_created`) that made the auto-open setting completely non-functional
- **Session enumeration crash** -- `enumerate_sessions()` now catches `FileNotFoundError` when the session command binary is missing from PATH, preventing poll loop crashes
- **Settings PATCH key leak** -- the `PATCH /api/settings` response now redacts sensitive keys, matching the existing `GET /api/settings` behavior
- **Federation 503 diagnostics** -- all federation proxy 503 errors now include the exception type and message instead of just the remote URL
- **FastAPI version string** -- corrected the hardcoded `version` in the FastAPI app from `0.1.0` to match the release

## v0.1.1 (2026-04-07)

### Features
- **TLS/HTTPS support** — `muxplex setup-tls` auto-detects Tailscale → mkcert → self-signed certificates
- **TLS nudge** in `doctor` and `service install` when clipboard requires HTTPS
- **Session device selector** — create sessions on remote devices when multi-device enabled
- **Activity count in page title** — browser tab shows `(2) hostname - muxplex` for unseen bells
- **Favicon activity badge** — amber dot overlay on favicon for unseen notifications
- **Terminal search** — Ctrl+F to search scrollback (xterm-addon-search)
- **Clickable URLs** — Ctrl+Click / Cmd+Click opens URLs in terminal output (xterm-addon-web-links)
- **Inline image rendering** — Sixel and iTerm2 graphic protocols (xterm-addon-image)

### Bug Fixes
- **Federation SSL** — federation client accepts self-signed TLS certificates on remote instances
- **Federation empty key** — skip Authorization header when federation key is empty
- **Federation WebSocket SSL** — WebSocket proxy accepts self-signed certs on wss:// remotes
- **Remote session connect** — terminal reconnect uses federation connect path for remote sessions
- **Remote session restore** — persist `active_remote_id` in state for page refresh restore
- **Bell clearing for remote sessions** — federation bell-clear endpoint + unique sessionKey
- **Service crash-loop prevention** — kill stale port holders on startup, TimeoutStopSec in systemd
- **UTF-8 terminal display** — decode WebSocket output with TextDecoder before xterm.js write
- **Clean clipboard handling** — removed custom paste handlers per COE review, native xterm.js paste
- **Guard empty session name** — openSession bails on empty name from unreachable federation tiles
- **Clean Ctrl+C exit** — `muxplex service logs` exits cleanly on keyboard interrupt

### Infrastructure
- **PyPI publish** — available as `pip install muxplex`
- **GitHub Actions CI** — tests run on push/PR (Python 3.11-3.13)
- **Self-hosted vendor libs** — eliminates Edge Tracking Prevention console noise

## v0.1.0 (2026-04-04)

Initial release.
