"""Spreadsheet Write Range tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_write_range/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._workbook import (
    blank_workbook,
    check_sheet_name,
    commit_rows,
    load,
    one_at_a_time,
    parse_cell,
    prepare_rows,
    read_bytes,
    resolve_workbook_path,
    sheet_by_name,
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
    with one_at_a_time(resolved):
        row, column = parse_cell(str(params.get("startCell") or "A1"))
        created = not resolved.exists()
        wanted = str(params.get("sheet") or "")

        data = None if created else read_bytes(resolved)
        workbook = None if data is None else load(resolved, data)
        existing = None
        if workbook is not None:
            existing = (
                sheet_by_name(workbook, wanted) if wanted else next(iter(workbook.worksheets), None)
            )
        sheet_created = existing is None
        sheet = existing.title if existing is not None else wanted or "Sheet1"
        if sheet_created:
            check_sheet_name(sheet)
        if data is None:
            data = blank_workbook(sheet)

        written = commit_rows(
            resolved, data, workbook, sheet, row, column, rows, is_new=created
        )
        return {
            "success": True,
            "filePath": str(resolved),
            "sheet": sheet,
            **written,
            "created": created,
            "sheetCreated": sheet_created,
        }
