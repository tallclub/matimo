#!/usr/bin/env python3
"""
Document and chart tools, called directly. Needs no API key.

Give a .pptx path as an argument to also read its slides.

    uv run python native/documents/documents_factory.py

Everything happens in a temporary folder. Approval is granted automatically here because the
script only touches that folder; in your own code, ask a person.
"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

from matimo import ApprovalRequest, Matimo

async def approve(request: ApprovalRequest) -> bool:
    return True


async def demo(folder: Path, deck: Path | None) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    report = str(folder / "report.docx")
    markdown = "# Sales\n\nDue **next week**.\n\n| Item | Qty |\n| --- | --- |\n| Pen | 12 |"
    try:
        created = await matimo.execute("document_create", {"filePath": report, "markdown": markdown})
        print(f"document_create: {created['format']}, {created['bytes']} bytes")

        replaced = await matimo.execute(
            "document_replace_text",
            {"filePath": report, "oldText": "next week", "newText": "on Friday"},
        )
        print(f"document_replace_text: {replaced['replacements']} replacement")

        pdf = await matimo.execute(
            "document_create", {"filePath": str(folder / "report.pdf"), "markdown": markdown}
        )
        print(f"document_create: {pdf['format']}, {pdf['bytes']} bytes")

        chart = await matimo.execute(
            "chart_create",
            {
                "filePath": str(folder / "sales.svg"),
                "chartType": "bar",
                "labels": ["Pen", "Ink", "Pad"],
                "series": [[12, 3, 7]],
                "title": "Units sold",
            },
        )
        print(f"chart_create: {chart['bytes']} bytes")

        if deck:
            slides = await matimo.execute("presentation_extract", {"filePath": str(deck)})
            print(f"presentation_extract: {slides['slideCount']} slides")
            print(slides["slides"][:1])
        else:
            print("presentation_extract: skipped, no .pptx path given")
    finally:
        await matimo.close()


def main() -> None:
    deck = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else None
    with tempfile.TemporaryDirectory(prefix="matimo-documents-") as folder:
        roots = [folder, str(deck.parent)] if deck else [folder]
        os.environ["MATIMO_FILE_ROOTS"] = os.pathsep.join(roots)
        asyncio.run(demo(Path(folder), deck))


if __name__ == "__main__":
    main()
