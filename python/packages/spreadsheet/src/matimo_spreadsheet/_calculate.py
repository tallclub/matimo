"""Calculates the formulas of an opened .xlsx file.

Mirrors: typescript/packages/spreadsheet/tools/shared/calculate.ts
"""

from __future__ import annotations

import datetime
import math
import re
from dataclasses import dataclass
from typing import Any

from ._formula import Calculator, Result, SourceCell
from ._formula_values import ExcelError, Scalar
from ._xlsx_file import XlsxFile, column_name

MAX_COMPUTED = 100
MAX_PROBLEMS = 20


class _Book:
    def __init__(self, file: XlsxFile) -> None:
        self.file = file
        self.sheets = [name for name, _ in file.sheets()]
        self.date1904 = file.date1904

    def cell(self, sheet: str, row: int, column: int) -> SourceCell | None:
        found = self.file.sheet(sheet)
        formula = found.formula(row, column)
        if formula:
            return SourceCell(
                formula=formula.text,
                unsupported="array formulas are not calculated" if formula.array else None,
            )
        value = found.value(row, column)
        return None if value is None else SourceCell(value=value)

    def extent(self, sheet: str) -> tuple[int, int]:
        return self.file.sheet(sheet).extent()

    def defined_name(self, name: str) -> str | None:
        return self.file.defined_name(name)

    def hidden(self, sheet: str, row: int) -> bool:
        return self.file.sheet(sheet).hidden(row)


def calculator_of(file: XlsxFile) -> Calculator:
    return Calculator(_Book(file))


def _iso_day(serial: float, date1904: bool) -> str:
    """A day number as ISO text, or as a time of day when it has no date."""
    days = serial + (1462 if date1904 and serial >= 1 else 0)
    moment = datetime.datetime(1899, 12, 30) + datetime.timedelta(
        seconds=math.floor(days * 86_400 + 0.5)
    )
    return moment.strftime("%H:%M:%S" if 0 <= serial < 1 else "%Y-%m-%dT%H:%M:%S")


def shown(file: XlsxFile, sheet: str, row: int, column: int, value: Scalar) -> Any:
    """A cell's value as JSON: dates as ISO text, errors as their code."""
    if isinstance(value, ExcelError):
        return value.code
    if isinstance(value, bool) or not isinstance(value, int | float):
        return value
    if 0 <= value < 2_958_466 and file.shows_date(file.sheet(sheet).style(row, column)):
        return _iso_day(value, file.date1904)
    # Whole numbers without a decimal point, as the TypeScript tools give them.
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e15:
        return int(value)
    return value


@dataclass
class Calculated:
    sheet: str
    row: int
    column: int
    result: Result
    before: Scalar  # what the file held for this cell before


def recalculate(file: XlsxFile) -> list[Calculated]:
    """Calculate every formula and store the results in the file, so that anything that reads it
    sees current values. A formula that cannot be calculated is left without a stored result,
    because an old one could now be wrong."""
    calculator = calculator_of(file)
    found: list[Calculated] = []
    for name, _ in file.sheets():
        sheet = file.sheet(name)
        for row, column in sheet.formula_cells():
            result = calculator.evaluate(name, row, column)
            found.append(Calculated(name, row, column, result, sheet.value(row, column)))
    for item in found:
        target = file.sheet(item.sheet)
        # The results of an array formula spread over cells this does not rewrite.
        if target.array_at(item.row, item.column):
            continue
        failed = item.result.unsupported is not None
        target.set_result(item.row, item.column, None if failed else item.result.value)
    return found


def report(
    file: XlsxFile, calculated: list[Calculated], target: str, written: set[str]
) -> dict[str, Any]:
    """What a change means for the formulas: the ones written, and others it broke."""
    computed: dict[str, Any] = {}
    errors: dict[str, str] = {}
    unknown: dict[str, str] = {}

    def is_new(item: Calculated) -> bool:
        return item.sheet == target and f"{column_name(item.column)}{item.row}" in written

    # The cells just written come first, so the limits never hide them.
    for item in sorted(calculated, key=lambda c: not is_new(c)):
        cell = f"{column_name(item.column)}{item.row}"
        quoted = item.sheet if re.fullmatch(r"[A-Za-z0-9_]+", item.sheet) else f"'{item.sheet}'"
        where = cell if item.sheet == target else f"{quoted}!{cell}"
        fresh = is_new(item)
        if item.result.unsupported is not None:
            if (fresh or item.before is not None) and len(unknown) < MAX_PROBLEMS:
                unknown[where] = item.result.unsupported
            continue
        value = item.result.value
        if fresh and len(computed) < MAX_COMPUTED:
            computed[where] = shown(file, item.sheet, item.row, item.column, value)
        already = isinstance(item.before, ExcelError) and not fresh
        if isinstance(value, ExcelError) and not already and len(errors) < MAX_PROBLEMS:
            errors[where] = value.code
    found: dict[str, Any] = {}
    if computed:
        found["computed"] = computed
    if errors:
        found["formulaErrors"] = errors
    if unknown:
        found["notCalculated"] = unknown
    return found
