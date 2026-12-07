"""Spreadsheet Write Range tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_write_range/index.ts
"""

from __future__ import annotations

from typing import Any

from openpyxl import Workbook

from matimo_spreadsheet._workbook import (
    check_sheet_name,
    load,
    parse_cell,
    prepare_rows,
    resolve_workbook_path,
    save,
    sheet_by_name,
    write_rows,
)


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_workbook_path(params.get("filePath"))
    # Check every value before touching the file.
    rows = prepare_rows(
        params.get("values"),
        "values",
        params.get("allowFormulas") is True,
        params.get("parseValues") is not False,
    )
    row, column = parse_cell(str(params.get("startCell") or "A1"))
    created = not resolved.exists()
    if created:
        workbook = Workbook()
        workbook.remove(workbook.worksheets[0])
    else:
        workbook = load(resolved)

    wanted = str(params.get("sheet") or "")
    sheet = (
        sheet_by_name(workbook, wanted)
        if wanted
        else next(iter(workbook.worksheets), None)
    )
    sheet_created = sheet is None
    if sheet is None:
        name = wanted or "Sheet1"
        check_sheet_name(name)
        sheet = workbook.create_sheet(name)

    used, written = write_rows(sheet, row, column, rows)
    save(workbook, resolved)
    return {
        "success": True,
        "filePath": str(resolved),
        "sheet": sheet.title,
        "range": used,
        "cellsWritten": written,
        "created": created,
        "sheetCreated": sheet_created,
    }
