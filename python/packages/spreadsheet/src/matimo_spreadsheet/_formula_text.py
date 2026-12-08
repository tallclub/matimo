"""The number formats the TEXT function understands: plain numbers, percentages and dates.

Any other format is reported, not approximated.
Mirrors: typescript/packages/spreadsheet/tools/shared/formula-text.ts
"""

from __future__ import annotations

import math
import re

from ._formula_dates import to_date
from ._formula_parse import Unsupported
from ._formula_values import round15

MONTHS = (
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
)
DAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")

NUMERIC = re.compile(r"(\$|₹|€|£)?(#,##)?(0+)(\.(0+))?(%)?")
DATE = re.compile(r"(?:yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|[-/ .,])+", re.IGNORECASE)
TOKEN = re.compile(r"yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d", re.IGNORECASE)


def _format_number(value: float, match: re.Match[str]) -> str:
    currency, grouped, zeros, _, decimals, percent = match.groups(default="")
    places = len(decimals)
    scaled = round15(abs(value) * (100 if percent else 1) * 10**places)
    if scaled >= 1e21:
        raise Unsupported("TEXT of a number this large")
    whole = math.floor(scaled + 0.5)
    digits = str(whole).rjust(places + len(zeros), "0")
    integer = digits[: len(digits) - places]
    if grouped:
        integer = re.sub(r"\B(?=(\d{3})+(?!\d))", ",", integer)
    fraction = f".{digits[len(digits) - places :]}" if places else ""
    sign = "-" if value < 0 and whole != 0 else ""
    return f"{sign}{currency}{integer}{fraction}{percent}"


def format_value(value: float, fmt: str, date1904: bool) -> str:
    numeric = NUMERIC.fullmatch(fmt)
    if numeric:
        return _format_number(value, numeric)
    if DATE.fullmatch(fmt) and re.search(r"[ymd]", fmt, re.IGNORECASE):
        date = to_date(math.floor(value), date1904)
        month, day, week = MONTHS[date.month - 1], date.day, DAYS[date.weekday()]
        parts = {
            "yyyy": str(date.year),
            "yy": f"{date.year % 100:02d}",
            "mmmm": month,
            "mmm": month[:3],
            "mm": f"{date.month:02d}",
            "m": str(date.month),
            "dddd": week,
            "ddd": week[:3],
            "dd": f"{day:02d}",
            "d": str(day),
        }
        return TOKEN.sub(lambda m: parts[m[0].lower()], fmt)
    raise Unsupported(f'TEXT with the format "{fmt}"')
