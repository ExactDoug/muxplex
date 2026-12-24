# muxplex — Agent Guide

Web-based tmux session dashboard: a FastAPI backend proxying ttyd WebSockets to an
xterm.js frontend, with multi-device federation, PAM/password auth, TLS, and
user-defined session Views.

**This repo (`ExactDoug/muxplex`) is a fork of `bkrabach/muxplex`** carrying UI/UX
improvements. The version lives in `pyproject.toml`.

**Status is not tracked here.** The current version, what is in progress, open questions
and candidate follow-ups are in **`PLAN.md`**; item-level state is in GitHub Issues. This
file is the durable brief: how to run and test, the architecture, and the contracts below.

## Running locally (development)

```bash
uv sync --extra dev          # one-time; dev extra needed for bs4 (HTML tests)
uv run muxplex serve         # http://127.0.0.1:8088 — settings from ~/.config/muxplex/settings.json
```

- `uv run` installs the project editable: frontend files in `muxplex/frontend/` are
  served live — a browser refresh picks up edits, no restart needed (backend `.py`
  changes DO need a restart).
- **For a long-lived server, invoke `.venv/bin/muxplex serve` directly** (or use the
  systemd unit). `uv run` leaves a **~30 MB supervisor process** resident for the whole
  lifetime of the server — more than half the server's own ~58 MB RSS, for no runtime
  benefit once the environment is resolved. `uv run` remains the right call for one-shot
  commands and tests. Measured 2026-08-08; see
  `docs/plans/2026-08-08-resource-efficiency-plan.md` item 5.1. Run it detached:
  `setsid nohup .venv/bin/muxplex serve >> ~/.local/state/muxplex/serve.log 2>&1 &`.
- **Only one `serve` per machine.** A second `muxplex serve`, even on another HTTP port with
  its own state dir, SIGTERMs the live server's ttyd at startup (`kill_orphan_ttyd` frees
  the hardcoded port 7682) and re-points the global tmux `alert-bell` hook at itself. Verify
  backend changes through the pytest `TestClient`; to move the live server to another
  checkout, stop the old one first.
- **Testing a PR branch on the live server** (the owner tests fixes live before merging):
  `uv sync --extra dev` in the branch's worktree, stop the running server (its PID is on
  `ss -ltnp 'sport = :8088'`; SIGTERM and wait for it to exit), then start
  `.venv/bin/muxplex serve` **from the worktree** with the `setsid nohup` line above.
  tmux sessions survive; only ttyd's single PID is stopped. After the merge, `git pull` and
  `uv sync --extra dev` in the root checkout and move the server back **before** removing
  the worktree, or it keeps running from a deleted directory. Reload open tabs each time.
- **Stopping a foreground `serve` leaves no orphan** as of the Phase 0/1 efficiency work:
  ttyd is spawned with `start_new_session=True` (so it survives the spawning HTTP
  request) and therefore does NOT receive the Ctrl-C SIGINT; the lifespan shutdown now
  SIGTERMs it explicitly. That kill is deliberately **single-PID** — it detaches the tmux
  client, sessions and panes keep running. Never widen it to a process-group or
  cgroup-wide kill (that is upstream issue #7, which destroys hosted sessions).
- **Browser caching gotcha:** assets are served with `?v=<package version>` and no
  `Cache-Control` header. Same version ⇒ browsers replay cached JS without
  revalidating. When testing frontend changes, hard-refresh (`Ctrl+Shift+R`) or bump
  `version` in `pyproject.toml` (rotates the cache-buster on page reload).
  **Already-open tabs do not auto-reload after deployment.** A lease-protocol
  rollout requires users to close/reopen or hard-refresh stale tabs; otherwise
  the old JavaScript can keep sending unguarded `/connect` requests and restart
  the shared ttyd.
  **After pulling or merging a version bump, run `uv sync --extra dev` before restarting.**
  The editable install's package metadata keeps reporting the old version until then, so
  the server keeps serving the old `?v=` and the bump never reaches browsers.
- Production-style usage: `uvx --refresh --from git+https://github.com/exactdoug/muxplex muxplex`
  (`--refresh` required or uvx replays its cached build).

## Tests

```bash
uv run pytest -q -m "not integration"              # Python suite
node muxplex/frontend/tests/test_app.mjs           # frontend app logic
node muxplex/frontend/tests/test_terminal.mjs      # terminal/xterm contracts
node muxplex/frontend/tests/test_mobile_keyboard.mjs # mobile keybar
```

**All four suites are expected to be green**; the last verified counts are in `PLAN.md`.
`test_terminal.mjs` previously
carried 27 harness failures (`container.addEventListener is not a function` during module
require); the `#terminal-container` mock was a bare `{ appendChild }` and terminal.js's
attach-once IIFEs (contract #3) need a real element. It now uses `makeContainerStub()`.
**A failure in this suite is therefore a real signal again** — do not assume it is
environmental.

**`uv run pytest` broken with `ModuleNotFoundError` / `PackageNotFoundError`?** Check
`head -1 .venv/bin/pytest`. Venvs created before the 2026-06-17 ext4 migration have
console-script shebangs pointing at the dead `/mnt/c/dev/...` overlay path, so the script
runs under the wrong interpreter and cannot see the venv's packages. `uv sync` will NOT
fix it — it audits *packages* (which are fine) and never rewrites shims. Recreate the
venv: `rm -rf .venv && uv sync --extra dev`. Note `uv run python -m pytest` works around
it, which makes the failure look like a test problem rather than an environment one.

**Test isolation:** `muxplex/tests/conftest.py` redirects every state/config path
(`STATE_PATH`, `SETTINGS_PATH`, `PRUNING_STATE_PATH`, `IDENTITY_PATH`, `TTYD_PID_PATH`)
to `tmp_path`. Before it existed, a new test file wrote to the **real**
`~/.config/muxplex` — which has destroyed saved views. The 22 older modules still carry
their own equivalent autouse fixtures; those layer on top and win. Do not remove either.
The conftest's autouse `never_kill_the_real_ttyd` makes every `lsof` that `muxplex.ttyd`
runs report nothing. Without it, `kill_ttyd`'s port fallback (`lsof -ti :7682`, no LISTEN
filter) SIGTERMs whatever holds a socket on 7682 during the run: the live ttyd **and** the
live muxplex server. Do not remove it.

**`bells.py` mocking gotcha:** `bells.py` does `from muxplex.sessions import run_tmux` at
import time, so it holds its own reference — patching `muxplex.sessions.run_tmux` does
NOT intercept the bell path and your test will spawn **real tmux processes**. Patch
`muxplex.bells.run_tmux`.

## Architecture quick map

| Area | Files |
|---|---|
| HTTP/WS server, federation proxy, asset cache-buster | `muxplex/main.py` |
| CLI (`serve`, `service`, `doctor`, `setup-tls`, …) | `muxplex/cli.py` |
| ttyd process management | `muxplex/ttyd.py` |
| Settings + federation sync | `muxplex/settings.py`, `muxplex/state.py` |
| Views model (mutual exclusion with hidden) | `muxplex/views.py` |
| Frontend app (grid, sidebar, views UI, settings) | `muxplex/frontend/app.js` |
| Frontend terminal (xterm, WS protocol, clipboard) | `muxplex/frontend/terminal.js` |
| Mobile keybar (self-contained; own DOM + styles) | `muxplex/frontend/mobile-keyboard.js` |

## Hard-won frontend contracts (do NOT re-litigate; tests enforce them)

Decided 2026-06-04 (fork PRs #1/#2); details in `CHANGELOG.md` v0.6.8 and
`muxplex/frontend/tests/test_terminal.mjs`:

1. **Ctrl+V paste** — the custom key handler branch for Ctrl+V must ONLY
   `return false` (no clipboard read, no `preventDefault`). xterm otherwise swallows
   the key as raw `0x16`/SYN sent to the PTY (TUI apps then read the *server-side*
   clipboard — the original "paste does nothing" bug). Returning false lets the
   browser's native paste event reach xterm's hidden textarea (bracketed paste).
   Reading the clipboard in this path = **double-paste** (COE).
   **v0.9.6.dev9:** the mobile keybar's Ctrl group carries a **`Paste`** key implemented as
   `action:'paste'` → `_pasteFromClipboard()` (browser clipboard → xterm bracketed paste).
   It must NEVER become `{ control: 'v' }` — `controlSequence('v')` is `0x16`/SYN, i.e. the
   very byte this contract keeps off the PTY. The label is "Paste", not "Ctrl+V", precisely
   so it does not invite that "simplification". `test_mobile_keyboard.mjs` asserts no key on
   the bar can emit `0x16`.
   **iOS clipboard activation:** the Paste action alone uses a trusted semantic click,
   not touch pointerdown (which is not a transient-activation-triggering event).
   Call readText directly within the event, without immediate xterm refocus or a
   Permissions API gate. The fallback dialog uses user-initiated native field paste
   and explicit confirmation. All asynchronous and manual paste paths must validate
   terminal generation/identity and the original live WebSocket before invoking
   xterm paste; clear pending operations and buffers on disconnect/switch/close.
   Bound reads with a 12-second deadline; when it expires invalidate automatic
   settlement (even if a manual fallback is still open). Do not let a late
   clipboard read overwrite or bypass an explicit manual paste. Right-click
   failures use toast feedback, not a modal; keybar failures offer manual paste.
   Never log clipboard or raw PTY payloads. Real device testing is required to validate
   native WebKit activation/callouts; mocked event tests cannot establish that.
2. **Right-click copy-or-paste** — gesture semantics: right-click WITH a selection
   completes a copy (never pastes); right-click with NO selection pastes via
   `navigator.clipboard.readText()`. Selection is sampled in a capture-phase
   `mousedown` handler (ahead of xterm) AND the contextmenu handler treats it as
   copy-only if a selection existed at **either** mousedown **or** contextmenu time
   (`hadSelectionOnRightDown || _term.hasSelection()`) — the OR closes a race (v0.9.3)
   where the mousedown sample read false (stale latch when contextmenu fires without a
   button-2 mousedown, or cross-client selection desync) while a selection was live,
   which let one click both copy and paste. The copy branch re-copies + clears and
   `return`s before `_pasteFromClipboard()`; copy and paste must NEVER both fire.
   `hasSelection()` is buffer-based — scrolling selection out of view doesn't affect it.
   (Do NOT restore the old comment claiming xterm clears the selection on right-down /
   that `hasSelection()` in contextmenu is always false — with `rightClickSelectsWord`
   unset it does not, and that false premise is what left the race open.)
   **v0.9.6.dev4 note:** `initRightClickCopyPaste` is now **lever-gated** by Mouse Lab
   lever 6 (`rightClickPassThru`, default OFF → contract unchanged). When ON and an app
   owns the mouse (`mouseTrackingMode !== 'none'`), the handler suppresses the browser menu
   but does NOT copy/paste — it lets the forwarded right-click reach the app, fixing the
   fullscreen-Claude-Code right-click double-paste (cause and test plan:
   `docs/plans/2026-06-24-mouse-lab-harness.md` § "Second bug").
3. **No handler stacking** — `#terminal-container` is static and `openTerminal()`
   re-runs per session switch. Container-level listeners belong in module-level
   attach-once IIFEs (`initRightClickCopyPaste`, `initMobileTerminalScroll`), never
   inside `openTerminal()`.
4. **Shift+Enter** sends LF (`0x0a`, = Ctrl+J) so TUI apps (Claude Code) insert a
   newline instead of submitting; shells treat LF/CR identically.
4b. **Deliberate text selection + zombie-drag killer** (`initDeliberateSelection`,
   v0.9.3/v0.9.5) — xterm.js 5.3.0 anchors a selection on a left `mousedown`, attaches
   document mousemove/mouseup listeners, and extends from the anchor on every mousemove
   **with NO physical-button check** (verified in the vendored bundle: the move handler's
   only gate is `if (!selectionStart) return`); it removes the listeners ONLY on mouseup.
   Two fixes:
   **(A, v0.9.3) drag threshold** — a **capture-phase document `mousemove`** that
   `stopImmediatePropagation()`s while the pointer stays within ~5px of the press, until a
   real drag crosses the threshold; then it steps aside and xterm selects normally. A
   sub-threshold left press is a focus click — no selection.
   **(B, v0.9.5) ZOMBIE-DRAG KILLER** — if a drag's mouseup never reaches the page
   (released outside the window, blurred mid-drag), xterm's drag is never torn down and
   re-extends a huge selection from the stale anchor on the next **buttonless** mousemove
   when the pointer returns — *before any click*. Fix is **focus-INDEPENDENT** (the
   v0.9.4 focus-tracking / first-click-reset was unreliable — `focusin` can fire before
   `mousedown`, focus may never move — and was REMOVED). A `dragMaybeActive` latch is set
   on a qualifying left mousedown and cleared by any real document `mouseup`; an always-on
   **capture-phase document `mousemove`** fires `killDrag` when `e.buttons === 0 &&
   dragMaybeActive && !inMouseTracking()` — `stopImmediatePropagation` (so xterm's
   bubble-phase move can't extend) + `_term.clearSelection()` (full teardown: nulls anchor
   AND removes xterm's listeners). Guards (do NOT remove): left button only; `e.detail
   === 1` (leaves dbl/triple-click select alone); unmodified only; bails when
   `_term.modes.mouseTrackingMode !== 'none'` (TUI mouse apps own the drag, and a
   buttonless move is real app input there) and when `e.buttons !== 0` (real drag in
   progress). Do NOT reintroduce focus-based gating. Module-level attach-once IIFE
   (contract #3).
   **v0.9.6.dev2 note:** parts A/B (and the focus-click clear) are now **lever-gated** by
   the Mouse Lab harness (`window.MouseLab` in terminal.js) so the fix can be A/B-tested
   live. `inMouseTracking()` now also folds the `honorTracking` lever (returns false when
   that lever is off, making the killer act even under mouse tracking). **Lever defaults
   reproduce exactly this shipped behavior**, so the contract still holds by default. A new
   lever 5 (`tmuxCopyClear`) sends Esc to the PTY on window refocus to cancel a possibly-
   stranded tmux copy-mode selection (Hypothesis A). See
   `docs/plans/2026-06-24-mouse-lab-harness.md`.
5. **View pills** (`renderViewPills` in `app.js`) — one pill per view in the header,
   single-click activates; collapse below 600px where the dropdown trigger swaps to
   the dynamic active-view label (static "Views" label on desktop). Pills re-render
   each poll cycle guarded by a string compare (no innerHTML churn).
6. **Auto-views are a SEPARATE synthesized list** (v0.8.0) — never merged into
   `_serverSettings.views`, never persisted/synced/pruned. Identity is namespaced
   `dir:<key>` (key = gitRepo ‖ cwdLeaf); the `dir:` prefix is reserved in every
   view-name validation site (frontend ×5 + `views.py`). Membership is computed
   per poll (`buildAutoViews`): live, non-hidden, ≥2 sessions per group. Surfaces
   that must exclude them (bulk ops, new-session picker, search chips, keyboard
   digits, federation sync) are correct BECAUSE the list is separate — do not
   "simplify" by merging it into the views array.
   **Worktree grouping (v0.9.2):** the group key comes from `gitRepo` (backend
   `sessions.resolve_git_repo`). A linked git worktree (e.g. `<repo>/.worktrees/<branch>`)
   roots a `.git` *file*, not a directory; the resolver follows it (via the worktree
   gitdir's `commondir`, falling back to stripping `worktrees/<name>`) to the **main
   repo** name, so a repo's main checkout and all its worktrees share one `dir:` group.
   Unparseable `.git` files fall back to the worktree dir's own name. Pure-Python, no
   `git` subprocess. Do NOT revert `resolve_git_repo` to stopping at the first `.git`.

7. **Bottom-docked mobile UI must ride the VISUAL viewport** (v0.9.6.dev5,
   `mobile-keyboard.js`) — **iOS Safari does not shrink the layout viewport when the
   software keyboard opens; it overlays it.** `window.innerHeight` and `100dvh` are
   unchanged, and normal flow knows nothing about the keyboard, so anything anchored to
   the bottom of the page is *guaranteed* to be drawn underneath it. The keybar therefore
   is `position:fixed; bottom:0` and lifts itself by
   `innerHeight - (visualViewport.height + visualViewport.offsetTop)` (published as
   `--keybar-lift` by `syncDock()`), riding directly above the keyboard. Three parts that
   look optional and are not: (a) listen to `visualViewport`'s **`scroll`** as well as
   `resize` — iOS signals keyboard show/hide via an `offsetTop` change as often as a
   resize, and without it the bar lags visibly; (b) **drop `safe-area-inset-bottom` while
   the keyboard is up** — the keyboard already covers the home-indicator gutter, so
   padding for it wastes a row; (c) keep the bar a **DOM child of `.terminal-wrapper`**
   despite being `position:fixed`, so `#view-expanded.hidden`'s `display:none !important`
   hides it on the dashboard with no extra gating. Also: on rounded-corner displays the
   gutter's corner arc physically clips the outermost keys, hence the
   `max(14px, env(safe-area-inset-left/right))` side inset and the wider first/last keys.
   Any future bottom-docked affordance should reuse `--keybar-lift` rather than
   re-deriving it. Details: `docs/plans/2026-07-27-mobile-terminal-keybar.md`.

8. **Reconnect must be able to STOP** (v0.9.6.dev6, `terminal.js`) — a tmux session whose
   process exits is destroyed by tmux (`exit-empty on`), so `tmux attach -t <name>` fails
   forever and no reconnect can ever succeed. Three parts, all load-bearing:
   (a) **`POST /connect`'s status is inspected.** A **404** (local: `connect_session`
   checks the cached tmux membership *before* validating the connection lease, even
   when the list is empty) is definitive → show "Session ended.". A **409** on
   reconnect means the session/lease was replaced by another tab → show "Session
   switched in another tab.", never retry. Federated sessions arrive as a
   **502 whose detail reads `Remote returned 404`** for a vanished peer session;
   other peer failures generally become 502, **except a guarded reconnect's upstream
   409, which stays 409**. A *bare* 502 is not proof that a session died.
   503/500/network errors remain retryable. `fetch()` resolves on HTTP errors:
   check `res.status`, not only `.catch()`.
   (b) **`MAX_RECONNECT_ATTEMPTS = 8`** — a backstop. Never remove it in favour of (a)
   alone. (dev6 called this "cause-independent"; it was not — it depended on the counter
   climbing, see (d).)
   (c) **`endTerminalSession()` nulls `_currentSession`** and shows
   `#session-ended-overlay` whose Back button delegates to `#back-btn` (app.js keeps sole
   ownership of returning to the grid). A session ending must present as an explained
   outcome, never an indefinite spinner. `_currentSession` is the latch, but **a latch only
   works if every path READS it** — dev6 asserted this halted the in-flight `/connect`
   continuation and it did not (the continuation reopened a socket after the terminal had
   ended). `_scheduleSettle()` and `connect()` now check it. Keep those checks.
   (d) **NEVER reset `_reconnectAttempts` on inbound data** (v0.9.6.dev7). A dead session's
   `tmux attach` writes `can't find session: <name>` to the PTY, which arrives as an
   ordinary **0x30 OUTPUT frame** — the *failure report* read as a health signal. ttyd also
   sends 0x31/0x32 (title/prefs) frames on every connect, so even a silent connection reset
   it. Health is judged by **connection SURVIVAL** (`HEALTHY_CONNECTION_MS = 5000`,
   stamped in `open`, checked in `close`): a doomed attach dies in ~11 ms, a real session
   lives for minutes. Duration is version- and locale-independent; do **not** substitute
   string-matching tmux's error text. This is the same 0→1→0→1 bounce as commit `38e2fc4`,
   which moved the reset from `open` to `message` instead of rejecting its premise —
   don't relocate it a third time.
   The 800 ms post-`/connect` settle timer is tracked in `_reconnectTimer` — keep it so, or
   a late callback reattaches to a stale session.

9. **A dead session's ttyd must be REAPED, and never respawned** (v0.9.6.dev7, `main.py`) —
   **ttyd is a server, not a wrapper.** Spawned without `--once` it binds its port once and
   **re-forks `tmux attach -t <name>` for every client that connects**; it does not exit
   when a child exits (verified: 3 connections → 3 child PIDs, ttyd alive throughout).
   Pointed at a destroyed session, every fork prints the error and dies in ~11 ms, and
   `_ttyd_is_listening()` — a bare **TCP probe** — reports that orphan as perfectly healthy
   forever. Two consequences, both load-bearing:
   (a) the poll cycle **kills ttyd in the same cycle that clears `active_session`** (step 7
   records it, step 13a kills it *outside* `state_lock`, exactly once — not once per cycle).
   Clearing the name while leaving the process alive is what made the loop self-sustaining
   with zero frontend involvement.
   (b) `terminal_ws_proxy` checks `get_session_list()` **before lease CAS and
   before connecting to ttyd**, even if ttyd is still listening. A cached miss
   is verified by exact-name `tmux has-session` before declaring it dead, since a
   new session may not yet appear in the first poll snapshot. A vanished session
   returns WebSocket close **4404** (ended), distinct from **4409** (stale lease /
   session switched), with no ttyd auto-spawn. Otherwise, auto-spawn requires the
   matching `expected_session` and `connection_id` under
   `_ttyd_transition_lock` through upstream attachment. Federation forwards
   both 4404 and 4409 from the remote; use `exc.rcvd.code`, not deprecated
   `ConnectionClosed.code`. Neither close code is retryable in `terminal.js`.
   Both kills remain **single-PID** (never a process group or tmux server).
   (c) **Federation requires coordinated upgrades** after v0.9.6.dev11. An old
   coordinator cannot attach to a new peer's lease-guarded WS; a new
   coordinator rejects an old peer's absent lease. Mixed versions (including
   unmodified upstream peers) are unsupported. Unleased fallback would
   reintroduce cross-session input delivery. The coordinator currently holds
   the transition lock across remote HTTP connect for navigation ordering
   (5-second client timeout); the federated WS handshake has a 3-second open
   timeout. Do not release the lock across remote side effects without adding
   a revalidation/ordering protocol.

10. **`GET /` must send `Cache-Control: no-cache`** (v0.9.6.dev7) — the `?v=<version>`
   cache-buster is applied to asset URLs *inside index.html*, so the scheme is load-bearing
   on that document never being stale. Served with no `Cache-Control` **and no validator**,
   it is heuristically cacheable (RFC 9111 §4.2.2) and WebKit caches it eagerly: the
   browser replays old HTML, requests the OLD `?v=` URLs (a different, still-fresh cache
   key), and a version bump becomes a **silent no-op**. Do not remove the header thinking
   the `?v=` param alone is sufficient — it is not.

11. **`terminal.js` is the SINGLE OWNER of terminal geometry** (v0.9.6.dev9, issue #15) —
   exactly one place computes `#terminal-container`'s height and calls `fit()`.
   **(0) Size it with `max-height`, never `height`.** `#terminal-container` is `flex: 1` in
   a column flex `.terminal-wrapper`, so `flex-basis: 0%` **overrides `height`** for its
   main size — `container.style.height = …` is INERT and the container grows to fill the
   wrapper, which the **layout** viewport sizes and iOS never shrinks for the keyboard.
   That, not the handler race below, is what buried the prompt. `max-height` IS honoured
   (flex items clamp to min/max) and is fail-safe: it can only shrink the terminal, so a
   wrong measurement degrades toward the old behaviour instead of breaking desktop. Do not
   "simplify" this back to `height`. Two owners
   used to race: `initVisualViewport`'s handler (resize-only, synchronous, subtracting a
   hardcoded 44px header and **nothing** for the keybar) and `mobile-keyboard.js`'s
   rAF-deferred one (which subtracted it correctly). Both ran per keyboard event, so the
   container was sized twice at two heights and `fit()` fired twice — and since each
   `fit()` sends a resize to ttyd, **tmux resized twice per keyboard event**, with every
   TUI redrawing for an intermediate geometry ~one keybar too tall. That is what drew the
   prompt underneath the keybar. Load-bearing parts:
   (a) **`mobile-keyboard.js` sizes nothing.** It publishes `--keybar-lift` /
   `--keybar-height` and calls `window._fitTerminalToViewport()`. It must never set
   `container.style.height` or call `fitAddon.fit()` again — tests in
   `test_mobile_keyboard.mjs` pin this.
   (b) **Dock sync is synchronous, the fit is deferred.** `_vpHandler` calls `syncDock()`
   inline so the keybar never lags the keyboard, then `scheduleTerminalFit()`, which
   coalesces a burst of events into ONE fit. iOS emits both `resize` and `scroll` for a
   single keyboard open; without coalescing that is two tmux resizes again.
   (c) **Listen to `scroll` as well as `resize`** on `visualViewport` — contract #7's rule,
   now enforced in `terminal.js` since it owns the binding. A scroll-only signal previously
   reached only the keybar's handler, which is why the bug looked intermittent.
   (d) **Degrade, never assume a browser.** `scheduleTerminalFit` prefers rAF, falls back to
   a timer, then runs inline; the fit guards every DOM lookup. A host without a scheduler
   must still get correct geometry, not none.
   (e) `_keybarHeight()` returns 0 when the keybar module is absent or hidden, so the
   geometry stays correct with the keybar disabled or the module not loaded at all.

12. **Header-strip folder pills are STRIP-LOCAL and MRU-ordered** (v0.9.6.dev10, #24) —
   `buildStripFolderGroups` groups by `sessionGroupKey` with **no minimum**, so every folder
   with a live session gets a 📁 pill, and the sidebar's folder groups reuse it so both show
   the same order (#34, contract #16); `buildAutoViews` deliberately keeps its **≥2** rule
   (contract #6 / A8) for the dashboard pills, view dropdowns and search tags. Do not "unify"
   them. Both the strip and the sidebar groups honour `autoViewsEnabled`. Order =
   `sessionRecency` (newer of tmux `lastAttached` / `created`), newest first, name
   tie-break. Load-bearing parts:
   (a) **menu keys are names** (`h:`/`c:` + `v:<view>` / `f:<folder>`, `other`,
   `ungrouped`), never indices — folders reorder on every session switch; (b) pills are
   re-found by **exact attribute comparison** (`_epFindByAttr`), never a selector built from
   a name; (c) **Other Sessions lives outside the scrolling strip** (`#expanded-pills-other`)
   so no layout can push it off — `layoutStrip` tries "no Other Sessions" first, then
   reserves it; (d) the submenu is a **sibling** fixed element (`#expanded-pill-submenu`),
   because the menu scrolls and would clip a nested flyout; hover-open is gated on
   `pointerType === 'mouse'` (`pointerover`, delegated — `pointerenter` doesn't bubble);
   (e) **Escape precedence lives in ONE place**, `handleGlobalKeydown`: submenu → menu →
   terminal. A separate menu Escape listener once closed the menu first, after which the
   fullscreen branch ran `closeSession()`.

13. **xterm.js measures characters with the Unicode 11 table** (v0.9.6.dev12,
   `vendor/xterm-addon-unicode11.js` 0.6.0, the release paired with xterm 5.3.0) —
   xterm's built-in Unicode 6 table gives emoji **one** cell, while tmux (glibc
   `wcwidth`) and the apps inside it (Claude Code's Ink uses `string-width`) give them
   **two**. That disagreement is not cosmetic: every emoji pulls the rest of its row one
   column left (jagged table borders, a glyph overlapping its neighbour), and tmux's
   cursor-addressed redraws then land in the wrong columns. `createTerminal()` loads the
   addon and sets `_term.unicode.activeVersion = '11'` **before any output is written**
   (widths are applied as text is parsed, so a late switch leaves existing rows wrong);
   it needs `allowProposedApi: true`. A missing or failing addon degrades to the default
   table rather than failing to open the terminal. It is not a font problem, so no font
   change fixes it. Residual gap (measured against glibc 2.39): about 700 code points
   glibc calls wide that v11 does not, namely ~110 emoji added after 2018 (🫠, 🛟) and
   ~600 in rare historic scripts (Khitan, Tangut) and Yijing hexagrams. Do not patch
   those one by one; a newer width provider is the real fix.

14. **Terminal output is decoded as a STREAM, one decoder per socket** (v0.9.6.dev13,
   #41) — ttyd frames PTY output at arbitrary byte boundaries, so a UTF-8 character can
   be split across two `0x30` messages. Decoding each message on its own turns the halves
   into two or three U+FFFD, each a full column: the rest of the line draws right of
   where tmux thinks it is, and tmux's in-place redraws (no erase-to-end, since it
   believes those cells are blank) leave the overshoot behind as stray `┤`/`─┤`
   fragments. `_connectWebSocket()` therefore creates a `TextDecoder` **per socket** and
   calls `decode(payload, { stream: true })`, skipping the write when a message held only
   a partial character. Do not hoist it back to module scope: a shared streaming decoder
   carries a dead socket's partial bytes into the next connection (a test pins this). The
   old comment claiming `xterm.write(Uint8Array)` reads bytes as Latin-1 was **false** for
   the vendored 5.3.0, which decodes UTF-8 byte arrays itself, split-safe (verified);
   passing raw bytes would also work, but strings to `write()` is the established
   contract here. The OSC 52 handler keeps its own separate `fatal` decoder, since each
   call decodes one complete payload.

15. **Renaming the open session never touches the connection** (v0.9.6.dev14, #32) — the
   ttyd attach survives a tmux rename, so only the name used by the *next* reconnect changes.
   (a) `terminal.js` identifies a terminal by `_terminalGeneration`, **not by name**, and
   reads `_currentSession` when it makes a request. A captured name gets a 404 after a rename
   and shows "Session ended." over a live session. A 404/409/4404/4409 answering a request
   made under a since-changed name is therefore retried, not final. (b) All in-tab state goes
   through `_applySessionRename`, which is identity-guarded: a late response must not relabel
   a session opened since, nor a remote one sharing the name. (c) Same lease + different name
   in a poll = renamed in another browser: relabel in place, do not re-open. (d) ✎ buttons
   are **siblings** of the pill inside one `.nav-pill-group` (nested buttons are invalid, and
   `_epMeasureWidth` measures one element). Every ✎ click goes through
   `_epHandleRenameClick` *before* the `[data-session]` lookup, since ✎ carries that too.
   (e) The rename input stops Escape from propagating; `handleGlobalKeydown` would otherwise
   also close the terminal.

16. **The sidebar is ONE keyed list** (v0.9.6.dev14, #34) — `buildSidebarItems` returns
   device headings, folder headings and cards in order, and all of them go through
   `_reconcileKeyedList`, multi-device included. Do not add a path that rewrites
   `#sidebar-list` with `innerHTML` in a browser: it would drop focus and scroll on every
   poll. `_keepSidebarPlace` does the scroll anchoring itself, so `.sidebar-list` sets
   `overflow-anchor: none` (the browser's own would correct twice).

17. **The sidebar pin is per BROWSER, `sidebarOpen` is per server** (v0.9.6.dev14, #33) —
   the pin lives in `localStorage` (`muxplex.sidebarPinned`), because server settings are
   shared by every screen and synced to peers. A pinned list ignores `sidebarOpen` and never
   writes it, except when unpinning, so the list stays open. Below 600px the pin is ignored,
   not cleared. Pinning only changes the CSS layout (`.sidebar--pinned` rejoins the flex row
   below 960px); the terminal refits through its own ResizeObserver (contract #11).

## Hard-won backend contracts (2026-08-08 efficiency work; tests enforce them)

Full rationale and measurements: `docs/plans/2026-08-08-resource-efficiency-plan.md`.
`muxplex/tests/test_poll_cycle_perf.py` pins the per-cycle spawn counts, so a regression
fails loudly rather than silently costing O(N) again.

1. **The poll cycle must stay O(1) in N.** Per cycle: 1 `list-sessions`, 1 `list-panes -a`,
   1 `list-windows -a`, plus one `capture-pane` **only for panes that changed**. Never
   reintroduce a per-session tmux query — that is what `2N+2` was.
2. **Bells are ONE batched `list-windows -a`**, OR-aggregated across a session's windows,
   TAB-delimited (session names may contain spaces). `window_bell_flag` is a *window*
   variable; there is no session-level equivalent. Rejected and re-rejected:
   `window_activity_flag` (alert flag, gated on `monitor-activity`),
   `pane_unseen_changes` (copy-mode only), `session_activity` (bumps on client attach),
   `pane_last_activity` (does not exist).
3. **Snapshot change key is composite**: `window_activity|pane_id|pane_width|pane_height`.
   The timestamp alone is insufficient — `capture_pane` targets `-t <session>`, which
   resolves to the *current window's active pane*, so switching window/pane or resizing
   changes content with no new output. **Every ambiguous branch must fail toward
   capturing**, and the forced full sweep every 15th cycle is a correctness backstop —
   do not remove it.
4. **The `list-panes -a` format keeps `pane_current_path` LAST** and parses with a fixed
   maxsplit derived from the field count, so paths containing tabs survive. New fields go
   *before* the path.
5. **Ordering in `_run_poll_cycle` is load-bearing:** `list_session_paths` (publishes the
   change keys) must precede `snapshot_all` (consumes them). A one-shot freshness
   handshake enforces it — a mis-ordered call sees no keys and captures everything, so
   mistakes cost a fork, never a stale tile.
6. **`kill_ttyd` is SINGLE-PID, SIGTERM → SIGKILL.** Never `killpg`, never a process
   group, never the tmux server: a group kill destroys live sessions and everything in
   them (upstream issue #7). Its bool return means "there was something to clean up and
   it was dealt with" — **not** "the process is confirmed dead".
7. **`/api/sessions` caches its serialized body under a CONTENT-derived key**, not a list
   of invalidation sites. Bell state is mutated *outside* the poll cycle by the tmux
   alert-bell hook, so a generation-counter-only key would delay bells by up to 2 s. Keep
   the key derived from the payload's actual inputs.
8. **`settings.json` / `pruning.json` writes are atomic** (tmp + `os.replace`). A torn
   read makes `load_settings` fall back to `DEFAULT_SETTINGS` and a concurrent PATCH then
   destroys every saved view. Never revert to a bare `write_text`.
9. **The pruning-state write is guarded on the BOOKKEEPING changing**, not on
   `_prune_changed`. That flag is only true when a key was *removed*, while the grace
   clock is started by a bookkeeping-only mutation — guarding on it silently disables
   stale-key pruning forever.

10. **Session recency rides the ONE `list-sessions` call** (v0.9.6.dev10, #24) —
   `_LIST_SESSIONS_FORMAT` is `last_attached TAB created TAB name`, name **last** (tabs in
   names survive the maxsplit), both times behind `#{?var,#{var},0}` conditionals because
   tmux prints an **empty** `session_last_attached` for never-attached sessions.
   `_parse_session_line` **splits before trimming** — stripping first eats that empty field,
   shifts a timestamp into the name, the real name vanishes from enumeration, and the poll
   cycle reaps its ttyd (frontend contract #9). Its guarantee is "never worse than the
   pre-#24 parser", not "never drops". `_session_times` is **rebound wholesale**, never
   mutated, and `_session_time_fields` is the one normalisation used by both payload
   builders and `_sessions_payload_key`.

11. **A rename is atomic to the poll cycle** (v0.9.6.dev14, #32) — `rename_session` runs the
   tmux rename and every cascade under `_ttyd_transition_lock` **then** `state_lock` (that
   order everywhere). Split them, and a poll can see `active_session` naming a vanished
   session and reap the ttyd of the session being renamed. `rename_session_cache` moves the
   in-memory caches but **not** the snapshot change keys: a missing key captures, which is
   the safe direction (contract #3).

12. **A listening ttyd may target an old name** (v0.9.6.dev14, #32) — ttyd re-runs its fixed
   `tmux attach -t <name>` per client, so after a rename it still asks for the old one.
   `ttyd.py` remembers the name it spawned (`_active_target`) and `terminal_ws_proxy`
   respawns when it differs from the session being attached. An unknown target is not a
   mismatch. The conftest resets it per test; without that, a leftover name makes an unmocked
   proxy test start a real ttyd.

## Documentation map

- **`PLAN.md` — project status**: current version, workstreams, open questions, candidate
  follow-ups. Update it, not this file, when work advances.
- `CHANGELOG.md` — user-facing release history (newest first)
- `docs/plans/` — design + implementation docs per feature, dated (dashboard, sidebar,
  auth, settings, federation, CLI, TLS, views, hidden-state redesign). They record what
  was decided and why; some carry a phase table for their own feature only.
- `docs/TRUSTING_THE_LOCAL_CA.md` — client CA-trust walkthrough for `setup-tls --method ca`
- Views navigation: `docs/plans/2026-04-15-views-design.md` (+ phase1–3 implementation
  docs); header pills (2026-06-04) extend it — see CHANGELOG v0.6.8
- Expanded-header session pills (v0.7.0):
  `docs/plans/2026-06-04-expanded-header-session-pills-design.md` — grouped sibling
  pills + view dropdowns + width-aware collapse in the terminal header
- Universal session search (v0.7.2):
  `docs/plans/2026-06-04-universal-session-search-design.md` — name/cwd-leaf/git-repo/tag
  matching; backend cwd+gitRepo session metadata
- Bulk multi-select → Views (v0.7.3):
  `docs/plans/2026-06-04-bulk-multiselect-views-design.md` — grid select mode, batched
  Manage View panel, search-results multi-select
- cwd auto-grouping (v0.8.0): requirements
  `docs/plans/2026-06-05-cwd-auto-grouping-requirements.md`, code audit
  `docs/plans/2026-06-05-cwd-auto-grouping-audit.md`, implementation plan
  `docs/plans/2026-06-05-cwd-auto-grouping-plan.md` — directory auto-views
  (virtual `dir:` views, user-pill collapse priority) + group-by-directory grid
  mode + Grid Grouping settings relocation
- Pill zoom-hijack + federated-attach fix (v0.8.2): see `CHANGELOG.md`. The
  session-open zoom animation must select its tile via `_findZoomTile()`
  (`#session-grid article[data-session]` scoped + remoteId-matched) — never an
  unscoped `document.querySelector('[data-session=…]')`, which hijacked header
  nav-pills into full-viewport elements. Hover-preview resolves sessions by
  name + remoteId. Enforced by regression tests in `test_app.mjs`.
- v0.9 session UX (v0.9.0–v0.9.2, PR #8):
  requirements `docs/plans/2026-06-11-v0.9-session-ux-requirements.md`; shipped in
  `CHANGELOG.md` v0.9.0 — reliable new-session auto-open, **local** session rename
  (`POST /api/sessions/{name}/rename` + `views.rename_session_key` cascade; flyout +
  expanded-header ✎; remote rename out of scope), ⧉ View-pill glyph, and a
  narrow-viewport idle-name contrast fix. **v0.9.1** (`CHANGELOG.md`): cross-browser
  session-view convergence + suppressed redundant hover preview. **v0.9.2**
  (`CHANGELOG.md`): cwd auto-grouping spans git worktrees — backend-only
  `resolve_git_repo` change (see auto-views contract #6); no design doc.
- Mouse Lab selection-fix harness (v0.9.6.dev2–dev4; status in `PLAN.md`):
  `docs/plans/2026-06-24-mouse-lab-harness.md` — per-device localStorage toggle harness
  (**7 levers + 7 profiles** as of dev4) to A/B-test candidate fixes for TWO bugs: the
  stale-selection bug (tmux-`mouse on` "wrong-layer" reframing; Hyp. A = tmux copy-mode,
  not xterm's; levers 4/5) **and** the right-click double-paste from fullscreen Claude Code
  mouse capture (lever 6 `rightClickPassThru`). Defaults preserve shipped v0.9.5 behavior.
  Research artifact that prompted the reframing: `docs/Claude Code + tmux + Mouse.md` (NOT
  muxplex-specific; its env-var fixes don't apply — different stack).
- Mobile terminal keybar (v0.9.6.dev5, PR #9; terminal sizing + Paste key v0.9.6.dev9, PR #21):
  `docs/plans/2026-07-27-mobile-terminal-keybar.md` — module shape, the per-browser
  enablement rationale, and the two iPhone-only bugs (rounded-corner key clipping; the
  software keyboard burying the bar) with the visual-viewport dock that fixes the second.
  See contract #7. Shipped in `CHANGELOG.md` v0.9.6.dev5.
- **Resource efficiency (PRs #11/#12):**
  `docs/plans/2026-08-08-resource-efficiency-plan.md` — the poll cycle made O(1) in N.
  Read this before touching the poll cycle, snapshots, bells, the `/api/sessions` cache,
  or ttyd lifecycle; the backend contracts above are its distilled output. Notable for
  what it *declined*: async disk I/O (measured at 0.137% of wall clock — `to_thread`
  costs more per hop than the `save_state` it would offload), ttyd `-t scrollback`
  (verified no-op — muxplex serves its own xterm bundle and ignores ttyd's
  SET_PREFERENCES), WS backpressure hardening (already bounded end-to-end), and
  visible-set snapshot scoping (unsound — federation hands every local snapshot to peers
  who filter by their *own* view). The doc carries a revision log of what its own first
  draft got wrong, after adversarial review corrected four risk ratings.
- **Header project-folder pills (v0.9.6.dev10, #24, PR #25):**
  `docs/plans/2026-10-06-header-project-folders-plan.md` — every folder as a 📁 pill, MRU
  order from tmux attach times, fill-to-width, Other Sessions as a folder → session menu.
  Carries a revision log of what an adversarial Codex review corrected (list-sessions
  parse, the pre-existing Escape bug, placement, menu mechanics). Distilled into frontend
  contract #12 and backend contract #10.
- **Terminal "Reconnecting…" loop (v0.9.6.dev6–dev7, PR #13):**
  `docs/plans/2026-08-09-terminal-reconnect-loop-investigation.md` — killing the process
  a session was invoked to run left the terminal retrying forever. Pre-existing; the
  briefing's hypothesis (the reconnect path has no notion of session liveness and
  re-POSTs `/connect` for a destroyed session every ~15 s) was **verified and correct**.
  §"Verification and outcome" records what was confirmed, the fix (directions 1 + 2,
  both), and the brief's one wrong claim — it blamed `.catch(() => null)`, but `fetch()`
  resolves on a 404, so the real defect was never reading `res.status`. Distilled into
  frontend contract #8.
