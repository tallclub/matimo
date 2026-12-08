"""Draw the chart SVG as a PNG, with the shipped font so every machine gives the same picture.

Mirrors: typescript/packages/documents/tools/shared/png.ts
"""

from __future__ import annotations

import resvg_py

from matimo_documents._fonts import check_characters, font_path

# Twice the size of the SVG, so text stays sharp on slides and in print.
ZOOM = 2.0


def render_png(svg: str, texts: list[str]) -> bytes:
    for text in texts:
        check_characters(text, "regular", "PNG", "Use a path ending in .svg instead.")
    return bytes(
        resvg_py.svg_to_bytes(
            svg_string=svg,
            skip_system_fonts=True,
            font_files=[font_path("regular")],
            font_family="DejaVu Sans",
            sans_serif_family="DejaVu Sans",
            zoom=ZOOM,
        )
    )
