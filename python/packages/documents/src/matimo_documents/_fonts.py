"""The fonts used for PDF text and PNG charts, shipped with the package so output is the same
on every machine.

Mirrors: typescript/packages/documents/tools/shared/fonts.ts
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

from matimo_documents._files import invalid

FOLDER = Path(__file__).parent / "fonts"
FILES = {
    "regular": "DejaVuSans.ttf",
    "bold": "DejaVuSans-Bold.ttf",
    "italic": "DejaVuSans-Oblique.ttf",
    "boldItalic": "DejaVuSans-BoldOblique.ttf",
    "mono": "DejaVuSansMono.ttf",
}
NAMES = {
    "regular": "DejaVu",
    "bold": "DejaVu-Bold",
    "italic": "DejaVu-Italic",
    "boldItalic": "DejaVu-BoldItalic",
    "mono": "DejaVuMono",
}
# Right-to-left scripts would be drawn backwards and unjoined, so they are refused.
RIGHT_TO_LEFT = ((0x0590, 0x08FF), (0xFB1D, 0xFDFF), (0xFE70, 0xFEFF))
# Line ends, tabs and the invisible joiners and variation selectors draw nothing.
INVISIBLE = ("\n", "\t", "‌", "‍", "️")


def font_path(face: str) -> str:
    return str(FOLDER / FILES[face])


@lru_cache(maxsize=None)
def _font(face: str) -> TTFont:
    return TTFont(NAMES[face], font_path(face))


@lru_cache(maxsize=None)
def register_fonts() -> None:
    for face in FILES:
        pdfmetrics.registerFont(_font(face))
    pdfmetrics.registerFontFamily(
        NAMES["regular"],
        normal=NAMES["regular"],
        bold=NAMES["bold"],
        italic=NAMES["italic"],
        boldItalic=NAMES["boldItalic"],
    )
    mono = NAMES["mono"]
    pdfmetrics.registerFontFamily(
        mono, normal=mono, bold=mono, italic=mono, boldItalic=mono
    )


def check_characters(text: str, face: str, output: str, instead: str) -> None:
    """Refuse text the font cannot draw, instead of writing empty boxes."""
    glyphs = _font(face).face.charToGlyph
    for ch in text:
        if ch in INVISIBLE:
            continue
        code = ord(ch)
        if any(a <= code <= b for a, b in RIGHT_TO_LEFT) or code not in glyphs:
            raise invalid(
                f"Character not supported in {output}",
                {
                    "character": ch,
                    "reason": f'"{ch}" (U+{code:04X}) cannot be shown: {output} output covers '
                    "Latin, Greek and Cyrillic text, not scripts such as Devanagari, Arabic "
                    f"or Chinese. {instead}",
                },
            )
