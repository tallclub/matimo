"""Turn Markdown blocks into DOCX or PDF.

Mirrors: typescript/packages/documents/tools/shared/render.ts
"""

from __future__ import annotations

import io
from typing import Any
from xml.sax.saxutils import escape

from docx import Document
from docx.oxml import OxmlElement
from docx.image.exceptions import UnrecognizedImageError
from docx.oxml.ns import qn
from docx.shared import Emu, Pt
from PIL import Image as PillowImage
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.platypus import (
    HRFlowable,
    Image,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
    XPreformatted,
)

from matimo_documents._fonts import NAMES, check_characters, register_fonts
from matimo_documents._images import Picture, fit
from matimo_documents._markdown import Block, Run

PDF_INSTEAD = "Use a .docx path instead."
# Pixels at 96 to the inch.
EMU_PER_PIXEL = 9525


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


def _add_picture(document: Any, picture: Picture, alt: str) -> None:
    section = document.sections[0]
    room = (section.page_width - section.left_margin - section.right_margin) / EMU_PER_PIXEL
    width, height = fit(picture.width, picture.height, min(600, room), 800)
    size = {"width": Emu(int(width * EMU_PER_PIXEL)), "height": Emu(int(height * EMU_PER_PIXEL))}
    try:
        shape = document.add_picture(io.BytesIO(picture.data), **size)
    except UnrecognizedImageError:
        # python-docx reads only the common JPEG headers, so write this one again.
        rewritten = io.BytesIO()
        PillowImage.open(io.BytesIO(picture.data)).convert("RGB").save(rewritten, "JPEG")
        shape = document.add_picture(rewritten, **size)
    shape._inline.docPr.set("descr", alt)


def render_docx(blocks: list[Block], pictures: dict[str, Picture], title: str | None) -> bytes:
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
        elif block.type == "image":
            _add_picture(document, pictures[block.source], block.alt)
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


def _checked(runs: list[Run], bold: bool = False, italic: bool = False) -> list[Run]:
    """Refuse characters the font for each run cannot draw."""
    for run in runs:
        b, i = bold or run.bold, italic or run.italic
        face = "boldItalic" if b and i else "bold" if b else "italic" if i else "regular"
        check_characters(run.text, "mono" if run.code else face, "PDF", PDF_INSTEAD)
    return runs


def _markup(runs: list[Run], bold: bool = False, italic: bool = False) -> str:
    parts: list[str] = []
    for run in _checked(runs, bold, italic):
        text = escape(run.text.replace("\t", "    ")).replace("\n", "<br/>")
        if run.code:
            text = f'<font face="{NAMES["mono"]}">{text}</font>'
        if run.bold:
            text = f"<b>{text}</b>"
        if run.italic:
            text = f"<i>{text}</i>"
        parts.append(text)
    return "".join(parts)


def render_pdf(blocks: list[Block], pictures: dict[str, Picture], title: str | None) -> bytes:
    register_fonts()
    styles = getSampleStyleSheet()
    body = ParagraphStyle("Body", parent=styles["BodyText"], fontName=NAMES["regular"])
    quote = ParagraphStyle("Quote", parent=body, leftIndent=24, fontName=NAMES["italic"])
    code = ParagraphStyle("Pre", parent=styles["Code"], leftIndent=12, fontName=NAMES["mono"])
    headings = [
        ParagraphStyle(f"H{n}", parent=styles[f"Heading{n}"], fontName=NAMES["bold"])
        for n in range(1, 7)
    ]
    buffer = io.BytesIO()
    document = SimpleDocTemplate(
        buffer,
        pagesize=A4,
        leftMargin=56,
        rightMargin=56,
        topMargin=56,
        bottomMargin=56,
    )
    story: list[Any] = []
    if title:
        check_characters(title, "bold", "PDF", PDF_INSTEAD)
        story.append(
            Paragraph(
                escape(title),
                ParagraphStyle("Doc", parent=styles["Title"], alignment=0, fontName=NAMES["bold"]),
            )
        )
    counters: dict[tuple[int, int], int] = {}
    for block in blocks:
        if block.type == "heading":
            story.append(Paragraph(_markup(block.runs, bold=True), headings[block.level - 1]))
        elif block.type == "paragraph":
            story.append(Paragraph(_markup(block.runs), body))
        elif block.type == "quote":
            story.append(Paragraph(_markup(block.runs, italic=True), quote))
        elif block.type == "item":
            key = (block.list_id, block.level)
            counters[key] = counters.get(key, 0) + 1
            indent = 18 * (block.level + 1)
            style = ParagraphStyle(f"Item{block.level}", parent=body, leftIndent=indent)
            marker = f"{counters[key]}. " if block.ordered else "• "
            story.append(Paragraph(marker + _markup(block.runs), style))
        elif block.type == "code":
            check_characters(block.text, "mono", "PDF", PDF_INSTEAD)
            story.append(XPreformatted(escape(block.text.replace("\t", "    ")), code))
        elif block.type == "image":
            picture = pictures[block.source]
            # Pixels at 96 to the inch are three quarters of a point. The frame pads 6 a side.
            width, height = fit(
                picture.width * 0.75,
                picture.height * 0.75,
                document.width - 12,
                document.height - 12,
            )
            story += [
                Image(io.BytesIO(picture.data), width=width, height=height, hAlign="LEFT"),
                Spacer(1, 6),
            ]
        elif block.type == "rule":
            story.append(
                HRFlowable(
                    width="100%", color=colors.black, spaceBefore=8, spaceAfter=8
                )
            )
        else:
            columns = len(block.header)
            data = [
                [
                    Paragraph(_markup(c, bold=r == 0), body)
                    for c in [*row, *[[]] * columns][:columns]
                ]
                for r, row in enumerate(
                    [
                        [[Run(x.text, True, x.italic, x.code) for x in c] for c in block.header],
                        *block.rows,
                    ]
                )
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
    document.build(story)
    return buffer.getvalue()
