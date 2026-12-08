"""The formula engine. Keep in step with typescript/packages/spreadsheet/test/unit/formula.test.ts."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest
from matimo_spreadsheet._formula import Calculator, ExcelError, SourceCell
from matimo_spreadsheet._formula_parse import column_number, from_file_formula, to_file_formula

# One table for both SDKs. Expected values come from real Excel, except those marked "documented".
FIXTURE = json.loads(
    (
        Path(__file__).parents[5]
        / "typescript/packages/spreadsheet/test/fixtures/formula-cases.json"
    ).read_text(encoding="utf-8")
)


class MemoryBook:
    """A workbook held in memory: rows of values per sheet, plus single cells set by address."""

    date1904 = False

    def __init__(
        self,
        sheets: dict[str, list[list[Any]]],
        cells: dict[str, Any] | None = None,
        names: dict[str, str] | None = None,
        hidden: tuple[int, ...] = (),
    ) -> None:
        self.sheets = list(sheets)
        self.names = names or {}
        self.hidden_rows = hidden
        self.found: dict[tuple[str, int, int], SourceCell] = {}
        self.extents: dict[str, tuple[int, int]] = {}
        for sheet, rows in sheets.items():
            for r, row in enumerate(rows, 1):
                for c, value in enumerate(row, 1):
                    self.put(sheet, r, c, value)
        for address, value in (cells or {}).items():
            match = re.fullmatch(r"(?:(.+)!)?([A-Z]+)(\d+)", address)
            assert match
            self.put(match[1] or self.sheets[0], int(match[3]), column_number(match[2]), value)

    def put(self, sheet: str, row: int, column: int, value: Any) -> None:
        if value is None:
            return
        formula = isinstance(value, str) and value.startswith("=")
        self.found[(sheet, row, column)] = (
            SourceCell(formula=value[1:]) if formula else SourceCell(value=value)
        )
        last_row, last_column = self.extents.get(sheet, (0, 0))
        self.extents[sheet] = (max(last_row, row), max(last_column, column))

    def cell(self, sheet: str, row: int, column: int) -> SourceCell | None:
        return self.found.get((sheet, row, column))

    def extent(self, sheet: str) -> tuple[int, int]:
        return self.extents.get(sheet, (0, 0))

    def defined_name(self, name: str) -> str | None:
        return next((v for k, v in self.names.items() if k.lower() == name.lower()), None)

    def hidden(self, sheet: str, row: int) -> bool:
        return row in self.hidden_rows


def _plain(value: Any) -> Any:
    return value.code if isinstance(value, ExcelError) else value


def _evaluate(book: MemoryBook, sheet: str, address: str) -> Any:
    match = re.fullmatch(r"([A-Z]+)(\d+)", address)
    assert match
    return Calculator(book).evaluate(sheet, int(match[2]), column_number(match[1]))


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["formula"] for c in FIXTURE["cases"]])
def test_agrees_with_excel(case: dict[str, Any]) -> None:
    cells = {
        f"{letter}{i}": value
        for letter, values in FIXTURE["columns"].items()
        for i, value in enumerate(values, 1)
    }
    # One formula at a time, as Excel was asked.
    cells[case["cell"]] = case["formula"]
    result = _evaluate(
        MemoryBook(FIXTURE["sheets"], cells, FIXTURE["names"]), "Data", case["cell"]
    )
    if case.get("unsupported"):
        assert result.unsupported
        return
    assert result.unsupported is None
    value, expected = _plain(result.value), case["expected"]
    if isinstance(expected, bool) or not isinstance(expected, (int, float)):
        assert value == expected
        assert type(value) is type(expected)
    else:
        assert not isinstance(value, bool)
        assert value == pytest.approx(expected, rel=1e-9, abs=1e-12)


def _run(cells: dict[str, Any], at: str = "A1", hidden: tuple[int, ...] = ()) -> Any:
    return _evaluate(MemoryBook({"S": [], "My Data": [[5]]}, cells, hidden=hidden), "S", at)


def _value(cells: dict[str, Any], at: str = "A1", hidden: tuple[int, ...] = ()) -> Any:
    return _plain(_run(cells, at, hidden).value)


def _reason(cells: dict[str, Any], at: str = "A1") -> str:
    return _run(cells, at).unsupported or ""


def test_chain_longer_than_the_call_stack() -> None:
    cells: dict[str, Any] = {"A1": 1}
    for r in range(2, 20_001):
        cells[f"A{r}"] = f"=A{r - 1}+1"
    assert _value(cells, "A20000") == 20_000


def test_column_of_formulas_and_long_formula() -> None:
    cells: dict[str, Any] = {"B1": "=SUM(A1:A500)"}
    for r in range(1, 501):
        cells[f"A{r}"] = f"={r}*2"
    assert _value(cells, "B1") == 250_500
    assert _value({"A1": "=" + "+".join(["1"] * 450)}) == 450


def test_circular_references() -> None:
    assert "circular" in _reason({"A1": "=B1", "B1": "=A1"})
    assert "circular" in _reason({"A1": "=A1+1"})
    assert "circular" in _reason({"A1": "=SUM(A1:A3)"})
    assert "circular" in _reason({"A1": "=B1+1", "B1": "=C1", "C1": "=B1"})
    assert _value({"A1": "=IF(FALSE,B1,7)", "B1": "=A1"}) == 7


@pytest.mark.parametrize(
    ("formula", "said"),
    [
        ("=OFFSET(B1,1,0)", "OFFSET"),
        ('=INDIRECT("B1")', "INDIRECT"),
        ("=SUM(Table1[Qty])", "table"),
        ("=[1]Sheet1!A1", "external"),
        ("=B1:B3*2", "array formula"),
        ("=B1:B3", "block of cells"),
        ('=TEXT(1,"[$-409]h:mm")', "format"),
        ("=SUM(", "cut off"),
        ("=1+", "cut off"),
        ("=IFERROR(NOSUCH(1),0)", "NOSUCH"),
        ('="1/2/2025"+1', "date or time"),
        ("=" + "(" * 150 + "1" + ")" * 150, "nested"),
    ],
)
def test_does_not_guess(formula: str, said: str) -> None:
    assert said in _reason({"A1": formula, "B1": 1})


def test_dependency_on_an_uncalculated_cell() -> None:
    assert "RAND" in _reason({"A1": "=B1+1", "B1": "=RAND()"})


def test_other_sheets_and_subtotal() -> None:
    assert _value({"A1": "='My Data'!A1*2"}) == 10
    assert _value({"A1": "=Nowhere!A1"}) == "#REF!"
    cells = {"A1": 1, "A2": 2, "A3": "=SUBTOTAL(9,A1:A2)", "A4": 10}
    assert _value({**cells, "B1": "=SUBTOTAL(9,A1:A4)"}, "B1") == 13
    assert _value({**cells, "B1": "=SUBTOTAL(109,A1:A4)"}, "B1", (4,)) == 3
    assert _value({**cells, "B1": "=SUBTOTAL(9,A1:A4)"}, "B1", (4,)) == 13


def test_errors_blanks_and_text_length() -> None:
    assert _value({"A1": '=_xlfn.CONCAT("a","b")'}) == "ab"
    assert _value({"A1": "=Z99"}) == 0
    assert _value({"A1": "=SUM(B1:B2)", "B1": "=1/0", "B2": 1}) == "#DIV/0!"
    assert _value({"A1": "=COUNT(B1:B2)", "B1": "=1/0", "B2": 1}) == 1
    assert (
        _value({"A1": '=SUMPRODUCT(--ISNUMBER(SEARCH("a",B1:B3)))', "B1": "cat", "B2": "dog"}) == 1
    )
    assert _value({"A1": "=LEN(B1)", "B1": "a\U0001f600"}) == 3


def test_stops_a_formula_that_would_run_without_end() -> None:
    cells = {"A1": "=SUMPRODUCT((B:B=1)*(C:Z=1))", "B1048576": 1, "Z1": 1}
    assert "too" in _reason(cells)


def test_file_form_of_newer_functions() -> None:
    typed = '=XLOOKUP(A1,B:B,C:C)&"IFS("&SUM(IFS(D1,1))'
    stored = '=_xlfn.XLOOKUP(A1,B:B,C:C)&"IFS("&SUM(_xlfn.IFS(D1,1))'
    assert to_file_formula(typed) == stored
    assert to_file_formula(stored) == stored
    assert from_file_formula(stored) == typed
