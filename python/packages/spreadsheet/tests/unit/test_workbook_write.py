"""Writing without losing anything, and calculating formulas.

Keep in step with typescript/packages/spreadsheet/test/unit/workbook-write.test.ts.
"""

from __future__ import annotations

import asyncio
import datetime
import re
import shutil
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
from matimo_spreadsheet._formula_parse import malformed, shift_formula
from matimo_spreadsheet._workbook import commit_rows
from matimo_spreadsheet._xml import parse_xml, write_xml
from matimo_spreadsheet.tools.spreadsheet_append_rows.executor import run as append_rows
from matimo_spreadsheet.tools.spreadsheet_read_range.executor import run as read_range
from matimo_spreadsheet.tools.spreadsheet_write_range.executor import run as write_range
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font
from openpyxl.utils.datetime import CALENDAR_MAC_1904
from openpyxl.worksheet.formula import ArrayFormula

from matimo.errors import ErrorCode, MatimoError

# Made by Excel itself: a table, a chart, a picture, a comment and dragged-down formulas.
EXCEL_MADE = (
    Path(__file__).parents[5] / "typescript/packages/spreadsheet/test/fixtures/excel-made.xlsx"
)


@pytest.fixture
def book(tmp_path: Path) -> Path:
    return tmp_path / "book.xlsx"


def _part(path: Path, name: str) -> bytes | None:
    with zipfile.ZipFile(path) as archive:
        return archive.read(name) if name in archive.namelist() else None


async def _write(book: Path, values: list[list[Any]], **extra: Any) -> dict[str, Any]:
    return await write_range(
        {"filePath": str(book), "values": values, "allowFormulas": True, **extra}
    )


async def _read(book: Path, **extra: Any) -> dict[str, Any]:
    return await read_range({"filePath": str(book), **extra})


def _result(book: Path, address: str, sheet: str | None = None) -> Any:
    workbook = load_workbook(book, data_only=True)
    return (workbook[sheet] if sheet else workbook.worksheets[0])[address].value


@pytest.mark.asyncio
async def test_keeps_everything_it_did_not_change(book: Path) -> None:
    shutil.copyfile(EXCEL_MADE, book)
    added = await append_rows(
        {
            "filePath": str(book),
            "sheet": "Sales",
            "columns": ["Item", "Qty", "Price", "Total", "Day"],
            "rows": [
                ["Glue", "3", "100", "=B6*C6", "2026-05-25"],
                ["Tape", "7", "2", "=B7*C7", "2026-06-30"],
            ],
            "allowFormulas": True,
        }
    )
    assert added["range"] == "A6:E7"
    assert added["computed"] == {"D6": 300, "D7": 14}
    assert added["notCalculated"] == {"H4": "the function INDIRECT is not calculated"}
    # The first cell of a dragged-down formula: the others must keep theirs.
    await _write(book, [["=B2*C2*2"]], sheet="Sales", startCell="D2")

    result = await _read(book, sheet="Sales", range="D2:D7")
    assert result["rows"] == [
        ["=B2*C2*2"],
        ["=B3*C3"],
        ["=B4*C4"],
        ["=B5*C5"],
        ["=B6*C6"],
        ["=B7*C7"],
    ]
    assert result["computed"] == {"D2": 36, "D3": 20, "D4": 0, "D5": 4, "D6": 300, "D7": 14}
    summary = await _read(book, sheet="Summary of year")
    assert summary["computed"] == {"A1": 748, "A2": 57}

    for name in (
        "xl/charts/chart1.xml",
        "xl/drawings/drawing1.xml",
        "xl/comments1.xml",
        "xl/drawings/vmlDrawing1.vml",
        "xl/theme/theme1.xml",
        "xl/sharedStrings.xml",
        "xl/media/image1.png",
    ):
        assert _part(book, name) == _part(EXCEL_MADE, name), name
    # The table takes in the new rows, and Excel is asked to calculate again.
    assert b'ref="A1:E7"' in (_part(book, "xl/tables/table1.xml") or b"")
    assert b'fullCalcOnLoad="1"' in (_part(book, "xl/workbook.xml") or b"")
    assert _part(book, "xl/calcChain.xml") is None


@pytest.mark.asyncio
async def test_refuses_to_rename_a_table_heading(book: Path) -> None:
    shutil.copyfile(EXCEL_MADE, book)
    before = book.read_bytes()
    with pytest.raises(MatimoError, match='column heading of the table "SalesTable"'):
        await _write(book, [["Product"]], sheet="Sales", startCell="A1")
    assert book.read_bytes() == before
    # Writing the same heading again is no change.
    assert (await _write(book, [["Item"]], sheet="Sales"))["success"]


@pytest.mark.asyncio
async def test_reports_values_errors_and_what_it_could_not_calculate(book: Path) -> None:
    result = await _write(
        book,
        [
            ["2", "=A1*3", "=1/0", '=INDIRECT("A1")', "=SUM(A1:B1)"],
            ["=C1+1", '="a"&A1', "=A1>1", "=B2", "=Z9"],
        ],
    )
    assert result["computed"] == {
        "B1": 6,
        "C1": "#DIV/0!",
        "E1": 8,
        "A2": "#DIV/0!",
        "B2": "a2",
        "C2": True,
        "D2": "a2",
        "E2": 0,
    }
    assert result["formulaErrors"] == {"C1": "#DIV/0!", "A2": "#DIV/0!"}
    assert result["notCalculated"] == {"D1": "the function INDIRECT is not calculated"}
    assert _result(book, "B1") == 6


@pytest.mark.asyncio
async def test_keeps_stored_results_current_and_says_what_broke(book: Path) -> None:
    await _write(book, [["10", "2", "=A1/B1"]])
    await _write(book, [["=Sheet1!C1*100"]], sheet="Other sheet")
    assert _result(book, "A1", "Other sheet") == 500
    changed = await _write(book, [["0"]], sheet="Sheet1", startCell="B1")
    assert changed["formulaErrors"] == {"C1": "#DIV/0!", "'Other sheet'!A1": "#DIV/0!"}
    assert "computed" not in changed
    # An error that was already there is not news.
    again = await _write(book, [["x"]], sheet="Sheet1", startCell="D1")
    assert "formulaErrors" not in again


@pytest.mark.asyncio
async def test_gives_the_stored_value_of_a_formula_it_cannot_calculate(book: Path) -> None:
    await _write(book, [["1", '=INDIRECT("A1")']])
    # Stand in for Excel having stored a result.
    with zipfile.ZipFile(book) as archive:
        parts = {i.filename: archive.read(i) for i in archive.infolist()}
    sheet = "xl/worksheets/sheet1.xml"
    parts[sheet] = parts[sheet].replace(b"</f>", b"</f><v>7</v>")
    with zipfile.ZipFile(book, "w") as archive:
        for name, content in parts.items():
            archive.writestr(name, content)
    result = await _read(book)
    assert result["computed"] == {"B1": 7}
    assert result["notCalculated"] == {"B1": "the function INDIRECT is not calculated"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("formula", "said"),
    [
        ("=SUM(", "not closed"),
        ("=1+", "ends too early"),
        ("=IF(1)", "wrong number of arguments"),
        ("=ABS(1,2)", "wrong number of arguments"),
        ('="open', "quote"),
        ("=A1+*2", "side by side"),
        ("=)", "no opening bracket"),
        ("=", "nothing after"),
    ],
)
async def test_refuses_what_excel_could_not_open(book: Path, formula: str, said: str) -> None:
    with pytest.raises(MatimoError, match=said):
        await _write(book, [[formula]])
    assert not book.exists()


@pytest.mark.asyncio
async def test_accepts_a_formula_it_cannot_calculate_but_excel_can(book: Path) -> None:
    result = await _write(book, [["1", "=OFFSET(A1,0,0)", "=SUM(Table1[Qty])", "=SUMM(A1)"]])
    assert list(result["notCalculated"]) == ["B1", "C1", "D1"]


@pytest.mark.asyncio
async def test_stores_newer_functions_the_way_a_file_must(book: Path) -> None:
    await _write(book, [["1", '=IFS(A1=1,"one")']])
    assert b"_xlfn.IFS(" in (_part(book, "xl/worksheets/sheet1.xml") or b"")
    result = await _read(book)
    assert result["rows"] == [[1, '=IFS(A1=1,"one")']]
    assert result["computed"] == {"B1": "one"}


@pytest.mark.asyncio
async def test_stores_iso_dates_and_times_as_real_ones(book: Path) -> None:
    result = await _write(
        book,
        [["2026-01-05", "2026-03-15 14:30", "08:15:00", "=B1-A1", "=MONTH(A1)", "2026-02-30"]],
    )
    assert result["computed"]["E1"] == 1
    assert result["computed"]["D1"] == pytest.approx(69 + 14.5 / 24)
    assert (await _read(book))["rows"][0] == [
        "2026-01-05T00:00:00",
        "2026-03-15T14:30:00",
        "08:15:00",
        "=B1-A1",
        "=MONTH(A1)",
        "2026-02-30",
    ]
    # Columns that hold dates are widened, so Excel does not show ########.
    sheet = (_part(book, "xl/worksheets/sheet1.xml") or b"").decode()
    assert re.findall(r'<col min="(\d+)"[^>]*width="[\d.]+"', sheet) == ["1", "2", "3"]
    # Reading a date and writing it back keeps it a date.
    await _write(book, [["2026-01-06T00:00:00"]], startCell="A1")
    assert _result(book, "A1") == datetime.datetime(2026, 1, 6)
    await _write(book, [["2026-01-05"]], startCell="G1", parseValues=False)
    assert _result(book, "G1") == "2026-01-05"


@pytest.mark.asyncio
async def test_works_in_a_workbook_that_counts_from_1904(book: Path) -> None:
    workbook = Workbook()
    workbook.epoch = CALENDAR_MAC_1904
    workbook.worksheets[0].append(["x"])
    workbook.save(book)
    result = await _write(book, [["2026-01-05", "=YEAR(A2)", "=A2"]], startCell="A2")
    assert result["computed"]["B2"] == 2026
    assert (await _read(book, range="A2"))["rows"] == [["2026-01-05T00:00:00"]]


@pytest.mark.asyncio
async def test_keeps_the_look_of_a_cell_it_writes_into(book: Path) -> None:
    workbook = Workbook()
    sheet = workbook.worksheets[0]
    sheet["A1"] = 1
    sheet["A1"].number_format = "#,##0.00"
    sheet["A1"].font = Font(bold=True)
    sheet.column_dimensions["B"].font = Font(italic=True)
    workbook.save(book)
    await _write(book, [["5", "new"]])
    after = load_workbook(book).worksheets[0]
    assert after["A1"].number_format == "#,##0.00"
    assert after["A1"].font.bold
    assert after["B1"].font.italic


@pytest.mark.asyncio
async def test_refuses_to_change_part_of_an_array_formula(book: Path) -> None:
    workbook = Workbook()
    sheet = workbook.worksheets[0]
    sheet.append([1])
    sheet.append([2])
    sheet["B1"] = ArrayFormula("B1:B2", "=A1:A2*2")
    workbook.save(book)
    with pytest.raises(MatimoError) as error:
        await _write(book, [["9"]], startCell="B2")
    assert error.value.code == ErrorCode.INVALID_PARAMETER
    assert (await _write(book, [["9"]], startCell="A1"))["success"]


@pytest.mark.asyncio
async def test_keeps_awkward_text_exactly(book: Path) -> None:
    texts = ['<a & "b">', "it's\ttabbed\nand broken", "  spaced  ", "ctrl\x0bchar", "_x0041_"]
    await _write(book, [texts])
    assert (await _read(book))["rows"] == [texts]


@pytest.mark.asyncio
async def test_places_new_cells_and_rows_in_their_order(book: Path) -> None:
    for text, start in (("c", "C3"), ("a", "A3"), ("b", "B1"), ("d", "D5")):
        await _write(book, [[text]], startCell=start)
    sheet = (_part(book, "xl/worksheets/sheet1.xml") or b"").decode()
    assert re.findall(r'<c r="([A-Z]+\d+)"', sheet) == ["B1", "A3", "C3", "D5"]
    assert 'ref="A1:D5"' in sheet


@pytest.mark.parametrize(
    ("formula", "moved"),
    [
        ("A1+$B$2+C$3+$D4", "C3+$B$2+E$3+$D6"),
        ("SUM(A:A)+SUM($2:3)", "SUM(C:C)+SUM($2:5)"),
        ("\"A1\"&LOG10(A1)&'A1'!B2&A1_total", "\"A1\"&LOG10(C3)&'A1'!D4&A1_total"),
        ("1E5+Table1[A1]", "1E5+Table1[A1]"),
    ],
)
def test_moves_a_shared_formula(formula: str, moved: str) -> None:
    assert shift_formula(formula, 2, 2) == moved


def test_formula_text() -> None:
    assert shift_formula("A1+1", -1, 0) == "#REF!+1"
    assert malformed("SUM(A1:A2)") is None
    assert malformed('"(" & A1') is None
    assert malformed("{1,2")


def test_xml_loses_nothing() -> None:
    source = (
        '<?xml version="1.0"?><!-- c --><x:a xmlns:x="u" q=\'say "hi"\'>'
        "<x:b/><![CDATA[<z>]]>t &amp; u</x:a>"
    )
    assert write_xml(parse_xml(source)) == (
        '<?xml version="1.0"?><!-- c --><x:a xmlns:x="u" q="say &quot;hi&quot;">'
        "<x:b/><![CDATA[<z>]]>t &amp; u</x:a>"
    )
    for bad in ("<a><b></a>", "<a>"):
        with pytest.raises(ValueError):
            parse_xml(bad)


# Writes an agent can trust


@pytest.mark.asyncio
async def test_calls_made_at_the_same_time_are_applied_one_after_another(book: Path) -> None:
    await _write(book, [["n"]])

    def add(n: int) -> None:
        asyncio.run(append_rows({"filePath": str(book), "rows": [[n]]}))

    with ThreadPoolExecutor(max_workers=5) as pool:
        list(pool.map(add, range(1, 11)))
    rows = (await _read(book))["rows"]
    assert sorted(row[0] for row in rows[1:]) == list(range(1, 11))


@pytest.mark.asyncio
async def test_a_change_made_by_another_program_is_not_saved_over(book: Path) -> None:
    await _write(book, [["n"]])
    stale = book.read_bytes()
    await _write(book, [["changed"]])
    for is_new in (False, True):
        with pytest.raises(MatimoError, match="changed while it was being edited"):
            commit_rows(book, stale, None, "Sheet1", 1, 1, [[1]], is_new=is_new)
    assert (await _read(book))["rows"] == [["changed"]]


@pytest.mark.asyncio
async def test_a_formula_that_reads_itself_is_refused(book: Path) -> None:
    await _write(book, [["Units"], [12], [3]])
    before = book.read_bytes()
    with pytest.raises(MatimoError, match="formula in B4 would read B4 itself.*end its range at B3"):
        await _write(book, [["Total", "=SUM(B1:B4)"]], startCell="A4")
    with pytest.raises(MatimoError) as caught:
        await _write(book, [["=B1+1", "=A1+1"]])
    assert caught.value.code == ErrorCode.INVALID_PARAMETER
    assert book.read_bytes() == before


@pytest.mark.asyncio
async def test_a_circle_is_allowed_in_a_workbook_that_iterates(book: Path) -> None:
    workbook = Workbook()
    workbook.active.title = "Sheet1"
    workbook.active["A1"] = 1
    workbook.calculation.iterate = True
    workbook.save(book)
    result = await _write(book, [["=B1+1"]], startCell="B1")
    assert result["notCalculated"] == {"B1": "circular reference"}


@pytest.mark.asyncio
async def test_says_what_a_write_replaced(book: Path) -> None:
    values: list[list[Any]] = [["Clip", 5, True, "2026-01-31", "=B1*2"]]
    assert "overwritten" not in await _write(book, values)
    assert "overwritten" not in await _write(book, values)
    changed = await _write(book, [["Total", 6, 1, "2026-02-01", 10]])
    assert changed["overwritten"] == {
        "A1": "Clip",
        "B1": 5,
        "C1": True,
        "D1": "2026-01-31T00:00:00",
        "E1": "=B1*2",
    }
    assert changed["overwrittenCount"] == 5
    assert (await _write(book, [[None]]))["overwritten"] == {"A1": "Total"}


@pytest.mark.asyncio
async def test_the_list_of_replaced_cells_is_limited(book: Path) -> None:
    await _write(book, [[i] for i in range(30)])
    result = await _write(book, [["x"] for _ in range(30)])
    assert len(result["overwritten"]) == 20
    assert result["overwrittenCount"] == 30
