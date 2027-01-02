#!/usr/bin/env python3
"""
File and code tools through the @tool decorator. Needs no API key.

    uv run python native/file_tools/file_tools_decorator.py

@tool sends the method's parameter names as the tool's parameters, so they must match the tool
definition, and only the arguments you pass are sent.

Everything happens in a temporary folder. Approval is granted automatically here because the
script only touches that folder; in your own code, ask a person.
"""
# ruff: noqa: N803
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo
from matimo.decorators import set_global_matimo_instance, tool


# Failure accounting: an operation that is denied or fails must not exit 0.
# Non-interactive runs reject approvals (no terminal to ask), so they exit
# nonzero with this message instead of printing errors and "completing".
# To run unattended for real, pre-approve the tool, for example:
#   MATIMO_APPROVED_PATTERNS="<tool-name>" python <this-file>
_FAILURES: list[str] = []


def _fail(message: object = "") -> None:
    _FAILURES.append(str(message))
    print(message)


def _exit_if_failed() -> None:
    if _FAILURES:
        print(
            f"\nExample FAILED: {len(_FAILURES)} operation(s) did not succeed "
            "(approval denied or error, see above). Run in a terminal to "
            "approve interactively, or pre-approve with "
            "MATIMO_APPROVED_PATTERNS."
        )
        sys.exit(1)



class Workspace:
    @tool("write")
    async def write(self, filePath: str, content: str) -> Any: ...

    @tool("edit")
    async def edit(self, filePath: str, operation: str, oldText: str, newText: str) -> Any: ...

    @tool("find_files")
    async def find_files(self, pattern: str, directory: str) -> Any: ...

    @tool("notebook_edit")
    async def notebook_edit(
        self, filePath: str, operation: str, cellIndex: int, cellType: str, source: str
    ) -> Any: ...

    @tool("execute_start")
    async def start(self, command: str, args: list[str], cwd: str) -> Any: ...

    @tool("execute_output")
    async def output(self, processId: str) -> Any: ...

    @tool("execute_stop")
    async def stop(self, processId: str) -> Any: ...


async def approve(_: ApprovalRequest) -> bool:
    return True


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    set_global_matimo_instance(matimo)
    workspace = Workspace()
    try:
        app = folder / "app.py"
        await workspace.write(
            str(app),
            "import time\nname = 'world'\nwhile True:\n"
            "    print('hello ' + name, flush=True)\n    time.sleep(0.1)\n",
        )
        print("write: created app.py")

        edited = await workspace.edit(str(app), "replace_text", "'world'", "'Matimo'")
        print(f"edit replace_text: {edited['replacements']} replacement")

        found = await workspace.find_files("*.py", str(folder))
        print(f"find_files: {', '.join(found['files'])}")

        notebook = folder / "notes.ipynb"
        empty = {"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
        await workspace.write(str(notebook), json.dumps(empty))
        cells = await workspace.notebook_edit(str(notebook), "insert", 0, "markdown", "# Notes")
        print(f"notebook_edit: {cells['cellCount']} cell")

        process_id = (
            await workspace.start(f'"{sys.executable}"', [str(app)], str(folder))
        )["processId"]
        output = ""
        while not output:
            await asyncio.sleep(0.1)
            output = (await workspace.output(process_id))["stdout"]
        print(f"execute_output: {output.splitlines()[0]}")
        print(f"execute_stop: stopped={(await workspace.stop(process_id))['stopped']}")
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-file-decorator-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))
        _exit_if_failed()


if __name__ == "__main__":
    main()
