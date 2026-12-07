"""Spreadsheet List Sheets tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_list_sheets/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._workbook import (
    header_row,
    load,
    resolve_workbook_path,
    used_extent,
)


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_workbook_path(params.get("filePath"))
    workbook = load(resolved)
    sheets = []
    for sheet in workbook.worksheets:
        rows, columns = used_extent(sheet)
        # The first row, so the columns are known without a second call.
        header = header_row(sheet)
        sheets.append(
            {"name": sheet.title, "rows": rows, "columns": columns, "header": header}
        )
    return {"success": True, "filePath": str(resolved), "sheets": sheets}
