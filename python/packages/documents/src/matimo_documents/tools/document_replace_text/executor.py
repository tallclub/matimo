"""document_replace_text tool.

Mirrors: typescript/packages/documents/tools/document_replace_text/index.ts
"""

from __future__ import annotations

import io
import re
import zipfile
from typing import Any

from matimo_documents._files import (
    decode_xml,
    encode_xml,
    has_control_characters,
    invalid,
    open_archive,
    resolve_path,
    save_file,
)

TEXT_PARTS = re.compile(
    r"word/(document|header[0-9]*|footer[0-9]*|footnotes|endnotes)\.xml"
)
# Paragraph starts and ends, things that interrupt text, and the text itself.
TOKENS = re.compile(
    r"<w:p(?=[ >/])[^>]*?(/?)>|</w:p>|<w:(?:tab|br|cr)(?=[ />])[^>]*>"
    r"|<w:t(?=[ >/])[^>]*?(?:/>|>([^<]*)</w:t>)"
)


class Piece:
    """One run of text. Not a dataclass: executors are loaded outside sys.modules."""

    def __init__(self, start: int, end: int, text: str) -> None:
        self.start, self.end, self.text = start, end, text


def _lines(xml: str) -> list[list[Piece]]:
    """Runs of text that read as one line: split at paragraph edges, tabs and breaks."""
    done: list[list[Piece]] = []
    stack: list[list[Piece]] = [[]]
    for match in TOKENS.finditer(xml):
        token, self_closing, content = match.group(0), match.group(1), match.group(2)
        if token == "</w:p>":
            done.append(stack.pop())
            if not stack:
                stack.append([])
        elif token.startswith(("<w:t>", "<w:t ", "<w:t/>")):
            if content is not None:
                stack[-1].append(Piece(match.start(), match.end(), decode_xml(content)))
        elif re.match(r"<w:p[ >/]", token):
            if not self_closing:
                stack.append([])
        else:
            done.append(stack[-1][:])
            stack[-1].clear()
    return [line for line in [*done, *stack] if line]


def _positions(text: str, wanted: str) -> list[int]:
    found: list[int] = []
    at = text.find(wanted)
    while at >= 0:
        found.append(at)
        at = text.find(wanted, at + len(wanted))
    return found


def _replace_in_line(
    line: list[Piece], matches: list[int], old_length: int, new_text: str
) -> None:
    """Put new_text where each match was: in the first piece, and cut the rest of the match out."""
    texts = [p.text for p in line]
    offsets: list[int] = []
    total = 0
    for text in texts:
        offsets.append(total)
        total += len(text)
    # Right to left, so earlier offsets stay true.
    for at in reversed(matches):
        end = at + old_length
        for i in range(len(line) - 1, -1, -1):
            start = offsets[i]
            stop = start + len(line[i].text)
            if stop <= at or start >= end:
                continue
            head = texts[i][: max(at - start, 0)]
            tail = texts[i][max(end - start, 0) :]
            texts[i] = head + (new_text if at >= start else "") + tail
    for piece, text in zip(line, texts, strict=True):
        piece.text = text


SAME = str.maketrans(
    {
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u00a0": " ",
        "\u2013": "-",
        "\u2014": "-",
    }
)


def _fold(text: str) -> str:
    """Ignore capitals, curly quotes, long dashes and non-breaking spaces, keeping the length."""
    return "".join(
        low if len(low := ch.translate(SAME).lower()) == 1 else ch for ch in text
    )


def _why_not_found(texts: list[str], old_text: str) -> str:
    """Why nothing matched, and the closest thing the document does say."""
    wanted = _fold(old_text)
    near: dict[str, None] = {}
    for text in texts:
        for at in _positions(_fold(text), wanted):
            near[text[at : at + len(old_text)]] = None
    if near:
        forms = " or ".join(f'"{form}"' for form in list(near)[:3])
        return (
            f"There is no exact match, but the document has {forms} (different capitals, "
            "quotes, dashes or spaces). Call again with that as oldText."
        )
    if re.search(r"[\r\n\t]", old_text):
        return "A match cannot span paragraphs, tabs or line breaks. Replace one line at a time."
    return (
        "Read the document with extract_from_file and copy the text exactly; "
        "a match cannot span paragraphs."
    )


async def run(params: dict[str, Any]) -> dict[str, Any]:
    old_text = params.get("oldText")
    new_text = params.get("newText")
    resolved = resolve_path(params.get("filePath"), "filePath", [".docx"])
    output = params.get("outputPath")
    target = resolve_path(output, "outputPath", [".docx"]) if output else resolved
    if not isinstance(old_text, str) or not old_text:
        raise invalid("Missing required parameter", {"reason": "oldText is required"})
    if not isinstance(new_text, str):
        raise invalid("Missing required parameter", {"reason": "newText is required"})
    if re.search(r"[\r\n\t]", new_text) or has_control_characters(new_text):
        raise invalid(
            "Invalid newText",
            {
                "reason": "newText cannot hold line breaks, tabs or control characters. "
                "Replace one paragraph at a time."
            },
        )

    archive = open_archive(resolved, ".docx", "word/document.xml")
    parts: list[tuple[str, str, list[tuple[list[Piece], list[int]]]]] = []
    total = 0
    texts: list[str] = []
    for name in sorted(n for n in archive.namelist() if TEXT_PARTS.fullmatch(n)):
        xml = archive.read(name).decode("utf-8")
        found = []
        for line in _lines(xml):
            text = "".join(p.text for p in line)
            texts.append(text)
            if at := _positions(text, old_text):
                found.append((line, at))
        total += sum(len(at) for _, at in found)
        if found:
            parts.append((name, xml, found))
    if total == 0:
        raise invalid(
            "Text not found",
            {"oldText": old_text[:200], "reason": _why_not_found(texts, old_text)},
        )
    if total > 1 and params.get("replaceAll") is not True:
        raise invalid(
            "Text occurs more than once",
            {
                "occurrences": total,
                "reason": f"It occurs {total} times. Set replaceAll to true to change every "
                "one, or include more of the surrounding text.",
            },
        )

    updated: dict[str, bytes] = {}
    for name, xml, found in parts:
        changed: list[Piece] = []
        for line, at in found:
            before = [p.text for p in line]
            _replace_in_line(line, at, len(old_text), new_text)
            changed += [p for p, old in zip(line, before, strict=True) if p.text != old]
        for piece in sorted(changed, key=lambda p: p.start, reverse=True):
            opening = xml[piece.start : xml.index(">", piece.start) + 1]
            tag = (
                opening
                if "xml:space=" in opening
                else f'{opening[:-1]} xml:space="preserve">'
            )
            xml = f"{xml[: piece.start]}{tag}{encode_xml(piece.text)}</w:t>{xml[piece.end :]}"
        updated[name] = xml.encode("utf-8")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as result:
        for item in archive.infolist():
            result.writestr(
                item, updated.get(item.filename, archive.read(item.filename))
            )
    save_file(target, buffer.getvalue())
    return {"success": True, "filePath": str(target), "replacements": total}
