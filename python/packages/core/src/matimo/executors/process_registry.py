"""Background processes started by the execute_start tool.

A process belongs to the Matimo instance that started it, and to the agent id of that call
when there is one. Nobody else can read or stop it. Processes are stopped by their maximum
lifetime, by execute_stop, by Matimo.close() and when the host process exits.

Threads and subprocess.Popen are used instead of asyncio, so a process outlives the event
loop of the call that started it (MatimoSync runs every call in a new loop).

Mirrors: typescript/packages/core/src/executors/process-registry.ts
"""
from __future__ import annotations

import atexit
import codecs
import contextlib
import os
import signal
import subprocess
import sys
import threading
import uuid
from dataclasses import dataclass, field
from typing import IO, Any, cast

from matimo.errors import ErrorCode, MatimoError

DEFAULT_LIFETIME_MS = 10 * 60 * 1000
MAX_LIFETIME_MS = 60 * 60 * 1000
MAX_RUNNING = 8
MAX_FINISHED = 32
# Characters of output kept per process; older output is dropped.
MAX_BUFFERED = 1_000_000
# Characters returned by one read.
MAX_PER_READ = 100_000
# How long to wait for the rest of the output once a process has exited.
DRAIN_S = 1.0


@dataclass(frozen=True)
class ProcessOwner:
    instance_id: str
    agent_id: str | None = None


@dataclass(eq=False)
class _Entry:
    id: str
    owner: ProcessOwner
    process: subprocess.Popen[bytes]
    # (start offset, "stdout" or "stderr", text)
    chunks: list[tuple[int, str, str]] = field(default_factory=list)
    length: int = 0
    running: bool = True
    exit_code: int | None = None
    timed_out: bool = False
    # We ended it, so whatever code the system gave it means nothing.
    killed: bool = False
    done: threading.Event = field(default_factory=threading.Event)


_entries: dict[str, _Entry] = {}
_lock = threading.RLock()


def _kill_tree(process: subprocess.Popen[bytes]) -> None:
    """Stop a process together with anything it started."""
    if sys.platform == "win32":
        if process.poll() is None:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                check=False,
            )
        return
    try:
        # The child leads its own process group, so this reaches its children too.
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        process.kill()


def _end(entry: _Entry) -> None:
    if entry.process.poll() is None:
        entry.killed = True
    _kill_tree(entry.process)


def _pump(entry: _Entry, name: str, pipe: IO[bytes]) -> None:
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    # The pipe may be closed under us when the process tree is killed.
    with contextlib.suppress(OSError, ValueError):
        while True:
            data = os.read(pipe.fileno(), 65536)
            text = decoder.decode(data, final=not data)
            if text:
                with _lock:
                    entry.chunks.append((entry.length, name, text))
                    entry.length += len(text)
                    while len(entry.chunks) > 1 and entry.length - entry.chunks[0][0] > MAX_BUFFERED:
                        entry.chunks.pop(0)
            if not data:
                break


def _watch(entry: _Entry, readers: list[threading.Thread], lifetime_s: float) -> None:
    try:
        entry.process.wait(timeout=lifetime_s)
    except subprocess.TimeoutExpired:
        entry.timed_out = True
        _end(entry)
        entry.process.wait()
    for reader in readers:
        reader.join(DRAIN_S)
    with _lock:
        code = entry.process.returncode
        # A process ended by us, or by a signal, has no exit code of its own.
        entry.exit_code = -1 if entry.killed or code < 0 else code
        entry.running = False
        entry.done.set()
        _forget_old_finished(entry.owner.instance_id)


def _forget_old_finished(instance_id: str) -> None:
    finished = [e for e in _entries.values() if not e.running and e.owner.instance_id == instance_id]
    for entry in finished[: max(0, len(finished) - MAX_FINISHED)]:
        del _entries[entry.id]


def _find(owner: ProcessOwner, process_id: str) -> _Entry:
    entry = _entries.get(process_id)
    if entry is None or entry.owner != owner:
        # The same answer for "never existed" and "belongs to someone else".
        raise MatimoError(
            "Unknown processId", ErrorCode.INVALID_PARAMETER, {"processId": process_id}
        )
    return entry


def start_process(
    owner: ProcessOwner, argv: list[str], *, cwd: str | None, lifetime_ms: int
) -> tuple[str, int]:
    """Start argv without a shell. Returns (process id, operating system pid)."""
    with _lock:
        running = sum(
            1 for e in _entries.values() if e.running and e.owner.instance_id == owner.instance_id
        )
        if running >= MAX_RUNNING:
            raise MatimoError(
                "Too many background processes",
                ErrorCode.EXECUTION_FAILED,
                {"reason": f"at most {MAX_RUNNING} can run at once; stop one first"},
            )
        try:
            process = subprocess.Popen(
                argv,
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=sys.platform != "win32",
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, ValueError) as exc:
            raise MatimoError(
                "Could not start command", ErrorCode.EXECUTION_FAILED, {"reason": str(exc)}
            ) from exc
        entry = _Entry(str(uuid.uuid4()), owner, process)
        _entries[entry.id] = entry

    # Both were requested as pipes above.
    readers = [
        threading.Thread(target=_pump, args=(entry, "stdout", cast("IO[bytes]", process.stdout)), daemon=True),
        threading.Thread(target=_pump, args=(entry, "stderr", cast("IO[bytes]", process.stderr)), daemon=True),
    ]
    for reader in readers:
        reader.start()
    threading.Thread(target=_watch, args=(entry, readers, lifetime_ms / 1000), daemon=True).start()
    return entry.id, process.pid


def read_process(owner: ProcessOwner, process_id: str, since: int = 0) -> dict[str, Any]:
    with _lock:
        entry = _find(owner, process_id)
        if not isinstance(since, int) or since < 0:
            raise MatimoError(
                "Invalid since",
                ErrorCode.INVALID_PARAMETER,
                {"reason": "since must be 0 or the next value from an earlier read"},
            )
        earliest = entry.chunks[0][0] if entry.chunks else entry.length
        start = min(max(since, earliest), entry.length)
        end = min(entry.length, start + MAX_PER_READ)
        text: dict[str, list[str]] = {"stdout": [], "stderr": []}
        for offset, name, chunk in entry.chunks:
            left = max(start, offset)
            right = min(end, offset + len(chunk))
            if left < right:
                text[name].append(chunk[left - offset : right - offset])
        return {
            "processId": process_id,
            "running": entry.running,
            "exitCode": entry.exit_code,
            "timedOut": entry.timed_out,
            "stdout": "".join(text["stdout"]),
            "stderr": "".join(text["stderr"]),
            "next": end,
            "more": end < entry.length,
            "truncated": since < earliest,
        }


def stop_process(owner: ProcessOwner, process_id: str) -> dict[str, Any]:
    """Blocks until the process has stopped."""
    with _lock:
        entry = _find(owner, process_id)
        stopped = entry.running
    if stopped:
        _end(entry)
        entry.done.wait()
    return {
        "processId": process_id,
        "stopped": stopped,
        "running": entry.running,
        "exitCode": entry.exit_code,
    }


def stop_instance_processes(instance_id: str) -> None:
    """Stop and forget every process that belongs to one Matimo instance."""
    with _lock:
        owned = [e for e in _entries.values() if e.owner.instance_id == instance_id]
    for entry in owned:
        if entry.running:
            _end(entry)
    for entry in owned:
        entry.done.wait()
        with _lock:
            _entries.pop(entry.id, None)


@atexit.register
def _stop_all_on_exit() -> None:
    for entry in list(_entries.values()):
        if entry.running:
            _kill_tree(entry.process)
