#!/usr/bin/env python3
"""
Document, presentation and chart tools through the @tool decorator. Needs no API key.

    uv run python native/documents/documents_decorator.py

Everything happens in a temporary folder. Approval is granted automatically here because the
script only touches that folder; in your own code, ask a person.
"""
import asyncio
import os
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo
from matimo.decorators import set_global_matimo_instance, tool

# Parameter names must match the tool definitions.
# ruff: noqa: N803
class Reports:
    @tool("document_create")
    async def create(self, filePath: str, markdown: str, title: str) -> Any: ...

    @tool("document_replace_text")
    async def replace(self, filePath: str, oldText: str, newText: str) -> Any: ...

    @tool("chart_create")
    async def chart(
        self, filePath: str, chartType: str, labels: list[str], series: list[list[int]]
    ) -> Any: ...

    @tool("presentation_create")
    async def deck(self, filePath: str, slides: list[dict[str, Any]]) -> Any: ...

    @tool("presentation_extract")
    async def slides(self, filePath: str) -> Any: ...


async def approve(request: ApprovalRequest) -> bool:
    return True


async def demo(folder: Path) -> None:
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    set_global_matimo_instance(matimo)
    reports = Reports()
    path = str(folder / "notes.docx")
    try:
        created = await reports.create(path, "- Ship the draft\n- Review it", "Notes")
        print(f"document_create: {created['bytes']} bytes")
        replaced = await reports.replace(path, "draft", "report")
        print(f"document_replace_text: {replaced['replacements']} replacement")
        chart = await reports.chart(str(folder / "split.png"), "pie", ["Done", "Open"], [[7, 3]])
        print(f"chart_create: {chart['bytes']} bytes")
        slides = [{"title": "Status", "bullets": ["7 done", "3 open"], "image": "split.png"}]
        deck = await reports.deck(str(folder / "status.pptx"), slides)
        print(f"presentation_create: {deck['slideCount']} slide")
        read = await reports.slides(str(folder / "status.pptx"))
        print(f"presentation_extract: {read['slides'][0]['text']}")
    finally:
        await matimo.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="matimo-documents-decorator-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
