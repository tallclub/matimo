"""Build a .pptx from slides. Text sizes are chosen so that content stays on the slide; what does
not fit at the smallest size is refused.

Mirrors: typescript/packages/documents/tools/shared/pptx.ts
"""

# ruff: noqa: E501

from __future__ import annotations

import io
import math
import re
import zipfile
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, TypeVar

from matimo_documents._files import encode_xml
from matimo_documents._images import Picture, fit
from matimo_documents._pptx_parts import NOTES_PARTS, PARTS


@dataclass
class Bullet:
    text: str
    level: int


@dataclass
class Slide:
    title: str
    subtitle: str = ""
    bullets: list[Bullet] = field(default_factory=list)
    table: list[list[str]] = field(default_factory=list)
    picture: Picture | None = None
    image_name: str = ""
    notes: str = ""


T = TypeVar("T")

HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
NS = (
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
)
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
TYPE = "application/vnd.openxmlformats-officedocument."

# A 16:9 slide in EMU, 12700 to the point.
POINT = 12700
SLIDE_WIDTH = 12192000
SLIDE_HEIGHT = 6858000
LEFT = 838200
TOP = 1554480
WIDTH = 10515600
HEIGHT = 4754880
HALF = 5105400
BULLET_SIZES = (28, 24, 20, 18, 16, 14)
TABLE_SIZES = (20, 18, 16, 14, 12)
# The sizes aimed for when a slide has to be split.
SPLIT_BULLET_SIZE = 18
SPLIT_TABLE_SIZE = 14


def _round(value: float) -> int:
    """Halves round up, as in the TypeScript tool."""
    return math.floor(value + 0.5)


def _units(text: str) -> int:
    """East Asian characters take about twice the room of Latin ones."""
    return sum(2 if ord(ch) >= 0x2E80 else 1 for ch in text)


def _lines(text: str, width_points: float, size: int) -> int:
    per_line = max(1, math.floor(width_points / (size * 0.52)))
    return max(1, math.ceil(_units(text) / per_line))


def _bullets_fit(bullets: list[Bullet], width_emu: int, size: int) -> bool:
    height = 0.0
    for bullet in bullets:
        width = width_emu / POINT - 30 - bullet.level * 36
        height += _lines(bullet.text, width, size) * size * 1.2 + size * 0.3
    return height <= HEIGHT / POINT - 10


def _bullet_size(slide: Slide, width_emu: int) -> int | None:
    return next((s for s in BULLET_SIZES if _bullets_fit(slide.bullets, width_emu, s)), None)


def _row_heights(table: list[list[str]], size: int) -> list[float]:
    width = WIDTH / POINT / len(table[0]) - 14
    return [max(_lines(cell, width, size) for cell in row) * size * 1.2 + 8 for row in table]


def _table_fits(heights: list[float]) -> bool:
    return sum(heights) <= HEIGHT / POINT


def _table_layout(table: list[list[str]]) -> tuple[int, list[float]] | None:
    for size in TABLE_SIZES:
        heights = _row_heights(table, size)
        if _table_fits(heights):
            return size, heights
    return None


def _groups(items: list[T], fits: Callable[[list[T]], bool]) -> list[list[T]]:
    """Consecutive items in groups that fit; an item too large for any group is left on its own."""
    out: list[list[T]] = [[]]
    for item in items:
        if out[-1] and not fits([*out[-1], item]):
            out.append([item])
        else:
            out[-1].append(item)
    return out


def paginate(slide: Slide) -> list[Slide]:
    """One slide, or several when its bullets or table rows do not fit at the smallest size."""

    def page(i: int, **changes: Any) -> Slide:
        if i:
            changes.update(title=f"{slide.title} (continued)", picture=None, image_name="", notes="")
        return replace(slide, **changes)

    width = HALF if slide.picture else WIDTH
    if slide.bullets and _bullet_size(slide, width) is None:
        grouped = _groups(slide.bullets, lambda g: _bullets_fit(g, width, SPLIT_BULLET_SIZE))
        return [page(i, bullets=bullets) for i, bullets in enumerate(grouped)]
    if len(slide.table) > 2 and _table_layout(slide.table) is None:
        head, *rows = slide.table
        tables = _groups(rows, lambda g: _table_fits(_row_heights([head, *g], SPLIT_TABLE_SIZE)))
        return [page(i, table=[head, *group]) for i, group in enumerate(tables)]
    return [slide]


def _runs(text: str, size: int, bold: bool = False) -> str:
    """Markdown bold is common in what models write; show it as bold, not as asterisks."""
    out = []
    for i, part in enumerate(re.split(r"\*\*(.+?)\*\*", text)):
        if part:
            weight = ' b="1"' if bold or i % 2 else ""
            out.append(
                f'<a:r><a:rPr lang="en-US" sz="{size * 100}"{weight}/><a:t>{encode_xml(part)}</a:t></a:r>'
            )
    return "".join(out)


def _box(x: int, y: int, cx: int, cy: int) -> str:
    return f'<a:off x="{x}" y="{y}"/><a:ext cx="{cx}" cy="{cy}"/>'


def _shape(number: int, name: str, placeholder: str, position: str, body: str, anchor: str = "t") -> str:
    return (
        f'<p:sp><p:nvSpPr><p:cNvPr id="{number}" name="{name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
        f"<p:nvPr><p:ph {placeholder}/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm>{position}</a:xfrm></p:spPr>"
        f'<p:txBody><a:bodyPr wrap="square" anchor="{anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>{body}</p:txBody></p:sp>'
    )


def _table_frame(slide: Slide) -> str:
    layout = _table_layout(slide.table)
    assert layout is not None
    size, heights = layout
    columns = len(slide.table[0])
    each = WIDTH // columns
    borders = "".join(
        f'<a:{tag} w="9525"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:{tag}>'
        for tag in ("lnL", "lnR", "lnT", "lnB")
    )
    rows = ""
    for r, row in enumerate(slide.table):
        cells = ""
        for cell in row:
            fill = "F3F4F6" if r == 0 else "FFFFFF"
            cells += (
                f"<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p>{_runs(cell, size, r == 0)}"
                f'<a:endParaRPr lang="en-US" sz="{size * 100}"/></a:p></a:txBody>'
                f'<a:tcPr>{borders}<a:solidFill><a:srgbClr val="{fill}"/></a:solidFill></a:tcPr></a:tc>'
            )
        rows += f'<a:tr h="{_round(heights[r] * POINT)}">{cells}</a:tr>'
    total = _round(sum(heights) * POINT)
    grid = f'<a:gridCol w="{each}"/>' * columns
    return (
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
        f"<p:xfrm>{_box(LEFT, TOP, each * columns, total)}</p:xfrm>"
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">'
        f'<a:tbl><a:tblPr firstRow="1"/><a:tblGrid>{grid}</a:tblGrid>{rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
    )


def _picture_shape(slide: Slide) -> str:
    picture = slide.picture
    assert picture is not None
    left = LEFT + WIDTH - HALF if slide.bullets else LEFT
    room = HALF if slide.bullets else WIDTH
    # Pixels at 96 to the inch are 9525 EMU. A picture may be enlarged to twice its size.
    width, height = fit(picture.width * 19050, picture.height * 19050, room, HEIGHT)
    cx, cy = _round(width), _round(height)
    position = _box(left + (room - cx) // 2, TOP + (HEIGHT - cy) // 2, cx, cy)
    return (
        f'<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture" descr="{encode_xml(slide.image_name)}"/>'
        '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>'
        '<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
        f'<p:spPr><a:xfrm>{position}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
    )


def _is_title_slide(slide: Slide) -> bool:
    return not slide.bullets and not slide.table and slide.picture is None


def _slide_xml(slide: Slide, number: int) -> str:
    shapes = []
    long = _units(slide.title) > 54
    if _is_title_slide(slide):
        title = f'<a:p><a:pPr algn="ctr"/>{_runs(slide.title, 32 if long else 40, True)}</a:p>'
        shapes.append(
            _shape(2, "Title", 'type="ctrTitle"', _box(LEFT, 1828800, WIDTH, 1828800), title, "b")
        )
        if slide.subtitle:
            text = f'<a:p><a:pPr marL="0" indent="0" algn="ctr"><a:buNone/></a:pPr>{_runs(slide.subtitle, 22)}</a:p>'
            shapes.append(
                _shape(3, "Subtitle", 'type="subTitle" idx="1"', _box(LEFT, 3840480, WIDTH, 1280160), text)
            )
    else:
        title = f"<a:p>{_runs(slide.title, 24 if long else 32, True)}</a:p>"
        shapes.append(
            _shape(2, "Title", 'type="title"', _box(LEFT, 365760, WIDTH, 1005840), title, "b")
        )
        if slide.bullets:
            width = HALF if slide.picture else WIDTH
            size = _bullet_size(slide, width)
            assert size is not None
            text = "".join(
                f'<a:p><a:pPr lvl="{b.level}"/>{_runs(b.text, max(12, size - 4) if b.level else size)}</a:p>'
                for b in slide.bullets
            )
            shapes.append(
                _shape(3, "Content", 'type="body" idx="1"', _box(LEFT, TOP, width, HEIGHT), text)
            )
        if slide.table:
            shapes.append(_table_frame(slide))
        if slide.picture:
            shapes.append(_picture_shape(slide))
    return (
        f'{HEAD}<p:sld {NS}><p:cSld name="Slide {number}"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/>'
        f"<p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{''.join(shapes)}</p:spTree></p:cSld>"
        "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
    )


def _notes_xml(notes: str) -> str:
    text = "".join(f"<a:p>{_runs(line, 12)}</a:p>" for line in notes.split("\n"))
    return (
        f'{HEAD}<p:notes {NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
        '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr/>'
        f"<p:txBody><a:bodyPr/><a:lstStyle/>{text}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>"
    )


def _relations(items: list[tuple[str, str]]) -> str:
    body = "".join(
        f'<Relationship Id="rId{i}" Type="{REL}{kind}" Target="{target}"/>'
        for i, (kind, target) in enumerate(items, 1)
    )
    return f'{HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{body}</Relationships>'


def overflow(slide: Slide) -> str | None:
    """Why a slide cannot be laid out, or None."""
    if _units(slide.title) > 130:
        return "its title is too long; shorten it"
    if slide.bullets and _bullet_size(slide, HALF if slide.picture else WIDTH) is None:
        return "one of its bullets is too long to fit on a slide; shorten it"
    if slide.table and _table_layout(slide.table) is None:
        return "one of its table rows is too tall to fit on a slide; shorten the text or use fewer columns"
    return None


def render_pptx(slides: list[Slide]) -> bytes:
    parts: dict[str, str | bytes] = dict(PARTS)
    has_notes = any(slide.notes for slide in slides)
    overrides = [
        ("ppt/presentation.xml", "presentationml.presentation.main+xml"),
        ("ppt/theme/theme1.xml", "theme+xml"),
        ("ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster+xml"),
        ("ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout+xml"),
        ("ppt/slideLayouts/slideLayout2.xml", "presentationml.slideLayout+xml"),
    ]
    links = [("slideMaster", "slideMasters/slideMaster1.xml"), ("theme", "theme/theme1.xml")]
    if has_notes:
        parts.update(NOTES_PARTS)
        links.append(("notesMaster", "notesMasters/notesMaster1.xml"))
        overrides += [
            ("ppt/theme/theme2.xml", "theme+xml"),
            ("ppt/notesMasters/notesMaster1.xml", "presentationml.notesMaster+xml"),
        ]

    ids = []
    notes_count = 0
    pictures = 0
    for number, slide in enumerate(slides, 1):
        layout = 1 if _is_title_slide(slide) else 2
        own = [("slideLayout", f"../slideLayouts/slideLayout{layout}.xml")]
        if slide.picture:
            pictures += 1
            name = f"image{pictures}.{'png' if slide.picture.type == 'png' else 'jpeg'}"
            parts[f"ppt/media/{name}"] = slide.picture.data
            own.append(("image", f"../media/{name}"))
        if slide.notes:
            notes_count += 1
            part = f"ppt/notesSlides/notesSlide{notes_count}.xml"
            own.append(("notesSlide", f"../notesSlides/notesSlide{notes_count}.xml"))
            parts[part] = _notes_xml(slide.notes)
            parts[f"ppt/notesSlides/_rels/notesSlide{notes_count}.xml.rels"] = _relations(
                [
                    ("notesMaster", "../notesMasters/notesMaster1.xml"),
                    ("slide", f"../slides/slide{number}.xml"),
                ]
            )
            overrides.append((part, "presentationml.notesSlide+xml"))
        parts[f"ppt/slides/slide{number}.xml"] = _slide_xml(slide, number)
        parts[f"ppt/slides/_rels/slide{number}.xml.rels"] = _relations(own)
        overrides.append((f"ppt/slides/slide{number}.xml", "presentationml.slide+xml"))
        links.append(("slide", f"slides/slide{number}.xml"))
        ids.append(f'<p:sldId id="{255 + number}" r:id="rId{len(links)}"/>')

    notes_list = (
        '<p:notesMasterIdLst><p:notesMasterId r:id="rId3"/></p:notesMasterIdLst>' if has_notes else ""
    )
    parts["ppt/presentation.xml"] = (
        f'{HEAD}<p:presentation {NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
        f"{notes_list}<p:sldIdLst>{''.join(ids)}</p:sldIdLst>"
        f'<p:sldSz cx="{SLIDE_WIDTH}" cy="{SLIDE_HEIGHT}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>'
    )
    parts["ppt/_rels/presentation.xml.rels"] = _relations(links)
    defaults = "".join(
        f'<Default Extension="{extension}" ContentType="{kind}"/>'
        for extension, kind in (
            ("rels", "application/vnd.openxmlformats-package.relationships+xml"),
            ("xml", "application/xml"),
            ("png", "image/png"),
            ("jpeg", "image/jpeg"),
        )
    )
    listed = "".join(
        f'<Override PartName="/{name}" ContentType="{TYPE}{kind}"/>' for name, kind in overrides
    )
    parts["[Content_Types].xml"] = (
        f'{HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">{defaults}{listed}</Types>'
    )

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        # PowerPoint expects the content types first.
        for name in sorted(parts, key=lambda n: n != "[Content_Types].xml"):
            archive.writestr(name, parts[name])
    return buffer.getvalue()
