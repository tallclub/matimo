"""presentation_extract tool.

Mirrors: typescript/packages/documents/tools/presentation_extract/index.ts
"""

from __future__ import annotations

import posixpath
import re
import zipfile
from typing import Any

from matimo_documents._files import decode_xml, open_archive, resolve_path

MAX_CHARACTERS = 200_000


def _read(archive: zipfile.ZipFile, name: str) -> str:
    return archive.read(name).decode("utf-8") if name in archive.namelist() else ""


def _relations(archive: zipfile.ZipFile, part: str) -> list[dict[str, str]]:
    """Relationship id and type to target part, for one part."""
    directory = posixpath.dirname(part)
    xml = _read(archive, f"{directory}/_rels/{posixpath.basename(part)}.rels")
    links = []
    for tag in re.findall(r"<Relationship\b[^>]*>", xml):

        def attribute(name: str, tag: str = tag) -> str:
            found = re.search(rf'\b{name}="([^"]*)"', tag)
            return found.group(1) if found else ""

        target = attribute("Target")
        links.append(
            {
                "id": attribute("Id"),
                "type": attribute("Type"),
                "target": target[1:]
                if target.startswith("/")
                else posixpath.normpath(posixpath.join(directory, target)),
            }
        )
    return links


def _paragraphs(xml: str) -> list[str]:
    """The text of each paragraph, joining its runs."""
    lines = []
    for paragraph in re.findall(r"<a:p>[\s\S]*?</a:p>|<a:p [\s\S]*?</a:p>", xml):
        found = re.finditer(r"<a:t>([^<]*)</a:t>|<a:br\b", paragraph)
        line = "".join(
            "\n" if m.group(1) is None else decode_xml(m.group(1)) for m in found
        )
        if line.strip():
            lines.append(line)
    return lines


def _notes_text(xml: str) -> str:
    # Only the notes box: the page also holds the slide number and a picture of the slide.
    shapes = re.findall(r"<p:sp>[\s\S]*?</p:sp>", xml)
    return "\n".join(
        line
        for shape in shapes
        if re.search(r'<p:ph\b[^>]*type="body"', shape)
        for line in _paragraphs(shape)
    )


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_path(params.get("filePath"), "filePath", [".pptx"])
    archive = open_archive(resolved, ".pptx", "ppt/presentation.xml")
    presentation = _read(archive, "ppt/presentation.xml")
    links = {
        link["id"]: link["target"]
        for link in _relations(archive, "ppt/presentation.xml")
    }
    order = re.findall(r'<p:sldId\b[^>]*?r:id="([^"]*)"', presentation)

    slides: list[dict[str, Any]] = []
    used = 0
    truncated = False
    for slide_id in order:
        part = links.get(slide_id)
        if not part:
            continue
        text = _paragraphs(_read(archive, part))
        notes_part = next(
            (r for r in _relations(archive, part) if r["type"].endswith("/notesSlide")),
            None,
        )
        notes = _notes_text(_read(archive, notes_part["target"])) if notes_part else ""
        used += len("".join(text)) + len(notes)
        if used > MAX_CHARACTERS:
            truncated = True
            break
        slides.append({"number": len(slides) + 1, "text": text, "notes": notes})
    return {
        "success": True,
        "filePath": str(resolved),
        "slideCount": len(order),
        "slides": slides,
        "truncated": truncated,
    }
