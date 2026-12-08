"""Spreadsheet Read Range tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_read_range/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._calculate import calculator_of, shown
from matimo_spreadsheet._formula_parse import from_file_formula
from matimo_spreadsheet._workbook import (
    MAX_CELLS,
    address,
    cell_value,
    find_sheet,
    invalid,
    load,
    open_parts,
    parse_range,
    read_bytes,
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
            "Invalid maxRows",
            {
                "maxRows": max_rows,
                "reason": f"maxRows is a whole number from 1 to {MAX_ROWS}. "
                "To read further, give a range.",
            },
        )
    resolved = resolve_workbook_path(params.get("filePath"))
    cell_range = params.get("range")
    asked = parse_range(str(cell_range)) if cell_range else None
    name = params.get("sheet")
    if asked and asked.sheet and name and asked.sheet.lower() != str(name).lower():
        raise invalid(
            "Invalid range",
            {
                "range": cell_range,
                "reason": f'The range names the sheet "{asked.sheet}" and sheet names '
                f'"{name}". Give one of them.',
            },
        )
    data = read_bytes(resolved)
    workbook = load(resolved, data)
    sheet = find_sheet(workbook, name or (asked.sheet if asked else None))

    last_row, last_column = used_extent(sheet)
    start_row = asked.start_row if asked else 1
    start_column = asked.start_column if asked else 1
    end_row = asked.end_row if asked and asked.end_row is not None else last_row
    end_column = (
        asked.end_column if asked and asked.end_column is not None else last_column
    )

    wanted = max(end_row - start_row + 1, 0)
    width = max(end_column - start_column + 1, 0)
    if width > MAX_CELLS:
        raise invalid(
            "Range is too wide",
            {
                "columns": width,
                "maxCells": MAX_CELLS,
                "reason": f"The range has {width} columns. Ask for fewer.",
            },
        )
    count = 0 if width == 0 else min(wanted, int(max_rows), MAX_CELLS // width)
    rows = [
        [cell_value(sheet, r, c) for c in range(start_column, end_column + 1)]
        for r in range(start_row, start_row + count)
    ]
    # A formula comes back as text above; its value is calculated here and given beside it.
    formulas = []
    for r in range(start_row, start_row + count):
        for c in range(start_column, end_column + 1):
            cell = sheet._cells.get((r, c))
            # An array formula is an object; every other formula has the type "f".
            if cell is not None and (
                cell.data_type == "f" or type(cell.value).__name__ == "ArrayFormula"
            ):
                formulas.append((r, c))
    computed: dict[str, Any] = {}
    not_calculated: dict[str, str] = {}
    if formulas:
        file = open_parts(resolved, data)
        calculator = calculator_of(file)
        parts = file.sheet(sheet.title)
        for r, c in formulas:
            formula = parts.formula(r, c)
            if formula is None:
                continue
            rows[r - start_row][c - start_column] = f"={from_file_formula(formula.text)}"
            result = calculator.evaluate(sheet.title, r, c)
            where = address(r, c)
            if result.unsupported is not None:
                not_calculated[where] = result.unsupported
                stored = parts.value(r, c)
                if stored is not None:
                    computed[where] = shown(file, sheet.title, r, c, stored)
            else:
                computed[where] = shown(file, sheet.title, r, c, result.value)
    used = (
        f"{address(start_row, start_column)}:{address(start_row + count - 1, end_column)}"
        if count
        else ""
    )
    truncated = count < wanted
    response: dict[str, Any] = {
        "success": True,
        "filePath": str(resolved),
        "sheet": sheet.title,
        "range": used,
        "rows": rows,
        "rowCount": len(rows),
        "totalRows": wanted,
        "truncated": truncated,
    }
    if truncated:
        response["nextRange"] = (
            f"{address(start_row + count, start_column)}:{address(end_row, end_column)}"
        )
    if computed:
        response["computed"] = computed
    if not_calculated:
        response["notCalculated"] = not_calculated
    return response
