#!/usr/bin/env python3
"""
File and code tools with a person approving each call. Needs no API key.

    uv run python native/file_tools/file_tools_with_approval.py

Without a terminal every call is refused, so nothing is written. To approve in advance, for
example in CI: set MATIMO_APPROVED_PATTERNS="write,edit,find_files,notebook_edit,execute_*"

Everything happens in a temporary folder.
"""
import asyncio
import os
import json
import sys
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo


async def approve(request: ApprovalRequest) -> bool:
    print(f"\nApproval required: {request.tool_name} {request.params}")
    if not sys.stdin.isatty():
        return False
    try:
        return input("Approve? [y/N] ").strip().lower() in ("y", "yes")
    except EOFError:  # Windows reports a null input device as a terminal
        return False


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)

    async def run(tool: str, params: dict[str, Any]) -> Any:
        """The result, or None when the call was refused or failed."""
        try:
            result = await matimo.execute(tool, params)
        except Exception as error:
            print(f"{tool}: not done. {error}")
            return None
        print(f"{tool}: done {str(result)[:160]}")
        return result

    try:
        app = str(folder / "app.py")
        source = "import time\nwhile True:\n    print('tick', flush=True)\n    time.sleep(0.1)\n"
        await run("write", {"filePath": app, "content": source})
        await run(
            "edit",
            {"filePath": app, "operation": "replace_text", "oldText": "tick", "newText": "tock"},
        )
        await run("find_files", {"pattern": "*.py", "directory": str(folder)})
        notebook = str(folder / "notes.ipynb")
        empty = {"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
        await run("write", {"filePath": notebook, "content": json.dumps(empty)})
        await run(
            "notebook_edit",
            {
                "filePath": notebook,
                "operation": "insert",
                "cellIndex": 0,
                "cellType": "code",
                "source": 'print("hello")',
            },
        )
        started = await run(
            "execute_start",
            {"command": f'"{sys.executable}"', "args": [app], "cwd": str(folder)},
        )
        if started:
            await asyncio.sleep(0.5)
            # Reading output needs no approval; starting and stopping do.
            await run("execute_output", {"processId": started["processId"]})
            await run("execute_stop", {"processId": started["processId"]})
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-approval-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
