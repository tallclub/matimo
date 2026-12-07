#!/usr/bin/env python3
"""
Spreadsheet tools through the @tool decorator. Needs no API key.

    uv run python native/spreadsheet/spreadsheet_decorator.py

Everything happens in a temporary folder. Approval is granted automatically here because the
script only touches that folder; in your own code, ask a person.
"""
import asyncio
import os
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo
from matimo.decorators import set_global_matimo_instance, tool

# Parameter names must match the tool definitions.
# ruff: noqa: N803
class Workbook:
    @tool("spreadsheet_write_range")
    async def write(self, filePath: str, sheet: str, values: list[list[str]]) -> Any: ...

    @tool("spreadsheet_append_rows")
    async def append(
        self, filePath: str, sheet: str, rows: list[list[str]], columns: list[str]
    ) -> Any: ...

    @tool("spreadsheet_list_sheets")
    async def sheets(self, filePath: str) -> Any: ...

    @tool("spreadsheet_read_range")
    async def read(self, filePath: str, sheet: str) -> Any: ...


async def approve(request: ApprovalRequest) -> bool:
    return True


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    set_global_matimo_instance(matimo)
    workbook = Workbook()
    path = str(folder / "tasks.xlsx")
    try:
        await workbook.write(path, "Tasks", [["Task", "Done"], ["Draft", "true"]])
        await workbook.append(path, "Tasks", [["Review", "false"]], ["Task", "Done"])
        print(f"sheets: {(await workbook.sheets(path))['sheets']}")
        print(f"rows: {(await workbook.read(path, 'Tasks'))['rows']}")
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-sheet-decorator-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
