#!/usr/bin/env python3
"""
Spreadsheet tools, called directly. Needs no API key.

    uv run python native/spreadsheet/spreadsheet_factory.py

Everything happens in a temporary folder. Approval is granted automatically here because the
script only touches that folder; in your own code, ask a person.
"""
import asyncio
import os
import tempfile
from pathlib import Path

from matimo import ApprovalRequest, Matimo

async def approve(request: ApprovalRequest) -> bool:
    return True


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    path = str(folder / "sales.xlsx")
    try:
        written = await matimo.execute(
            "spreadsheet_write_range",
            {
                "filePath": path,
                "sheet": "Sales",
                "values": [["Item", "Qty", "Price"], ["Pen", "12", "1.5"], ["Ink", "3", "4"]],
            },
        )
        print(f"spreadsheet_write_range: wrote {written['range']}")

        added = await matimo.execute(
            "spreadsheet_append_rows",
            {
                "filePath": path,
                "sheet": "Sales",
                "rows": [["Pad", "2.25", "7"]],
                "columns": ["Item", "Price", "Qty"],  # each value goes under its heading
            },
        )
        print(f"spreadsheet_append_rows: wrote {added['range']}")

        # Formulas are calculated at once, so the result can be checked without Excel.
        totals = await matimo.execute(
            "spreadsheet_write_range",
            {
                "filePath": path,
                "sheet": "Sales",
                "startCell": "D1",
                "values": [["Total"], ["=B2*C2"], ["=B3*C3"], ["=B4*C4"], ["=SUM(D2:D4)"]],
                "allowFormulas": True,
            },
        )
        print(f"formulas calculated: {totals['computed']}")

        # A change that breaks a formula is reported.
        broken = await matimo.execute(
            "spreadsheet_write_range",
            {
                "filePath": path,
                "sheet": "Sales",
                "startCell": "E1",
                "values": [["Share of first"], ["=D5/(B4-B4)"]],
                "allowFormulas": True,
            },
        )
        print(f"formulaErrors: {broken['formulaErrors']}")

        # Make it presentable. Everything goes in one call, and values are never changed.
        formatted = await matimo.execute(
            "spreadsheet_format",
            {
                "filePath": path,
                "sheet": "Sales",
                "styles": [
                    {"range": "1:1", "bold": True, "fontColor": "#FFFFFF", "fillColor": "#1F4E78"},
                    {"range": "C2:D", "numberFormat": "number"},
                    {"range": "5:5", "bold": True, "border": "top"},
                ],
                "columnWidths": {"A:D": "auto"},
                "freeze": "A2",
                "highlights": [{"range": "B2:B4", "when": "lessThan", "value": 5}],
            },
        )
        print(f"column widths: {formatted['columnWidths']}")

        sheets = await matimo.execute("spreadsheet_list_sheets", {"filePath": path})
        print(f"spreadsheet_list_sheets: {sheets['sheets']}")

        read = await matimo.execute(
            "spreadsheet_read_range", {"filePath": path, "sheet": "Sales", "range": "A1:C4"}
        )
        print(f"spreadsheet_read_range: {read['rows']}")
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-sheet-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
