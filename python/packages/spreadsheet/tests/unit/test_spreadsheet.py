"""Spreadsheet tools. Keep in step with typescript/packages/spreadsheet/test/unit."""

from __future__ import annotations

import datetime
import re
import zipfile
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from openpyxl import Workbook, load_workbook
from openpyxl.cell.rich_text import CellRichText

from matimo import Matimo
from matimo.errors import ErrorCode, MatimoError
from matimo_spreadsheet import get_tools_path


async def _approve(request: object) -> bool:
    return True


@pytest_asyncio.fixture()
async def matimo() -> Any:
    instance = await Matimo.init(
        get_tools_path(), log_level="error", on_approval=_approve
    )
    yield instance
    await instance.close()


@pytest.fixture()
def book(tmp_path: Path) -> str:
    folder = tmp_path / "with space"
    folder.mkdir()
    return str(folder / "book.xlsx")


async def _write(matimo: Matimo, book: str, values: Any, **extra: Any) -> Any:
    return await matimo.execute(
        "spreadsheet_write_range", {"filePath": book, "values": values, **extra}
    )


async def _read(matimo: Matimo, book: str, **extra: Any) -> Any:
    return await matimo.execute("spreadsheet_read_range", {"filePath": book, **extra})


async def _sheets(matimo: Matimo, book: str) -> Any:
    return (await matimo.execute("spreadsheet_list_sheets", {"filePath": book}))[
        "sheets"
    ]


async def _code(awaitable: Any) -> ErrorCode:
    with pytest.raises(MatimoError) as caught:
        await awaitable
    return caught.value.code


@pytest.mark.asyncio
async def test_creates_a_workbook_converting_numbers_and_booleans(
    matimo: Matimo, book: str
) -> None:
    result = await _write(
        matimo,
        book,
        [
            ["Item", "Qty", "Ok", "Code", "Id", "Price"],
            ["Pen", "12", "true", "00123", "1234567890123456", "1.50"],
            ["Ink", 3, False, "", None, -2.5],
        ],
    )
    assert result["sheet"] == "Sheet1"
    assert (result["range"], result["cellsWritten"], result["created"]) == (
        "A1:F3",
        18,
        True,
    )
    assert (await _read(matimo, book))["rows"] == [
        ["Item", "Qty", "Ok", "Code", "Id", "Price"],
        ["Pen", 12, True, "00123", "1234567890123456", 1.5],
        ["Ink", 3, False, None, None, -2.5],
    ]


@pytest.mark.asyncio
async def test_keeps_text_when_parse_values_is_false(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["12", "true"]], parseValues=False)
    assert (await _read(matimo, book))["rows"] == [["12", "true"]]


@pytest.mark.asyncio
async def test_refuses_formulas_unless_allowed(matimo: Matimo, book: str) -> None:
    assert await _code(_write(matimo, book, [["=1+1"]])) == ErrorCode.INVALID_PARAMETER
    assert not Path(book).exists()
    await _write(matimo, book, [["2", "=A1*2"]], allowFormulas=True)
    assert (await _read(matimo, book))["rows"] == [[2, "=A1*2"]]
    append = matimo.execute(
        "spreadsheet_append_rows", {"filePath": book, "rows": [["=cmd"]]}
    )
    assert await _code(append) == ErrorCode.INVALID_PARAMETER
    assert (await _read(matimo, book))["rows"] == [[2, "=A1*2"]]


@pytest.mark.asyncio
async def test_writes_at_a_start_cell_and_into_a_new_sheet(
    matimo: Matimo, book: str
) -> None:
    await _write(matimo, book, [["keep"]])
    written = await _write(matimo, book, [["x"]], sheet="Second", startCell="B3")
    assert (written["range"], written["created"]) == ("B3:B3", False)
    assert await _sheets(matimo, book) == [
        {"name": "Sheet1", "rows": 1, "columns": 1, "header": ["keep"]},
        {"name": "Second", "rows": 3, "columns": 2, "header": [None, None]},
    ]
    assert (await _read(matimo, book))["rows"] == [["keep"]]
    assert (await _read(matimo, book, sheet="second"))["rows"] == [
        [None, None],
        [None, None],
        [None, "x"],
    ]


@pytest.mark.asyncio
async def test_appends_after_the_last_row_with_data(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["h"], ["1"]])
    result = await matimo.execute(
        "spreadsheet_append_rows", {"filePath": book, "rows": [["2"], ["3"]]}
    )
    assert (result["range"], result["rowsAppended"]) == ("A3:A4", 2)
    assert (await _read(matimo, book))["rows"] == [["h"], [1], [2], [3]]


@pytest.mark.asyncio
async def test_clearing_a_cell_shrinks_the_used_range(
    matimo: Matimo, book: str
) -> None:
    await _write(matimo, book, [["a", "b"]])
    await _write(matimo, book, [[""]], startCell="B1")
    assert (await _sheets(matimo, book))[0]["columns"] == 1


@pytest.mark.asyncio
async def test_reads_a_range_and_reports_truncation(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["1", "2"], ["3", "4"], ["5", "6"]])
    part = await _read(matimo, book, range="B2:A1")
    assert (part["range"], part["rows"], part["truncated"]) == (
        "A1:B2",
        [[1, 2], [3, 4]],
        False,
    )
    cut = await _read(matimo, book, maxRows=1)
    assert (cut["range"], cut["rowCount"], cut["truncated"]) == ("A1:B1", 1, True)
    assert (await _read(matimo, book, range="C9"))["rows"] == [[None]]


@pytest.mark.asyncio
async def test_returns_dates_and_rich_text_as_text(matimo: Matimo, book: str) -> None:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet["A1"] = datetime.datetime(2026, 1, 2, 3, 4, 5)
    sheet["B1"] = CellRichText(["a", "b"])
    sheet.merge_cells("C1:D1")
    sheet["C1"] = "merged"
    workbook.save(book)
    assert (await _read(matimo, book))["rows"] == [
        ["2026-01-02T03:04:05", "ab", "merged"]
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tool", "params"),
    [
        ("spreadsheet_read_range", {"sheet": "nope"}),
        ("spreadsheet_read_range", {"range": "A0"}),
        ("spreadsheet_read_range", {"range": "A1:B2:C3"}),
        ("spreadsheet_read_range", {"range": "XFE1"}),
        ("spreadsheet_read_range", {"maxRows": 0}),
        ("spreadsheet_write_range", {"values": []}),
        ("spreadsheet_write_range", {"values": ["a"]}),
        ("spreadsheet_write_range", {"values": [[{}]]}),
        ("spreadsheet_write_range", {"values": [["x" * 32768]]}),
        ("spreadsheet_write_range", {"sheet": "a/b", "values": [["a"]]}),
        ("spreadsheet_write_range", {"startCell": "1A", "values": [["a"]]}),
    ],
)
async def test_rejects_bad_input(
    matimo: Matimo, book: str, tool: str, params: dict[str, Any]
) -> None:
    await _write(matimo, book, [["a"]])
    call = matimo.execute(tool, {"filePath": book, **params})
    assert await _code(call) == ErrorCode.INVALID_PARAMETER
    assert (await _read(matimo, book))["rows"] == [["a"]]


@pytest.mark.asyncio
async def test_rejects_other_files(matimo: Matimo, book: str, tmp_path: Path) -> None:
    csv = _read(matimo, str(tmp_path / "a.csv"))
    assert await _code(csv) == ErrorCode.INVALID_PARAMETER
    missing = _read(matimo, str(tmp_path / "missing.xlsx"))
    assert await _code(missing) == ErrorCode.FILE_NOT_FOUND
    Path(book).write_text("not a zip")
    assert await _code(_read(matimo, book)) == ErrorCode.INVALID_PARAMETER


@pytest.mark.asyncio
async def test_stays_inside_file_roots(
    matimo: Matimo, book: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    inside = tmp_path / "inside"
    inside.mkdir()
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(inside))
    assert await _code(_write(matimo, book, [["a"]])) == ErrorCode.POLICY_DENIED
    assert not Path(book).exists()


@pytest.mark.asyncio
async def test_reports_a_workbook_that_cannot_be_saved(
    matimo: Any, tmp_path: Path
) -> None:
    (tmp_path / "blocked").write_text("")
    with pytest.raises(MatimoError, match="Could not save the workbook"):
        await matimo.execute(
            "spreadsheet_write_range",
            {"filePath": str(tmp_path / "blocked" / "a.xlsx"), "values": [["x"]]},
        )


async def _message(awaitable: Any) -> str:
    with pytest.raises(MatimoError) as caught:
        await awaitable
    return str(caught.value)


@pytest.mark.asyncio
async def test_says_what_went_wrong_and_what_to_do(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["a"]])
    await _write(matimo, book, [["b"]], sheet="2026 Sales")
    assert await _message(_read(matimo, book, sheet="sales")) == (
        'Sheet not found. There is no sheet "sales". Sheets: "Sheet1", "2026 Sales". '
        "Use one of these names."
    )
    formula = await _message(_write(matimo, book, [["x", "=A1"]]))
    assert "Row 1, column 2 of values starts with =, so nothing was written." in formula
    assert "allowFormulas: true" in formula
    assert "single quote" in formula
    csv = str(Path(book).with_name("data.csv"))
    assert "with the read tool" in await _message(_read(matimo, csv))
    missing = str(Path(book).with_name("no.xlsx"))
    append = matimo.execute("spreadsheet_append_rows", {"filePath": missing, "rows": [["x"]]})
    assert "spreadsheet_write_range to create" in await _message(append)
    assert '"top": Write a range' in await _message(_read(matimo, book, range="top"))
    assert "Invalid range" in await _message(_read(matimo, book, range="A0"))


@pytest.mark.asyncio
async def test_reads_whole_columns_rows_and_a_named_sheet(matimo: Matimo, book: str) -> None:
    values = [["a", "b", "c"], ["1", "2", "3"], ["4", "5", "6"]]
    await _write(matimo, book, values, sheet="Bob's data")

    async def rows(**extra: Any) -> Any:
        return (await _read(matimo, book, **extra))["rows"]

    assert await rows(range="B:C") == [["b", "c"], [2, 3], [5, 6]]
    assert await rows(range="3:2") == [[1, 2, 3], [4, 5, 6]]
    assert await rows(range="'Bob''s data'!$B$2:$B$3") == [[2], [5]]
    assert await rows(range="Bob's data!A1", sheet="bob's data") == [["a"]]
    assert "Give one of them" in await _message(
        _read(matimo, book, range="Other!A1", sheet="Sheet1")
    )


@pytest.mark.asyncio
async def test_says_where_to_read_on(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["1"], ["2"], ["3"], ["4"], ["5"]])
    first = await _read(matimo, book, maxRows=2)
    assert (first["totalRows"], first["truncated"], first["nextRange"]) == (5, True, "A3:A5")
    rest = await _read(matimo, book, range=first["nextRange"])
    assert rest["rows"] == [[3], [4], [5]]
    assert "nextRange" not in rest
    assert "computed" not in rest


def _store_results(book: str, results: dict[str, str]) -> None:
    """Give formula cells the results Excel would have stored; openpyxl cannot."""
    with zipfile.ZipFile(book) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    xml = parts["xl/worksheets/sheet1.xml"].decode()
    for formula, value in results.items():
        xml, found = re.subn(
            rf"<f>{re.escape(formula)}</f>(<v\s*/>|<v></v>)",
            f"<f>{formula}</f><v>{value}</v>",
            xml,
        )
        assert found == 1, xml
    parts["xl/worksheets/sheet1.xml"] = xml.encode()
    with zipfile.ZipFile(book, "w") as archive:
        for name, data in parts.items():
            archive.writestr(name, data)


@pytest.mark.asyncio
async def test_gives_the_value_of_a_formula(matimo: Matimo, book: str) -> None:
    workbook = Workbook()
    sheet = workbook.active
    sheet.append([2, "=A1*2", "=A1*0"])
    sheet.append([None, "=A1*3"])
    workbook.save(book)
    _store_results(book, {"A1*2": "4", "A1*0": "0"})
    result = await _read(matimo, book)
    assert result["rows"] == [[2, "=A1*2", "=A1*0"], [None, "=A1*3", None]]
    assert result["computed"] == {"B1": 4, "C1": 0, "B2": 6}


@pytest.mark.asyncio
async def test_true_in_any_case_and_new_sheets(matimo: Matimo, book: str) -> None:
    created = await _write(matimo, book, [["TRUE", "False", "007"]])
    assert created["sheetCreated"] is True
    assert (await _read(matimo, book))["rows"] == [[True, False, "007"]]
    assert (await _write(matimo, book, [["x"]]))["sheetCreated"] is False


@pytest.mark.asyncio
async def test_text_after_a_leading_quote_stays_text(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["comment"]])
    added = await matimo.execute(
        "spreadsheet_append_rows", {"filePath": book, "rows": [["'=HYPERLINK(1)"]]}
    )
    assert added["header"] == ["comment"]
    cell = load_workbook(book).worksheets[0]["A2"]
    assert (cell.data_type, cell.value) == ("s", "=HYPERLINK(1)")
    read = await _read(matimo, book)
    assert read["rows"] == [["comment"], ["'=HYPERLINK(1)"]]
    assert "computed" not in read
    await _write(matimo, book, read["rows"])
    assert (await _read(matimo, book))["rows"] == read["rows"]
    assert load_workbook(book).worksheets[0]["A2"].data_type == "s"


@pytest.mark.asyncio
async def test_places_appended_values_under_their_headings(matimo: Matimo, book: str) -> None:
    await _write(matimo, book, [["Price", "Item", "Qty"], ["1", "Pen", "2"]])

    def append(rows: Any, **extra: Any) -> Any:
        return matimo.execute(
            "spreadsheet_append_rows", {"filePath": book, "rows": rows, **extra}
        )

    assert 'This sheet has the headings "Price", "Item", "Qty".' in await _message(
        append([["Ink", "4", "3"]])
    )
    await append([["Ink", "4"]], columns=["item", "QTY "])
    assert (await _read(matimo, book))["rows"][2] == [None, "Ink", 4]
    await append([["9", "Pad", "1"]], columns=[])
    assert (await _read(matimo, book))["rows"][3] == [9, "Pad", 1]
    assert 'No heading "Cost".' in await _message(append([["1"]], columns=["Cost"]))
    twice = append([["1", "2"]], columns=["Item", "item"])
    assert "Name each column once." in await _message(twice)
    short = append([["1", "2"]], columns=["Item"])
    assert "Row 1 has 2 values for 1 columns." in await _message(short)
    assert "columns is a list of headings." in await _message(
        append([["1"]], columns="Item")
    )
    assert len((await _read(matimo, book))["rows"]) == 4


@pytest.mark.asyncio
async def test_accepts_nothing_over_a_covered_cell(matimo: Matimo, book: str) -> None:
    workbook = Workbook()
    workbook.active["A1"] = "Draft"
    workbook.active.merge_cells("A1:C1")
    workbook.save(book)
    written = await _write(matimo, book, [["Final", None, ""]])
    assert written["cellsWritten"] == 1
    assert (await _read(matimo, book))["rows"] == [["Final"]]


@pytest.mark.asyncio
async def test_refuses_to_write_inside_a_merged_range(matimo: Matimo, book: str) -> None:
    workbook = Workbook()
    workbook.active["A1"] = "title"
    workbook.active.merge_cells("A1:B1")
    workbook.save(book)
    message = await _message(_write(matimo, book, [["x"]], startCell="B1"))
    assert "B1 is merged into A1. Write to A1 instead." in message
    assert (await _read(matimo, book))["rows"] == [["title"]]
