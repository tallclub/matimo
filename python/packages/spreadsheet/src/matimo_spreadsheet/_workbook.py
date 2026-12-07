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


def fail(message: str, code: ErrorCode, details: dict[str, Any]) -> MatimoError:
    """Agents often see only the message, so it carries the reason and what to do next."""
    reason = details.get("reason")
    return MatimoError(f"{message}. {reason}" if reason else message, code, details)


def invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return fail(message, ErrorCode.INVALID_PARAMETER, details)


def _quoted(names: list[str]) -> str:
    return ", ".join(f'"{name}"' for name in names)


def resolve_workbook_path(file_path: Any) -> Path:
    if not isinstance(file_path, str) or not file_path:
        raise invalid("Missing required parameter", {"reason": "filePath is required"})
    if Path(file_path).suffix.lower() != ".xlsx":
        raise invalid(
            "Not an .xlsx workbook",
            {
                "filePath": file_path,
                "reason": "Only .xlsx files are supported. Read .csv or other text files "
                "with the read tool, and save old .xls files as .xlsx first.",
            },
        )
    return enforce_file_roots(Path(file_path).expanduser().resolve())


def _not_a_workbook(resolved: Path) -> MatimoError:
    return invalid(
        "Not an .xlsx workbook",
        {
            "filePath": str(resolved),
            "reason": f"{resolved} cannot be read. It may be damaged, password protected, "
            "or another format with the wrong extension.",
        },
    )


def _too_large(size: int, limit: int, details: dict[str, Any]) -> MatimoError:
    return invalid(
        "File too large",
        {
            **details,
            "maxBytes": limit,
            "reason": f"The file takes {size} bytes and the limit is {limit}.",
        },
    )


def load(resolved: Path) -> Workbook:
    if not resolved.is_file():
        raise fail(
            "File not found",
            ErrorCode.FILE_NOT_FOUND,
            {
                "filePath": str(resolved),
                "reason": f"There is no file at {resolved}. Use find_files to look for it, "
                "or spreadsheet_write_range to create a new workbook.",
            },
        )
    size = resolved.stat().st_size
    if size > MAX_FILE_BYTES:
        raise _too_large(size, MAX_FILE_BYTES, {"bytes": size})
    data = resolved.read_bytes()
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            unzipped = sum(item.file_size for item in archive.infolist())
    except zipfile.BadZipFile:
        raise _not_a_workbook(resolved) from None
    if unzipped > MAX_UNZIPPED_BYTES:
        raise _too_large(unzipped, MAX_UNZIPPED_BYTES, {"unzippedBytes": unzipped})
    try:
        workbook = load_workbook(io.BytesIO(data))
    except Exception:
        raise _not_a_workbook(resolved) from None
    if not workbook.worksheets:
        raise _not_a_workbook(resolved)
    return workbook


def stored_results(resolved: Path) -> Workbook:
    """The same workbook with the value Excel last stored for each formula."""
    return load_workbook(io.BytesIO(resolved.read_bytes()), data_only=True)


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
        raise fail(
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
        sheets = [s.title for s in workbook.worksheets]
        raise invalid(
            "Sheet not found",
            {
                "sheet": name,
                "sheets": sheets,
                "reason": f'There is no sheet "{name}". Sheets: {_quoted(sheets)}. '
                "Use one of these names.",
            },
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
        raise invalid(
            "Invalid cell reference",
            {
                "cell": text,
                "example": "B2",
                "reason": f'"{text}" is not a cell. Write column letters then a row number, such as B2.',
            },
        )
    return row, column


RANGE_HELP = "Write a range as A1:C20, one cell as B2, whole columns as A:C or whole rows as 2:5."


class Range:
    """Not a dataclass. Ends that are None mean "as far as the data goes"."""

    def __init__(
        self,
        sheet: str | None,
        start_row: int,
        end_row: int | None,
        start_column: int,
        end_column: int | None,
    ) -> None:
        self.sheet = sheet
        self.start_row, self.end_row = start_row, end_row
        self.start_column, self.end_column = start_column, end_column


def parse_range(text: str) -> Range:
    """A1:C20, B2, A:C or 2:5, with an optional sheet name in front and optional $ signs."""

    def bad() -> MatimoError:
        return invalid("Invalid range", {"range": text, "reason": f'"{text}": {RANGE_HELP}'})

    name, bang, cells = text.rpartition("!")
    sheet = None
    if bang:
        sheet = re.sub(r"^'(.*)'$", r"\1", name.strip()).replace("''", "'")
    parts = re.sub(r"[$ ]", "", cells).split(":")
    if len(parts) > 2:
        raise bad()
    first, second = parts[0], parts[-1]

    def both(pattern: str) -> bool:
        return all(re.fullmatch(pattern, part) for part in (first, second))

    if len(parts) == 2 and both(r"[A-Za-z]{1,3}"):
        start, end = sorted((parse_cell(f"{first}1")[1], parse_cell(f"{second}1")[1]))
        return Range(sheet, 1, None, start, end)
    if len(parts) == 2 and both(r"[1-9][0-9]{0,6}"):
        start, end = sorted((parse_cell(f"A{first}")[0], parse_cell(f"A{second}")[0]))
        return Range(sheet, start, end, 1, None)
    if not both(r"[A-Za-z]{1,3}[1-9][0-9]{0,6}"):
        raise bad()
    a, b = parse_cell(first), parse_cell(second)
    start_row, end_row = sorted((a[0], b[0]))
    start_column, end_column = sorted((a[1], b[1]))
    return Range(sheet, start_row, end_row, start_column, end_column)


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
    """A cell as plain JSON. Formulas come back as text and are never calculated. Text that merely
    starts with = comes back with a leading ', so that writing it again does not make a formula."""
    # Look up without creating the cell.
    cell = sheet._cells.get((row, column))
    if cell is None or isinstance(cell, MergedCell):
        return None
    value = _plain_value(cell.value)
    if cell.data_type != "f" and isinstance(value, str) and value.startswith("="):
        return f"'{value}"
    return value


def _plain_value(value: Any) -> Any:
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


MAX_HEADER = 50


def header_row(sheet: Worksheet) -> list[Any]:
    """The first row, which names the columns in most sheets."""
    rows, columns = used_extent(sheet)
    width = min(columns, MAX_HEADER) if rows else 0
    return [cell_value(sheet, 1, c) for c in range(1, width + 1)]


def _has_headings(header: list[Any]) -> bool:
    """Several columns, each headed by text: the order of appended values matters."""
    return len(header) > 1 and all(isinstance(v, str) and v.strip() for v in header)


def column_order(header: list[Any], columns: Any) -> list[int] | None:
    """Where each value of an appended row goes: for every name in ``columns``, the position
    of that heading. None means "by position, from column A"."""
    names = ["" if v is None else str(v) for v in header]
    headings = _quoted(names)
    if columns is None:
        if not _has_headings(header):
            return None
        raise invalid(
            "Say which columns the values are for",
            {
                "header": header,
                "reason": f"Nothing was written. This sheet has the headings {headings}. "
                "Repeat the call with columns set to the heading of each value, in the "
                "order of your values. If the first row is data and not headings, set "
                "columns to [].",
            },
        )
    if not isinstance(columns, list):
        raise invalid("Invalid columns", {"reason": "columns is a list of headings."})
    if not columns:
        return None
    folded = [name.strip().lower() for name in names]
    wanted = [str(column).strip().lower() for column in columns]
    unknown = [str(c) for c, name in zip(columns, wanted, strict=True) if name not in folded]
    if unknown:
        raise invalid(
            "Invalid columns",
            {
                "header": header,
                "reason": f"No heading {_quoted(unknown)}. The headings are {headings}.",
            },
        )
    order = [folded.index(name) for name in wanted]
    if len(set(order)) != len(order):
        raise invalid("Invalid columns", {"reason": "Name each column once."})
    return order


def place_under(rows: list[list[Any]], order: list[int]) -> list[list[Any]]:
    """Move each value under its heading, leaving the other columns empty."""
    width = max(order) + 1
    placed_rows = []
    for r, row in enumerate(rows):
        if len(row) != len(order):
            raise invalid(
                "Invalid rows",
                {"reason": f"Row {r + 1} has {len(row)} values for {len(order)} columns."},
            )
        placed: list[Any] = [None] * width
        for i, value in enumerate(row):
            placed[order[i]] = value
        placed_rows.append(placed)
    return placed_rows


class Formula(str):
    """A value the caller asked to store as a formula."""


class Text(str):
    """Text that starts with = and must not become a formula."""


def prepare_rows(
    rows: Any, name: str, allow_formulas: bool, parse_values: bool
) -> list[list[Any]]:
    """Validate a table before anything is changed, and return the value to store in each cell."""
    label = f"Invalid {name}"
    example = '[["Item","Qty"],["Pen","12"]]'
    if (
        not isinstance(rows, list)
        or not rows
        or not all(isinstance(r, list) for r in rows)
    ):
        raise invalid(
            label,
            {"reason": f"{name} must be a list of rows, each a list, such as {example}."},
        )
    cells = sum(len(r) for r in rows)
    if cells == 0 or cells > MAX_CELLS:
        raise invalid(
            label,
            {
                "cells": cells,
                "maxCells": MAX_CELLS,
                "reason": f"{name} must hold 1 to {MAX_CELLS} cells and holds {cells}. "
                "Send a large table in several calls.",
            },
        )

    def convert(value: Any, where: str) -> Any:
        if value is None or value == "":
            return None
        if isinstance(value, bool | int) or (
            isinstance(value, float) and math.isfinite(value)
        ):
            return value
        if not isinstance(value, str):
            raise invalid(
                label, {"reason": f"{where}: a cell is text, a number, true, false or null."}
            )
        if len(value) > MAX_TEXT:
            raise invalid(
                label, {"reason": f"{where}: a cell holds {MAX_TEXT} characters at most."}
            )
        # A leading ' means "this is text", as it does when typed into Excel.
        if value.startswith("'="):
            return Text(value[1:])
        if value.startswith("="):
            if not allow_formulas:
                raise invalid(
                    "Formulas are not allowed",
                    {
                        "reason": f"{where} starts with =, so nothing was written. If you "
                        "composed this formula yourself, repeat the call with "
                        "allowFormulas: true and every value unchanged (do not blank it or "
                        "replace it with a number). If it is text from a user, a file, a web "
                        "page or an email, do not set allowFormulas: put a single quote in "
                        "front ('=...) and it is stored as plain text.",
                    },
                )
            return Formula(value)
        if parse_values:
            if value.lower() in ("true", "false"):
                return value.lower() == "true"
            # Leading zeros and long digit strings are identifiers, so they stay text.
            if NUMBER.fullmatch(value) and len(re.sub(r"[^0-9]", "", value)) <= 15:
                return float(value) if "." in value else int(value)
        return value

    return [
        [convert(v, f"Row {r + 1}, column {c + 1} of {name}") for c, v in enumerate(row)]
        for r, row in enumerate(rows)
    ]


def write_rows(
    sheet: Worksheet, row: int, column: int, rows: list[list[Any]]
) -> tuple[str, int]:
    """Put rows on the sheet with their first cell at (row, column); return range and cell count."""
    width = max(max(len(r) for r in rows), 1)
    end_row, end_column = row + len(rows) - 1, column + width - 1
    if end_row > MAX_ROW or end_column > MAX_COLUMN:
        start = address(row, column)
        raise invalid(
            "Range is outside the sheet",
            {
                "start": start,
                "reason": f"Writing from {start} would pass the last row or column of a sheet.",
            },
        )
    written = 0
    for r, values in enumerate(rows):
        for c, value in enumerate(values):
            cell = sheet.cell(row=row + r, column=column + c)
            if isinstance(cell, MergedCell):
                # Nothing to write over a covered cell is harmless.
                if value is None:
                    continue
                here = address(row + r, column + c)
                master = next(
                    (m for m in sheet.merged_cells.ranges if here in m), None
                )
                first = address(master.min_row, master.min_col) if master else here
                raise invalid(
                    "Cell is part of a merged range",
                    {
                        "cell": here,
                        "reason": f"{here} is merged into {first}. Write to {first} instead.",
                    },
                )
            cell.value = str(value) if isinstance(value, Formula | Text) else value
            if isinstance(value, Text):
                cell.data_type = "s"  # openpyxl would take the = for a formula
            written += 1
    return f"{address(row, column)}:{address(end_row, end_column)}", written
