#!/usr/bin/env python3
"""
File and code tools, called directly. Needs no API key.

    uv run python native/file_tools/file_tools_factory.py

Everything happens in a temporary folder. Approval is granted automatically here because the
script only touches that folder; in your own code, ask a person.
"""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo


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



async def approve(_: ApprovalRequest) -> bool:
    return True


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    run = matimo.execute
    try:
        app = folder / "src" / "app.py"
        await run(
            "write",
            {
                "filePath": str(app),
                "content": "import time\nretries = 1\nwhile True:\n"
                "    print('tick', flush=True)\n    time.sleep(0.1)\n",
            },
        )
        print("write: created src/app.py")

        edited: Any = await run(
            "edit",
            {
                "filePath": str(app),
                "operation": "replace_text",
                "oldText": "retries = 1",
                "newText": "retries = 3",
            },
        )
        print(f"edit replace_text: {edited['replacements']} replacement")

        found = await run("find_files", {"pattern": "*.py", "directory": str(folder)})
        print(f"find_files: {', '.join(found['files'])}")

        notebook = folder / "notes.ipynb"
        empty = {"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
        await run("write", {"filePath": str(notebook), "content": json.dumps(empty)})
        cells = await run(
            "notebook_edit",
            {
                "filePath": str(notebook),
                "operation": "insert",
                "cellIndex": 0,
                "cellType": "code",
                "source": 'print("hello")',
            },
        )
        print(f"notebook_edit: {cells['cellCount']} cell")

        started = await run(
            "execute_start",
            {"command": f'"{sys.executable}"', "args": [str(app)], "cwd": str(folder)},
        )
        output = ""
        while not output:
            await asyncio.sleep(0.1)
            output = (await run("execute_output", {"processId": started["processId"]}))["stdout"]
        print(f"execute_output: {output.splitlines()[0]}")
        stopped = await run("execute_stop", {"processId": started["processId"]})
        print(f"execute_stop: stopped={stopped['stopped']}")
    finally:
        # Stops anything still running before the folder is removed.
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-file-tools-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))
        _exit_if_failed()


if __name__ == "__main__":
    main()
