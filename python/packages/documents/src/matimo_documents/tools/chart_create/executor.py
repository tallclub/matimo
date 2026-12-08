"""chart_create tool.

Mirrors: typescript/packages/documents/tools/chart_create/index.ts
"""

from __future__ import annotations

import math
from typing import Any

from matimo_documents._chart import (
    MAX_POINTS,
    MAX_SERIES,
    MAX_SLICES,
    TYPES,
    Chart,
    render_chart,
)
from matimo_documents._files import (
    check_not_existing,
    has_control_characters,
    invalid,
    resolve_path,
    save_file,
)
from matimo_documents._png import render_png


def _texts(value: Any, name: str) -> list[str]:
    if not isinstance(value, list) or not all(
        isinstance(v, str) and len(v) <= 200 and not has_control_characters(v)
        for v in value
    ):
        raise invalid(
            f"Invalid {name}",
            {
                "reason": f"{name} takes short texts of 200 characters at most, "
                'such as ["Jan","Feb"].'
            },
        )
    return value


def _is_number(value: Any) -> bool:
    return (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and math.isfinite(value)
        and abs(value) <= 1e12
    )


def _shown(value: Any) -> str:
    """A number as JavaScript prints it: 12.0 is "12"."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


async def run(params: dict[str, Any]) -> dict[str, Any]:
    chart_type = params.get("chartType")
    series = params.get("series")
    resolved = resolve_path(params.get("filePath"), "filePath", [".png", ".svg"])
    if chart_type not in TYPES:
        raise invalid(
            "Unknown chartType",
            {
                "chartType": chart_type,
                "supportedTypes": TYPES,
                "reason": "Use bar, line, pie or scatter.",
            },
        )
    labels = _texts(params.get("labels"), "labels")
    max_points = MAX_SLICES if chart_type == "pie" else MAX_POINTS
    if not labels or len(labels) > max_points:
        raise invalid(
            "Invalid labels",
            {
                "count": len(labels),
                "max": max_points,
                "reason": f"A {chart_type} chart takes 1 to {max_points} labels "
                f"and there are {len(labels)}.",
            },
        )
    max_series = 1 if chart_type == "pie" else MAX_SERIES

    def bad_series(reason: str) -> Exception:
        return invalid("Invalid series", {"reason": reason})

    if (
        not isinstance(series, list)
        or not series
        or not all(isinstance(row, list) for row in series)
    ):
        raise bad_series("series is a list of lists of numbers, such as [[12, 3, 7]].")
    # [[12], [3], [7]] for three labels is the usual mistake.
    if (
        len(labels) > 1
        and len(series) == len(labels)
        and all(len(row) == 1 for row in series)
    ):
        flat = ", ".join(_shown(row[0]) for row in series)
        raise bad_series(
            f"Each series is one list with a number per label. Send [[{flat}]]."
        )
    if len(series) > max_series:
        limit = "one series" if max_series == 1 else f"{max_series} series at most"
        raise bad_series(
            f"A {chart_type} chart takes {limit} and there are {len(series)}."
        )
    for i, row in enumerate(series):
        if len(row) != len(labels):
            raise bad_series(
                f"Series {i + 1} has {len(row)} numbers for {len(labels)} labels. "
                "Give one number per label."
            )
        if not all(_is_number(v) for v in row):
            raise bad_series(f"Series {i + 1} must hold only numbers, up to 1e12 in size.")
    names_param = params.get("seriesNames")
    names = [] if names_param is None else _texts(names_param, "seriesNames")
    if names and len(names) != len(series):
        raise invalid(
            "Invalid seriesNames",
            {
                "reason": f"Give one name per series: there are {len(series)} series "
                f"and {len(names)} names."
            },
        )
    title, x_label, y_label = _texts(
        [
            params.get("title") or "",
            params.get("xLabel") or "",
            params.get("yLabel") or "",
        ],
        "title",
    )
    check_not_existing(resolved, params.get("overwrite") is True)

    svg = render_chart(
        Chart(
            str(chart_type),
            labels,
            [[float(v) for v in row] for row in series],
            names,
            title,
            x_label,
            y_label,
        )
    )
    data = (
        render_png(svg, [*labels, *names, title, x_label, y_label])
        if resolved.suffix.lower() == ".png"
        else svg.encode("utf-8")
    )
    save_file(resolved, data)
    return {"success": True, "filePath": str(resolved), "bytes": len(data)}
