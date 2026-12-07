"""Spreadsheet Append Rows tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_append_rows/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._workbook import (
    find_sheet,
    load,
    prepare_rows,
    resolve_workbook_path,
    save,
    used_extent,
    write_rows,
)


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_workbook_path(params.get("filePath"))
    rows = prepare_rows(
        params.get("rows"),
        "rows",
        params.get("allowFormulas") is True,
        params.get("parseValues") is not False,
    )
    workbook = load(resolved)
    sheet = find_sheet(workbook, params.get("sheet"))
    used, _ = write_rows(sheet, used_extent(sheet)[0] + 1, 1, rows)
    save(workbook, resolved)
    return {
        "success": True,
        "filePath": str(resolved),
        "sheet": sheet.title,
        "range": used,
        "rowsAppended": len(rows),
    }
