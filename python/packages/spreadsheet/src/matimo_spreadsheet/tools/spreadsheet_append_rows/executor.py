"""Spreadsheet Append Rows tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_append_rows/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._workbook import (
    column_order,
    find_sheet,
    header_row,
    load,
    place_under,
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
    header = header_row(sheet)
    order = column_order(header, params.get("columns"))
    used, _ = write_rows(
        sheet,
        used_extent(sheet)[0] + 1,
        1,
        place_under(rows, order) if order else rows,
    )
    save(workbook, resolved)
    return {
        "success": True,
        "filePath": str(resolved),
        "sheet": sheet.title,
        "range": used,
        "rowsAppended": len(rows),
        "header": header,
    }
