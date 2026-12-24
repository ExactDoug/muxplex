"""
muxplex — FastAPI application for the tmux session dashboard.

Entry point for the muxplex server. Exposes:
    GET /health  →  {"status": "ok"}

Background poll loop reconciles tmux session state every POLL_INTERVAL seconds.
"""

import asyncio
import contextlib
import copy
import hmac
import importlib.metadata
import json
import logging
import os
import pathlib
import pwd
import re
import secrets
import socket
import ssl
import shutil
import subprocess
import sys
import time
import urllib.parse
from typing import Literal

import httpx
import websockets
from websockets.typing import Subprotocol

from fastapi import FastAPI, Form, HTTPException, Request, WebSocket
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, field_validator
from starlette.responses import RedirectResponse, Response

from muxplex.auth import (
    AuthMiddleware,
    authenticate_pam,
    create_session_cookie,
    generate_and_save_password,
    get_password_path,
    load_or_create_secret,
    load_password,
    pam_available,
    verify_session_cookie,
)
from muxplex.bells import apply_bell_clear_rule, process_bell_flags
from muxplex.sessions import (
    enumerate_sessions,
    get_session_list,
    get_session_paths,
    get_session_times,
    get_snapshots,
    list_session_paths,
    rename_session_cache,
    resolve_git_repo,
    run_tmux,
    snapshot_all,
    update_session_cache,
    update_session_paths,
    validate_session_name,
)
from muxplex.state import (
    empty_bell,
    load_state,
    prune_devices,
    read_state,
    register_device,
    save_state,
    state_lock,
)
from muxplex.settings import (
    apply_synced_settings,
    get_syncable_settings,
    load_federation_key,
    load_settings,
    patch_settings,
    save_settings,
)
from muxplex.pruning import load_pruning_state, save_pruning_state
from muxplex.views import (
    normalize_session_keys_tracked,
    prune_stale_keys,
    rename_session_key,
)
from muxplex.identity import load_device_id
from muxplex.ttyd import (
    kill_orphan_ttyd,
    kill_ttyd,
    spawn_ttyd,
    ttyd_targets_other_session,
    TTYD_PORT,
)

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

POLL_INTERVAL: float = float(os.environ.get("POLL_INTERVAL", "2.0"))
SERVER_PORT: int = int(os.environ.get("MUXPLEX_PORT", "8088"))
SETTINGS_SYNC_INTERVAL: int = 15  # sync every ~30 seconds (15 * 2s poll interval)

_log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Module-level task reference
# ---------------------------------------------------------------------------

_poll_task: asyncio.Task | None = None
_federation_client: httpx.AsyncClient | None = None
_settings_sync_counter: int = 0

# Serialize every operation that replaces/stops the ONE shared ttyd instance.
# This is intentionally separate from state_lock: process shutdown/spawn may
# wait for the OS and must not block unrelated poll and heartbeat state reads.
_ttyd_transition_lock: asyncio.Lock = asyncio.Lock()


def _active_remote_id(state: dict) -> str:
    """Normalize legacy integer device indexes (including 0) as identities."""
    value = state.get("active_remote_id")
    return "" if value is None else str(value)


def _active_connection_id(state: dict) -> str:
    """The active ttyd lease. A missing lease is never valid for attachment."""
    value = state.get("active_connection_id")
    return value if isinstance(value, str) else ""


async def _session_exists_for_attach(name: str) -> bool:
    """Check cached tmux membership, probing only on a cache miss.

    A freshly created session or a server restart can precede the first
    poll-cycle cache refresh. Treating an empty cache as proof of a dead tmux
    session would strand a valid lease. Only the exceptional miss pays for
    an exact-name tmux has-session probe.
    """
    if name in get_session_list():
        return True
    try:
        await run_tmux("has-session", "-t", "=" + name)
    except (RuntimeError, OSError):
        return False
    return True

# Monotonic counter bumped once per completed poll cycle.  It is part of the
# /api/sessions payload cache key so a cached body can never outlive the cycle
# that produced it, even for inputs the key does not enumerate (e.g. a git repo
# rename behind an unchanged cwd).  Staleness is therefore bounded by one poll
# cycle -- exactly today's semantics.
_poll_generation: int = 0

# (key, body_bytes) for the last /api/sessions payload.  Serialized ONCE per
# distinct key, so B browser tabs polling within one cycle share one build +
# one serialization instead of doing B of each.
_sessions_payload_cache: tuple | None = None


# ---------------------------------------------------------------------------
# Settings sync
# ---------------------------------------------------------------------------


async def _sync_settings_with_remotes(
    settings: dict, http_client: httpx.AsyncClient
) -> None:
    """Sync settings with all reachable remote instances.

    For each remote:
    - GET /api/settings/sync to retrieve remote timestamp.
    - If remote is newer: adopt remote settings via apply_synced_settings().
    - If local is newer: push local settings via PUT /api/settings/sync.
    - If equal: no action.

    Errors are caught per-remote so one unreachable peer doesn't abort others.
    404/405 responses from older muxplex instances that lack sync endpoints are
    silently skipped.
    """
    local_sync = get_syncable_settings()
    local_ts = local_sync.get("settings_updated_at", 0.0)

    for remote in settings.get("remote_instances", []):
        url = remote.get("url", "").rstrip("/")
        key = remote.get("key", "")
        if not url:
            continue
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        try:
            resp = await http_client.get(
                f"{url}/api/settings/sync", headers=headers, timeout=5.0
            )
            if resp.status_code in (404, 405):
                # Older muxplex instance without sync endpoint — skip silently.
                continue
            resp.raise_for_status()
            remote_data = resp.json()
            remote_ts = remote_data.get("settings_updated_at", 0.0)

            if remote_ts > local_ts:
                # Remote is newer — adopt.
                apply_synced_settings(remote_data.get("settings", {}), remote_ts)
                # Refresh local state so subsequent remotes see the updated ts.
                local_sync = get_syncable_settings()
                local_ts = local_sync.get("settings_updated_at", 0.0)
            elif local_ts > remote_ts:
                # Local is newer — push.
                payload = {
                    "settings": {
                        k: local_sync[k]
                        for k in local_sync
                        if k != "settings_updated_at"
                    },
                    "settings_updated_at": local_ts,
                }
                put_resp = await http_client.put(
                    f"{url}/api/settings/sync",
                    json=payload,
                    headers=headers,
                    timeout=5.0,
                )
                if put_resp.status_code == 409:
                    # Remote is newer — let the next sync cycle pull.
                    _log.debug("Settings sync push to %s: 409 (remote is newer)", url)
                else:
                    put_resp.raise_for_status()
            # If equal: no action.
        except Exception as exc:
            _log.warning("Settings sync with %s failed: %s", url, exc)


# ---------------------------------------------------------------------------
# Poll cycle
# ---------------------------------------------------------------------------


async def _run_poll_cycle() -> None:
    """Perform one full poll cycle, all operations executed under state_lock."""
    global _settings_sync_counter, _poll_generation
    async with state_lock:
        # Bump INSIDE the lock.  Bumping before acquiring it opens a window in
        # which a request reads pre-cycle content but stamps it with the new
        # generation.  The content-derived key members below make that harmless
        # for anything they cover, but the generation exists precisely to bound
        # staleness for inputs they do NOT enumerate (gitRepo resolved behind an
        # unchanged cwd), and a pre-lock bump widens exactly that window.
        _poll_generation += 1
        # 1. Enumerate live tmux sessions
        names = await enumerate_sessions()
        name_set = set(names)

        # 2. Refresh active-pane cwd per session (universal search metadata).
        #    ORDERING IS LOAD-BEARING: this must run BEFORE the snapshot step.
        #    The same single `tmux list-panes -a` that yields the cwd map also
        #    yields each session's snapshot CHANGE KEY (item 1.2c), which
        #    `snapshot_all` picks up through the freshness handshake in
        #    sessions.py.  Keys must describe the panes as they are NOW —
        #    reusing the previous cycle's keys would make every skip decision
        #    one cycle (2 s) stale, i.e. a visibly stale tile.  If this call
        #    fails, no fresh keys are published and the snapshot step captures
        #    everything.
        try:
            update_session_paths(await list_session_paths())
        except Exception:
            _log.exception("session-path refresh error")

        # 2b. Capture pane snapshots (only those whose change key moved since
        #     their cached snapshot) and update the in-memory snapshot cache.
        new_snapshots = await snapshot_all(names)
        update_session_cache(names, new_snapshots)

        # 3. Load current persisted state
        state = load_state()

        # 4. Reconcile session_order: preserve user ordering, add new, remove deleted
        state["session_order"] = [s for s in state["session_order"] if s in name_set]
        existing_order_set = set(state["session_order"])
        for name in names:
            if name not in existing_order_set:
                state["session_order"].append(name)

        # 5. Ensure bell entries exist for every current session
        for name in names:
            if name not in state["sessions"]:
                state["sessions"][name] = {}
            if "bell" not in state["sessions"][name]:
                state["sessions"][name]["bell"] = empty_bell()

        # 6. Remove state entries for sessions that no longer exist
        deleted = [s for s in list(state["sessions"]) if s not in name_set]
        for name in deleted:
            del state["sessions"][name]

        # 7. Clear active_session if the session is gone
        #
        # Also remember that we did, so the ttyd attached to it can be reaped
        # after the lock is released (step 13b).  Clearing the NAME while
        # leaving the PROCESS running is what made the "Reconnecting…" loop
        # self-sustaining: ttyd is a server, not a wrapper — spawned without
        # --once it keeps listening and re-forks `tmux attach -t <dead>` for
        # every client that connects, printing "can't find session" forever.
        # _ttyd_is_listening() is a bare TCP probe, so that orphan reads as
        # perfectly healthy and nothing else would ever clean it up.
        stale_ttyd_session: str | None = None
        # A remote session is NOT in the local tmux name list. Never clear a
        # federated active session or reap local ttyd based on that mismatch.
        if (state.get("active_session") is not None
                and not _active_remote_id(state)
                and state["active_session"] not in name_set):
            stale_ttyd_session = state["active_session"]
            state["active_session"] = None
            state["active_remote_id"] = None
            state["active_connection_id"] = None

        # 8. Process bell flags (detect 0→1 transitions, update unseen_count)
        await process_bell_flags(names, state)

        # 9. Apply bell clear rule (acknowledge bells when device is watching fullscreen)
        apply_bell_clear_rule(state)

        # 10. Fire bell/clear to the active remote for any device viewing a remote
        # session in fullscreen with recent interaction.  Fire-and-forget: errors
        # are logged and do not abort the rest of the poll cycle.
        if _federation_client is not None:
            active_remote_id = state.get("active_remote_id")
            if active_remote_id is not None:
                remote = _lookup_remote_by_device_id(str(active_remote_id))
                if remote is not None:
                    remote_url: str = remote.get("url", "").rstrip("/")
                    remote_key: str = remote.get("key", "")
                    key = remote_key
                    auth_headers = {"Authorization": f"Bearer {key}"} if key else {}
                    now = time.time()
                    for device in state.get("devices", {}).values():
                        viewing_session = device.get("viewing_session")
                        view_mode = device.get("view_mode")
                        last_interaction_at = device.get("last_interaction_at", 0)
                        if (
                            viewing_session
                            and view_mode == "fullscreen"
                            and (now - last_interaction_at) < 60
                        ):
                            bell_clear_url = f"{remote_url}/api/sessions/{viewing_session}/bell/clear"
                            try:
                                await _federation_client.post(
                                    bell_clear_url,
                                    headers=auth_headers,
                                )
                            except Exception as exc:
                                _log.warning(
                                    "federation bell clear failed for %s at %s: %s",
                                    viewing_session,
                                    bell_clear_url,
                                    exc,
                                )

        # 11. Prune devices that haven't sent a heartbeat recently
        prune_devices(state)

        # 12. Atomically persist the updated state
        save_state(state)

    # 13a. Reap the ttyd left attached to a session that no longer exists.
    #
    # Runs OUTSIDE state_lock: kill_ttyd() waits on process termination
    # (SIGTERM, then SIGKILL after a timeout) and must not hold up the poll
    # cycle or any HTTP handler queued behind the lock.
    #
    # Single-PID by contract — kill_ttyd never touches a process group or the
    # tmux server (upstream issue #7).  Safe here for a second reason too: the
    # session it was attached to is already gone, so there is nothing live to
    # disturb.  Any browser still pointed at it gets a closed socket and, with
    # no ttyd listening, /connect now answers 404 instead of the frontend
    # silently reconnecting into a doomed respawn.
    if stale_ttyd_session is not None:
        _log.info(
            "Reaping ttyd for vanished session %r", stale_ttyd_session
        )
        try:
            async with _ttyd_transition_lock:
                # A new /connect may have completed after the poll observed a
                # vanished session. Never kill its newly spawned ttyd.
                async with state_lock:
                    latest = load_state()
                    still_idle = (latest.get("active_session") is None
                                  and not _active_remote_id(latest))
                if still_idle:
                    await kill_ttyd()
        except Exception:
            _log.exception("failed to reap ttyd for %r", stale_ttyd_session)

    # 13. Periodically sync settings with remote instances (every SETTINGS_SYNC_INTERVAL
    #     poll cycles, ~30 seconds). Runs outside the state_lock to avoid blocking the
    #     poll cycle while waiting on remote HTTP calls.
    _settings_sync_counter += 1
    if _settings_sync_counter >= SETTINGS_SYNC_INTERVAL:
        _settings_sync_counter = 0
        if _federation_client is not None:
            settings = load_settings()
            try:
                await _sync_settings_with_remotes(settings, _federation_client)
            except Exception:
                _log.exception("settings sync cycle error")

    # 13b. Normalize bare session-key entries to the canonical device_id:name form.
    #
    #      Phase 1 added normalize_session_keys() in views.py but it was never
    #      wired into the runtime.  Running normalization here (before pruning)
    #      ensures that legacy bare-name entries stored in hidden_sessions or
    #      view.sessions are upgraded to canonical form so the prune step below
    #      can compare them cleanly against the live_keys set.
    try:
        _norm_settings = load_settings()
        _norm_device_id = load_device_id()
        _sessions_for_normalize = [
            {"name": _n, "sessionKey": f"{_norm_device_id}:{_n}"} for _n in names
        ]
        # normalize_session_keys_tracked() reports mutation directly (list
        # inequality per stored list, which also catches pure dedups).  It
        # replaces a pair of throwaway json.dumps() of the WHOLE settings dict
        # that ran every 2s purely to diff before/after — normalization touches
        # only hidden_sessions and view["sessions"], so the full serialization
        # was never load-bearing.
        _norm_settings, _norm_mutated = normalize_session_keys_tracked(
            _norm_settings, _sessions_for_normalize
        )
        if _norm_mutated:
            # DELIBERATELY does NOT bump settings_updated_at (so this write does
            # NOT win LWW and is NOT pushed to peers).  Normalization is a purely
            # LOCAL schema migration: it rewrites legacy bare names into
            # "<this device's id>:<name>" form.  Every peer runs the same
            # migration against its OWN device id, so pushing our stamped keys
            # would relabel sessions the peer owns and the two devices would
            # ping-pong conflicting prefixes forever.  The write is idempotent
            # (the next cycle's before/after compare is equal), so it happens
            # once per legacy key, not every cycle.
            save_settings(_norm_settings)
    except Exception:
        _log.exception("session-key normalize cycle error")

    # 14. Prune stale session keys from views and hidden_sessions.
    #
    #     Each device only knows its own live sessions natively.  The live_keys
    #     set below includes both the bare session name (legacy bare-name entries)
    #     and the canonical device_id:name form.  Remote-device keys tracked in
    #     views/hidden_sessions are also covered: if this device has not seen a
    #     remote key for the full grace period the key is pruned locally; the
    #     remote device handles pruning for its own keys independently.  The grace
    #     period prevents thrash when sessions briefly disappear during restarts
    #     or sync gaps.
    #
    #     Pruning bookkeeping (first-missed-at timestamps) is NEVER written to
    #     settings.json and is NEVER sent to peers — it lives in pruning.json.
    #     The prune action (removing dead keys from settings) IS a normal
    #     settings write that syncs via the existing LWW mechanism.
    try:
        _prune_settings = load_settings()
        _prune_state = load_pruning_state()
        _grace_hours = float(_prune_settings.get("stale_key_grace_hours", 24.0))
        _grace_seconds = _grace_hours * 3600.0

        _local_device_id = load_device_id()
        _live_keys: set[str] = set()
        for _name in names:
            # Include both the bare name (for legacy stored entries) and the
            # canonical device_id:name form.
            _live_keys.add(_name)
            _live_keys.add(f"{_local_device_id}:{_name}")

        # Snapshot the bookkeeping BEFORE the call: prune_stale_keys() mutates
        # first_missed_at in place (and injects it if absent), so a snapshot
        # taken afterwards would always compare equal.  A shallow dict() copy is
        # sufficient — first_missed_at is a flat dict[str, float], and all four
        # of prune_stale_keys()'s mutation sites (pop-on-revive, set-on-first-
        # miss, del-on-prune, GC-of-unreferenced) add/remove/replace entries in
        # exactly this dict, never a nested structure.
        _prune_first_missed_before = dict(_prune_state.get("first_missed_at", {}))

        _prune_settings, _prune_state, _prune_changed = prune_stale_keys(
            _prune_settings,
            _live_keys,
            pruning_state=_prune_state,
            grace_seconds=_grace_seconds,
        )

        # Write pruning.json only when the BOOKKEEPING changed — NOT when
        # _prune_changed.  _prune_changed is True only when a key was actually
        # removed from settings, which is 1 of the 4 bookkeeping mutations.  In
        # particular, "start the grace clock" (first_missed_at[key] = now)
        # leaves it False; since _prune_state is re-read from disk every cycle,
        # skipping that write would reset the clock to ~now forever and stale-key
        # pruning would never fire again.  See plan item 2.1.
        if dict(_prune_state.get("first_missed_at", {})) != _prune_first_missed_before:
            save_pruning_state(_prune_state)
        if _prune_changed:
            # Stale keys were removed — persist AND bump settings_updated_at so
            # the deletion actually wins last-write-wins on the next sync cycle.
            #
            # save_settings() does NOT touch settings_updated_at (only
            # patch_settings() does), so without this explicit bump the prune
            # write lands on disk with an unchanged timestamp: it never wins
            # LWW, is never pushed to peers, and any peer with a higher
            # timestamp pushes the dead key straight back via
            # apply_synced_settings() — the pruned key resurrects and
            # ping-pongs indefinitely.
            #
            # No sync storm: prune_stale_keys() reports changed=True ONLY when a
            # key was actually removed from hidden_sessions/view.sessions, and it
            # deletes that key's first_missed_at bookkeeping at the same time, so
            # the same key cannot be pruned twice.  Steady state (nothing stale)
            # leaves the timestamp untouched.
            _prune_settings["settings_updated_at"] = time.time()
            save_settings(_prune_settings)
    except Exception:
        _log.exception("stale-key prune cycle error")


# ---------------------------------------------------------------------------
# Poll loop
# ---------------------------------------------------------------------------


async def _poll_loop() -> None:
    """Run _run_poll_cycle() every POLL_INTERVAL seconds, catching all exceptions."""
    while True:
        try:
            await _run_poll_cycle()
        except Exception:
            _log.exception("poll cycle error")
        await asyncio.sleep(POLL_INTERVAL)


# ---------------------------------------------------------------------------
# Lifespan
# ---------------------------------------------------------------------------


@contextlib.asynccontextmanager
async def lifespan(app: FastAPI):
    global _poll_task
    global _federation_client

    # Startup: kill any orphaned ttyd from a previous muxplex run, then
    # start the background poll loop.
    await kill_orphan_ttyd()
    _poll_task = asyncio.create_task(_poll_loop())

    # Register tmux alert-bell hook so bells are detected even when clients are attached.
    # window_bell_flag is only set when no client watches the window; the hook fires always.
    try:
        await run_tmux(
            "set-hook",
            "-g",
            "alert-bell",
            f"run-shell 'curl -sfo /dev/null -X POST http://localhost:{SERVER_PORT}/api/sessions/#{{session_name}}/bell || true'",
        )
    except Exception:
        pass  # tmux not running at startup is OK; hook will be set on first poll

    app.state.federation_client = httpx.AsyncClient(
        timeout=5.0,
        follow_redirects=False,
        verify=False,  # nosec B501 — muxplex is a dev tool for LAN/Tailscale use;
        # self-signed certs from `muxplex setup-tls` must be accepted for federation.
        # Bearer token auth handles authorization. Users who need cert verification
        # should use mkcert (CA-trusted) or Tailscale (LE-trusted) certs.
    )
    _federation_client = app.state.federation_client

    yield

    try:
        client = getattr(app.state, "federation_client", None)
        if client is not None:
            await client.aclose()
            _federation_client = None
    except Exception:
        _log.exception("federation_client aclose error")
    finally:
        # Cleanup: cancel the poll loop task and wait for it to finish.
        if _poll_task is not None:
            _poll_task.cancel()
            try:
                await _poll_task
            except (asyncio.CancelledError, Exception):
                pass

        # Kill our ttyd child.  It is spawned with start_new_session=True, so it
        # is NOT in our process group and would otherwise outlive the server,
        # holding TTYD_PORT, a PTY and a `tmux attach` client until the next
        # startup sweep (kill_orphan_ttyd) reaps it.
        #
        # This is a single-PID SIGTERM (see plan item 3.1): the tmux SERVER is
        # never touched, the attached session merely detaches and every pane
        # keeps running.  Do NOT escalate this to a process-group / cgroup-wide
        # kill — that is the mechanism behind upstream issue #7, which destroys
        # hosted tmux sessions and everything inside them.
        try:
            async with _ttyd_transition_lock:
                await kill_ttyd()
        except Exception:
            _log.exception("ttyd shutdown kill error")


# ---------------------------------------------------------------------------
# App
# ---------------------------------------------------------------------------

app = FastAPI(
    title="muxplex",
    version=importlib.metadata.version("muxplex"),
    lifespan=lifespan,
)


# ---------------------------------------------------------------------------
# Auth setup
# ---------------------------------------------------------------------------


def _resolve_auth() -> tuple[str, str]:
    """Determine auth mode and resolve password. Returns (auth_mode, password).

    Fallback chain for non-localhost:
      1. PAM available → ("pam", "")
      2. MUXPLEX_PASSWORD env → ("password", <env value>)
      3. ~/.config/muxplex/password file → ("password", <file value>)
      4. Auto-generate → ("password", <generated>)
    """
    # Explicit override: MUXPLEX_AUTH=password forces password mode
    force_password = os.environ.get("MUXPLEX_AUTH", "").lower() == "password"

    if not force_password and pam_available():
        running_user = pwd.getpwuid(os.getuid()).pw_name
        print(f"  muxplex auth: PAM (user: {running_user})", file=sys.stderr)
        return "pam", ""

    if not force_password:
        print("  muxplex auth: PAM unavailable, using password mode", file=sys.stderr)

    # Password mode — resolve password
    env_pw = os.environ.get("MUXPLEX_PASSWORD")
    if env_pw:
        print("  muxplex auth: password (env)", file=sys.stderr)
        return "password", env_pw

    file_pw = load_password()
    if file_pw:
        print(
            f"  muxplex auth: password (file: {get_password_path()})",
            file=sys.stderr,
        )
        return "password", file_pw

    # Last resort: auto-generate
    generated = generate_and_save_password()
    print(
        f"  muxplex auth: password generated — {generated} — saved to {get_password_path()}",
        file=sys.stderr,
    )
    return "password", generated


_auth_mode, _auth_password = _resolve_auth()
_auth_secret = load_or_create_secret()
_auth_ttl = int(os.environ.get("MUXPLEX_SESSION_TTL", "604800"))
_federation_key = load_federation_key()

app.add_middleware(
    AuthMiddleware,
    auth_mode=_auth_mode,
    secret=_auth_secret,
    ttl_seconds=_auth_ttl,
    password=_auth_password,
    federation_key=_federation_key,
)

# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------


class StatePatch(BaseModel):
    session_order: list[str] | None = None
    active_session: str | None = None
    active_remote_id: str | None = None
    active_view: str | None = None


class HeartbeatPayload(BaseModel):
    device_id: str
    label: str
    viewing_session: str | None
    view_mode: Literal["grid", "fullscreen"]
    last_interaction_at: float


class CreateSessionPayload(BaseModel):
    name: str

    @field_validator("name")
    @classmethod
    def name_must_not_be_blank(cls, v: str) -> str:
        stripped = v.strip()
        if not stripped:
            raise ValueError("name must not be empty or whitespace")
        return stripped


class RenameSessionPayload(BaseModel):
    new_name: str

    @field_validator("new_name")
    @classmethod
    def new_name_must_not_be_blank(cls, v: str) -> str:
        stripped = v.strip()
        if not stripped:
            raise ValueError("new_name must not be empty or whitespace")
        return stripped


class SettingsSyncPayload(BaseModel):
    settings: dict
    settings_updated_at: float


# ---------------------------------------------------------------------------
# Frontend directory + hostname
# ---------------------------------------------------------------------------

_FRONTEND_DIR = pathlib.Path(__file__).parent / "frontend"

# Short hostname (no domain) injected into page titles so browser tabs show
# which machine each muxplex instance is running on.
_HOSTNAME = socket.gethostname().split(".")[0]

# Canonical version string — sourced from package metadata (same as `app.version`
# and the `doctor` command).  Used to append `?v=<version>` to every static-asset
# URL so browsers immediately pick up new code on each release.
_UI_VERSION: str = importlib.metadata.version("muxplex")

# Matches src="/<path>" and href="/<path>" in served HTML, excluding /api/ URLs.
# Used by index_page() to inject cache-busting version query parameters.
_ASSET_URL_RE = re.compile(r'((?:src|href)=")((?!/api/)/[^"?#]*)')


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@app.get("/health")
async def health() -> dict[str, str]:
    """Simple liveness check."""
    return {"status": "ok"}


@app.get("/api/state")
async def get_state() -> dict:
    """Return the full persistent state."""
    return await read_state()


@app.patch("/api/state")
async def patch_state(patch: StatePatch) -> dict:
    """Update fields in the persistent state and return the updated state.

    Only fields explicitly included in the request body are updated;
    omitted fields are left unchanged. Supports: session_order,
    active_session, active_remote_id, active_view.
    """
    async with state_lock:
        state = load_state()
        changed = patch.model_fields_set
        if "session_order" in changed:
            state["session_order"] = patch.session_order
        if "active_session" in changed:
            state["active_session"] = patch.active_session
        if "active_remote_id" in changed:
            state["active_remote_id"] = patch.active_remote_id
        if "active_session" in changed or "active_remote_id" in changed:
            # An external PATCH does not perform a ttyd transition and cannot
            # authorize a connection to the newly described target.
            state["active_connection_id"] = None
        if "active_view" in changed:
            state["active_view"] = patch.active_view
        save_state(state)
        return state


def _session_path_fields(name: str, paths: dict[str, str]) -> dict:
    """cwd / cwdLeaf / gitRepo fields for a session (universal search metadata).

    All three are None when the session's active-pane cwd is unknown (tmux
    briefly unavailable, or the cache hasn't refreshed yet).
    """
    cwd = paths.get(name)
    if not cwd:
        return {"cwd": None, "cwdLeaf": None, "gitRepo": None}
    leaf = os.path.basename(cwd.rstrip("/")) or cwd
    return {"cwd": cwd, "cwdLeaf": leaf, "gitRepo": resolve_git_repo(cwd)}


def _session_time_fields(name: str, times: dict) -> dict:
    """lastAttached / created epoch seconds for a session (header MRU order, #24).

    Both None when unknown — never attached, or the times map predates the
    session.  The ONE normalization shared by both payload builders and the
    body-cache key, so the key can never describe a different value than the
    body it guards.
    """
    last_attached, created = times.get(name) or (None, None)
    return {"lastAttached": last_attached, "created": created}


def _build_session_items(
    names: list[str],
    snapshots: dict[str, str],
    paths: dict[str, str],
    device_id: str,
    state: dict,
    times: dict | None = None,
) -> list[dict]:
    """Build the /api/sessions payload list (name/sessionKey/snapshot/bell/paths/times).

    Factored out of get_sessions() so the per-cycle payload cache has exactly
    one build path to short-circuit (and so tests can count builds).
    """
    result = []
    for name in names:
        session_state = state.get("sessions", {}).get(name, {})
        bell = session_state.get("bell", empty_bell())
        item = {
            "name": name,
            "sessionKey": f"{device_id}:{name}",
            "snapshot": snapshots.get(name, ""),
            "bell": bell,
        }
        item.update(_session_path_fields(name, paths))
        item.update(_session_time_fields(name, times or {}))
        result.append(item)
    return result


def _sessions_payload_key(
    names: list[str],
    snapshots: dict[str, str],
    paths: dict[str, str],
    device_id: str,
    state: dict,
    times: dict | None = None,
) -> tuple:
    """Content-derived cache key covering every input of the payload body.

    Deliberately content-based rather than "invalidate here and there": a
    mutation anywhere (poll cycle, bell hook, bell/clear, rename, delete)
    necessarily changes one of these values, so the body can never go stale
    without anyone having to remember to invalidate.

    Compared with ``==``, never hashed.  CPython's ``str.__eq__`` happens to
    check identity first, so within a single cycle the snapshot strings usually
    compare in O(N); that is an implementation detail, not a guarantee, and
    ACROSS cycles ``load_state``/``capture_pane`` yield fresh objects so the
    comparison is a genuine O(N x len) value compare.  Snapshots are capped at
    30 lines, so this is cheap either way — do not rely on the identity fast
    path.

    The bell member MUST be normalized through ``empty_bell()`` exactly as
    ``_build_session_items`` does.  The body renders a missing bell entry as
    ``empty_bell()`` while a raw ``.get("bell")`` would yield ``None``; keeping
    the two representations in step by coincidence is how a future refactor of
    one side silently desynchronizes the key from the body it claims to
    describe.
    """
    sessions_state = state.get("sessions") or {}
    return (
        _poll_generation,
        device_id,
        tuple(names),
        tuple(snapshots.get(n, "") for n in names),
        tuple(paths.get(n) for n in names),
        tuple(
            (sessions_state.get(n) or {}).get("bell") or empty_bell() for n in names
        ),
        tuple(
            tuple(_session_time_fields(n, times or {}).values()) for n in names
        ),
    )


def _json_body(payload) -> bytes:
    """Serialize *payload* exactly as FastAPI's default JSONResponse would."""
    return json.dumps(
        payload,
        ensure_ascii=False,
        allow_nan=False,
        indent=None,
        separators=(",", ":"),
    ).encode("utf-8")


def _viewing_headers(state: dict) -> dict[str, str]:
    """Headers carrying the shared active session (see app.js reconcile).

    Folded onto the poll response so a fullscreen client no longer needs a
    SECOND request (GET /api/state) every 2 s just to read these two fields.
    Carried as headers rather than body fields because /api/federation/sessions
    merges REMOTE session bodies verbatim — a body field would be overwritten
    with the remote's notion of "active" and the client would follow the wrong
    machine.  Values are percent-encoded (session names may be non-ASCII;
    HTTP header values are latin-1).  These are recomputed on EVERY request
    from freshly-read state and are intentionally NOT part of the body cache
    key, so a session switch is reflected immediately.
    """
    name = state.get("active_session") or ""
    remote_id = _active_remote_id(state)
    return {
        "X-Muxplex-Active-Session": urllib.parse.quote(str(name), safe=""),
        "X-Muxplex-Active-Remote-Id": urllib.parse.quote(remote_id, safe=""),
        "X-Muxplex-Active-Connection-Id": urllib.parse.quote(
            _active_connection_id(state), safe=""
        ),
    }


@app.get("/api/sessions")
async def get_sessions() -> Response:
    """Return list of sessions with name, sessionKey, snapshot, and bell data.

    sessionKey is the canonical ``device_id:name`` form — the SAME form the
    background normalize cycle (13b) rewrites stored view/hidden entries into,
    and the same form /api/federation/sessions tags local sessions with.
    Without it, single-device clients stored bare names in view.sessions,
    normalization upgraded them to canonical form server-side, and after a
    page reload the frontend could no longer match members against live
    sessions — views appeared empty after a hard refresh.

    The body is built and serialized at most ONCE per distinct input state and
    replayed to every other client polling within the same poll cycle.
    """
    global _sessions_payload_cache
    names = get_session_list()
    snapshots = get_snapshots()
    state = await read_state()
    device_id = load_device_id()
    paths = get_session_paths()
    times = get_session_times()

    key = _sessions_payload_key(names, snapshots, paths, device_id, state, times)
    cached = _sessions_payload_cache
    if cached is not None and cached[0] == key:
        body = cached[1]
    else:
        body = _json_body(
            _build_session_items(names, snapshots, paths, device_id, state, times)
        )
        # Single atomic rebind of a fully-built tuple — a concurrent request
        # either sees the old complete entry or the new one, never a partial.
        _sessions_payload_cache = (key, body)

    return Response(
        content=body,
        media_type="application/json",
        headers=_viewing_headers(state),
    )


@app.post("/api/sessions")
async def create_session(payload: CreateSessionPayload) -> dict:
    """Create a new session using the new_session_template from settings.

    Substitutes ``{name}`` in the template with the validated payload name,
    runs the command as an async subprocess, and waits up to 30 seconds for
    it to finish.  Returns ``{name, ok: True}`` on success or
    ``{name, ok: False, error: ...}`` with HTTP 500 on failure so that the
    frontend can surface actionable errors instead of silently timing out.

    Some session commands (e.g. ``amplifier-workspace``) create the tmux
    session and then attempt to *attach* to it, which requires a TTY.  When
    launched from muxplex (no TTY available) the attach step fails with a
    non-zero exit code even though the session was successfully created.  To
    handle this, when the command exits non-zero we check whether a tmux
    session with the requested name now exists -- if it does, we treat it as
    a success.
    """
    name = payload.name
    settings = load_settings()
    template = settings["new_session_template"]

    # Pre-flight: check that the base command is on PATH.
    base_cmd = template.split()[0] if template.strip() else ""
    if base_cmd and not shutil.which(base_cmd):
        _log.error(
            "Session command binary not found on PATH: %r (PATH=%s)",
            base_cmd,
            os.environ.get("PATH", ""),
        )
        raise HTTPException(
            status_code=500,
            detail=f"Command not found: {base_cmd}. "
            "Ensure it is installed and in the server's PATH.",
        )

    command = template.replace("{name}", name)
    _log.info("Creating session '%s' with command: %s", name, command)
    try:
        proc = await asyncio.create_subprocess_shell(
            command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout_bytes, stderr_bytes = await asyncio.wait_for(
            proc.communicate(), timeout=30
        )
        if proc.returncode != 0:
            stderr_text = stderr_bytes.decode("utf-8", errors="replace").strip()
            # Some commands (amplifier-workspace) create the session then
            # try to attach (which fails without a TTY).  If the session
            # exists despite the non-zero exit, treat it as success.
            sessions = await enumerate_sessions()
            if name in sessions:
                _log.info(
                    "Session command exited %d but session '%s' exists -- "
                    "treating as success (likely a TTY-attach failure)",
                    proc.returncode,
                    name,
                )
            else:
                _log.warning(
                    "Session command exited %d: %s (stderr: %s)",
                    proc.returncode,
                    command,
                    stderr_text,
                )
                raise HTTPException(
                    status_code=500,
                    detail=(
                        f"Session command failed (exit {proc.returncode}): "
                        f"{stderr_text}"
                    )
                    if stderr_text
                    else f"Session command failed with exit code {proc.returncode}",
                )
    except asyncio.TimeoutError:
        _log.info(
            "Session command still running after 30s (may be long-lived): %s",
            command,
        )
        # Long-running session commands (e.g. amplifier-workspace that
        # spawns background processes) may outlive the 30s window.  This is
        # not necessarily an error -- return success and let the frontend
        # poll for the session to appear.
    except HTTPException:
        raise
    except Exception as exc:
        _log.warning("Failed to launch session command %r: %s", command, exc)
        raise HTTPException(
            status_code=500,
            detail=f"Failed to launch command: {exc}",
        )
    return {"name": name, "ok": True}


@app.post("/api/sessions/{name}/connect")
async def connect_session(
    name: str, reconnect: bool = False, connection_id: str | None = None
) -> dict:
    """Attach the shared local ttyd and atomically publish its local identity.

    All connect/disconnect/WS respawns use _ttyd_transition_lock so two
    overlapping requests cannot interleave kill/spawn/state writes. The
    coordinator's active_remote_id is explicitly cleared for local sessions.
    """
    async with _ttyd_transition_lock:
        # The tmux session may have exited while the browser was recovering.
        # Check existence *before* the connection CAS so a dead session is 404,
        # not a misleading "another tab switched" 409.
        known = get_session_list()
        if reconnect:
            if not await _session_exists_for_attach(name):
                raise HTTPException(status_code=404, detail=f"Session '{name}' not found")
        elif known and name not in known:
            raise HTTPException(status_code=404, detail=f"Session '{name}' not found")
        if reconnect:
            # A previously scheduled WebSocket recovery must never hijack ttyd
            # after a different browser selects another active session.
            async with state_lock:
                latest = load_state()
            # A -> B -> A returns to the same name but has a different ttyd
            # generation. Only the browser holding the *current* lease may
            # restart ttyd. A missing lease also fails closed.
            if (
                latest.get("active_session") != name
                or _active_remote_id(latest)
                or not connection_id
                or _active_connection_id(latest) != connection_id
            ):
                raise HTTPException(status_code=409, detail="Active session changed")

        # Reconnecting the *same* ttyd session keeps its lease so an existing
        # browser can safely reattach. A user navigation always gets a new
        # lease, even for an A -> B -> A sequence.
        lease = connection_id if reconnect else secrets.token_urlsafe(24)
        _log.info("Connecting to session '%s'", name)
        await kill_ttyd()
        await spawn_ttyd(name)

        async with state_lock:
            state = load_state()
            state["active_session"] = name
            state["active_remote_id"] = None
            state["active_connection_id"] = lease
            save_state(state)

    return {
        "active_session": name,
        "active_remote_id": None,
        "connection_id": lease,
        "ttyd_port": TTYD_PORT,
    }


@app.delete("/api/sessions/current")
async def delete_current_session(
    expected_session: str | None = None,
    expected_remote_id: str | None = None,
    expected_connection_id: str | None = None,
) -> dict:
    """Disconnect only the session this browser actually intended to close.

    The optional expected pair protects against a stale tab's Back button
    killing another tab's newly selected session. Existing unguarded callers
    remain supported. Remote active sessions only clear coordinator state;
    their remote ttyd must not be killed through this local endpoint.
    """
    async with _ttyd_transition_lock:
        async with state_lock:
            state = load_state()
            current_name = state.get("active_session")
            current_rid = _active_remote_id(state)
            if expected_session is not None and (
                current_name != expected_session
                or current_rid != (expected_remote_id or "")
                or (expected_connection_id is not None
                    and _active_connection_id(state) != expected_connection_id)
            ):
                return {
                    "active_session": current_name,
                    "active_remote_id": current_rid or None,
                    "skipped": True,
                }

        if not current_rid:
            await kill_ttyd()

        async with state_lock:
            state = load_state()
            state["active_session"] = None
            state["active_remote_id"] = None
            state["active_connection_id"] = None
            save_state(state)

    return {"active_session": None, "active_remote_id": None}


@app.delete("/api/sessions/{name}")
async def delete_session(name: str) -> dict:
    """Kill/destroy a tmux session using the delete_session_template from settings.

    Reads delete_session_template, substitutes {name}, and runs it synchronously
    (30s timeout) so the caller can rely on the session being gone on return.

    Returns {ok: True, name: name}. Errors are logged as warnings — the endpoint
    always returns 200 so the UI can refresh and reflect the gone session.
    404 if session is not in the known session list (when non-empty).
    Must be declared after DELETE /api/sessions/current so "current" routes correctly.
    """
    known = get_session_list()
    if known and name not in known:
        raise HTTPException(status_code=404, detail=f"Session '{name}' not found")

    settings = load_settings()
    command = settings.get(
        "delete_session_template", "tmux kill-session -t {name}"
    ).replace("{name}", name)

    _log.info("Deleting session '%s' with command: %s", name, command)
    try:
        result = subprocess.run(
            command,
            shell=True,
            input="y\n",  # auto-confirm interactive prompts (e.g. amplifier-dev --destroy)
            capture_output=True,
            text=True,
            timeout=30,
        )
        if result.returncode == 0:
            _log.info("Session '%s' deleted successfully", name)
        else:
            _log.warning(
                "Delete command failed (rc=%d): %s",
                result.returncode,
                result.stderr.strip(),
            )
    except subprocess.TimeoutExpired:
        _log.warning("Delete command timed out after 30s: %r", command)
    except Exception:
        _log.warning("Delete command failed: %r", command)

    return {"ok": True, "name": name}


@app.post("/api/sessions/{name}/rename")
async def rename_session(name: str, payload: RenameSessionPayload) -> dict:
    """Rename a local tmux session and cascade the new name everywhere it's stored.

    Local-only in v0.9: renaming is offered only for sessions on this device.
    A federated rename would leave peers' view-membership keys (device_id:name)
    stale until the 24h stale-key prune, so it is intentionally out of scope —
    the frontend hides Rename for remote sessions.

    Steps:
      1. Validate the new name (tmux-illegal chars, reserved 'dir:' prefix,
         duplicate of an existing session).
      2. ``tmux rename-session`` — an existing ttyd attach survives the rename
         (same tmux session id), so no ttyd respawn is needed.
      3. Cascade the canonical key (device_id:name) and bare name through
         view.sessions + hidden_sessions (persisted via patch_settings so it
         syncs), and through persistent state (active_session, session_order,
         per-session bell, this device's viewing_session).

    Returns {ok: True, name: new_name, old_name: old_name}.
    404 if the session is unknown; 400 if the new name is invalid.
    """
    old_name = name
    new_name = payload.new_name  # already trimmed by the validator

    known = get_session_list()
    if known and old_name not in known:
        raise HTTPException(status_code=404, detail=f"Session '{old_name}' not found")

    if new_name == old_name:
        return {"ok": True, "name": new_name, "old_name": old_name}

    err = validate_session_name(new_name, existing=known)
    if err:
        raise HTTPException(status_code=400, detail=err)

    _log.info("Renaming session '%s' -> '%s'", old_name, new_name)
    # The tmux rename and the state cascade share ONE state_lock hold.  The poll
    # cycle runs entirely under that lock: if it could enumerate tmux between the
    # two, it would see active_session naming a session that no longer exists,
    # clear it, and reap the ttyd attached to the session being renamed.
    # _ttyd_transition_lock (always taken first, as everywhere else) makes a
    # /connect to the old name finish before the rename, instead of recording the
    # old name as active after it.
    async with _ttyd_transition_lock, state_lock:
        try:
            await run_tmux("rename-session", "-t", old_name, new_name)
        except (RuntimeError, FileNotFoundError) as exc:
            raise HTTPException(status_code=500, detail=f"tmux rename failed: {exc}")

        device_id = load_device_id()
        old_key = f"{device_id}:{old_name}"
        new_key = f"{device_id}:{new_name}"

        # Cascade 1: view membership + hidden state (syncable -> propagates to peers).
        settings = load_settings()
        rename_session_key(settings, old_key, new_key, old_name)
        patch_settings(
            {
                "views": settings.get("views", []),
                "hidden_sessions": settings.get("hidden_sessions", []),
            }
        )

        # Cascade 2: persistent state.
        state = load_state()
        if state.get("active_session") == old_name and not state.get(
            "active_remote_id"
        ):
            state["active_session"] = new_name
        order = state.get("session_order")
        if isinstance(order, list):
            state["session_order"] = [new_name if n == old_name else n for n in order]
        sessions_state = state.get("sessions")
        if isinstance(sessions_state, dict) and old_name in sessions_state:
            sessions_state[new_name] = sessions_state.pop(old_name)
        dev = (state.get("devices") or {}).get(device_id)
        if isinstance(dev, dict) and dev.get("viewing_session") == old_name:
            dev["viewing_session"] = new_name
        save_state(state)

        # Cascade 3: in-memory caches, so the next /api/sessions (the browser
        # polls straight after a rename) still has the session's thumbnail and
        # folder, and an immediate re-connect to the new name doesn't 404.
        rename_session_cache(old_name, new_name)
        try:
            names = await enumerate_sessions()
            update_session_cache(names, get_snapshots())
        except Exception:  # noqa: BLE001 — cache refresh is best-effort
            pass

    return {"ok": True, "name": new_name, "old_name": old_name}


@app.post("/api/heartbeat")
async def heartbeat(payload: HeartbeatPayload) -> dict:
    """Register or update a device heartbeat.

    Acquires state_lock, loads state, calls register_device() with payload
    fields, saves state.

    Returns {device_id: str, status: 'ok'}.
    Missing device_id or invalid view_mode returns 422 (handled by Pydantic).
    """
    async with state_lock:
        state = load_state()
        register_device(
            state,
            device_id=payload.device_id,
            label=payload.label,
            viewing_session=payload.viewing_session,
            view_mode=payload.view_mode,
            last_interaction_at=payload.last_interaction_at,
        )
        save_state(state)

    return {"device_id": payload.device_id, "status": "ok"}


@app.post("/api/sessions/{name}/bell")
async def receive_bell(name: str) -> dict:
    """Called by tmux alert-bell hook when a bell fires in session *name*.

    This is more reliable than polling window_bell_flag because tmux only
    sets that flag when no client is attached -- with an SSH/WezTerm session
    attached, the flag never gets set even though the bell fires.
    """
    async with state_lock:
        state = load_state()
        if name not in state["sessions"]:
            state["sessions"][name] = {}
        if "bell" not in state["sessions"][name]:
            state["sessions"][name]["bell"] = empty_bell()
        bell = state["sessions"][name]["bell"]
        bell["unseen_count"] = bell.get("unseen_count", 0) + 1
        bell["last_fired_at"] = time.time()
        save_state(state)
    return {"ok": True, "session": name}


@app.post("/api/sessions/{name}/bell/clear")
async def clear_bell(name: str) -> dict:
    """Clear unseen bell count for session *name*.

    Resets unseen_count to 0 and sets seen_at to now.
    Called by the frontend when a user opens a session to acknowledge bells.
    No-op if the session or bell sub-dict does not exist.
    """
    async with state_lock:
        state = load_state()
        session = state.get("sessions", {}).get(name)
        if session and "bell" in session:
            session["bell"]["unseen_count"] = 0
            session["bell"]["seen_at"] = time.time()
            save_state(state)
    return {"ok": True, "session": name}


@app.post("/api/internal/setup-hooks")
async def setup_hooks() -> dict:
    """Re-register tmux hooks. Call after tmux server restarts."""
    try:
        await run_tmux(
            "set-hook",
            "-g",
            "alert-bell",
            f"run-shell 'curl -sfo /dev/null -X POST http://localhost:{SERVER_PORT}/api/sessions/#{{session_name}}/bell || true'",
        )
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/api/settings")
async def get_settings() -> dict:
    """Return the current settings with sensitive keys redacted."""
    settings = load_settings()
    result = copy.deepcopy(settings)
    result["federation_key"] = ""
    for inst in result.get("remote_instances", []):
        if "key" in inst:
            inst["key"] = ""
    return result


@app.patch("/api/settings")
async def update_settings(request: Request) -> dict:
    """Merge known keys from the request body into settings and return updated settings.

    The response is redacted in the same way as ``GET /api/settings`` so that
    sensitive keys are never leaked to the browser.
    """
    body = await request.json()
    updated = patch_settings(body)
    result = copy.deepcopy(updated)
    result["federation_key"] = ""
    for inst in result.get("remote_instances", []):
        if "key" in inst:
            inst["key"] = ""
    return result


@app.get("/api/settings/sync")
async def get_settings_sync() -> dict:
    """Return syncable settings + timestamp for federation sync.

    Authenticated via federation Bearer token (same auth middleware as all other
    non-exempt endpoints). Returns only the keys in SYNCABLE_KEYS plus the
    settings_updated_at timestamp; infrastructure keys (host, port, federation_key,
    etc.) are never included.
    """
    syncable = get_syncable_settings()
    ts = syncable.get("settings_updated_at", 0.0)
    settings = {k: v for k, v in syncable.items() if k != "settings_updated_at"}
    return {"settings": settings, "settings_updated_at": ts}


@app.put("/api/settings/sync")
async def put_settings_sync(payload: SettingsSyncPayload):
    """Accept synced settings from a remote server (newer-wins).

    Compares the incoming timestamp against the local settings_updated_at.
    If the incoming timestamp is strictly newer, applies only the syncable
    keys via apply_synced_settings() and returns 200 with the final state.
    If the incoming timestamp is equal to or older than the local one, returns
    409 (Conflict) with the current local state so the caller can see what
    this instance has.
    """
    current = load_settings()
    local_ts: float = current.get("settings_updated_at", 0.0)

    if payload.settings_updated_at > local_ts:
        apply_synced_settings(payload.settings, payload.settings_updated_at)
        syncable = get_syncable_settings()
        ts = syncable.get("settings_updated_at", 0.0)
        settings_out = {k: v for k, v in syncable.items() if k != "settings_updated_at"}
        return {"settings": settings_out, "settings_updated_at": ts}
    else:
        syncable = get_syncable_settings()
        ts = syncable.get("settings_updated_at", 0.0)
        settings_out = {k: v for k, v in syncable.items() if k != "settings_updated_at"}
        return JSONResponse(
            status_code=409,
            content={"settings": settings_out, "settings_updated_at": ts},
        )


@app.get("/api/instance-info")
async def instance_info() -> dict:
    """Return this instance's display name, device identity, and version.

    Public endpoint (no auth required) — used by remote instances to
    discover peer names, device identity, and verify reachability.
    """
    settings = load_settings()
    # Read fresh so the UI reflects key-file changes without requiring a restart.
    fed_key = load_federation_key()
    return {
        "name": settings["device_name"],
        "device_id": load_device_id(),
        "version": app.version,
        "federation_enabled": bool(fed_key),
    }


# ---------------------------------------------------------------------------
# WebSocket proxy — bridges browser to ttyd (eliminates Caddy dependency)
# ---------------------------------------------------------------------------


def _ttyd_is_listening() -> bool:
    """Return True if something is accepting TCP connections on TTYD_PORT.

    Uses a raw socket connect (no WebSocket handshake, no PTY spawned).
    Takes < 1 ms on localhost when ttyd is running; fails immediately with
    ConnectionRefusedError when it's not.  OSError/TimeoutError are also
    caught so the caller always gets a bool.
    """
    try:
        with socket.create_connection(("127.0.0.1", TTYD_PORT), timeout=0.5):
            return True
    except (ConnectionRefusedError, OSError, TimeoutError):
        return False


async def _relay_until_either_ends(*coros) -> None:
    """Run the two relay directions and return as soon as EITHER one finishes.

    ``asyncio.gather`` waits for BOTH, but the client→upstream direction blocks
    in ``await websocket.receive()`` until the browser sends a frame or
    disconnects.  If the upstream (ttyd / remote peer) dies while an idle tab is
    open, gather would keep the handler task, both coroutines, the accepted
    browser WebSocket and the upstream connection resident indefinitely — one
    stranded connection per idle tab per ttyd restart.

    So: wait for FIRST_COMPLETED, then cancel the survivor and await it, so no
    pending task is left behind (which would trade one leak for another).
    Cancellation raises CancelledError *inside* the relay coroutine; that is a
    BaseException, so the relays' ``except Exception`` handlers do not catch it
    and no spurious "relay closed" log is emitted.  ``gather(...,
    return_exceptions=True)`` absorbs it here, so this helper never raises and
    the caller's ``finally:`` close logic always runs.
    """
    tasks = [asyncio.create_task(c) for c in coros]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def _ws_auth_check(websocket: WebSocket) -> bool:
    """Return True if the WebSocket caller is authorized.

    Closes the WebSocket with code 4001 and returns False if the caller
    is not authorized.  Localhost connections (127.0.0.1 / ::1) are
    unconditionally trusted.  Remote callers must present a valid
    ``muxplex_session`` cookie OR a Bearer token matching ``_federation_key``.
    """
    host = websocket.client.host if websocket.client else ""
    if host in ("127.0.0.1", "::1"):
        return True
    session_cookie = websocket.cookies.get("muxplex_session")
    cookie_ok = session_cookie and verify_session_cookie(
        _auth_secret, session_cookie, _auth_ttl
    )
    bearer_ok = False
    if _federation_key:
        auth_header = websocket.headers.get("authorization", "")
        if auth_header.lower().startswith("bearer "):
            bearer_ok = hmac.compare_digest(auth_header[7:], _federation_key)
    if not cookie_ok and not bearer_ok:
        await websocket.close(code=4001)
        return False
    return True


async def _reject_stale_terminal_ws(websocket: WebSocket) -> None:
    """Return an explicit app close code, never attach an incorrect ttyd."""
    await websocket.accept(subprotocol="tty")
    await websocket.close(code=4409, reason="Active terminal session changed")


async def _reject_ended_terminal_ws(websocket: WebSocket) -> None:
    """4404 means the named tmux session ended; it is not a tab switch."""
    await websocket.accept(subprotocol="tty")
    await websocket.close(code=4404, reason="Terminal session ended")


def _ws_expected_connection(websocket: WebSocket) -> tuple[str, str]:
    """Require a session label AND opaque server-issued ttyd connection lease."""
    return (
        websocket.query_params.get("expected_session", ""),
        websocket.query_params.get("connection_id", ""),
    )


@app.websocket("/terminal/ws")
async def terminal_ws_proxy(websocket: WebSocket) -> None:
    """Attach only to the ttyd proven to match the browser's expected session.

    The shared ttyd is replaced by /connect. Keep its transition lock from
    checking the session/lease until the *upstream ttyd websocket is attached*,
    not merely until a TCP liveness probe succeeds. A newer /connect can then
    close the old socket, but can never redirect a labeled session to a new one.
    """
    if not await _ws_auth_check(websocket):
        return

    expected, lease = _ws_expected_connection(websocket)
    ttyd_url = f"ws://localhost:{TTYD_PORT}/ws"
    try:
        async with contextlib.AsyncExitStack() as stack:
            async with _ttyd_transition_lock:
                # A completed tmux session can disappear before the poll clears
                # its stored connection lease. Always check the live-session
                # cache first, even if ttyd is still listening and even if the
                # state already dropped the lease. A missing session is 4404,
                # whereas a different active lease is 4409.
                if expected and not await _session_exists_for_attach(expected):
                    _log.info("WS proxy: refusing vanished session '%s'", expected)
                    await _reject_ended_terminal_ws(websocket)
                    return
                async with state_lock:
                    state = load_state()
                if (not expected or not lease
                        or state.get("active_session") != expected
                        or _active_remote_id(state)
                        or not hmac.compare_digest(_active_connection_id(state), lease)):
                    await _reject_stale_terminal_ws(websocket)
                    return

                # Only the validated, still-live session can have ttyd
                # respawned. A dead session must never restart the loop.
                # A listening ttyd is still the wrong one if the session was
                # renamed since it was spawned: it would attach by the old name.
                if not _ttyd_is_listening() or ttyd_targets_other_session(expected):
                    _log.info("WS proxy: re-spawning ttyd for '%s'", expected)
                    await kill_ttyd()
                    await spawn_ttyd(expected)
                    await asyncio.sleep(0.8)

                # IMPORTANT: websocket.connect and accept are inside the
                # transition lock; relay happens outside it. AsyncExitStack
                # keeps the established upstream socket open during the relay.
                ttyd_ws = await stack.enter_async_context(
                    websockets.connect(ttyd_url, subprotocols=[Subprotocol("tty")])
                )
                await websocket.accept(subprotocol="tty")

            async def client_to_ttyd() -> None:
                try:
                    while True:
                        msg = await websocket.receive()
                        if msg.get("bytes"):
                            await ttyd_ws.send(msg["bytes"])
                        elif msg.get("text"):
                            await ttyd_ws.send(msg["text"])
                except Exception as exc:
                    _log.debug("ws relay closed (client_to_ttyd): %s", exc)

            async def ttyd_to_client() -> None:
                try:
                    async for message in ttyd_ws:
                        if isinstance(message, bytes):
                            await websocket.send_bytes(message)
                        else:
                            await websocket.send_text(message)
                except Exception as exc:
                    _log.debug("ws relay closed (ttyd_to_client): %s", exc)

            await _relay_until_either_ends(client_to_ttyd(), ttyd_to_client())
    except Exception as exc:
        _log.debug("ws proxy closed: %s", exc)
    finally:
        try:
            await websocket.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Federation helper utilities
# ---------------------------------------------------------------------------


def _lookup_remote_by_device_id(device_id: str) -> dict | None:
    """Return the first remote instance whose ``device_id`` matches *device_id*.

    Primary lookup: iterate ``remote_instances`` and return the first entry
    where ``remote.get('device_id') == device_id``.

    Fallback (transition compatibility): if *device_id* looks like an integer
    (i.e. ``int(device_id)`` succeeds) treat it as a 0-based index into the
    ``remote_instances`` list and return the remote at that position, provided
    the index is in range.

    Returns ``None`` if no match is found.
    """
    settings = load_settings()
    remotes: list[dict] = settings.get("remote_instances", [])

    # Primary: match by device_id field
    for remote in remotes:
        if remote.get("device_id") == device_id:
            return remote

    # Fallback: index-based lookup for transition compatibility
    try:
        idx = int(device_id)
        if 0 <= idx < len(remotes):
            return remotes[idx]
    except (ValueError, TypeError):
        pass

    return None


# ---------------------------------------------------------------------------
# Federation WebSocket proxy — bridges browser to a remote instance's ttyd
# ---------------------------------------------------------------------------


@app.websocket("/federation/{device_id}/terminal/ws")
async def federation_terminal_ws_proxy(websocket: WebSocket, device_id: str) -> None:
    """Bind both coordinator and remote ttyd to the expected session/lease.

    The remote /terminal/ws enforces its own lease under its ttyd transition
    lock. A coordinator switch cannot silently redirect an existing tab's
    federated terminal to another remote or another remote session.
    """
    if not await _ws_auth_check(websocket):
        return

    expected, lease = _ws_expected_connection(websocket)
    remote = _lookup_remote_by_device_id(device_id)
    if remote is None:
        await websocket.close(code=4004)
        return

    remote_url: str = remote.get("url", "").rstrip("/")
    remote_key: str = remote.get("key", "")
    if remote_url.startswith("https://"):
        ws_url = "wss://" + remote_url[8:] + "/terminal/ws"
    elif remote_url.startswith("http://"):
        ws_url = "ws://" + remote_url[7:] + "/terminal/ws"
    else:
        ws_url = remote_url + "/terminal/ws"

    # Remote validates the same opaque lease from its own /connect response;
    # the coordinator alone cannot know if another browser switched the remote.
    ws_url += "?" + urllib.parse.urlencode(
        {"expected_session": expected, "connection_id": lease}
    )
    ssl_context: ssl.SSLContext | None = None
    if ws_url.startswith("wss://"):
        ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ssl_context.check_hostname = False
        ssl_context.verify_mode = ssl.CERT_NONE

    auth_headers = {"Authorization": f"Bearer {remote_key}"} if remote_key else {}
    try:
        async with contextlib.AsyncExitStack() as stack:
            async with _ttyd_transition_lock:
                async with state_lock:
                    state = load_state()
                if (not expected or not lease
                        or state.get("active_session") != expected
                        or _active_remote_id(state) != device_id
                        or not hmac.compare_digest(_active_connection_id(state), lease)):
                    await _reject_stale_terminal_ws(websocket)
                    return

                remote_ws = await stack.enter_async_context(
                    websockets.connect(
                        ws_url,
                        subprotocols=[Subprotocol("tty")],
                        additional_headers=auth_headers,
                        ssl=ssl_context,
                        open_timeout=3,
                    )
                )
                await websocket.accept(subprotocol="tty")

            async def client_to_remote() -> None:
                try:
                    while True:
                        msg = await websocket.receive()
                        if msg.get("bytes"):
                            await remote_ws.send(msg["bytes"])
                        elif msg.get("text"):
                            await remote_ws.send(msg["text"])
                except Exception as exc:
                    _log.debug("federation ws relay closed (client_to_remote): %s", exc)

            async def remote_to_client() -> None:
                try:
                    async for message in remote_ws:
                        if isinstance(message, bytes):
                            await websocket.send_bytes(message)
                        else:
                            await websocket.send_text(message)
                except websockets.exceptions.ConnectionClosed as exc:
                    # A remote instance can switch after coordinator validation.
                    # Forward its explicit mismatch close, not an ordinary 1000
                    # that would cause an endless retry loop in the browser.
                    remote_code = exc.rcvd.code if exc.rcvd else None
                    if remote_code == 4409:
                        await websocket.close(code=4409, reason="Active remote session changed")
                    elif remote_code == 4404:
                        await websocket.close(code=4404, reason="Remote terminal session ended")
                    else:
                        _log.debug("federation ws remote closed: %s", exc)
                except Exception as exc:
                    _log.debug("federation ws relay closed (remote_to_client): %s", exc)

            await _relay_until_either_ends(client_to_remote(), remote_to_client())
    except Exception as exc:
        _log.debug("federation ws proxy closed: %s", exc)
    finally:
        try:
            await websocket.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Auth routes
# ---------------------------------------------------------------------------


@app.get("/", response_class=HTMLResponse)
@app.get("/index.html", response_class=HTMLResponse)
async def index_page():
    """Serve index.html with hostname injected into the page title.

    Also appends ``?v=<version>`` to every static-asset URL (script src, link
    href) so browsers immediately pick up new code on each release rather than
    serving stale JS/CSS from the HTTP cache.  API URLs (/api/...) are
    excluded — they are not HTTP-cached by browsers.
    """
    html = (_FRONTEND_DIR / "index.html").read_text()
    html = html.replace(
        "<title>muxplex</title>",
        f"<title>{_HOSTNAME} \u2014 muxplex</title>",
    )
    html = _ASSET_URL_RE.sub(
        lambda m: f"{m.group(1)}{m.group(2)}?v={_UI_VERSION}",
        html,
    )
    # The ?v= scheme above is load-bearing ONLY if this document is never
    # stale: the version lives in the asset URLs, which live in this HTML.
    # Served with no Cache-Control and no validator, this response is
    # heuristically cacheable (RFC 9111 §4.2.2) and WebKit caches it eagerly —
    # so a browser could keep replaying an old index.html, keep requesting the
    # OLD ?v= URLs (a different cache key, still fresh), and never see a new
    # release at all.  no-cache still allows storage but forces revalidation.
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


@app.get("/login", response_class=HTMLResponse)
async def login_page():
    """Serve branded login.html with injected window.MUXPLEX_AUTH containing auth mode and username."""
    html = (_FRONTEND_DIR / "login.html").read_text()
    username = pwd.getpwuid(os.getuid()).pw_name if _auth_mode == "pam" else ""
    mode_data = json.dumps({"mode": _auth_mode, "user": username})
    html = html.replace(
        "</head>", f"<script>window.MUXPLEX_AUTH = {mode_data};</script></head>"
    )
    html = html.replace(
        "<title>Sign in \u2014 muxplex</title>",
        f"<title>Sign in \u2014 {_HOSTNAME} \u2014 muxplex</title>",
    )
    return HTMLResponse(html)


@app.post("/login")
async def post_login(
    request: Request,
    username: str = Form(default=""),
    password: str = Form(default=""),
) -> RedirectResponse:
    """Validate credentials and issue a session cookie on success.

    In PAM mode, delegates to authenticate_pam(username, password).
    In password mode, compares the submitted password to _auth_password.

    On success: redirect to / with a signed muxplex_session cookie.
    On failure: redirect to /login?error=1.
    """
    # Validate credentials
    if _auth_mode == "pam":
        valid = authenticate_pam(username, password)
    else:
        valid = password == _auth_password

    if not valid:
        return RedirectResponse("/login?error=1", status_code=303)

    # Issue session cookie
    cookie_value = create_session_cookie(_auth_secret, _auth_ttl)
    response = RedirectResponse("/", status_code=303)
    response.set_cookie(
        "muxplex_session",
        cookie_value,
        httponly=True,
        samesite="strict",
        max_age=_auth_ttl if _auth_ttl > 0 else None,
    )
    return response


@app.get("/auth/logout")
async def logout() -> RedirectResponse:
    """Clear the muxplex_session cookie and redirect to /login."""
    response = RedirectResponse("/login", status_code=303)
    response.delete_cookie("muxplex_session")
    return response


@app.get("/auth/mode")
async def auth_mode_endpoint():
    """Return the current auth mode and running username."""
    username = ""
    if _auth_mode == "pam":
        username = pwd.getpwuid(os.getuid()).pw_name
    return {"mode": _auth_mode, "user": username}


# Module-level cache: remote_device_id → {"sessions": [...], "fail_count": int}
# Populated by fetch_remote() on every successful poll; returned on transient failures
# so a single slow/dropped request doesn't immediately evict a device from the UI.
_federation_cache: dict[str, dict] = {}
_FEDERATION_GRACE_FAILURES = 3  # consecutive failures before marking unreachable


@app.get("/api/federation/sessions")
async def federation_sessions(request: Request) -> Response:
    """Fetch sessions from all instances (local + remotes) and merge.

    Local sessions are tagged with deviceName (from settings) and remoteId=None.
    Remote sessions are fetched concurrently via asyncio.gather with Bearer auth
    headers. Failed remotes produce a status entry with status='unreachable' or
    status='auth_failed'.

    Carries the same X-Muxplex-Active-* headers as /api/sessions so a
    multi-device client gets the shared active session from its poll response
    too (this is the endpoint it polls when multi_device_enabled).  The body is
    NOT cached here: it is a merge of live per-peer HTTP results with their own
    grace/failure bookkeeping, so a shared body would need a key covering every
    remote's payload — materially riskier for a smaller win.  See the report.
    """
    settings = load_settings()
    local_device_name: str = settings.get("device_name", "")
    local_device_id: str = load_device_id()
    remote_instances: list[dict] = settings.get("remote_instances", [])

    # Build local sessions with deviceId/deviceName/remoteId/sessionKey tags
    names = get_session_list()
    snapshots = get_snapshots()
    state = await read_state()
    local_paths = get_session_paths()
    local_times = get_session_times()
    local_sessions: list[dict] = []
    for name in names:
        session_state = state.get("sessions", {}).get(name, {})
        bell = session_state.get("bell", empty_bell())
        local_item = {
            "name": name,
            "snapshot": snapshots.get(name, ""),
            "bell": bell,
            "deviceId": local_device_id,
            "deviceName": local_device_name,
            "remoteId": None,
            "sessionKey": f"{local_device_id}:{name}",
        }
        local_item.update(_session_path_fields(name, local_paths))
        local_item.update(_session_time_fields(name, local_times))
        local_sessions.append(local_item)

    if not remote_instances:
        return Response(
            content=_json_body(local_sessions),
            media_type="application/json",
            headers=_viewing_headers(state),
        )

    # Fetch remote sessions concurrently
    http_client: httpx.AsyncClient = request.app.state.federation_client

    async def fetch_remote(i: int, remote: dict) -> list[dict]:
        """Fetch /api/sessions from a remote instance, returning session dicts or a status entry.

        On success: cache the result and return tagged sessions (or {status: 'empty'} if none).
        On transient failure: return cached sessions for up to _FEDERATION_GRACE_FAILURES
        consecutive failures before promoting to {status: 'unreachable'}.
        """
        url: str = remote.get("url", "")
        key: str = remote.get("key", "")
        remote_name: str = remote.get("name", url)
        remote_device_id: str = remote.get("device_id", str(i))
        try:
            resp = await http_client.get(
                f"{url.rstrip('/')}/api/sessions",
                headers={"Authorization": f"Bearer {key}"} if key else {},
            )
            if resp.status_code in (401, 403):
                # Auth failure — clear cache so stale data is not served
                _federation_cache.pop(remote_device_id, None)
                return [
                    {
                        "status": "auth_failed",
                        "deviceId": remote_device_id,
                        "remoteId": remote_device_id,
                        "deviceName": remote_name,
                    }
                ]
            resp.raise_for_status()
            sessions = resp.json()
            # Tag each session with deviceId, deviceName, remoteId, and unique sessionKey
            tagged = [
                {
                    **s,
                    "deviceId": remote_device_id,
                    "deviceName": remote_name,
                    "remoteId": remote_device_id,
                    "sessionKey": f"{remote_device_id}:{s.get('name', '')}",
                }
                for s in sessions
            ]
            # Update cache on every successful poll (even empty)
            _federation_cache[remote_device_id] = {"sessions": tagged, "fail_count": 0}
            if not tagged:
                # Device is online but has zero tmux sessions — show a status tile
                # rather than making the device completely invisible.
                return [
                    {
                        "status": "empty",
                        "deviceId": remote_device_id,
                        "remoteId": remote_device_id,
                        "deviceName": remote_name,
                    }
                ]
            return tagged
        except httpx.HTTPStatusError:
            cached = _federation_cache.get(remote_device_id)
            if cached and cached["fail_count"] < _FEDERATION_GRACE_FAILURES:
                cached["fail_count"] += 1
                return cached["sessions"]
            return [
                {
                    "status": "unreachable",
                    "deviceId": remote_device_id,
                    "remoteId": remote_device_id,
                    "deviceName": remote_name,
                }
            ]
        except Exception as exc:
            _log.warning("Unexpected error fetching remote %s: %s", url, exc)
            cached = _federation_cache.get(remote_device_id)
            if cached and cached["fail_count"] < _FEDERATION_GRACE_FAILURES:
                cached["fail_count"] += 1
                return cached["sessions"]
            return [
                {
                    "status": "unreachable",
                    "deviceId": remote_device_id,
                    "remoteId": remote_device_id,
                    "deviceName": remote_name,
                }
            ]

    remote_results: list[list[dict]] = await asyncio.gather(
        *(fetch_remote(i, remote) for i, remote in enumerate(remote_instances))
    )

    all_sessions: list[dict] = list(local_sessions)
    for result in remote_results:
        all_sessions.extend(result)

    return Response(
        content=_json_body(all_sessions),
        media_type="application/json",
        headers=_viewing_headers(state),
    )


@app.post("/api/federation/generate-key")
async def federation_generate_key() -> dict:
    """Generate a new federation key, write it to FEDERATION_KEY_PATH, and return it.

    Creates the parent directory (mode 0700) if it doesn't exist.
    Writes the key with a trailing newline and sets file mode to 0600.

    Returns {key: str, path: str}.
    """
    import secrets as _secrets
    from muxplex.settings import FEDERATION_KEY_PATH

    key = _secrets.token_urlsafe(32)
    path = FEDERATION_KEY_PATH
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.write_text(key + "\n")
    path.chmod(0o600)
    return {"key": key, "path": str(path)}


@app.post("/api/federation/{device_id}/connect/{session_name}")
async def federation_connect(
    device_id: str, session_name: str, request: Request, reconnect: bool = False,
    connection_id: str | None = None,
) -> dict:
    """Connect remote ttyd, then atomically publish the coordinator's pair.

    This participates in the same serialized navigation order as local
    /connect: a later local click must not be undone by an older remote
    request finishing after it.
    """
    async with _ttyd_transition_lock:
        if reconnect:
            async with state_lock:
                latest = load_state()
            if (
                latest.get("active_session") != session_name
                or _active_remote_id(latest) != device_id
                or not connection_id
                or _active_connection_id(latest) != connection_id
            ):
                # No remote POST must occur when the coordinator's ttyd
                # selection has changed (including same-name A -> B -> A).
                raise HTTPException(status_code=409, detail="Active session changed")
        remote = _lookup_remote_by_device_id(device_id)
        if remote is None:
            raise HTTPException(
                status_code=404,
                detail=f"Remote instance '{device_id}' not found",
            )

        remote_url: str = remote.get("url", "").rstrip("/")
        remote_key: str = remote.get("key", "")
        url = f"{remote_url}/api/sessions/{urllib.parse.quote(session_name, safe='')}/connect"
        if reconnect:
            # Forward the *caller's* lease, never replace it with the latest
            # coordinator state. The remote performs its own guarded CAS before
            # killing or spawning ttyd.
            url += "?reconnect=true&connection_id=" + urllib.parse.quote(
                connection_id, safe=""
            )

        http_client: httpx.AsyncClient = request.app.state.federation_client
        try:
            resp = await http_client.post(
                url,
                headers={"Authorization": f"Bearer {remote_key}"} if remote_key else {},
            )
            resp.raise_for_status()
            result = resp.json()
        except httpx.HTTPStatusError as exc:
            # The remote is authoritative for its own shared ttyd. Preserve a
            # guarded reconnect's 409 rather than hiding it as a 502; otherwise
            # the browser retries and may attach to the wrong remote session.
            if reconnect and exc.response.status_code == 409:
                raise HTTPException(status_code=409, detail="Active remote session changed")
            raise HTTPException(
                status_code=502,
                detail=f"Remote returned {exc.response.status_code}",
            )
        except Exception as exc:
            _log.warning("federation_connect: remote %s unreachable: %s", remote_url, exc)
            raise HTTPException(
                status_code=503,
                detail=f"Remote unreachable: {remote_url} ({type(exc).__name__}: {exc})",
            )

        # Require upgraded peers to prove their ttyd attachment identity;
        # silently accepting an older peer would reintroduce the exact
        # session-agnostic WebSocket race this change fixes.
        lease = result.get("connection_id") if isinstance(result, dict) else None
        if not isinstance(lease, str) or not lease:
            raise HTTPException(
                status_code=502,
                detail="Remote muxplex must support connection_id; upgrade the remote instance",
            )
        if reconnect and lease != connection_id:
            # A broken/older remote must not silently rotate the lease on a
            # guarded reconnect. Keep our active identity unchanged and stop
            # the client's retry rather than trusting a foreign generation.
            raise HTTPException(status_code=409, detail="Remote connection lease changed")

        async with state_lock:
            state = load_state()
            state["active_session"] = session_name
            state["active_remote_id"] = device_id
            state["active_connection_id"] = lease
            save_state(state)

    return {**result, "active_session": session_name, "active_remote_id": device_id}


@app.post("/api/federation/{device_id}/sessions/{session_name}/bell/clear")
async def federation_bell_clear(
    device_id: str, session_name: str, request: Request
) -> dict:
    """Proxy a bell-clear POST to a remote instance.

    Looks up the remote by device_id string via ``_lookup_remote_by_device_id``,
    sends ``POST {remote_url}/api/sessions/{session_name}/bell/clear`` with a
    Bearer auth header, and returns the remote's JSON response.

    Raises HTTP 404 if ``device_id`` does not match any remote instance.
    """
    remote = _lookup_remote_by_device_id(device_id)
    if remote is None:
        raise HTTPException(
            status_code=404,
            detail=f"Remote instance '{device_id}' not found",
        )

    remote_url: str = remote.get("url", "").rstrip("/")
    remote_key: str = remote.get("key", "")
    url = f"{remote_url}/api/sessions/{session_name}/bell/clear"

    http_client: httpx.AsyncClient = request.app.state.federation_client
    try:
        resp = await http_client.post(
            url,
            headers={"Authorization": f"Bearer {remote_key}"} if remote_key else {},
        )
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Remote returned {exc.response.status_code}",
        )
    except Exception as exc:
        _log.warning(
            "federation_bell_clear: remote %s unreachable: %s", remote_url, exc
        )
        raise HTTPException(
            status_code=503,
            detail=f"Remote unreachable: {remote_url} ({type(exc).__name__}: {exc})",
        )


@app.post("/api/federation/{device_id}/sessions")
async def federation_create_session(
    device_id: str, payload: CreateSessionPayload, request: Request
) -> dict:
    """Proxy a create-session POST to a remote instance.

    Looks up the remote by device_id string via ``_lookup_remote_by_device_id``,
    sends ``POST {remote_url}/api/sessions`` with a Bearer auth header and JSON
    body ``{name: ...}``, and returns the remote's JSON response.

    Raises HTTP 404 if ``device_id`` does not match any remote instance,
    503 when remote is unreachable, 502 when remote returns HTTP error.
    """
    remote = _lookup_remote_by_device_id(device_id)
    if remote is None:
        raise HTTPException(
            status_code=404,
            detail=f"Remote instance '{device_id}' not found",
        )
    remote_url: str = remote.get("url", "").rstrip("/")
    remote_key: str = remote.get("key", "")
    url = f"{remote_url}/api/sessions"
    http_client: httpx.AsyncClient = request.app.state.federation_client
    try:
        resp = await http_client.post(
            url,
            headers={"Authorization": f"Bearer {remote_key}"} if remote_key else {},
            json={"name": payload.name},
        )
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Remote returned {exc.response.status_code}",
        )
    except Exception as exc:
        _log.warning(
            "federation_create_session: remote %s unreachable: %s", remote_url, exc
        )
        raise HTTPException(
            status_code=503,
            detail=f"Remote unreachable: {remote_url} ({type(exc).__name__}: {exc})",
        )


@app.delete("/api/federation/{device_id}/sessions/{session_name}")
async def federation_delete_session(
    device_id: str, session_name: str, request: Request
) -> dict:
    """Proxy a delete-session DELETE to a remote instance.

    Looks up the remote by device_id string via ``_lookup_remote_by_device_id``,
    sends ``DELETE {remote_url}/api/sessions/{session_name}`` with a Bearer auth
    header, and returns the remote's JSON response.

    Raises HTTP 404 if ``device_id`` does not match any remote instance,
    503 when remote is unreachable, 502 when remote returns HTTP error.
    """
    remote = _lookup_remote_by_device_id(device_id)
    if remote is None:
        raise HTTPException(
            status_code=404,
            detail=f"Remote instance '{device_id}' not found",
        )
    remote_url: str = remote.get("url", "").rstrip("/")
    remote_key: str = remote.get("key", "")
    url = f"{remote_url}/api/sessions/{session_name}"
    http_client: httpx.AsyncClient = request.app.state.federation_client
    try:
        resp = await http_client.delete(
            url,
            headers={"Authorization": f"Bearer {remote_key}"} if remote_key else {},
        )
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Remote returned {exc.response.status_code}",
        )
    except Exception as exc:
        _log.warning(
            "federation_delete_session: remote %s unreachable: %s", remote_url, exc
        )
        raise HTTPException(
            status_code=503,
            detail=f"Remote unreachable: {remote_url} ({type(exc).__name__}: {exc})",
        )


# ---------------------------------------------------------------------------
# Static file serving — MUST come after all API routes (first-match-wins)
# ---------------------------------------------------------------------------

app.mount("/", StaticFiles(directory=str(_FRONTEND_DIR), html=True), name="frontend")
