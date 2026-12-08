"""Shared by the spreadsheet tools.

Mirrors: typescript/packages/spreadsheet/tools/shared/workbook.ts
"""

from __future__ import annotations

import contextlib
import datetime
import io
import math
import os
import re
import sys
import threading
import uuid
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import MergedCell
from openpyxl.worksheet.worksheet import Worksheet

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

from ._calculate import Calculated, recalculate, report, shown
from ._formula_functions import FUNCTIONS
from ._formula_parse import (
    Node,
    Unsupported,
    from_file_formula,
    malformed,
    parse_formula,
    to_file_formula,
)
from ._xlsx_file import Content, DateValue, Formula, SheetXml, XlsxFile, from_file_text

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


def read_bytes(resolved: Path) -> bytes:
    """The bytes of a workbook, after checking that it is there and not too large to open."""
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
    return data


def load(resolved: Path, data: bytes | None = None) -> Workbook:
    data = read_bytes(resolved) if data is None else data
    try:
        workbook = load_workbook(io.BytesIO(data))
    except Exception:
        raise _not_a_workbook(resolved) from None
    if not workbook.worksheets:
        raise _not_a_workbook(resolved)
    return workbook


def open_parts(resolved: Path, data: bytes) -> XlsxFile:
    try:
        return XlsxFile(data)
    except Exception:
        raise _not_a_workbook(resolved) from None


_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


@contextlib.contextmanager
def one_at_a_time(resolved: Path) -> Iterator[None]:
    """Run changes to one file one after another. Agents often send several calls at once, and
    two that read the file together would each save over the other. Nothing inside may await."""
    key = str(resolved) if sys.platform == "linux" else str(resolved).lower()
    with _locks_guard:
        lock = _locks.setdefault(key, threading.Lock())
    with lock:
        yield


def _check_unchanged(resolved: Path, before: bytes | None) -> None:
    """Stop if another program changed the file after it was read."""
    now = resolved.read_bytes() if resolved.is_file() else None
    if now != before:
        raise fail(
            "The workbook changed while it was being edited",
            ErrorCode.EXECUTION_FAILED,
            {
                "filePath": str(resolved),
                "reason": "Another program changed it, so nothing was written. "
                "Read it again, then retry.",
            },
        )


def save_bytes(data: bytes, resolved: Path, before: bytes | None) -> None:
    """Write beside the target and rename, so a failed save does not leave a broken file."""
    _check_unchanged(resolved, before)
    temporary = resolved.with_name(f"{resolved.name}.{uuid.uuid4()}.tmp")
    try:
        with open(temporary, "xb") as handle:
            handle.write(data)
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


RANGE_HELP = "Write a range as A1:C20, one cell as B2, whole columns as A:C, whole rows as 2:5 or a column from a row down as B2:B."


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
    # B2:B reads from B2 down, as far as the data goes.
    if (
        len(parts) == 2
        and re.fullmatch(r"[A-Za-z]{1,3}[1-9][0-9]{0,6}", first)
        and re.fullmatch(r"[A-Za-z]{1,3}", second)
    ):
        from_row, from_column = parse_cell(first)
        start, end = sorted((from_column, parse_cell(f"{second}1")[1]))
        return Range(sheet, from_row, None, start, end)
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
    """A cell as plain JSON. Formulas come back as text. Text that merely
    starts with = comes back with a leading ', so that writing it again does not make a formula."""
    # Look up without creating the cell.
    cell = sheet._cells.get((row, column))
    if cell is None or isinstance(cell, MergedCell):
        return None
    value = _plain_value(cell.value)
    # openpyxl does not decode the _x000B_ form in which a file holds some characters.
    if cell.data_type != "f" and isinstance(value, str):
        value = from_file_text(value)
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


DATE = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2}))?)?"
)
TIME = re.compile(r"([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])")
# 1 March 1900: Excel counts the days before it wrongly.
FIRST_DATE = datetime.datetime(1900, 3, 1)


def date_value(text: str) -> DateValue | None:
    """ISO dates and times become real ones, so that Excel can sort and calculate with them."""
    time = TIME.fullmatch(text)
    if time:
        seconds = int(time[1]) * 3600 + int(time[2]) * 60 + int(time[3])
        return DateValue(seconds / 86_400, "hh:mm:ss")
    match = DATE.fullmatch(text)
    if not match:
        return None
    try:
        moment = datetime.datetime(*(int(v or 0) for v in match.groups()))
    except ValueError:
        return None
    if moment < FIRST_DATE:
        return None
    days = (moment - datetime.datetime(1899, 12, 30)).total_seconds() / 86_400
    return DateValue(days, "yyyy-mm-dd" if match[4] is None else "yyyy-mm-dd hh:mm:ss")


# IF and its relatives choose what to calculate, so they are not in the table of functions.
CHOOSERS = {
    "IF": (2, 3),
    "IFERROR": (2, 2),
    "IFNA": (2, 2),
    "IFS": (2, 254),
    "SWITCH": (3, 254),
    "CHOOSE": (2, 255),
}


def _wrong_arguments(node: Node) -> str | None:
    """A function given more or fewer arguments than it takes, which Excel refuses to open."""
    what = node[0]
    if what == "call":
        name, args = node[1], node[2]
        arity = CHOOSERS.get(name)
        if arity is None and name in FUNCTIONS:
            arity = (FUNCTIONS[name].least, FUNCTIONS[name].most)
        if arity and not arity[0] <= len(args) <= arity[1]:
            return f"{name} has the wrong number of arguments"
        return next(filter(None, map(_wrong_arguments, args)), None)
    if what == "binary":
        return _wrong_arguments(node[2]) or _wrong_arguments(node[3])
    return _wrong_arguments(node[2]) if what == "unary" else None


_HALF_OPEN = (
    re.compile(r"(?<![A-Za-z0-9_.])\$?[A-Z]{1,3}\$?[0-9]+:\$?[A-Z]{1,3}(?![A-Za-z0-9_.$(!\[])", re.IGNORECASE),
    re.compile(r"(?<![A-Za-z0-9_.$!:])\$?[A-Z]{1,3}:\$?[A-Z]{1,3}\$?[0-9]+(?![A-Za-z0-9_])", re.IGNORECASE),
)


def formula_problem(formula: str) -> str | None:
    # Excel reads the lone column as a name and shows #NAME?.
    bare = re.sub(r""""(?:[^"]|"")*"|'(?:[^']|'')*'""", "s", formula)
    if any(pattern.search(bare) for pattern in _HALF_OPEN):
        return (
            "Excel has no range with only one row number, such as B2:B. Name the last row, "
            "as in B2:B100, or take the whole column, B:B"
        )
    try:
        return _wrong_arguments(parse_formula(formula))
    except Unsupported:
        # Not calculated here is fine; not a formula at all is not.
        return malformed(formula)


def prepare_rows(
    rows: Any, name: str, allow_formulas: bool, parse_values: bool
) -> list[list[Content]]:
    """Validate a table before anything is changed, and return the value to store in each cell."""
    label = f"Invalid {name}"
    example = '[["Item","Qty"],["Pen","12"]]'
    if not isinstance(rows, list) or not rows or not all(isinstance(r, list) for r in rows):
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

    def convert(value: Any, where: str) -> Content:
        if value is None or value == "":
            return None
        if isinstance(value, bool | int) or (isinstance(value, float) and math.isfinite(value)):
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
            return value[1:]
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
            formula = value[1:]
            problem = formula_problem(formula)
            if problem:
                raise invalid(
                    "Invalid formula",
                    {
                        "reason": f"{where}: {value} is not a valid formula ({problem}), "
                        "so nothing was written."
                    },
                )
            return Formula(to_file_formula(formula))
        if parse_values:
            if value.lower() in ("true", "false"):
                return value.lower() == "true"
            # Leading zeros and long digit strings are identifiers, so they stay text.
            if NUMBER.fullmatch(value) and len(re.sub(r"[^0-9]", "", value)) <= 15:
                return float(value) if "." in value else int(value)
            return date_value(value) or value
        return value

    return [
        [convert(v, f"Row {r + 1}, column {c + 1} of {name}") for c, v in enumerate(row)]
        for r, row in enumerate(rows)
    ]


def _check_target(
    sheet: Worksheet | None,
    parts: SheetXml,
    row: int,
    column: int,
    rows: list[list[Content]],
) -> set[str]:
    """Refuse writes that Excel itself would not allow, before anything is changed. Returns the
    cells to leave alone."""
    covered: set[str] = set()
    tables = parts.tables()
    for r, values in enumerate(rows):
        for c, value in enumerate(values):
            at_row, at_column = row + r, column + c
            here = address(at_row, at_column)
            cell = sheet._cells.get((at_row, at_column)) if sheet is not None else None
            if isinstance(cell, MergedCell):
                # Nothing to write over a covered cell is harmless.
                if value is None:
                    covered.add(here)
                    continue
                assert sheet is not None
                master = next((m for m in sheet.merged_cells.ranges if here in m), None)
                first = address(master.min_row, master.min_col) if master else here
                raise invalid(
                    "Cell is part of a merged range",
                    {
                        "cell": here,
                        "reason": f"{here} is merged into {first}. Write to {first} instead.",
                    },
                )
            array = parts.array_at(at_row, at_column)
            if array and (array.row1, array.column1) != (array.row2, array.column2):
                block = (
                    f"{address(array.row1, array.column1)}:{address(array.row2, array.column2)}"
                )
                raise invalid(
                    "Cell is part of an array formula",
                    {
                        "cell": here,
                        "reason": f"{here} is part of one array formula that fills {block}, "
                        "which cannot be changed in parts. Write outside that block.",
                    },
                )
            table = next(
                (
                    t
                    for t in tables
                    if t.header
                    and t.ref.row1 == at_row
                    and t.ref.column1 <= at_column <= t.ref.column2
                ),
                None,
            )
            if table and ("" if value is None else str(value)) != str(
                parts.value(at_row, at_column) or ""
            ):
                raise invalid(
                    "Cell is a table heading",
                    {
                        "cell": here,
                        "reason": f'{here} is a column heading of the table "{table.name}". '
                        "Renaming it would damage the table, so nothing was written.",
                    },
                )
    return covered


_MAX_OVERWRITTEN = 20
_KEPT = object()


def _replaced(file: XlsxFile, sheet: SheetXml, row: int, column: int, content: Content) -> Any:
    """What a cell holds that writing `content` would replace, or _KEPT if nothing is lost."""
    formula = sheet.formula(row, column)
    if formula is not None:
        if isinstance(content, Formula) and content.formula == formula.text:
            return _KEPT
        return f"={from_file_formula(formula.text)}"
    value = sheet.value(row, column)
    if value is None or value == "":
        return _KEPT
    if isinstance(content, DateValue):
        same = not isinstance(value, bool) and content.date == value
    else:
        # True and 1 are different cells, though Python calls them equal.
        same = isinstance(content, bool) == isinstance(value, bool) and content == value
    return _KEPT if same else shown(file, sheet.name, row, column, value)


def _refuse_circles(
    file: XlsxFile, calculated: list[Calculated], sheet: str, written: set[str]
) -> None:
    """A formula that reads itself shows no result in Excel, only a warning, so refuse it."""
    if file.iterates:
        return
    cells = [
        address(c.row, c.column)
        for c in calculated
        if c.sheet == sheet
        and address(c.row, c.column) in written
        and c.result.unsupported == "circular reference"
    ]
    if not cells:
        return
    column = cells[0].rstrip("0123456789")
    row = int(cells[0][len(column) :])
    above = f" If it totals the cells above, end its range at {column}{row - 1}." if row > 1 else ""
    raise invalid(
        "Circular reference",
        {
            "cells": cells,
            "reason": f"The formula in {cells[0]} would read {cells[0]} itself, directly or "
            "through other cells, so nothing was written. Let it read only cells that do not "
            f"depend on it.{above}",
        },
    )


def commit_rows(
    resolved: Path,
    data: bytes,
    workbook: Workbook | None,
    sheet_name: str,
    row: int,
    column: int,
    rows: list[list[Content]],
    grow_tables: bool = False,
    is_new: bool = False,
) -> dict[str, Any]:
    """Put rows on a sheet with their first cell at (row, column), calculate the formulas and
    save. Only the cells written and the formula results change; everything else in the file
    stays as it was."""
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
    file = open_parts(resolved, data)
    exists = any(name.lower() == sheet_name.lower() for name, _ in file.sheets())
    sheet = file.sheet(sheet_name) if exists else file.add_sheet(sheet_name)
    covered = _check_target(
        sheet_by_name(workbook, sheet.name) if workbook is not None else None,
        sheet,
        row,
        column,
        rows,
    )

    formulas: set[str] = set()
    overwritten: dict[str, Any] = {}
    overwritten_count = 0
    written = 0
    for r, values in enumerate(rows):
        for c, value in enumerate(values):
            here = address(row + r, column + c)
            if here in covered:
                continue
            if isinstance(value, DateValue) and file.date1904 and value.date >= 1:
                value = DateValue(value.date - 1462, value.format)
            lost = _replaced(file, sheet, row + r, column + c, value)
            if lost is not _KEPT:
                if overwritten_count < _MAX_OVERWRITTEN:
                    overwritten[here] = lost
                overwritten_count += 1
            sheet.set(row + r, column + c, value)
            if isinstance(value, Formula):
                formulas.add(here)
            written += 1
    if grow_tables:
        for table in sheet.tables():
            under = table.ref.row2 == row - 1 and not table.totals
            if under and column <= table.ref.column2 and end_column >= table.ref.column1:
                sheet.grow_table(table.part, end_row)
    sheet.update_dimension()

    outcome: dict[str, Any] = {}
    if any(file.sheet(name).formula_cells() for name, _ in file.sheets()):
        file.recalculate_on_open()
        calculated = recalculate(file)
        _refuse_circles(file, calculated, sheet.name, formulas)
        outcome = report(file, calculated, sheet.name, formulas)
    save_bytes(file.to_bytes(), resolved, None if is_new else data)
    if overwritten_count:
        outcome = {
            "overwritten": overwritten,
            "overwrittenCount": overwritten_count,
            **outcome,
        }
    return {
        "range": f"{address(row, column)}:{address(end_row, end_column)}",
        "cellsWritten": written,
        **outcome,
    }


def blank_workbook(sheet: str) -> bytes:
    """An empty workbook with one sheet, ready to be written into."""
    workbook = Workbook()
    workbook.worksheets[0].title = sheet
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()
