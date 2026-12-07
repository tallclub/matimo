"""Program paths with spaces. Keep in step with typescript/.../test/unit/command-line.test.ts."""
from __future__ import annotations

import asyncio
import sys
import venv
from pathlib import Path

import pytest

from matimo import Matimo
from matimo.executors.command_line import command_argv


@pytest.fixture(scope="module")
def program(tmp_path_factory: pytest.TempPathFactory) -> str:
    """A Python interpreter whose full path contains a space."""
    root = tmp_path_factory.mktemp("matimo space ") / "with space"
    venv.create(root, with_pip=False, symlinks=sys.platform != "win32")
    sub, name = ("Scripts", "python.exe") if sys.platform == "win32" else ("bin", "python")
    return str(Path(root) / sub / name)


def test_is_the_program_when_args_are_given(program: str) -> None:
    assert command_argv(program, ["--version"]) == [program, "--version"]


def test_can_still_be_quoted(program: str) -> None:
    assert command_argv(f'"{program}"', []) == [program]
    assert command_argv(f'"{program}" -V', ["x"]) == [program, "-V", "x"]


def test_is_split_as_before_otherwise(program: str) -> None:
    assert len(command_argv(program, [])) > 1
    assert command_argv(f"{program} -V", ["x"])[-2:] == ["-V", "x"]
    assert len(command_argv(f"{program}-missing", ["x"])) > 2
    assert len(command_argv(str(Path(program).parent), ["x"])) > 2
    assert command_argv("python app.py", ["x"]) == ["python", "app.py", "x"]


async def test_runs_with_execute_and_execute_start(program: str) -> None:
    async def approve(request: object) -> bool:
        return True

    matimo = await Matimo.init(auto_discover=True, log_level="error", on_approval=approve)
    params = {"command": program, "args": ["-c", "print('ran')"]}
    try:
        result = await matimo.execute("execute", params)
        assert (result["success"], result["stdout"]) == (True, "ran")

        started = await matimo.execute("execute_start", params)
        for _ in range(300):
            output = await matimo.execute("execute_output", {"processId": started["processId"]})
            if not output["running"]:
                break
            await asyncio.sleep(0.05)
        assert output["stdout"].strip() == "ran"
    finally:
        await matimo.close()
