"""Formatting a sheet.

Keep in step with typescript/packages/spreadsheet/test/unit/format.test.ts.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import zipfile
from pathlib import Path
from typing import Any

import pytest
from matimo_spreadsheet.tools.spreadsheet_format.executor import run as format_sheet
from matimo_spreadsheet.tools.spreadsheet_read_range.executor import run as read_range
from matimo_spreadsheet.tools.spreadsheet_write_range.executor import run as write_range
from openpyxl import load_workbook

from matimo import ApprovalRequest, Matimo
from matimo.errors import ErrorCode, MatimoError

FIXTURES = Path(__file__).parents[5] / "typescript/packages/spreadsheet/test/fixtures/format"


@pytest.fixture
def book(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(tmp_path))
    path = tmp_path / "book.xlsx"
    values = [["Item", "Units", "Price"], ["Pen", 12, 1.5], ["Ink", 3, 4]]
    asyncio.run(write_range({"filePath": str(path), "values": values}))
    return path


async def _apply(book: Path, **request: Any) -> dict[str, Any]:
    return await format_sheet({"filePath": str(book), **request})


def _part(book: Path, name: str) -> str:
    with zipfile.ZipFile(book) as archive:
        return archive.read(name).decode("utf-8")


@pytest.mark.asyncio
async def test_writes_exactly_the_same_file_parts_as_the_typescript_tool(book: Path) -> None:
    shutil.copy(FIXTURES / "base.xlsx", book)
    requests = json.loads((FIXTURES / "requests.json").read_text(encoding="utf-8"))
    for step, request in enumerate(requests, 1):
        await _apply(book, **request)
        for name, where in (
            ("sheet", "xl/worksheets/sheet1.xml"),
            ("styles", "xl/styles.xml"),
            ("workbook", "xl/workbook.xml"),
        ):
            expected = (FIXTURES / f"after{step}-{name}.xml").read_bytes().decode("utf-8")
            assert _part(book, where) == expected, (step, name)


@pytest.mark.asyncio
async def test_styles_cells_and_keeps_what_a_cell_already_had(book: Path) -> None:
    await _apply(book, styles=[{"range": "1:1", "bold": True, "fillColor": "1f4e78"}])
    result = await _apply(
        book,
        styles=[
            {"range": "A1", "italic": True, "align": "center"},
            {"range": "C2:C3", "numberFormat": "number"},
            {"range": "B2:B3", "numberFormat": '0 "pcs"', "border": "outline"},
        ],
    )
    assert result["success"] and result["sheet"] == "Sheet1" and result["styledCells"] == 5
    sheet = load_workbook(book).worksheets[0]
    assert sheet["A1"].font.bold and sheet["A1"].font.italic
    assert sheet["A1"].fill.fgColor.rgb == "FF1F4E78"
    assert sheet["A1"].alignment.horizontal == "center"
    assert not sheet["B1"].font.italic
    assert sheet["C2"].number_format == "#,##0.00"
    assert sheet["B2"].number_format == '0 "pcs"'
    assert sheet["B2"].border.top.style == "thin"
    assert sheet["B2"].border.bottom.style is None
    assert sheet["B3"].border.bottom.style == "thin"
    assert sheet["B2"].value == 12


@pytest.mark.asyncio
async def test_sizes_freezes_filters_and_merges(book: Path) -> None:
    await write_range(
        {
            "filePath": str(book),
            "startCell": "A5",
            "values": [["A title much longer than any column"]],
        }
    )
    result = await _apply(
        book,
        columnWidths={"A:C": "auto", "E": 30},
        rowHeights={"1": 25},
        freeze="B2",
        filter="A1:C3",
        merge=["A5:C5"],
    )
    # The merged title does not widen column A; the filter buttons get room.
    assert result["columnWidths"] == {"A": 10, "B": 11, "C": 11, "E": 30}
    assert (result["frozen"], result["filter"], result["merged"]) == ("B2", "A1:C3", 1)
    sheet = load_workbook(book).worksheets[0]
    assert sheet.column_dimensions["E"].width == 30
    assert sheet.row_dimensions[1].height == 25
    assert sheet.freeze_panes == "B2"
    assert sheet.auto_filter.ref == "A1:C3"
    assert [str(r) for r in sheet.merged_cells.ranges] == ["A5:C5"]

    undone = await _apply(book, freeze="none", filter="none", unmerge=["A5"])
    assert (undone["frozen"], undone["filter"], undone["unmerged"]) == ("none", "none", 1)
    assert "_FilterDatabase" not in _part(book, "xl/workbook.xml")
    assert "mergeCell" not in _part(book, "xl/worksheets/sheet1.xml")


@pytest.mark.asyncio
async def test_splits_a_column_definition_that_covered_several_columns(book: Path) -> None:
    await _apply(book, columnWidths={"B:D": 20})
    await _apply(book, columnWidths={"C": 40})
    sheet = load_workbook(book).worksheets[0]
    assert [sheet.column_dimensions[c].width for c in "BCD"] == [20, 40, 20]


@pytest.mark.asyncio
async def test_adds_and_removes_highlighting_rules_and_lists(book: Path) -> None:
    await _apply(
        book,
        highlights=[
            {"range": "B2:B3", "when": "lessThan", "value": 5},
            {"range": "B:B", "when": "top", "value": 1, "bold": True},
        ],
        validations=[{"range": "D2:D9", "values": ["Yes", "No"]}],
    )
    xml = _part(book, "xl/worksheets/sheet1.xml")
    assert 'priority="2"' in xml
    assert 'sqref="B1:B1048576"' in xml
    assert "<formula1>&quot;Yes,No&quot;</formula1>" in xml
    result = await _apply(
        book, clearHighlights=["B2"], validations=[{"range": "D2:D9", "type": "none"}]
    )
    assert (result["clearedHighlights"], result["validations"]) == (1, 1)
    xml = _part(book, "xl/worksheets/sheet1.xml")
    assert "conditionalFormatting" not in xml and "dataValidation" not in xml


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("request_", "message"),
    [
        ({}, "nothing to change"),
        ({"freeze": "A1"}, "keeps nothing in view"),
        ({"styles": [{"range": "A1", "color": "red"}]}, 'there is no setting "color"'),
        ({"styles": [{"range": "A1"}]}, "say what to change"),
        ({"styles": [{"range": "A1", "fillColor": "red"}]}, "six hex digits"),
        ({"styles": [{"range": "A1", "fontSize": 0}]}, "from 1 to 409"),
        ({"styles": [{"range": "A1", "border": "left"}]}, "use one of"),
        ({"styles": [{"range": "Other!A1", "bold": True}]}, "sheet parameter"),
        ({"styles": [{"range": "A1:Z5000", "bold": True}]}, "more than 50000"),
        ({"styles": "bold"}, "give a list"),
        ({"columnWidths": {"A-C": 10}}, "not a column or row"),
        ({"columnWidths": ["A"]}, "give an object"),
        ({"merge": ["A1:B1"]}, "throw away the content of B1"),
        ({"merge": ["D1"]}, "single cell"),
        ({"unmerge": ["A1"]}, "no merged range"),
        ({"highlights": [{"range": "A1", "when": "above"}]}, "use one of"),
        (
            {"highlights": [{"range": "A1", "when": "formula", "value": "=SUM("}]},
            "give a formula",
        ),
        ({"highlights": [{"range": "A1", "when": "greaterThan"}]}, "compare with"),
        ({"validations": [{"range": "A1", "type": "list"}]}, "either values"),
        ({"validations": [{"range": "A1", "values": ["a,b"]}]}, "without commas"),
        ({"validations": [{"range": "A1", "source": '=INDIRECT("A1")'}]}, "give a range"),
        ({"validations": [{"range": "A1", "type": "decimal"}]}, "give min"),
        ({"validations": [{"range": "A1", "type": "date", "min": "soon"}]}, "give a date"),
        (
            {"validations": [{"range": "A1", "type": "wholeNumber", "min": 1.5}]},
            "whole number",
        ),
    ],
)
async def test_refuses_and_changes_nothing(
    book: Path, request_: dict[str, Any], message: str
) -> None:
    before = book.read_bytes()
    with pytest.raises(MatimoError, match=message) as caught:
        await _apply(book, **request_)
    assert caught.value.code == ErrorCode.INVALID_PARAMETER
    assert book.read_bytes() == before


@pytest.mark.asyncio
async def test_changes_nothing_when_a_later_setting_is_wrong(book: Path) -> None:
    before = book.read_bytes()
    with pytest.raises(MatimoError):
        await _apply(book, styles=[{"range": "A1", "bold": True}], merge=["A1:B1"])
    assert book.read_bytes() == before


@pytest.mark.asyncio
async def test_takes_b2_b_to_mean_from_row_2_down(book: Path) -> None:
    result = await _apply(
        book,
        styles=[{"range": "B2:B", "bold": True}],
        validations=[{"range": "C2:C", "values": ["a"]}],
    )
    assert result["styledCells"] == 2
    assert 'sqref="C2:C1048576"' in _part(book, "xl/worksheets/sheet1.xml")
    assert (await read_range({"filePath": str(book), "range": "B2:C"}))["range"] == "B2:C3"


async def _formula(book: Path, formula: str, cell: str) -> dict[str, Any]:
    return await write_range(
        {"filePath": str(book), "startCell": cell, "values": [[formula]], "allowFormulas": True}
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("formula", ["=SUM(B2:B)", "=SUM(B:B3)", "=SUM('My sheet'!B2:B)"])
async def test_refuses_a_half_open_range_in_a_formula(book: Path, formula: str) -> None:
    with pytest.raises(MatimoError, match="only one row number"):
        await _formula(book, formula, "D1")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "formula",
    ["=SUM(B2:B3)", "=SUM(B:B)", "=SUM($B$2:$B$3)", '="B2:B"', "=SUM(2:3)+0*LOG10(10)"],
)
async def test_accepts_other_ranges_in_a_formula(book: Path, formula: str) -> None:
    assert (await _formula(book, formula, "D9"))["success"]


@pytest.mark.asyncio
async def test_warns_about_a_drop_down_column_without_a_heading(book: Path) -> None:
    result = await _apply(book, validations=[{"range": "D2:D", "values": ["a"]}])
    assert len(result["warnings"]) == 1 and "Write one into D1" in result["warnings"][0]
    headed = await _apply(book, validations=[{"range": "C2:C", "values": ["a"]}])
    assert "warnings" not in headed


@pytest.mark.asyncio
async def test_reports_a_missing_sheet_or_file(book: Path) -> None:
    with pytest.raises(MatimoError, match="Sheet not found"):
        await _apply(book, sheet="Nope", freeze="A2")
    with pytest.raises(MatimoError, match="File not found"):
        await _apply(book.with_name("none.xlsx"), freeze="A2")


@pytest.mark.asyncio
async def test_runs_through_the_sdk_with_its_definition(book: Path) -> None:
    async def yes(request: ApprovalRequest) -> bool:
        return True

    matimo = await Matimo.init(
        str(Path(format_sheet.__code__.co_filename).parents[1]), on_approval=yes
    )
    result = await matimo.execute(
        "spreadsheet_format", {"filePath": str(book), "freeze": "A2"}
    )
    await matimo.close()
    assert result["frozen"] == "A2"
