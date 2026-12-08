#!/usr/bin/env python3
"""
Document, presentation and chart tools, called directly. Needs no API key.

    uv run python native/documents/documents_factory.py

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
    report = str(folder / "report.docx")
    deck = str(folder / "review.pptx")
    # The image path is relative: it is also looked for beside the document.
    markdown = (
        "# Sales\n\nDue **next week**.\n\n![Units sold](sales.png)\n\n"
        "| Item | Qty |\n| --- | --- |\n| Pen | 12 |"
    )
    try:
        chart = await matimo.execute(
            "chart_create",
            {
                "filePath": str(folder / "sales.png"),
                "chartType": "bar",
                "labels": ["Pen", "Ink", "Pad"],
                "series": [[12, 3, 7]],
                "title": "Units sold",
            },
        )
        print(f"chart_create: {chart['bytes']} bytes")

        created = await matimo.execute("document_create", {"filePath": report, "markdown": markdown})
        print(f"document_create: {created['format']}, {created['images']} image")

        replaced = await matimo.execute(
            "document_replace_text",
            {"filePath": report, "oldText": "next week", "newText": "on Friday"},
        )
        print(f"document_replace_text: {replaced['replacements']} replacement")

        pdf = await matimo.execute(
            "document_create", {"filePath": str(folder / "report.pdf"), "markdown": markdown}
        )
        print(f"document_create: {pdf['format']}, {pdf['bytes']} bytes")

        made = await matimo.execute(
            "presentation_create",
            {
                "filePath": deck,
                "slides": [
                    {"title": "Q3 review", "subtitle": "Sales team"},
                    {
                        "title": "Highlights",
                        "bullets": ["Pens sold best", "  12 units"],
                        "image": "sales.png",
                    },
                    {"title": "Numbers", "table": [["Item", "Qty"], ["Pen", 12]], "notes": "Pause here."},
                ],
            },
        )
        print(f"presentation_create: {made['slideCount']} slides")

        read = await matimo.execute("presentation_extract", {"filePath": deck})
        print(f"presentation_extract: {read['slides'][1]}")
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-documents-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
