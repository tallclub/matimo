"""Bar, line, pie and scatter charts as SVG. The two SDKs write the same bytes.

Mirrors: typescript/packages/documents/tools/shared/chart.ts
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from matimo_documents._files import encode_xml, invalid

TYPES = ["bar", "line", "pie", "scatter"]
COLOURS = [
    "#2563eb",
    "#ea580c",
    "#16a34a",
    "#9333ea",
    "#dc2626",
    "#0891b2",
    "#ca8a04",
    "#4b5563",
]
WIDTH, HEIGHT, LEFT, RIGHT, TOP, BOTTOM = 800, 480, 70, 20, 60, 80
MAX_SERIES = 8
MAX_POINTS = 500
MAX_SLICES = 24


@dataclass
class Chart:
    type: str
    labels: list[str]
    series: list[list[float]]
    names: list[str]
    title: str
    x_label: str
    y_label: str


def fmt(value: float) -> str:
    """Two decimals at most, without trailing zeros; halves round up in both SDKs."""
    scaled = math.floor(abs(value) * 100 + 0.5)
    sign = "-" if value < 0 and scaled > 0 else ""
    whole, rest = divmod(scaled, 100)
    fraction = f"{rest:02d}".rstrip("0")
    return f"{sign}{whole}.{fraction}" if fraction else f"{sign}{whole}"


def _nice_step(span: float) -> float:
    """A round step that gives about five ticks across the span."""
    raw = span / 5
    # Float powers, built the same way as in TypeScript.
    power = 1.0
    while power * 10 <= raw:
        power *= 10
    while power > raw:
        power /= 10
    for factor in (1, 2, 5, 10):
        if raw <= factor * power:
            return factor * power
    return 10 * power


def _axis(low: float, high: float) -> tuple[float, float, list[float]]:
    if low == high:
        low, high = low - 1, high + 1
    step = _nice_step(high - low)
    ticks = [
        i * step for i in range(math.floor(low / step), math.ceil(high / step) + 1)
    ]
    return ticks[0], ticks[-1], ticks


def _text(
    x: float,
    y: float,
    value: str,
    anchor: str = "middle",
    size: int = 12,
    extra: str = "",
) -> str:
    return (
        f'<text x="{fmt(x)}" y="{fmt(y)}" font-size="{size}" text-anchor="{anchor}"{extra}>'
        f"{encode_xml(value)}</text>"
    )


def _utf16_length(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _legend(names: list[str]) -> list[str]:
    out: list[str] = []
    x = LEFT
    for i, name in enumerate(names):
        out.append(
            f'<rect x="{fmt(x)}" y="{HEIGHT - 20}" width="10" height="10" '
            f'fill="{COLOURS[i % len(COLOURS)]}"/>'
        )
        out.append(_text(x + 14, HEIGHT - 11, name, "start"))
        x += 14 + _utf16_length(name) * 7 + 18
    return out


def _pie(chart: Chart) -> list[str]:
    values = chart.series[0]
    total = 0.0
    for v in values:
        total += v
    if any(v < 0 for v in values) or total <= 0:
        raise invalid(
            "Invalid values",
            {"reason": "A pie chart needs values of zero or more, not all zero."},
        )
    cx, cy, r = 280, 260, 170
    out: list[str] = []
    before = 0.0

    def point(part: float) -> str:
        angle = part * 2 * math.pi - math.pi / 2
        return f"{fmt(cx + r * math.cos(angle))} {fmt(cy + r * math.sin(angle))}"

    for i, value in enumerate(values):
        colour = COLOURS[i % len(COLOURS)]
        share = value / total
        if share >= 1:
            out.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{colour}"/>')
        elif share > 0:
            out.append(
                f'<path d="M {cx} {cy} L {point(before / total)} A {r} {r} 0 '
                f'{1 if share > 0.5 else 0} 1 {point((before + value) / total)} Z" '
                f'fill="{colour}"/>'
            )
        before += value
        out.append(
            f'<rect x="500" y="{90 + i * 16}" width="10" height="10" fill="{colour}"/>'
        )
        out.append(
            _text(516, 99 + i * 16, f"{chart.labels[i]} ({fmt(share * 100)}%)", "start")
        )
    return out


def _number(label: str) -> float | None:
    try:
        value = float(label.strip())
    except ValueError:
        return None
    return value if math.isfinite(value) and "_" not in label else None


def _plot(chart: Chart) -> list[str]:
    kind, labels, series = chart.type, chart.labels, chart.series
    values = [v for row in series for v in row]
    # Bars start at zero; lines and points use the range of the data.
    if kind == "bar":
        y_min, y_max, y_ticks = _axis(min(0, *values), max(0, *values))
    else:
        y_min, y_max, y_ticks = _axis(min(values), max(values))
    plot_width = WIDTH - LEFT - RIGHT
    plot_height = HEIGHT - TOP - BOTTOM

    def py(v: float) -> float:
        return TOP + plot_height - ((v - y_min) / (y_max - y_min)) * plot_height

    out: list[str] = []
    for tick in y_ticks:
        out.append(
            f'<line x1="{LEFT}" y1="{fmt(py(tick))}" x2="{WIDTH - RIGHT}" y2="{fmt(py(tick))}" '
            'stroke="#e5e7eb"/>'
        )
        out.append(_text(LEFT - 8, py(tick) + 4, fmt(tick), "end"))

    # Too many labels would overlap, so show every nth one.
    every = max(1, math.ceil(len(labels) / 12))
    if kind == "scatter":
        parsed = [_number(label) for label in labels]
        xs = [v for v in parsed if v is not None]
        if len(xs) != len(labels):
            raise invalid(
                "Invalid labels",
                {
                    "reason": "A scatter chart needs numbers as labels. "
                    "For text labels use bar or line."
                },
            )
        x_min, x_max, x_ticks = _axis(min(xs), max(xs))

        def sx(v: float) -> float:
            return LEFT + ((v - x_min) / (x_max - x_min)) * plot_width

        out += [_text(sx(tick), TOP + plot_height + 18, fmt(tick)) for tick in x_ticks]
        for s, row in enumerate(series):
            out += [
                f'<circle cx="{fmt(sx(xs[i]))}" cy="{fmt(py(v))}" r="4" '
                f'fill="{COLOURS[s % len(COLOURS)]}"/>'
                for i, v in enumerate(row)
            ]
        return out

    slot = plot_width / len(labels)

    def px(i: int) -> float:
        return LEFT + slot * (i + 0.5)

    out += [
        _text(px(i), TOP + plot_height + 18, label)
        for i, label in enumerate(labels)
        if i % every == 0
    ]
    for s, row in enumerate(series):
        colour = COLOURS[s % len(COLOURS)]
        if kind == "bar":
            width = (slot * 0.8) / len(series)
            for i, v in enumerate(row):
                top = min(py(v), py(0))
                out.append(
                    f'<rect x="{fmt(LEFT + slot * i + slot * 0.1 + width * s)}" y="{fmt(top)}" '
                    f'width="{fmt(width)}" height="{fmt(abs(py(v) - py(0)))}" fill="{colour}"/>'
                )
        else:
            points = " ".join(f"{fmt(px(i))},{fmt(py(v))}" for i, v in enumerate(row))
            out.append(
                f'<polyline points="{points}" fill="none" stroke="{colour}" stroke-width="2"/>'
            )
            out += [
                f'<circle cx="{fmt(px(i))}" cy="{fmt(py(v))}" r="3" fill="{colour}"/>'
                for i, v in enumerate(row)
            ]
    return out


def render_chart(chart: Chart) -> str:
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}" '
        f'viewBox="0 0 {WIDTH} {HEIGHT}" font-family="sans-serif" fill="#111827">',
        f'<rect width="{WIDTH}" height="{HEIGHT}" fill="#ffffff"/>',
    ]
    if chart.title:
        out.append(_text(WIDTH / 2, 30, chart.title, "middle", 18))
    if chart.type == "pie":
        out += _pie(chart)
    else:
        out += _plot(chart)
        if chart.x_label:
            out.append(
                _text(LEFT + (WIDTH - LEFT - RIGHT) / 2, HEIGHT - 34, chart.x_label)
            )
        if chart.y_label:
            middle = TOP + (HEIGHT - TOP - BOTTOM) / 2
            out.append(
                _text(
                    18,
                    middle,
                    chart.y_label,
                    "middle",
                    12,
                    f' transform="rotate(-90 18 {fmt(middle)})"',
                )
            )
        if chart.names:
            out += _legend(chart.names)
    out.append("</svg>")
    return "\n".join(out) + "\n"
