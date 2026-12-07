"""Turn Markdown blocks into DOCX or PDF.

Mirrors: typescript/packages/documents/tools/shared/render.ts
"""

from __future__ import annotations

import io
from typing import Any
from xml.sax.saxutils import escape

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.platypus import (
    HRFlowable,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
    XPreformatted,
)

from matimo_documents._files import invalid
from matimo_documents._markdown import Block, Run, all_text

# The characters of Windows-1252, which the standard PDF fonts can draw.
PDF_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ"


def _add_runs(
    paragraph: Any, runs: list[Run], bold: bool = False, italic: bool = False
) -> None:
    for run in runs:
        for i, line in enumerate(run.text.split("\n")):
            if i:
                paragraph.add_run().add_break()
            added = paragraph.add_run(line)
            added.bold = run.bold or bold or None
            added.italic = run.italic or italic or None
            if run.code:
                added.font.name = "Courier New"


def _new_numbering(document: Any, style_name: str) -> int:
    """A numbering that starts at one again, based on the one the style uses."""
    numbering = document.part.numbering_part.element
    base_id = document.styles[style_name].element.pPr.numPr.numId.val
    abstract_id = numbering.num_having_numId(base_id).abstractNumId.val
    num = numbering.add_num(abstract_id)
    num.add_lvlOverride(ilvl=0).add_startOverride(1)
    return int(num.numId)


def render_docx(blocks: list[Block], title: str | None) -> bytes:
    document = Document()
    if title:
        document.add_heading(title, 0)
    numbers: dict[tuple[int, int], int] = {}
    for block in blocks:
        if block.type == "heading":
            _add_runs(document.add_heading(level=block.level), block.runs)
        elif block.type == "paragraph":
            _add_runs(document.add_paragraph(), block.runs)
        elif block.type == "quote":
            paragraph = document.add_paragraph()
            paragraph.paragraph_format.left_indent = Pt(36)
            _add_runs(paragraph, block.runs, italic=True)
        elif block.type == "item":
            base = "List Number" if block.ordered else "List Bullet"
            style = f"{base} {block.level + 1}" if block.level else base
            paragraph = document.add_paragraph(style=style)
            if block.ordered:
                key = (block.list_id, block.level)
                if key not in numbers:
                    numbers[key] = _new_numbering(document, style)
                num = paragraph._p.get_or_add_pPr().get_or_add_numPr()
                num.get_or_add_ilvl().val = 0
                num.get_or_add_numId().val = numbers[key]
            _add_runs(paragraph, block.runs)
        elif block.type == "code":
            for line in block.text.split("\n"):
                added = document.add_paragraph().add_run(line)
                added.font.name = "Courier New"
                added.font.size = Pt(9)
        elif block.type == "rule":
            paragraph = document.add_paragraph()
            borders = OxmlElement("w:pBdr")
            bottom = OxmlElement("w:bottom")
            for name, value in (
                ("w:val", "single"),
                ("w:sz", "6"),
                ("w:color", "auto"),
            ):
                bottom.set(qn(name), value)
            borders.append(bottom)
            paragraph._p.get_or_add_pPr().append(borders)
        else:
            width = len(block.header)
            table = document.add_table(rows=1 + len(block.rows), cols=width)
            table.style = "Table Grid"
            for r, cells in enumerate([block.header, *block.rows]):
                for c, cell in enumerate(cells[:width]):
                    _add_runs(table.cell(r, c).paragraphs[0], cell, bold=r == 0)
            document.add_paragraph()
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _check_pdf_text(texts: list[str]) -> None:
    for text in texts:
        for ch in text:
            code = ord(ch)
            if not (
                ch in "\n\t"
                or 0x20 <= code <= 0x7E
                or 0xA0 <= code <= 0xFF
                or ch in PDF_EXTRA
            ):
                raise invalid(
                    "Character not supported in PDF",
                    {
                        "character": ch,
                        "reason": f'"{ch}" (U+{code:04X}) cannot be shown: PDF output covers '
                        "Latin characters only. Use a .docx path instead, or write it with "
                        "Latin letters.",
                    },
                )


def _markup(runs: list[Run]) -> str:
    parts: list[str] = []
    for run in runs:
        text = escape(run.text).replace("\n", "<br/>")
        if run.code:
            text = f'<font face="Courier">{text}</font>'
        if run.bold:
            text = f"<b>{text}</b>"
        if run.italic:
            text = f"<i>{text}</i>"
        parts.append(text)
    return "".join(parts)


def render_pdf(blocks: list[Block], title: str | None) -> bytes:
    _check_pdf_text([*all_text(blocks), title or ""])
    styles = getSampleStyleSheet()
    body = styles["BodyText"]
    quote = ParagraphStyle(
        "Quote", parent=body, leftIndent=24, fontName="Helvetica-Oblique"
    )
    code = ParagraphStyle("Pre", parent=styles["Code"], leftIndent=12)
    story: list[Any] = []
    if title:
        story.append(
            Paragraph(
                escape(title),
                ParagraphStyle("Doc", parent=styles["Title"], alignment=0),
            )
        )
    counters: dict[tuple[int, int], int] = {}
    for block in blocks:
        if block.type == "heading":
            story.append(
                Paragraph(_markup(block.runs), styles[f"Heading{block.level}"])
            )
        elif block.type == "paragraph":
            story.append(Paragraph(_markup(block.runs), body))
        elif block.type == "quote":
            story.append(Paragraph(_markup(block.runs), quote))
        elif block.type == "item":
            key = (block.list_id, block.level)
            counters[key] = counters.get(key, 0) + 1
            indent = 18 * (block.level + 1)
            style = ParagraphStyle(f"Item{block.level}", parent=body, leftIndent=indent)
            marker = f"{counters[key]}. " if block.ordered else "• "
            story.append(Paragraph(marker + _markup(block.runs), style))
        elif block.type == "code":
            story.append(XPreformatted(escape(block.text), code))
        elif block.type == "rule":
            story.append(
                HRFlowable(
                    width="100%", color=colors.black, spaceBefore=8, spaceAfter=8
                )
            )
        else:
            width = len(block.header)
            data = [
                [Paragraph(_markup(c), body) for c in [*row, *[[]] * width][:width]]
                for row in [
                    [
                        [Run(r.text, True, r.italic, r.code) for r in c]
                        for c in block.header
                    ],
                    *block.rows,
                ]
            ]
            table = Table(data)
            table.setStyle(
                TableStyle(
                    [
                        ("GRID", (0, 0), (-1, -1), 0.5, colors.grey),
                        ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ]
                )
            )
            story += [Spacer(1, 8), table, Spacer(1, 8)]
    buffer = io.BytesIO()
    SimpleDocTemplate(
        buffer,
        pagesize=A4,
        leftMargin=56,
        rightMargin=56,
        topMargin=56,
        bottomMargin=56,
    ).build(story)
    return buffer.getvalue()
