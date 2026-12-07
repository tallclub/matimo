"""Shared by the spreadsheet tools.

Mirrors: typescript/packages/spreadsheet/tools/shared/workbook.ts
"""

from __future__ import annotations

import datetime
import contextlib
import io
import math
import os
import re
import uuid
import zipfile
from pathlib import Path
from typing import Any

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import MergedCell
from openpyxl.worksheet.worksheet import Worksheet

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_UNZIPPED_BYTES = 100 * 1024 * 1024
MAX_CELLS = 50_000
MAX_TEXT = 32_767  # Excel's limit for one cell
MAX_ROW = 1_048_576
MAX_COLUMN = 16_384
NUMBER = re.compile(r"-?(0|[1-9][0-9]*)(\.[0-9]+)?")
SHEET_NAME_FORBIDDEN = re.compile(r"[\\/*?:\[\]]")


def invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, details)


def resolve_workbook_path(file_path: Any) -> Path:
    if not isinstance(file_path, str) or not file_path:
        raise invalid("Missing required parameter", {"reason": "filePath is required"})
    if Path(file_path).suffix.lower() != ".xlsx":
        raise invalid(
            "Not an .xlsx workbook",
            {"filePath": file_path, "reason": "only .xlsx files are supported"},
        )
    return enforce_file_roots(Path(file_path).expanduser().resolve())


def load(resolved: Path) -> Workbook:
    if not resolved.is_file():
        raise MatimoError(
            "File not found", ErrorCode.FILE_NOT_FOUND, {"filePath": str(resolved)}
        )
    size = resolved.stat().st_size
    if size > MAX_FILE_BYTES:
        raise invalid("File too large", {"bytes": size, "maxBytes": MAX_FILE_BYTES})
    data = resolved.read_bytes()
    not_a_workbook = invalid("Not an .xlsx workbook", {"filePath": str(resolved)})
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            unzipped = sum(item.file_size for item in archive.infolist())
    except zipfile.BadZipFile:
        raise not_a_workbook from None
    if unzipped > MAX_UNZIPPED_BYTES:
        raise invalid(
            "File too large",
            {"unzippedBytes": unzipped, "maxBytes": MAX_UNZIPPED_BYTES},
        )
    try:
        workbook = load_workbook(io.BytesIO(data))
    except Exception:
        raise not_a_workbook from None
    if not workbook.worksheets:
        raise not_a_workbook
    return workbook


def save(workbook: Workbook, resolved: Path) -> None:
    """Write beside the target and rename, so a failed save does not leave a broken file."""
    buffer = io.BytesIO()
    workbook.save(buffer)
    temporary = resolved.with_name(f"{resolved.name}.{uuid.uuid4()}.tmp")
    try:
        with open(temporary, "xb") as handle:
            handle.write(buffer.getvalue())
        os.replace(temporary, resolved)
    except OSError as exc:
        # On Linux this fails when a parent is a file. Report the save error, not this one.
        with contextlib.suppress(OSError):
            temporary.unlink(missing_ok=True)
        raise MatimoError(
            "Could not save the workbook",
            ErrorCode.EXECUTION_FAILED,
            {
                "filePath": str(resolved),
                "reason": f"{exc}. Close the file if another program has it open.",
            },
        ) from exc


def sheet_by_name(workbook: Workbook, name: str) -> Worksheet | None:
    return next(
        (s for s in workbook.worksheets if s.title.lower() == name.lower()), None
    )


def find_sheet(workbook: Workbook, name: Any) -> Worksheet:
    if name is None or name == "":
        return workbook.worksheets[0]
    sheet = sheet_by_name(workbook, str(name))
    if sheet is None:
        raise invalid(
            "Sheet not found",
            {"sheet": name, "sheets": [s.title for s in workbook.worksheets]},
        )
    return sheet


def check_sheet_name(name: str) -> None:
    if (
        len(name) > 31
        or SHEET_NAME_FORBIDDEN.search(name)
        or name[:1] == "'"
        or name[-1:] == "'"
    ):
        raise invalid(
            "Invalid sheet name",
            {
                "sheet": name,
                "reason": "31 characters at most, without \\ / * ? : [ ] "
                "or a leading or trailing '",
            },
        )


def column_letters(column: int) -> str:
    letters = ""
    while column > 0:
        column, remainder = divmod(column - 1, 26)
        letters = chr(65 + remainder) + letters
    return letters


def address(row: int, column: int) -> str:
    return f"{column_letters(column)}{row}"


def parse_cell(text: str) -> tuple[int, int]:
    match = re.fullmatch(r"([A-Za-z]{1,3})([1-9][0-9]{0,6})", text)
    column = 0
    for ch in match.group(1).upper() if match else "":
        column = column * 26 + ord(ch) - 64
    row = int(match.group(2)) if match else 0
    if not match or column > MAX_COLUMN or row > MAX_ROW:
        raise invalid("Invalid cell reference", {"cell": text, "example": "B2"})
    return row, column


def used_extent(sheet: Worksheet) -> tuple[int, int]:
    """The last row and column that hold a value; zeros for an empty sheet."""
    last_row = last_column = 0
    # The stored cells only: max_row also counts cells that are merely formatted.
    for (row, column), cell in sheet._cells.items():
        if isinstance(cell, MergedCell) or cell.value is None:
            continue
        last_row, last_column = max(last_row, row), max(last_column, column)
    return last_row, last_column


def cell_value(sheet: Worksheet, row: int, column: int) -> Any:
    """A cell as plain JSON. Formulas come back as text and are never calculated."""
    # Look up without creating the cell.
    cell = sheet._cells.get((row, column))
    if cell is None or isinstance(cell, MergedCell):
        return None
    value = cell.value
    if isinstance(value, datetime.datetime):
        return value.strftime("%Y-%m-%dT%H:%M:%S")
    if isinstance(value, datetime.date):
        return value.strftime("%Y-%m-%dT00:00:00")
    if isinstance(value, datetime.time):
        return value.strftime("%H:%M:%S")
    if isinstance(value, datetime.timedelta):
        return str(value)
    if value is None or isinstance(value, str | int | float | bool):
        return value
    text = getattr(value, "text", None)  # array formula
    return str(text) if text is not None else str(value)


class Formula(str):
    """A value the caller asked to store as a formula."""


def prepare_rows(
    rows: Any, name: str, allow_formulas: bool, parse_values: bool
) -> list[list[Any]]:
    """Validate a table before anything is changed, and return the value to store in each cell."""
    label = f"Invalid {name}"
    if (
        not isinstance(rows, list)
        or not rows
        or not all(isinstance(r, list) for r in rows)
    ):
        raise invalid(label, {"reason": f"{name} must be a list of rows, each a list"})
    cells = sum(len(r) for r in rows)
    if cells == 0 or cells > MAX_CELLS:
        raise invalid(label, {"cells": cells, "maxCells": MAX_CELLS})

    def convert(value: Any) -> Any:
        if value is None or value == "":
            return None
        if isinstance(value, bool | int) or (
            isinstance(value, float) and math.isfinite(value)
        ):
            return value
        if not isinstance(value, str):
            raise invalid(
                label, {"reason": "a cell is text, a number, true, false or null"}
            )
        if len(value) > MAX_TEXT:
            raise invalid(
                label, {"reason": f"a cell holds {MAX_TEXT} characters at most"}
            )
        if value.startswith("="):
            if not allow_formulas:
                raise invalid(
                    "Formulas are not allowed",
                    {
                        "value": value[:80],
                        "reason": "set allowFormulas to write a value that starts with =",
                    },
                )
            return Formula(value)
        if parse_values:
            if value in ("true", "false"):
                return value == "true"
            # Leading zeros and long digit strings are identifiers, so they stay text.
            if NUMBER.fullmatch(value) and len(re.sub(r"[^0-9]", "", value)) <= 15:
                return float(value) if "." in value else int(value)
        return value

    return [[convert(v) for v in row] for row in rows]


def write_rows(
    sheet: Worksheet, row: int, column: int, rows: list[list[Any]]
) -> tuple[str, int]:
    """Put rows on the sheet with their first cell at (row, column); return range and cell count."""
    width = max(max(len(r) for r in rows), 1)
    end_row, end_column = row + len(rows) - 1, column + width - 1
    if end_row > MAX_ROW or end_column > MAX_COLUMN:
        raise invalid("Range is outside the sheet", {"start": address(row, column)})
    written = 0
    for r, values in enumerate(rows):
        for c, value in enumerate(values):
            cell = sheet.cell(row=row + r, column=column + c)
            if isinstance(cell, MergedCell):
                raise invalid(
                    "Cell is part of a merged range",
                    {
                        "cell": address(row + r, column + c),
                        "reason": "write to its first cell",
                    },
                )
            cell.value = str(value) if isinstance(value, Formula) else value
            written += 1
    return f"{address(row, column)}:{address(end_row, end_column)}", written
