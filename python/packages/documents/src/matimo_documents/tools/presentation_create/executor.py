"""presentation_create tool.

Mirrors: typescript/packages/documents/tools/presentation_create/index.ts
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from matimo.errors import MatimoError

from matimo_documents._files import (
    check_not_existing,
    has_control_characters,
    invalid,
    resolve_path,
    save_file,
)
from matimo_documents._images import load_image
from matimo_documents._pptx import Bullet, Slide, overflow, paginate, render_pptx

MAX_SLIDES = 100
MAX_BULLETS = 200
MAX_ROWS = 200
MAX_COLUMNS = 10
MAX_TEXT = 1000
MAX_NOTES = 10_000
KEYS = ["title", "subtitle", "bullets", "table", "image", "notes"]
# What models tend to call these, so the message can name the right key.
OTHER_NAMES = {
    "content": "bullets",
    "body": "bullets",
    "text": "bullets",
    "points": "bullets",
    "bulletPoints": "bullets",
    "heading": "title",
    "speakerNotes": "notes",
    "speaker_notes": "notes",
    "images": "image",
    "imagePath": "image",
    "rows": "table",
}


def _wrong(number: int, reason: str) -> MatimoError:
    return invalid("Invalid slide", {"slide": number, "reason": f"Slide {number}: {reason}"})


def _text(value: Any, number: int, name: str, limit: int = MAX_TEXT) -> str:
    if not isinstance(value, str) or len(value) > limit or has_control_characters(value):
        raise _wrong(number, f"{name} must be text of {limit} characters at most.")
    return value.replace("\r\n", "\n").replace("\r", "\n")


def _cell(value: Any, number: int) -> str:
    """A cell as the TypeScript tool writes it: 12.0 is "12" and True is "true"."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, int | float):
        return str(value)
    return _text(value, number, "each table cell")


def _bullets(value: Any, number: int) -> list[Bullet]:
    if not isinstance(value, list):
        raise _wrong(number, 'bullets must be a list of strings, such as ["First","Second"].')
    out = [
        Bullet(
            re.sub(r"^[-*•]\s+", "", line.strip()),
            1 if re.match(r"( {2}|\t)", line) else 0,
        )
        for item in value
        for line in _text(item, number, "each bullet").split("\n")
        if line.strip()
    ]
    if len(out) > MAX_BULLETS:
        raise _wrong(number, f"it has {len(out)} bullets; split it into several slides.")
    return out


def _table(value: Any, number: int) -> list[list[str]]:
    shape = 'table must be a list of rows, such as [["Name","Qty"],["Pen",12]].'
    if not isinstance(value, list) or not all(isinstance(row, list) for row in value):
        raise _wrong(number, shape)
    if not value:
        return []
    columns = max(len(row) for row in value)
    if not columns:
        raise _wrong(number, shape)
    if len(value) > MAX_ROWS or columns > MAX_COLUMNS:
        raise _wrong(
            number,
            f"its table is {len(value)} rows by {columns} columns; the limit is {MAX_ROWS} by "
            f"{MAX_COLUMNS}. Split it over several slides.",
        )
    return [
        [_cell(row[i] if i < len(row) else None, number) for i in range(columns)] for row in value
    ]


def _slide(value: Any, number: int, folder: Path) -> list[Slide]:
    if not isinstance(value, dict):
        raise _wrong(
            number, 'each slide is an object, such as {"title":"Plan","bullets":["One"]}.'
        )
    given = {k: v for k, v in value.items() if v is not None and v != ""}
    unknown = next((k for k in given if k not in KEYS), None)
    if unknown is not None:
        meant = f' Use "{OTHER_NAMES[unknown]}".' if unknown in OTHER_NAMES else ""
        raise _wrong(number, f'unknown key "{unknown}".{meant} The keys are {", ".join(KEYS)}.')
    if "title" not in given:
        raise _wrong(number, "title is required.")
    slide = Slide(
        title=_text(given["title"], number, "title").replace("\n", " "),
        subtitle=_text(given["subtitle"], number, "subtitle", 300) if "subtitle" in given else "",
        bullets=_bullets(given["bullets"], number) if "bullets" in given else [],
        table=_table(given["table"], number) if "table" in given else [],
        notes=_text(given["notes"], number, "notes", MAX_NOTES) if "notes" in given else "",
    )
    if slide.table and (slide.bullets or "image" in given):
        raise _wrong(number, "a table needs a slide of its own, without bullets or image.")
    if slide.subtitle and (slide.bullets or slide.table or "image" in given):
        raise _wrong(
            number, "subtitle is for a title slide with nothing else. Use a bullet instead."
        )
    if "image" in given:
        source = _text(given["image"], number, "image")
        slide.picture = load_image(source, folder)
        slide.image_name = Path(source).name
    pages = paginate(slide)
    for page in pages:
        problem = overflow(page)
        if problem:
            raise _wrong(number, f"{problem}.")
    return pages


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_path(params.get("filePath"), "filePath", [".pptx"])
    slides = params.get("slides")
    if not isinstance(slides, list) or not 1 <= len(slides) <= MAX_SLIDES:
        raise invalid(
            "Invalid slides",
            {
                "reason": f"slides must be a list of 1 to {MAX_SLIDES} slides, such as "
                '[{"title":"Plan","bullets":["One"]}].'
            },
        )
    check_not_existing(
        resolved,
        params.get("overwrite") is True,
        " The new file holds only the slides in this call, so send the whole deck at once.",
    )
    pages = [_slide(value, i, resolved.parent) for i, value in enumerate(slides, 1)]
    built = [page for group in pages for page in group]
    if len(built) > MAX_SLIDES:
        raise invalid(
            "Invalid slides",
            {
                "reason": f"The content takes {len(built)} slides and the limit is {MAX_SLIDES}. "
                "Use less text or several files."
            },
        )
    data = render_pptx(built)
    save_file(resolved, data)
    response: dict[str, Any] = {
        "success": True,
        "filePath": str(resolved),
        "slideCount": len(built),
        "bytes": len(data),
    }
    warnings = [
        f"Slide {i} did not fit and was split into {len(group)} slides."
        for i, group in enumerate(pages, 1)
        if len(group) > 1
    ]
    if warnings:
        response["warnings"] = warnings
    return response
