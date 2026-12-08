"""The values formulas work with, and Excel's rules for converting and comparing them.

Mirrors: typescript/packages/spreadsheet/tools/shared/formula-values.ts
An empty cell is None. True and False are tested before numbers, because bool is an int in Python.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from typing import Any

from ._formula_parse import Reference, Unsupported


class ExcelError(Exception):
    """An Excel error value such as #DIV/0!. Raised to propagate, and caught by IFERROR."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code

    def __eq__(self, other: object) -> bool:
        return isinstance(other, ExcelError) and other.code == self.code

    def __hash__(self) -> int:
        return hash(self.code)


def div() -> ExcelError:
    return ExcelError("#DIV/0!")


def na() -> ExcelError:
    return ExcelError("#N/A")


def name_error() -> ExcelError:
    return ExcelError("#NAME?")


def num() -> ExcelError:
    return ExcelError("#NUM!")


def ref_error() -> ExcelError:
    return ExcelError("#REF!")


def value_error() -> ExcelError:
    return ExcelError("#VALUE!")


Scalar = Any
Value = Any


class Area:
    """A block of values: a range of cells or an array."""

    def __init__(
        self,
        rows: int,
        columns: int,
        used_rows: int,
        used_columns: int,
        at: Callable[[int, int], Scalar],
        ref: Reference | None = None,
    ) -> None:
        self.rows = rows
        self.columns = columns
        # Rows and columns that can hold something; the rest of a whole column is empty.
        self.used_rows = used_rows
        self.used_columns = used_columns
        self.at = at
        self.ref = ref


def array_area(data: list[list[Scalar]]) -> Area:
    width = len(data[0]) if data else 0
    return Area(len(data), width, len(data), width, lambda r, c: data[r][c])


def kind(value: Scalar) -> str:
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    return "string" if isinstance(value, str) else "other"


def is_number(value: Scalar) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


NUMERIC = re.compile(r"[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d*)?([eE][+-]?\d+)?%?", re.ASCII)


def text_to_number(text: str) -> float | None:
    """The number a piece of text stands for, as when Excel adds "2" to 1."""
    trimmed = text.strip()
    if not re.search(r"[0-9]", trimmed) or not NUMERIC.fullmatch(trimmed):
        return None
    try:
        number = float(trimmed.replace(",", "").replace("%", ""))
    except ValueError:
        return None
    if not math.isfinite(number):
        return None
    return number / 100 if trimmed.endswith("%") else number


def to_number(value: Scalar) -> float:
    if isinstance(value, ExcelError):
        raise ExcelError(value.code)
    if value is None:
        return 0.0
    if isinstance(value, (bool, int, float)):
        return float(value)
    number = text_to_number(value)
    if number is not None:
        return number
    # Excel reads dates in text by the machine's locale, so they are not guessed at here.
    if re.match(r"\s*\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}", value) or re.match(
        r"\s*\d{1,2}:\d{2}", value
    ):
        raise Unsupported(f'the text "{value}" would be read as a date or time')
    raise value_error()


def round15(value: float) -> float:
    """Excel compares numbers to 15 significant digits, so 0.1+0.2 equals 0.3."""
    return float(f"{value:.15g}")


def number_to_text(value: float) -> str:
    """A number the way Excel shows it when it joins it to text: 15 significant digits."""
    if value == 0:
        return "0"
    mantissa, power = f"{value:.14e}".split("e")
    sign = "-" if value < 0 else ""
    digits = mantissa.lstrip("-").replace(".", "").rstrip("0")
    exponent = int(power)
    if abs(exponent) < 20:
        whole = "0" if exponent < 0 else digits[: exponent + 1].ljust(exponent + 1, "0")
        rest = "0" * (-exponent - 1) + digits if exponent < 0 else digits[exponent + 1 :]
        plain = f"{whole}.{rest}" if rest else whole
        # The sign does not count towards the length.
        if len(plain) <= 20:
            return sign + plain
    tail = f".{digits[1:]}" if len(digits) > 1 else ""
    return f"{sign}{digits[0]}{tail}E{'-' if exponent < 0 else '+'}{abs(exponent):02d}"


def to_text(value: Scalar) -> str:
    if isinstance(value, ExcelError):
        raise ExcelError(value.code)
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    return value if isinstance(value, str) else number_to_text(value)


def to_boolean(value: Scalar) -> bool:
    if isinstance(value, ExcelError):
        raise ExcelError(value.code)
    if value is None:
        return False
    if isinstance(value, (bool, int, float)):
        return value != 0
    upper = value.upper()
    if upper in ("TRUE", "FALSE"):
        return upper == "TRUE"
    raise value_error()


RANK = {"number": 0, "string": 1, "boolean": 2}


def sort_key(text: str) -> list[tuple[int, str]]:
    """Excel puts punctuation and spaces first, then digits, then letters, ignoring case."""
    return [(2 if ch.isalpha() else 1 if ch.isnumeric() else 0, ch) for ch in text.upper()]


def compare(a: Scalar, b: Scalar) -> int:
    """-1, 0 or 1. Numbers sort before text and text before booleans."""
    for side in (a, b):
        if isinstance(side, ExcelError):
            raise ExcelError(side.code)

    # An empty cell counts as 0, "" or FALSE, whichever the other side is.
    def blank(other: Scalar) -> Scalar:
        return "" if isinstance(other, str) else False if isinstance(other, bool) else 0

    x = blank(b) if a is None else a
    y = blank(a) if b is None else b
    difference = RANK[kind(x)] - RANK[kind(y)]
    if difference:
        return 1 if difference > 0 else -1
    if isinstance(x, str):
        left, right = sort_key(x), sort_key(y)
    else:
        left, right = round15(x), round15(y)
    return (left > right) - (left < right)


def wildcard(pattern: str, whole: bool = True) -> re.Pattern[str]:
    """A pattern with * ? and ~ as Excel uses them."""
    source = []
    i = 0
    while i < len(pattern):
        ch = pattern[i]
        if ch == "~" and pattern[i + 1 : i + 2] and pattern[i + 1] in "*?~":
            i += 1
            source.append(re.escape(pattern[i]))
        elif ch == "*":
            source.append(r"[\s\S]*")
        elif ch == "?":
            source.append(r"[\s\S]")
        else:
            source.append(re.escape(ch))
        i += 1
    body = "".join(source)
    return re.compile(rf"\A{body}\Z" if whole else body, re.IGNORECASE)


def _text_or_number(value: Scalar) -> float | None:
    if is_number(value):
        return float(value)
    return text_to_number(value) if isinstance(value, str) else None


def criterion(wanted: Scalar) -> Callable[[Scalar], bool]:
    """The test COUNTIF and SUMIF apply to each cell, from a criterion such as ">5" or "p*"."""
    if isinstance(wanted, ExcelError):
        code = wanted.code
        return lambda value: isinstance(value, ExcelError) and value.code == code
    if isinstance(wanted, bool):
        return lambda value: value is wanted
    if is_number(wanted):

        def same(value: Scalar) -> bool:
            found = _text_or_number(value)
            return found is not None and round15(found) == round15(wanted)

        return same
    match = re.match(r"(<>|<=|>=|=|<|>)?([\s\S]*)", wanted or "")
    assert match
    op, operand = match[1] or "", match[2]
    number = text_to_number(operand)
    boolean = operand.upper() == "TRUE" if operand.upper() in ("TRUE", "FALSE") else None

    def equals(value: Scalar) -> bool:
        if isinstance(value, ExcelError):
            return value.code == operand.upper()
        if operand == "":
            return value is None or value == ""
        if number is not None:
            found = _text_or_number(value)
            return found is not None and round15(found) == round15(number)
        if boolean is not None:
            return value is boolean
        return isinstance(value, str) and bool(wildcard(operand).search(value))

    if op == "":
        return equals
    # "=" alone means truly empty, and "<>" alone means anything at all.
    if op == "=":
        return (lambda value: value is None) if operand == "" else equals
    if op == "<>":
        if operand == "":
            return lambda value: value is not None
        return lambda value: not equals(value)

    def passes(difference: float) -> bool:
        if op == "<":
            return difference < 0
        if op == ">":
            return difference > 0
        return difference <= 0 if op == "<=" else difference >= 0

    if number is not None:
        return lambda value: is_number(value) and passes(round15(value) - round15(number))
    return lambda value: isinstance(value, str) and passes(compare(value, operand))
