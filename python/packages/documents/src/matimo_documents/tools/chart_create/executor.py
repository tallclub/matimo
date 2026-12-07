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


def _texts(value: Any, name: str) -> list[str]:
    if not isinstance(value, list) or not all(
        isinstance(v, str) and len(v) <= 200 and not has_control_characters(v)
        for v in value
    ):
        raise invalid(
            f"Invalid {name}", {"reason": f"{name} must be a list of short texts"}
        )
    return value


def _is_number(value: Any) -> bool:
    return (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and math.isfinite(value)
        and abs(value) <= 1e12
    )


async def run(params: dict[str, Any]) -> dict[str, Any]:
    chart_type = params.get("chartType")
    series = params.get("series")
    resolved = resolve_path(params.get("filePath"), "filePath", [".svg"])
    if chart_type not in TYPES:
        raise invalid(
            "Unknown chartType", {"chartType": chart_type, "supportedTypes": TYPES}
        )
    labels = _texts(params.get("labels"), "labels")
    max_points = MAX_SLICES if chart_type == "pie" else MAX_POINTS
    if not labels or len(labels) > max_points:
        raise invalid("Invalid labels", {"count": len(labels), "max": max_points})
    max_series = 1 if chart_type == "pie" else MAX_SERIES
    if not isinstance(series, list) or not series or len(series) > max_series:
        raise invalid(
            "Invalid series", {"reason": f"give 1 to {max_series} lists of numbers"}
        )
    for row in series:
        if (
            not isinstance(row, list)
            or len(row) != len(labels)
            or not all(_is_number(v) for v in row)
        ):
            raise invalid(
                "Invalid series",
                {
                    "reason": "each series needs one number per label, up to 1e12 in size"
                },
            )
    names_param = params.get("seriesNames")
    names = [] if names_param is None else _texts(names_param, "seriesNames")
    if names and len(names) != len(series):
        raise invalid("Invalid seriesNames", {"reason": "give one name per series"})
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
    data = svg.encode("utf-8")
    save_file(resolved, data)
    return {"success": True, "filePath": str(resolved), "bytes": len(data)}
