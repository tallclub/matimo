#!/usr/bin/env python3
"""
Spreadsheet tools with a person approving each call. Needs no API key.

    uv run python native/spreadsheet/spreadsheet_with_approval.py

Without a terminal every call is refused, so nothing is written. To approve in advance, for
example in CI: set MATIMO_APPROVED_PATTERNS="spreadsheet_*"

Everything happens in a temporary folder.
"""
import asyncio
import os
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
        path = str(folder / "sales.xlsx")
        await run(
            "spreadsheet_write_range",
            {"filePath": path, "sheet": "Sales", "values": [["Item", "Qty"], ["Pen", 12]]},
        )
        await run(
            "spreadsheet_append_rows",
            {"filePath": path, "sheet": "Sales", "rows": [["Ink", 3]], "columns": ["Item", "Qty"]},
        )
        await run("spreadsheet_list_sheets", {"filePath": path})
        await run("spreadsheet_read_range", {"filePath": path, "sheet": "Sales"})
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-approval-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
