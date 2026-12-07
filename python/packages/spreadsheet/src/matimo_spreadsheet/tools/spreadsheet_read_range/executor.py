"""Spreadsheet Read Range tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_read_range/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._workbook import (
    MAX_CELLS,
    address,
    cell_value,
    find_sheet,
    invalid,
    load,
    parse_cell,
    resolve_workbook_path,
    used_extent,
)


MAX_ROWS = 5000


async def run(params: dict[str, Any]) -> dict[str, Any]:
    max_rows = params.get("maxRows")
    if max_rows is None:
        max_rows = 200
    if (
        not isinstance(max_rows, int | float)
        or max_rows != int(max_rows)
        or not 1 <= max_rows <= MAX_ROWS
    ):
        raise invalid(
            "Invalid maxRows", {"maxRows": max_rows, "reason": f"1 to {MAX_ROWS}"}
        )
    resolved = resolve_workbook_path(params.get("filePath"))
    workbook = load(resolved)
    sheet = find_sheet(workbook, params.get("sheet"))

    start_row, start_column = 1, 1
    end_row, end_column = used_extent(sheet)
    cell_range = params.get("range")
    if cell_range:
        parts = str(cell_range).split(":")
        if len(parts) > 2:
            raise invalid("Invalid range", {"range": cell_range})
        first, second = parse_cell(parts[0]), parse_cell(parts[-1])
        start_row, end_row = sorted((first[0], second[0]))
        start_column, end_column = sorted((first[1], second[1]))

    wanted = max(end_row - start_row + 1, 0)
    width = max(end_column - start_column + 1, 0)
    if width > MAX_CELLS:
        raise invalid("Range is too wide", {"columns": width, "maxCells": MAX_CELLS})
    count = 0 if width == 0 else min(wanted, int(max_rows), MAX_CELLS // width)
    rows = [
        [cell_value(sheet, r, c) for c in range(start_column, end_column + 1)]
        for r in range(start_row, start_row + count)
    ]
    used = (
        f"{address(start_row, start_column)}:{address(start_row + count - 1, end_column)}"
        if count
        else ""
    )
    return {
        "success": True,
        "filePath": str(resolved),
        "sheet": sheet.title,
        "range": used,
        "rows": rows,
        "rowCount": len(rows),
        "truncated": count < wanted,
    }
