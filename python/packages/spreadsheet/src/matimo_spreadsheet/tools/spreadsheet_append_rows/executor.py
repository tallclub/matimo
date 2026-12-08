"""Spreadsheet Append Rows tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_append_rows/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._workbook import (
    column_order,
    commit_rows,
    find_sheet,
    header_row,
    load,
    one_at_a_time,
    place_under,
    prepare_rows,
    read_bytes,
    resolve_workbook_path,
    used_extent,
)


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_workbook_path(params.get("filePath"))
    rows = prepare_rows(
        params.get("rows"),
        "rows",
        params.get("allowFormulas") is True,
        params.get("parseValues") is not False,
    )
    with one_at_a_time(resolved):
        data = read_bytes(resolved)
        workbook = load(resolved, data)
        sheet = find_sheet(workbook, params.get("sheet"))
        header = header_row(sheet)
        order = column_order(header, params.get("columns"))
        written = commit_rows(
            resolved,
            data,
            workbook,
            sheet.title,
            used_extent(sheet)[0] + 1,
            1,
            place_under(rows, order) if order else rows,
            grow_tables=True,
        )
        written.pop("cellsWritten")
        return {
            "success": True,
            "filePath": str(resolved),
            "sheet": sheet.title,
            **written,
            "rowsAppended": len(rows),
            "header": header,
        }
