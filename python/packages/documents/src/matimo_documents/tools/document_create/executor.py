"""document_create tool.

Mirrors: typescript/packages/documents/tools/document_create/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_documents._files import (
    check_not_existing,
    has_control_characters,
    invalid,
    resolve_path,
    save_file,
)
from matimo_documents._images import MAX_IMAGES, load_image
from matimo_documents._markdown import parse_markdown
from matimo_documents._render import render_docx, render_pdf

MAX_MARKDOWN = 500_000


async def run(params: dict[str, Any]) -> dict[str, Any]:
    markdown = params.get("markdown")
    title = params.get("title")
    resolved = resolve_path(params.get("filePath"), "filePath", [".docx", ".pdf"])
    if not isinstance(markdown, str) or not markdown.strip():
        raise invalid("Missing required parameter", {"reason": "markdown is required"})
    if len(markdown) > MAX_MARKDOWN:
        raise invalid(
            "Content too long",
            {
                "characters": len(markdown),
                "max": MAX_MARKDOWN,
                "reason": f"markdown has {len(markdown)} characters and the limit is "
                f"{MAX_MARKDOWN}. Split it into several documents.",
            },
        )
    if has_control_characters(markdown) or has_control_characters(str(title or "")):
        raise invalid(
            "Invalid content",
            {"reason": "Remove the control characters from markdown and title."},
        )
    check_not_existing(resolved, params.get("overwrite") is True)

    file_format = resolved.suffix[1:].lower()
    skipped: list[str] = []
    blocks = parse_markdown(markdown.replace("\r\n", "\n").replace("\r", "\n"), skipped)
    sources = [block.source for block in blocks if block.type == "image"]
    if len(sources) > MAX_IMAGES:
        raise invalid(
            "Too many images",
            {"reason": f"markdown has {len(sources)} images and the limit is {MAX_IMAGES}."},
        )
    pictures = {source: load_image(source, resolved.parent) for source in sources}
    render = render_pdf if file_format == "pdf" else render_docx
    data = render(blocks, pictures, str(title) if title else None)
    save_file(resolved, data)
    response: dict[str, Any] = {
        "success": True,
        "filePath": str(resolved),
        "format": file_format,
        "bytes": len(data),
        "images": len(sources),
    }
    if skipped:
        response["warnings"] = [
            f"Not embedded, the description was written instead: {', '.join(skipped)}. Only "
            "local PNG or JPEG files in ordinary paragraphs are placed, not those in "
            "headings, lists, tables or links."
        ]
    return response
