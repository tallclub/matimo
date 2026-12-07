"""execute_start, execute_output and execute_stop.

Keep in step with typescript/packages/core/test/unit/tools/execute-background.test.ts.
"""
from __future__ import annotations

import asyncio
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

import matimo
from matimo import Matimo, MatimoSync
from matimo.core.models import PolicyContext
from matimo.errors import ErrorCode, MatimoError
from matimo.executors.function_executor import FunctionToolContext
from matimo.executors.process_registry import (
    MAX_LIFETIME_MS,
    MAX_RUNNING,
    stop_instance_processes,
)
from matimo.tools.execute_output.execute_output import run as output_run
from matimo.tools.execute_start.execute_start import run as start_run
from matimo.tools.execute_stop.execute_stop import run as stop_run

# `command` is split like a shell, so an interpreter path with spaces must be quoted.
PY = f'"{sys.executable}"'
ME = FunctionToolContext(instance_id="test-instance")
FOREVER = "import time\nwhile True: time.sleep(1)"
TOOLS = str(Path(matimo.__file__).parent / "tools")


@pytest.fixture(autouse=True)
def _cleanup() -> Iterator[None]:
    yield
    stop_instance_processes("test-instance")


async def _start(script: str, **extra: Any) -> dict[str, Any]:
    return await start_run({"command": PY, "args": ["-c", script], **extra}, ME)


async def _finished(process_id: str) -> dict[str, Any]:
    """Read until the process has finished."""
    deadline = time.monotonic() + 15
    while True:
        result = await output_run({"processId": process_id}, ME)
        if not result["running"] or time.monotonic() > deadline:
            return result
        await asyncio.sleep(0.025)


def _alive(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102  # still running
        finally:
            kernel32.CloseHandle(handle)
    try:
        state = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
    except OSError:
        return False
    return state.rsplit(")", 1)[1].split()[0] != "Z"  # a zombie has stopped


def _until(done: Callable[[], bool]) -> bool:
    deadline = time.monotonic() + 15
    while not done() and time.monotonic() < deadline:
        time.sleep(0.025)
    return done()


async def _code(coroutine: Any) -> ErrorCode:
    with pytest.raises(MatimoError) as exc:
        await coroutine
    return exc.value.code


@pytest.mark.asyncio
async def test_reports_output_and_exit_code() -> None:
    started = await _start(
        "import sys\nsys.stdout.write('out')\nsys.stderr.write('err')\nsys.exit(3)"
    )
    assert started["success"] is True
    result = await _finished(started["processId"])
    assert result == {
        "success": True,
        "processId": started["processId"],
        "running": False,
        "exitCode": 3,
        "timedOut": False,
        "stdout": "out",
        "stderr": "err",
        "next": 6,
        "more": False,
        "truncated": False,
    }


@pytest.mark.asyncio
async def test_since_returns_only_new_output() -> None:
    process_id = (await _start("import sys\nsys.stdout.write('abcdef')"))["processId"]
    await _finished(process_id)
    assert (await output_run({"processId": process_id, "since": 4}, ME))["stdout"] == "ef"
    rest = await output_run({"processId": process_id, "since": 6}, ME)
    assert (rest["stdout"], rest["next"]) == ("", 6)


@pytest.mark.asyncio
async def test_large_output_comes_in_pieces_and_drops_the_oldest() -> None:
    process_id = (await _start("import sys\nsys.stdout.write('x' * 1_500_000)"))["processId"]
    first = await _finished(process_id)
    assert len(first["stdout"]) == 100_000
    assert (first["more"], first["truncated"]) == (True, True)
    assert first["next"] > 100_000


@pytest.mark.asyncio
async def test_stop_ends_the_process_and_its_children() -> None:
    script = (
        "import subprocess, sys, time\n"
        "c = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        "print(c.pid, flush=True)\n"
        "time.sleep(60)"
    )
    started = await _start(script)
    process_id = started["processId"]
    child = ""
    deadline = time.monotonic() + 15
    while not child and time.monotonic() < deadline:
        child = (await output_run({"processId": process_id}, ME))["stdout"].strip()
        await asyncio.sleep(0.025)
    assert _alive(int(child))

    result = await stop_run({"processId": process_id}, ME)

    assert (result["stopped"], result["running"], result["exitCode"]) == (True, False, -1)
    assert _until(lambda: not _alive(started["pid"]) and not _alive(int(child)))
    assert (await stop_run({"processId": process_id}, ME))["stopped"] is False


@pytest.mark.asyncio
async def test_maximum_lifetime() -> None:
    process_id = (await _start(FOREVER, timeout=200))["processId"]
    result = await _finished(process_id)
    assert (result["running"], result["timedOut"], result["exitCode"]) == (False, True, -1)


@pytest.mark.asyncio
async def test_limit_on_running_processes() -> None:
    for _ in range(MAX_RUNNING):
        await _start(FOREVER)
    assert await _code(_start(FOREVER)) == ErrorCode.EXECUTION_FAILED


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "other",
    [
        FunctionToolContext(instance_id="other"),
        FunctionToolContext(
            instance_id="test-instance", policy_context=PolicyContext(agent_id="b")
        ),
    ],
    ids=["another instance", "another agent"],
)
async def test_processes_are_private(other: FunctionToolContext) -> None:
    process_id = (await _start(FOREVER))["processId"]
    for call in (output_run, stop_run):
        assert await _code(call({"processId": process_id}, other)) == ErrorCode.INVALID_PARAMETER
    assert (await output_run({"processId": process_id}, ME))["running"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params",
    [
        {"command": "  "},
        {"command": "node a.js && node b.js"},
        {"command": "node", "args": [1]},
        {"command": "node", "timeout": 0},
        {"command": "node", "timeout": MAX_LIFETIME_MS + 1},
    ],
    ids=["no command", "shell syntax", "bad args", "zero timeout", "timeout too long"],
)
async def test_start_rejects(params: dict[str, Any]) -> None:
    assert await _code(start_run(params, ME)) == ErrorCode.INVALID_PARAMETER


@pytest.mark.asyncio
async def test_missing_program_and_directory(tmp_path: Path) -> None:
    missing = start_run({"command": "matimo-no-such-program"}, ME)
    assert await _code(missing) == ErrorCode.EXECUTION_FAILED
    nowhere = start_run({"command": PY, "cwd": str(tmp_path / "nope")}, ME)
    assert await _code(nowhere) == ErrorCode.FILE_NOT_FOUND


@pytest.mark.skipif(sys.platform != "win32", reason="batch files are Windows only")
@pytest.mark.asyncio
async def test_batch_files_are_refused(tmp_path: Path) -> None:
    script = tmp_path / "run.cmd"
    script.write_text("@echo off\n", encoding="ascii")
    call = start_run({"command": script.as_posix()}, ME)
    assert await _code(call) == ErrorCode.EXECUTION_FAILED


@pytest.mark.asyncio
async def test_process_id_and_since_are_checked() -> None:
    for call in (output_run, stop_run):
        assert await _code(call({"processId": ""}, ME)) == ErrorCode.INVALID_PARAMETER
    process_id = (await _start(FOREVER))["processId"]
    bad = output_run({"processId": process_id, "since": -1}, ME)
    assert await _code(bad) == ErrorCode.INVALID_PARAMETER


async def _approve(_: Any) -> bool:
    return True


@pytest.mark.asyncio
async def test_process_belongs_to_the_instance_and_stops_on_close() -> None:
    owner = await Matimo.init(TOOLS, on_approval=_approve)
    other = await Matimo.init(TOOLS, on_approval=_approve)
    started = await owner.execute("execute_start", {"command": PY, "args": ["-c", FOREVER]})
    params = {"processId": started["processId"]}
    assert (await owner.execute("execute_output", params))["running"] is True
    assert await _code(other.execute("execute_output", params)) == ErrorCode.INVALID_PARAMETER

    await other.close()
    assert _alive(started["pid"])
    await owner.close()
    assert _until(lambda: not _alive(started["pid"]))


def test_sync_wrapper_keeps_processes_between_calls() -> None:
    """Each MatimoSync call has its own event loop; the process must survive that."""
    sync = MatimoSync.init(TOOLS, on_approval=_approve)
    try:
        started = sync.execute("execute_start", {"command": PY, "args": ["-c", FOREVER]})
        params = {"processId": started["processId"]}
        assert sync.execute("execute_output", params)["running"] is True
    finally:
        sync.close()
    assert _until(lambda: not _alive(started["pid"]))
