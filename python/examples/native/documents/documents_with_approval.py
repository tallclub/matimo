#!/usr/bin/env python3
"""
Document, presentation and chart tools with a person approving each call. Needs no API key.

    uv run python native/documents/documents_with_approval.py

Without a terminal every call is refused, so nothing is written. To approve in advance, for
example in CI: set MATIMO_APPROVED_PATTERNS="*_create,document_replace_text,presentation_extract"

Everything happens in a temporary folder.
"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo


async def approve(request: ApprovalRequest) -> bool:
    print(f"\nApproval required: {request.tool_name} {request.params}")
    if not sys.stdin.isatty():
        return False
    try:
        return input("Approve? [y/N] ").strip().lower() in ("y", "yes")
    except EOFError:  # Windows reports a null input device as a terminal
        return False


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)

    async def run(tool: str, params: dict[str, Any]) -> Any:
        """The result, or None when the call was refused or failed."""
        try:
            result = await matimo.execute(tool, params)
        except Exception as error:
            print(f"{tool}: not done. {error}")
            return None
        print(f"{tool}: done {str(result)[:160]}")
        return result

    try:
        await run(
            "chart_create",
            {
                "filePath": str(folder / "sales.png"),
                "chartType": "bar",
                "labels": ["Pen", "Ink"],
                "series": [[12, 3]],
            },
        )
        report = str(folder / "report.docx")
        await run("document_create", {"filePath": report, "markdown": "# Sales\n\nDue next week."})
        await run(
            "document_replace_text",
            {"filePath": report, "oldText": "next week", "newText": "on Friday"},
        )
        deck = str(folder / "review.pptx")
        await run(
            "presentation_create",
            {"filePath": deck, "slides": [{"title": "Sales", "bullets": ["Pens: 12", "Ink: 3"]}]},
        )
        await run("presentation_extract", {"filePath": deck})
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-approval-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
