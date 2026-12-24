"""
ttyd process lifecycle management for the tmux-web muxplex.

Constants:
    TTYD_PID_DIR  — directory for the PID file (default: ~/.local/share/tmux-web/)
    TTYD_PID_PATH — full path to the PID file (TTYD_PID_DIR / 'ttyd.pid')
    TTYD_PORT     — port ttyd listens on (7682)

Module state:
    _active_process — the currently running ttyd subprocess (or None)

Public API:
    spawn_ttyd(session_name)  — spawn ttyd attached to a tmux session, write PID file
    kill_ttyd()               — kill the running ttyd process, clean up PID file
    kill_orphan_ttyd()        — kill any orphaned ttyd from a previous coordinator run
"""

import asyncio
import logging
import os
import signal
import subprocess as _subprocess
import time
from pathlib import Path

# ---------------------------------------------------------------------------
# Paths and constants
# ---------------------------------------------------------------------------

_default_ttyd_pid_dir = Path.home() / ".local" / "share" / "tmux-web"
TTYD_PID_DIR: Path = Path(os.environ.get("TMUX_WEB_STATE_DIR", _default_ttyd_pid_dir))
TTYD_PID_PATH: Path = TTYD_PID_DIR / "ttyd.pid"

TTYD_PORT: int = 7682

_log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Module state
# ---------------------------------------------------------------------------

_active_process: asyncio.subprocess.Process | None = None
# The session name the running ttyd was spawned with (None when unknown).
_active_target: str | None = None

# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


async def _wait_for_exit(pid: int, timeout: float) -> bool:
    """Poll every 0.1 s for up to *timeout* seconds waiting for *pid* to exit.

    Returns True as soon as the process is observed gone (ProcessLookupError, or
    PermissionError — the PID was recycled by another user, so *our* process is
    gone either way).  Returns False if the process is still alive when the
    deadline passes.
    """
    # monotonic(), NOT time(): this is a TIMEOUT, and wall-clock time can step
    # backwards (an NTP correction mid-poll would stretch the SIGTERM grace
    # period past its 2 s budget) or forwards (cutting it short and escalating
    # to SIGKILL early).  monotonic() cannot be adjusted.
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except (ProcessLookupError, PermissionError):
            return True
        await asyncio.sleep(0.1)
    return False


def _kill_pids_on_port(port: int, sig: int) -> bool:
    """Find and signal all processes listening on *port* via lsof.

    Returns True if at least one PID was found and signalled.
    Silently ignores lsof unavailability and already-dead processes.
    """
    try:
        result = _subprocess.run(
            ["lsof", "-ti", f":{port}"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if result.returncode != 0 or not result.stdout.strip():
            return False
        sent = False
        for pid_str in result.stdout.strip().split("\n"):
            pid_str = pid_str.strip()
            if not pid_str:
                continue
            try:
                orphan_pid = int(pid_str)
                os.kill(orphan_pid, sig)
                sent = True
            except (ValueError, ProcessLookupError, PermissionError):
                pass
        return sent
    except Exception:  # noqa: BLE001
        # lsof not available, timed out, or other unexpected failure
        return False


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


async def kill_ttyd() -> bool:
    """Kill the running ttyd process and clean up the PID file.

    Belt-and-suspenders strategy:

    Strategy 1 — PID file:
        Reads the PID from TTYD_PID_PATH.  If no PID file exists, returns False.
        If the file content is not a valid integer, removes the file and returns
        False.  Checks whether the process is alive via ``os.kill(pid, 0)``.  If
        already gone (ProcessLookupError), cleans up and proceeds.  Otherwise
        sends SIGTERM and polls every 0.1 s for up to 2 s.  If the process is
        still alive after that, escalates to SIGKILL (to the SAME single PID —
        never a process group) and confirms death for a further 0.5 s.  The PID
        file is then removed either way; a survivor is still reachable via
        Strategy 2.

    Strategy 2 — port-based fallback:
        After the PID-file kill, finds and kills any process still listening on
        TTYD_PORT via ``lsof -ti :<port>``.  This catches orphaned ttyd processes
        whose PID was never recorded in the file (e.g. after a coordinator crash).
        A brief 0.3 s wait is added to let the OS release the port.

    The PID file and ``_active_process`` are cleared in all cases before
    returning.

    Returns:
        True  — a process was killed (or was already dead) via either strategy.
        False — no PID file found and no process was listening on the port.

    The return value means "there was something to clean up and it has been
    dealt with" — NOT "the process is confirmed dead".  It is deliberately True
    for an already-dead process (see
    test_kill_ttyd_returns_true_when_process_already_gone), and it stays True in
    the pathological case where a process survives even SIGKILL (uninterruptible
    I/O / unreapable zombie), which is logged at ERROR.  Do not branch on this
    value to decide whether the port is free — nothing does today, and
    ``spawn_ttyd`` independently SIGKILLs whatever holds the port immediately
    before binding, which is the check that actually matters.
    """
    global _active_process, _active_target

    killed = False

    # -------------------------------------------------------------------
    # Strategy 1: PID file
    # -------------------------------------------------------------------
    if TTYD_PID_PATH.exists():
        try:
            pid = int(TTYD_PID_PATH.read_text().strip())
        except ValueError:
            TTYD_PID_PATH.unlink(missing_ok=True)
            pid = None
        else:
            # Check whether the process is still alive.
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                # Already dead — clean up and note success.
                TTYD_PID_PATH.unlink(missing_ok=True)
                killed = True
                pid = None
            else:
                # Process is alive — ask it to terminate.
                #
                # SINGLE-PID DISCIPLINE (do NOT widen): the signal goes to this
                # one ttyd PID.  Never os.killpg, never a process group, never
                # the tmux server — a group kill here destroys the user's live
                # tmux sessions and everything running inside them (upstream
                # issue #7).
                # Guarded for the same reason the SIGKILL below is: the process
                # can exit in the window between the liveness probe above and
                # this signal, and an unguarded ProcessLookupError would
                # propagate out of kill_ttyd() — aborting the caller (e.g. the
                # WS-proxy auto-spawn path) over a process that is already gone,
                # which is precisely the outcome we wanted.
                try:
                    os.kill(pid, signal.SIGTERM)
                except (ProcessLookupError, PermissionError):
                    pass  # exited in the gap, or not ours to signal

                # Poll up to 2 s for the process to exit.
                if not await _wait_for_exit(pid, 2.0):
                    # Wedged: SIGTERM ignored or the process is stuck.  Escalate
                    # to SIGKILL (same single PID) so the port is actually
                    # released — otherwise the next spawn_ttyd cannot bind.
                    _log.warning(
                        "ttyd pid %d did not exit 2 s after SIGTERM — escalating "
                        "to SIGKILL",
                        pid,
                    )
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass  # exited in the gap, or not ours to signal
                    else:
                        if not await _wait_for_exit(pid, 0.5):
                            _log.error(
                                "ttyd pid %d still present after SIGKILL "
                                "(unkillable/zombie); removing stale PID file "
                                "anyway",
                                pid,
                            )

                # The PID file is removed unconditionally: whether or not the
                # process died, a PID file for a process we have already
                # SIGTERMed+SIGKILLed is stale, and leaving it behind is worse
                # than removing it.  (Enforced by
                # test_kill_ttyd_removes_pid_file.)  Any survivor is still
                # reachable via the port-based fallback below.
                TTYD_PID_PATH.unlink(missing_ok=True)
                killed = True
                pid = None  # noqa: F841 (intentional)

    # -------------------------------------------------------------------
    # Strategy 2: port-based fallback — catch orphans not in PID file
    # -------------------------------------------------------------------
    if _kill_pids_on_port(TTYD_PORT, signal.SIGTERM):
        killed = True
        # Brief pause so the OS can release the port before the next spawn.
        await asyncio.sleep(0.3)

    _active_process = None
    _active_target = None
    return killed


async def kill_orphan_ttyd() -> bool:
    """Kill any orphaned ttyd process left over from a previous coordinator run.

    On coordinator startup, checks for a stale PID file from a previous run.
    If found, kills the process (if still running) and removes the PID file.
    Prevents two ttyd instances running simultaneously after a coordinator
    restart or crash.

    Delegates to kill_ttyd() for all process management and PID file cleanup.

    Returns:
        True  — an orphan was found (process was dead or alive).
        False — no PID file found, or PID file contained invalid content.
    """
    return await kill_ttyd()


def ttyd_targets_other_session(session_name: str) -> bool:
    """True when the running ttyd was spawned for a different session name.

    ttyd re-runs its fixed ``tmux attach -t <name>`` for every client that
    connects, so after a tmux rename the name it holds no longer means the
    session it was spawned for.  Clients already attached are unaffected; a new
    one needs a respawn.  An unknown target (nothing spawned by this process)
    is not treated as a mismatch.
    """
    return _active_target is not None and _active_target != session_name


async def spawn_ttyd(session_name: str) -> asyncio.subprocess.Process:
    """Spawn a ttyd process attached to *session_name* via ``tmux attach``.

    Runs::

        ttyd -W -m 3 -p 7682 tmux attach -t <session_name>

    Before spawning, verifies that TTYD_PORT is free.  If any process is still
    listening on the port (e.g. a race between kill_ttyd() and spawn_ttyd()),
    it sends SIGKILL to force-free the port immediately.

    stdout and stderr are discarded (DEVNULL).  The PID is written to
    TTYD_PID_PATH.  The process handle is stored in ``_active_process``.

    Args:
        session_name: The tmux session name to attach to.

    Returns:
        The asyncio.subprocess.Process object for the spawned ttyd.
    """
    global _active_process, _active_target

    # Final port-free guard — catches races where kill_ttyd() returned but
    # the old ttyd hasn't fully released the socket yet.
    if _kill_pids_on_port(TTYD_PORT, signal.SIGKILL):
        await asyncio.sleep(0.3)

    proc = await asyncio.create_subprocess_exec(
        "ttyd",
        "-W",
        "-m",
        "3",
        "-p",
        str(TTYD_PORT),
        "tmux",
        "attach",
        "-t",
        session_name,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True,  # detach from parent process group so ttyd survives independently
    )

    # Write PID file (create parent dirs if needed).
    #
    # If this fails (read-only dir, disk full, …) the ttyd we just spawned is
    # LIVE but untrackable: no PID file, and _active_process not yet assigned.
    # The only remaining handle would be the `lsof -ti :PORT` fallback, which
    # silently no-ops when lsof is absent.  Rather than leak it, kill the child
    # we just created and re-raise so the caller sees the failure.
    try:
        TTYD_PID_DIR.mkdir(parents=True, exist_ok=True)
        TTYD_PID_PATH.write_text(str(proc.pid))
    except Exception:
        _log.exception("failed to write ttyd PID file; killing untrackable ttyd")
        try:
            proc.kill()
            await proc.wait()
        except Exception:
            _log.exception("failed to kill untrackable ttyd (pid %s)", proc.pid)
        raise

    _active_process = proc
    _active_target = session_name
    return proc
