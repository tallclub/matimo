"""The Excel functions this engine calculates. A function that is not here is reported by name.

Mirrors: typescript/packages/spreadsheet/tools/shared/formula-functions.ts
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from ._formula_dates import add_months, date_serial, to_date, to_serial
from ._formula_parse import Unsupported
from ._formula_text import format_value
from ._formula_values import (
    Area,
    ExcelError,
    Scalar,
    Value,
    array_area,
    compare,
    criterion,
    div,
    is_number,
    kind,
    na,
    num,
    ref_error,
    round15,
    text_to_number,
    to_boolean,
    to_number,
    to_text,
    value_error,
    wildcard,
)


@dataclass
class Context:
    """Where a formula is, and what functions may ask of the workbook."""

    sheet: str
    row: int
    column: int
    date1904: bool
    now: datetime
    # Count work, so a formula cannot run without end.
    spend: Callable[[int], None]
    # Part of a block, as a block. Rows and columns count from 0.
    slice: Callable[[Area, int, int, int, int], Area]
    # True for a cell SUBTOTAL leaves out.
    skipped: Callable[[Area, int, int, bool], bool]
    # Inside SUMPRODUCT, operators work cell by cell over blocks.
    array: bool = False


@dataclass(frozen=True)
class ExcelFunction:
    least: int
    most: int
    # One letter per parameter, the last repeating: "a" takes a block as it is, "v" one value.
    takes: str
    run: Callable[[list[Value], Context], Value]


FUNCTIONS: dict[str, ExcelFunction] = {}
MANY = 255
Run = Callable[[list[Value], Context], Value]


def define(names: str, least: int, most: int, takes: str) -> Callable[[Any], Any]:
    def register(run: Run) -> Run:
        for name in names.split("|"):
            FUNCTIONS[name] = ExcelFunction(least, most, takes, run)
        return run

    return register


def values_of(area_: Area, context: Context) -> list[Scalar]:
    """The cells of a block that can hold something, row by row."""
    context.spend(area_.used_rows * area_.used_columns)
    return [area_.at(r, c) for r in range(area_.used_rows) for c in range(area_.used_columns)]


def scalar(value: Value) -> Scalar:
    if not isinstance(value, Area):
        return value
    if value.rows == 1 and value.columns == 1:
        return value.at(0, 0)
    raise Unsupported("a block of cells is used where one value is needed")


def number(value: Value) -> float:
    return to_number(scalar(value))


def text(value: Value) -> str:
    return to_text(scalar(value))


def boolean(value: Value) -> bool:
    return to_boolean(scalar(value))


def optional(args: list[Value], index: int, fallback: float) -> float:
    return number(args[index]) if len(args) > index else fallback


def finite(value: float) -> float:
    if not math.isfinite(value):
        raise num()
    return value


def whole(value: Value) -> int:
    return math.trunc(round15(finite(number(value))))


def strict(value: Value) -> float:
    """For the functions that came from the Analysis ToolPak, which refuse TRUE and FALSE."""
    if isinstance(scalar(value), bool):
        raise value_error()
    return finite(number(value))


def raise_if_error(value: Scalar) -> None:
    if isinstance(value, ExcelError):
        raise ExcelError(value.code)


def numbers(args: list[Value], context: Context) -> list[float]:
    """The numbers an aggregate such as SUM works on.

    Text and booleans inside a block are ignored, while those typed into the formula are converted.
    """
    found: list[float] = []
    for arg in args:
        if isinstance(arg, Area):
            for value in values_of(arg, context):
                raise_if_error(value)
                if is_number(value):
                    found.append(float(value))
        else:
            found.append(to_number(arg))
    return found


def _total(values: list[float]) -> float:
    total = 0.0
    for value in values:
        total += value
    return total


def _mean(values: list[float]) -> float:
    if not values:
        raise div()
    return _total(values) / len(values)


def _variance(values: list[float], sample: bool) -> float:
    if len(values) < (2 if sample else 1):
        raise div()
    middle = _mean(values)
    return _total([(v - middle) ** 2 for v in values]) / (len(values) - (1 if sample else 0))


def _percentile(values: list[float], fraction: float) -> float:
    if not values or fraction < 0 or fraction > 1:
        raise num()
    order = sorted(values)
    place = fraction * (len(order) - 1)
    low, high = math.floor(place), math.ceil(place)
    return order[low] + (order[high] - order[low]) * (place - low)


AGGREGATES: dict[str, Callable[[list[float]], float]] = {
    "SUM": _total,
    "AVERAGE": _mean,
    "MIN": lambda v: min(v, default=0.0),
    "MAX": lambda v: max(v, default=0.0),
    "PRODUCT": lambda v: math.prod(v) if v else 0.0,
    "MEDIAN": lambda v: _percentile(v, 0.5),
    "STDEV|STDEV.S": lambda v: math.sqrt(_variance(v, True)),
    "STDEVP|STDEV.P": lambda v: math.sqrt(_variance(v, False)),
    "VAR|VAR.S": lambda v: _variance(v, True),
    "VARP|VAR.P": lambda v: _variance(v, False),
}


def _aggregate(run: Callable[[list[float]], float]) -> Run:
    return lambda args, context: finite(run(numbers(args, context)))


for _names, _run in AGGREGATES.items():
    define(_names, 1, MANY, "a")(_aggregate(_run))


@define("MODE|MODE.SNGL", 1, MANY, "a")
def _mode(args: list[Value], context: Context) -> Value:
    counts: dict[float, int] = {}
    given = [a if isinstance(a, Area) else array_area([[a]]) for a in args]
    for value in numbers(given, context):
        counts[value] = counts.get(value, 0) + 1
    best, most = None, 1
    for value, count in counts.items():
        if count > most:
            best, most = value, count
    if best is None:
        raise na()
    return best


@define("COUNT", 1, MANY, "a")
def _count(args: list[Value], context: Context) -> Value:
    count = 0
    for arg in args:
        if isinstance(arg, Area):
            count += sum(1 for v in values_of(arg, context) if is_number(v))
        elif isinstance(arg, ExcelError):
            continue
        elif not isinstance(arg, str) or text_to_number(arg) is not None:
            count += 1
    return count


@define("COUNTA", 1, MANY, "a")
def _counta(args: list[Value], context: Context) -> Value:
    return sum(
        sum(1 for v in values_of(a, context) if v is not None) if isinstance(a, Area) else 1
        for a in args
    )


def area(value: Value) -> Area:
    if not isinstance(value, Area):
        raise value_error()
    return value


@define("COUNTBLANK", 1, 1, "a")
def _countblank(args: list[Value], context: Context) -> Value:
    block = area(args[0])
    filled = sum(1 for v in values_of(block, context) if v is not None and v != "")
    return block.rows * block.columns - filled


def _kth(smallest: bool) -> Run:
    def run(args: list[Value], context: Context) -> Value:
        order = sorted(numbers([args[0]], context))
        # Excel rounds a fractional place down for SMALL and up for LARGE.
        wanted = finite(number(args[1]))
        if wanted < 1 or wanted > len(order):
            raise num()
        place = math.floor(wanted) if smallest else math.ceil(wanted)
        return order[place - 1] if smallest else order[len(order) - place]

    return run


define("SMALL", 2, 2, "av")(_kth(True))
define("LARGE", 2, 2, "av")(_kth(False))


@define("RANK|RANK.EQ", 2, 3, "vav")
def _rank(args: list[Value], context: Context) -> Value:
    wanted = number(args[0])
    every = numbers([args[1]], context)
    ascending = len(args) > 2 and number(args[2]) != 0
    if wanted not in every:
        raise na()
    return 1 + sum(1 for v in every if (v < wanted if ascending else v > wanted))


@define("PERCENTILE|PERCENTILE.INC", 2, 2, "av")
def _percentile_of(args: list[Value], context: Context) -> Value:
    return _percentile(numbers([args[0]], context), number(args[1]))


@define("QUARTILE|QUARTILE.INC", 2, 2, "av")
def _quartile(args: list[Value], context: Context) -> Value:
    return _percentile(numbers([args[0]], context), whole(args[1]) / 4)


@define("SUMPRODUCT", 1, MANY, "a")
def _sumproduct(args: list[Value], context: Context) -> Value:
    if any(isinstance(a, Area) and a.rows * a.columns == 1 and a.at(0, 0) is None for a in args):
        raise value_error()
    blocks = [a if isinstance(a, Area) else array_area([[a]]) for a in args]
    rows, columns = blocks[0].rows, blocks[0].columns
    if any(b.rows != rows or b.columns != columns for b in blocks):
        raise value_error()
    used_rows = max(b.used_rows for b in blocks)
    used_columns = max(b.used_columns for b in blocks)
    context.spend(used_rows * used_columns * len(blocks))
    total = 0.0
    for r in range(used_rows):
        for c in range(used_columns):
            product = 1.0
            for block in blocks:
                value = block.at(r, c)
                raise_if_error(value)
                product *= value if is_number(value) else 0
            total += product
    return total


SUBTOTALS = (
    "AVERAGE",
    "",
    "",
    "MAX",
    "MIN",
    "PRODUCT",
    "STDEV|STDEV.S",
    "STDEVP|STDEV.P",
    "SUM",
    "VAR|VAR.S",
    "VARP|VAR.P",
)


@define("SUBTOTAL", 2, MANY, "va")
def _subtotal(args: list[Value], context: Context) -> Value:
    asked = whole(args[0])
    hidden = asked > 100
    which = asked - 100 if hidden else asked
    found: list[float] = []
    filled = 0
    for block in args[1:]:
        if not isinstance(block, Area):
            raise value_error()
        context.spend(block.used_rows * block.used_columns)
        for r in range(block.used_rows):
            for c in range(block.used_columns):
                value = block.at(r, c)
                if context.skipped(block, r, c, hidden):
                    continue
                raise_if_error(value)
                if value is not None:
                    filled += 1
                if is_number(value):
                    found.append(float(value))
    if which == 2:
        return len(found)
    if which == 3:
        return filled
    if not 1 <= which <= len(SUBTOTALS):
        raise value_error()
    return finite(AGGREGATES[SUBTOTALS[which - 1]](found))


# Conditions


def matching(
    pairs: list[Value], context: Context, visit: Callable[[int, int], None]
) -> tuple[int, bool, int]:
    """Visit the positions that pass every (range, criterion) pair.

    Returns the size of the ranges, whether an empty position passes, and how many were visited.
    """
    tests = []
    for i in range(0, len(pairs), 2):
        if i + 1 >= len(pairs):
            raise value_error()
        tests.append((area(pairs[i]), criterion(scalar(pairs[i + 1]))))
    first = tests[0][0]
    if any(b.rows != first.rows or b.columns != first.columns for b, _ in tests):
        raise value_error()
    rows = max(b.used_rows for b, _ in tests)
    columns = max(b.used_columns for b, _ in tests)
    context.spend(rows * columns * len(tests))
    for r in range(rows):
        for c in range(columns):
            if all(test(block.at(r, c)) for block, test in tests):
                visit(r, c)
    return first.rows * first.columns, all(test(None) for _, test in tests), rows * columns


def selected(values: Area, pairs: list[Value], context: Context) -> list[float]:
    """The numbers of `values` at the positions that pass."""
    found: list[float] = []
    first = area(pairs[0])
    if values.rows != first.rows or values.columns != first.columns:
        raise value_error()

    def take(r: int, c: int) -> None:
        value = values.at(r, c)
        raise_if_error(value)
        if is_number(value):
            found.append(float(value))

    matching(pairs, context, take)
    return found


def _countif(args: list[Value], context: Context) -> Value:
    found: list[int] = []
    total, blanks_pass, visited = matching(args, context, lambda r, c: found.append(1))
    return len(found) + (total - visited if blanks_pass else 0)


define("COUNTIF", 2, 2, "av")(_countif)
define("COUNTIFS", 2, MANY, "av" * 128)(_countif)


def aligned(args: list[Value], context: Context) -> Area:
    """SUMIF takes a third range by its top left corner and gives it the shape of the first."""
    first = area(args[0])
    if len(args) <= 2:
        return first
    return context.slice(area(args[2]), 0, 0, first.rows, first.columns)


define("SUMIF", 2, 3, "ava")(
    lambda args, context: _total(selected(aligned(args, context), args[:2], context))
)
define("AVERAGEIF", 2, 3, "ava")(
    lambda args, context: _mean(selected(aligned(args, context), args[:2], context))
)


def _conditional(name: str) -> Run:
    return lambda args, context: AGGREGATES[name](selected(area(args[0]), args[1:], context))


for _name, _base in (
    ("SUMIFS", "SUM"),
    ("AVERAGEIFS", "AVERAGE"),
    ("MINIFS", "MIN"),
    ("MAXIFS", "MAX"),
):
    define(_name, 3, MANY, "a" + "av" * 127)(_conditional(_base))


# Arithmetic


def _sqrt(v: float) -> float:
    if v < 0:
        raise num()
    return math.sqrt(v)


def _ln(v: float) -> float:
    if v <= 0:
        raise num()
    return math.log(v)


def _log10(v: float) -> float:
    if v <= 0:
        raise num()
    return math.log10(v)


def _unary(run: Callable[[float], float]) -> Run:
    return lambda args, context: finite(run(finite(number(args[0]))))


for _name, _single in (
    ("ABS", abs),
    ("SIGN", lambda v: float((v > 0) - (v < 0))),
    ("INT", lambda v: float(math.floor(round15(v)))),
    ("SQRT", _sqrt),
    ("EXP", math.exp),
    ("LN", _ln),
    ("LOG10", _log10),
):
    define(_name, 1, 1, "v")(_unary(_single))

define("PI", 0, 0, "v")(lambda args, context: math.pi)


@define("LOG", 1, 2, "v")
def _log(args: list[Value], context: Context) -> Value:
    value = number(args[0])
    base = optional(args, 1, 10)
    if value <= 0 or base <= 0:
        raise num()
    if base == 1:
        raise div()
    return round15(math.log(value) / math.log(base))


def raised(base: float, exponent: float) -> float:
    """A power that reports what has no real value, with 0 to the 0 left as 1."""
    if base == 0 and exponent < 0:
        raise div()
    try:
        result = base**exponent
    except OverflowError:
        raise num() from None
    if isinstance(result, complex):
        raise num()
    return finite(result)


def power(base: float, exponent: float) -> float:
    if base == 0 and exponent == 0:
        raise num()
    return raised(base, exponent)


define("POWER", 2, 2, "v")(lambda args, context: power(number(args[0]), number(args[1])))


def _half_up(value: float) -> float:
    return float(math.floor(value + 0.5))


def round_to(value: float, digits: float, how: Callable[[float], float]) -> float:
    """Round at a number of decimals the way Excel does: on the 15 digits it shows."""
    places = max(-308, min(308, math.trunc(digits)))
    factor = 10.0 ** abs(places)
    shifted = round15(abs(value) * factor if places >= 0 else abs(value) / factor)
    if not math.isfinite(shifted):
        return value
    rounded = float(how(shifted))
    result = rounded / factor if places >= 0 else rounded * factor
    return result if value > 0 else -result if value < 0 else 0.0


def _rounding(how: Callable[[float], float]) -> Run:
    return lambda args, context: round_to(finite(number(args[0])), finite(number(args[1])), how)


define("ROUND", 2, 2, "v")(_rounding(_half_up))
define("ROUNDUP", 2, 2, "v")(_rounding(math.ceil))
define("ROUNDDOWN", 2, 2, "v")(_rounding(math.floor))
define("TRUNC", 1, 2, "v")(
    lambda args, context: round_to(
        finite(number(args[0])), finite(optional(args, 1, 0)), math.floor
    )
)


@define("MROUND", 2, 2, "v")
def _mround(args: list[Value], context: Context) -> Value:
    value, multiple = strict(args[0]), strict(args[1])
    if multiple == 0:
        return 0
    if value * multiple < 0:
        raise num()
    return round15(_half_up(round15(value / multiple)) * multiple)


def _to_multiple(how: Callable[[float], float], at_zero: float | None) -> Run:
    def run(args: list[Value], context: Context) -> Value:
        value, step = finite(number(args[0])), finite(number(args[1]))
        if value == 0:
            return 0
        if step == 0:
            if at_zero is None:
                raise div()
            return at_zero
        if value > 0 and step < 0:
            raise num()
        return round15(how(round15(value / step)) * step)

    return run


define("CEILING", 2, 2, "v")(_to_multiple(math.ceil, 0))
define("FLOOR", 2, 2, "v")(_to_multiple(math.floor, None))


@define("MOD", 2, 2, "v")
def _mod(args: list[Value], context: Context) -> Value:
    value, divisor = finite(number(args[0])), finite(number(args[1]))
    if divisor == 0:
        raise div()
    # Excel gives up past this quotient.
    if abs(value / divisor) >= 1.125e12:
        raise num()
    rest = math.fmod(value, divisor)
    return rest + divisor if rest != 0 and (rest < 0) != (divisor < 0) else rest


@define("QUOTIENT", 2, 2, "v")
def _quotient(args: list[Value], context: Context) -> Value:
    value, divisor = strict(args[0]), strict(args[1])
    if divisor == 0:
        raise div()
    return math.trunc(finite(value / divisor))


define("ISEVEN", 1, 1, "v")(lambda args, context: math.trunc(strict(args[0])) % 2 == 0)
define("ISODD", 1, 1, "v")(lambda args, context: math.trunc(strict(args[0])) % 2 == 1)


# Logic and information. IF, IFERROR and others that skip arguments live in the evaluator.


def _logicals(args: list[Value], context: Context) -> list[bool]:
    found: list[bool] = []
    for arg in args:
        if isinstance(arg, Area):
            for value in values_of(arg, context):
                raise_if_error(value)
                if isinstance(value, (bool, int, float)):
                    found.append(to_boolean(value))
        elif not isinstance(arg, str) or arg.upper() in ("TRUE", "FALSE"):
            found.append(to_boolean(arg))
    if not found:
        raise value_error()
    return found


define("AND", 1, MANY, "a")(lambda args, context: all(_logicals(args, context)))
define("OR", 1, MANY, "a")(lambda args, context: any(_logicals(args, context)))
define("XOR", 1, MANY, "a")(lambda args, context: sum(_logicals(args, context)) % 2 == 1)
define("NOT", 1, 1, "v")(lambda args, context: not boolean(args[0]))
define("TRUE", 0, 0, "v")(lambda args, context: True)
define("FALSE", 0, 0, "v")(lambda args, context: False)
define("NA", 0, 0, "v")(lambda args, context: na())

define("ISBLANK", 1, 1, "v")(lambda args, context: scalar(args[0]) is None)
define("ISNUMBER", 1, 1, "v")(lambda args, context: is_number(scalar(args[0])))
define("ISTEXT", 1, 1, "v")(lambda args, context: isinstance(scalar(args[0]), str))
define("ISLOGICAL", 1, 1, "v")(lambda args, context: isinstance(scalar(args[0]), bool))
define("ISERROR", 1, 1, "v")(lambda args, context: isinstance(scalar(args[0]), ExcelError))


@define("ISERR", 1, 1, "v")
def _iserr(args: list[Value], context: Context) -> Value:
    value = scalar(args[0])
    return isinstance(value, ExcelError) and value.code != "#N/A"


@define("ISNA", 1, 1, "v")
def _isna(args: list[Value], context: Context) -> Value:
    value = scalar(args[0])
    return isinstance(value, ExcelError) and value.code == "#N/A"


@define("N", 1, 1, "v")
def _n(args: list[Value], context: Context) -> Value:
    value = scalar(args[0])
    if isinstance(value, ExcelError) or is_number(value):
        return value
    return 1 if value is True else 0


# Lookup


def block_of(value: Value) -> Area:
    """A single value counts as a block of one."""
    raise_if_error(value)
    return value if isinstance(value, Area) else array_area([[value]])


@dataclass
class Line:
    size: int
    used: int  # positions that can hold something
    at: Callable[[int], Scalar]


def line(block: Area) -> Line:
    if block.columns == 1:
        return Line(block.rows, block.used_rows, lambda i: block.at(i, 0))
    if block.rows == 1:
        return Line(block.columns, block.used_columns, lambda i: block.at(0, i))
    raise na()


def _comparable(value: Scalar, wanted: Scalar) -> bool:
    return value is not None and not isinstance(value, ExcelError) and kind(value) == kind(wanted)


def exact(
    wanted: Scalar,
    values: Line,
    context: Context,
    pattern: bool = False,
    from_end: bool = False,
) -> int:
    match = wildcard(wanted) if pattern and isinstance(wanted, str) else None
    context.spend(values.used)
    order = range(values.used - 1, -1, -1) if from_end else range(values.used)
    for i in order:
        value = values.at(i)
        if not _comparable(value, wanted):
            continue
        if match.search(value) if match else compare(value, wanted) == 0:
            return i
    return -1


def sorted_search(wanted: Scalar, values: Line, context: Context, descending: bool = False) -> int:
    """Excel's search of sorted values: the last one not past what is wanted."""
    low, high, found = 0, values.used - 1, -1
    while low <= high:
        context.spend(1)
        middle = (low + high) // 2
        probe = middle
        # Cells of another type are stepped over.
        while probe <= high and not _comparable(values.at(probe), wanted):
            probe += 1
        if probe > high:
            high = middle - 1
            continue
        difference = compare(values.at(probe), wanted)
        if difference >= 0 if descending else difference <= 0:
            found = probe
            low = probe + 1
        else:
            high = middle - 1
    return found


def lookup_value(value: Value) -> Scalar:
    wanted = scalar(value)
    raise_if_error(wanted)
    return 0 if wanted is None else wanted


def _table_lookup(vertical: bool) -> Run:
    def run(args: list[Value], context: Context) -> Value:
        wanted = lookup_value(args[0])
        if not isinstance(args[1], (Area, ExcelError)):
            raise value_error() if isinstance(args[1], str) else na()
        table = block_of(args[1])
        index = whole(args[2])
        approximate = boolean(args[3]) if len(args) > 3 else True
        if index < 1:
            raise value_error()
        if index > (table.columns if vertical else table.rows):
            raise ref_error()
        keys = (
            Line(table.rows, table.used_rows, lambda i: table.at(i, 0))
            if vertical
            else Line(table.columns, table.used_columns, lambda i: table.at(0, i))
        )
        found = (
            sorted_search(wanted, keys, context)
            if approximate
            else exact(wanted, keys, context, pattern=True)
        )
        if found < 0:
            raise na()
        return table.at(found, index - 1) if vertical else table.at(index - 1, found)

    return run


define("VLOOKUP", 3, 4, "vavv")(_table_lookup(True))
define("HLOOKUP", 3, 4, "vavv")(_table_lookup(False))


@define("MATCH", 2, 3, "vav")
def _match(args: list[Value], context: Context) -> Value:
    wanted = lookup_value(args[0])
    # Excel finds nothing in a single value that is not a range or an array.
    if not isinstance(args[1], Area):
        raise na()
    values = line(args[1])
    how = optional(args, 2, 1)
    found = (
        exact(wanted, values, context, pattern=True)
        if how == 0
        else sorted_search(wanted, values, context, how < 0)
    )
    if found < 0:
        raise na()
    return found + 1


def _x_find(
    wanted: Scalar, values: Line, match_mode: float, search_mode: float, context: Context
) -> int:
    """The position XLOOKUP and XMATCH choose, or -1."""
    if match_mode not in (0, -1, 1, 2) or search_mode not in (1, -1, 2, -2):
        raise value_error()
    found = exact(wanted, values, context, pattern=match_mode == 2, from_end=search_mode == -1)
    if found >= 0 or match_mode in (0, 2):
        return found
    # The nearest value below or above.
    best = -1
    context.spend(values.used)
    for i in range(values.used):
        value = values.at(i)
        if not _comparable(value, wanted):
            continue
        difference = compare(value, wanted)
        if difference > 0 if match_mode == -1 else difference < 0:
            continue
        if best < 0 or compare(value, values.at(best)) == (1 if match_mode == -1 else -1):
            best = i
    return best


@define("XMATCH", 2, 4, "vavv")
def _xmatch(args: list[Value], context: Context) -> Value:
    found = _x_find(
        lookup_value(args[0]),
        line(area(args[1])),
        optional(args, 2, 0),
        optional(args, 3, 1),
        context,
    )
    if found < 0:
        raise na()
    return found + 1


@define("XLOOKUP", 3, 6, "vaavvv")
def _xlookup(args: list[Value], context: Context) -> Value:
    keys, results = area(args[1]), area(args[2])
    values = line(keys)
    vertical = keys.columns == 1
    if values.size != (results.rows if vertical else results.columns):
        raise value_error()
    found = _x_find(
        lookup_value(args[0]), values, optional(args, 4, 0), optional(args, 5, 1), context
    )
    if found < 0:
        # An argument left out between commas arrives as None.
        if len(args) > 3 and args[3] is not None:
            return args[3]
        raise na()
    result = (
        context.slice(results, found, 0, 1, results.columns)
        if vertical
        else context.slice(results, 0, found, results.rows, 1)
    )
    return result.at(0, 0) if result.rows == 1 and result.columns == 1 else result


@define("INDEX", 2, 3, "avv")
def _index(args: list[Value], context: Context) -> Value:
    block = block_of(args[0])
    row = whole(args[1])
    column = whole(args[2]) if len(args) > 2 else 0
    # INDEX(A1:G1, 3) counts along the single row.
    if len(args) <= 2 and block.rows == 1:
        row, column = 1, row
    elif len(args) <= 2 and block.columns == 1:
        column = 1
    if row < 0 or column < 0:
        raise value_error()
    if row > block.rows or column > block.columns:
        raise ref_error()
    return context.slice(
        block,
        row - 1 if row else 0,
        column - 1 if column else 0,
        1 if row else block.rows,
        1 if column else block.columns,
    )


@define("ROW", 0, 1, "a")
def _row(args: list[Value], context: Context) -> Value:
    if not args:
        return context.row
    block = area(args[0])
    if not block.ref or block.rows > 1:
        raise Unsupported("ROW takes one cell here")
    return block.ref.row1


@define("COLUMN", 0, 1, "a")
def _column(args: list[Value], context: Context) -> Value:
    if not args:
        return context.column
    block = area(args[0])
    if not block.ref or block.columns > 1:
        raise Unsupported("COLUMN takes one cell here")
    return block.ref.column1


define("ROWS", 1, 1, "a")(lambda args, context: args[0].rows if isinstance(args[0], Area) else 1)
define("COLUMNS", 1, 1, "a")(
    lambda args, context: args[0].columns if isinstance(args[0], Area) else 1
)


# Text. Excel counts characters as UTF-16 units, so these do too.

MAX_TEXT = 32_767


def units(value: str) -> bytes:
    return value.encode("utf-16-le", "surrogatepass")


def length(value: str) -> int:
    return len(units(value)) // 2


def part(value: str, start: int, end: int | None = None) -> str:
    data = units(value)[start * 2 : None if end is None else end * 2]
    return data.decode("utf-16-le", "surrogatepass")


def _limited(value: str) -> str:
    if length(value) > MAX_TEXT:
        raise value_error()
    return value


def _size(value: Value) -> int:
    found = whole(value)
    if found < 0:
        raise value_error()
    return found


def _joined(args: list[Value], context: Context, skip_empty: bool, separator: str) -> str:
    parts: list[str] = []
    total = 0
    for arg in args:
        for value in values_of(arg, context) if isinstance(arg, Area) else [arg]:
            piece = to_text(value)
            if skip_empty and piece == "":
                continue
            total += length(piece) + length(separator)
            if total > MAX_TEXT + length(separator):
                raise value_error()
            parts.append(piece)
    return separator.join(parts)


define("CONCAT", 1, MANY, "a")(lambda args, context: _joined(args, context, False, ""))
define("CONCATENATE", 1, MANY, "v")(lambda args, context: _limited("".join(text(a) for a in args)))
define("TEXTJOIN", 3, MANY, "vva")(
    lambda args, context: _joined(args[2:], context, boolean(args[1]), text(args[0]))
)
define("LEFT", 1, 2, "v")(
    lambda args, context: part(text(args[0]), 0, _size(args[1]) if len(args) > 1 else 1)
)


@define("RIGHT", 1, 2, "v")
def _right(args: list[Value], context: Context) -> Value:
    value = text(args[0])
    size = _size(args[1]) if len(args) > 1 else 1
    return part(value, max(length(value) - size, 0))


@define("MID", 3, 3, "v")
def _mid(args: list[Value], context: Context) -> Value:
    start = whole(args[1])
    if start < 1:
        raise value_error()
    return part(text(args[0]), start - 1, start - 1 + _size(args[2]))


define("LEN", 1, 1, "v")(lambda args, context: length(text(args[0])))
define("LOWER", 1, 1, "v")(lambda args, context: text(args[0]).lower())
define("UPPER", 1, 1, "v")(lambda args, context: text(args[0]).upper())


@define("PROPER", 1, 1, "v")
def _proper(args: list[Value], context: Context) -> Value:
    result, after_letter = [], False
    for ch in text(args[0]).lower():
        result.append(ch.upper() if ch.isalpha() and not after_letter else ch)
        after_letter = ch.isalpha()
    return "".join(result)


define("TRIM", 1, 1, "v")(
    lambda args, context: " ".join(piece for piece in text(args[0]).split(" ") if piece)
)


@define("SUBSTITUTE", 3, 4, "v")
def _substitute(args: list[Value], context: Context) -> Value:
    value, old, new = text(args[0]), text(args[1]), text(args[2])
    which = whole(args[3]) if len(args) > 3 else None
    if which is not None and which < 1:
        raise value_error()
    if not old:
        return value
    parts = value.split(old)
    if which is None:
        return _limited(new.join(parts))
    if which >= len(parts):
        return value
    return _limited(old.join(parts[:which]) + new + old.join(parts[which:]))


@define("REPLACE", 4, 4, "v")
def _replace(args: list[Value], context: Context) -> Value:
    value = text(args[0])
    start = whole(args[1])
    if start < 1 or _size(args[2]) > MAX_TEXT:
        raise value_error()
    tail = part(value, start - 1 + _size(args[2]))
    return _limited(part(value, 0, start - 1) + text(args[3]) + tail)


def _position(pattern: bool) -> Run:
    def run(args: list[Value], context: Context) -> Value:
        wanted, within = text(args[0]), text(args[1])
        start = whole(args[2]) if len(args) > 2 else 1
        if start < 1 or start > length(within) + 1:
            raise value_error()
        rest = part(within, start - 1)
        if pattern:
            match = wildcard(wanted, whole=False).search(rest)
            found = match.start() if match else -1
        else:
            found = rest.find(wanted)
        if found < 0:
            raise value_error()
        return length(rest[:found]) + start

    return run


define("FIND", 2, 3, "v")(_position(False))
define("SEARCH", 2, 3, "v")(_position(True))


@define("REPT", 2, 2, "v")
def _rept(args: list[Value], context: Context) -> Value:
    value, copies = text(args[0]), _size(args[1])
    if length(value) * copies > MAX_TEXT:
        raise value_error()
    return value * copies


define("EXACT", 2, 2, "v")(lambda args, context: text(args[0]) == text(args[1]))


@define("VALUE", 1, 1, "v")
def _value(args: list[Value], context: Context) -> Value:
    value = scalar(args[0])
    if isinstance(value, bool):
        raise value_error()
    return to_number(value)


@define("CHAR", 1, 1, "v")
def _char(args: list[Value], context: Context) -> Value:
    code = whole(args[0])
    if code < 1 or code > 255:
        raise value_error()
    if code > 127:
        raise Unsupported("CHAR above 127 depends on the machine that opens the file")
    return chr(code)


@define("CODE", 1, 1, "v")
def _code(args: list[Value], context: Context) -> Value:
    value = text(args[0])
    if not value:
        raise value_error()
    if ord(value[0]) > 127:
        raise Unsupported("CODE above 127 depends on the machine that opens the file")
    return ord(value[0])


@define("TEXT", 2, 2, "v")
def _text(args: list[Value], context: Context) -> Value:
    value = scalar(args[0])
    raise_if_error(value)
    if isinstance(scalar(args[1]), bool):
        raise value_error()
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, str) and text_to_number(value) is None:
        return value
    return format_value(finite(to_number(value)), text(args[1]), context.date1904)


# Money


def _type(args: list[Value], index: int) -> int:
    return 1 if optional(args, index, 0) else 0


@define("PMT", 3, 5, "v")
def _pmt(args: list[Value], context: Context) -> Value:
    rate, periods, present = (number(a) for a in args[:3])
    future, due = optional(args, 3, 0), _type(args, 4)
    if periods == 0:
        raise num()
    if rate == 0:
        return -(present + future) / periods
    q = raised(1 + rate, periods)
    return finite(-(rate * (present * q + future)) / ((1 + rate * due) * (q - 1)))


@define("FV", 3, 5, "v")
def _fv(args: list[Value], context: Context) -> Value:
    rate, periods, payment = (number(a) for a in args[:3])
    present, due = optional(args, 3, 0), _type(args, 4)
    if rate == 0:
        return -(present + payment * periods)
    q = raised(1 + rate, periods)
    return finite(-(present * q + (payment * (1 + rate * due) * (q - 1)) / rate))


@define("PV", 3, 5, "v")
def _pv(args: list[Value], context: Context) -> Value:
    rate, periods, payment = (number(a) for a in args[:3])
    future, due = optional(args, 3, 0), _type(args, 4)
    if rate == 0:
        return -(future + payment * periods)
    q = raised(1 + rate, periods)
    return finite(-(future + (payment * (1 + rate * due) * (q - 1)) / rate) / q)


@define("NPER", 3, 5, "v")
def _nper(args: list[Value], context: Context) -> Value:
    rate, payment, present = (number(a) for a in args[:3])
    future, due = optional(args, 3, 0), _type(args, 4)
    if rate == 0:
        if payment == 0:
            raise div()
        return -(present + future) / payment
    level = payment * (1 + rate * due)
    ratio = (level - future * rate) / (level + present * rate)
    if ratio <= 0 or rate <= -1:
        raise num()
    return finite(math.log(ratio) / math.log(1 + rate))


def _solve(f: Callable[[float], float], guess: float) -> float:
    """The rate at which a function reaches zero, by Newton's method."""
    rate = guess
    for _ in range(100):
        step = 1e-6
        try:
            value = f(rate)
            slope = (f(rate + step) - f(rate - step)) / (2 * step)
        except (OverflowError, ZeroDivisionError, ExcelError):
            break
        if not math.isfinite(value) or not math.isfinite(slope) or slope == 0:
            break
        following = rate - value / slope
        if abs(following - rate) < 1e-12:
            return following
        rate = following
    raise Unsupported("RATE or IRR found no answer from that guess; try another guess")


@define("RATE", 3, 6, "v")
def _rate(args: list[Value], context: Context) -> Value:
    periods, payment, present = (number(a) for a in args[:3])
    future, due = optional(args, 3, 0), _type(args, 4)

    def balance(rate: float) -> float:
        if abs(rate) < 1e-12:
            return present + payment * periods + future
        q = raised(1 + rate, periods)
        return present * q + (payment * (1 + rate * due) * (q - 1)) / rate + future

    return _solve(balance, optional(args, 5, 0.1))


def _net_value(rate: float, flows: list[float], first: int) -> float:
    total = 0.0
    for i, flow in enumerate(flows):
        total += flow / raised(1 + rate, i + first)
    return total


@define("NPV", 2, MANY, "va")
def _npv(args: list[Value], context: Context) -> Value:
    rate = number(args[0])
    if rate == -1:
        raise div()
    return finite(_net_value(rate, numbers(args[1:], context), 1))


@define("IRR", 1, 2, "av")
def _irr(args: list[Value], context: Context) -> Value:
    given = args[0] if isinstance(args[0], Area) else array_area([[args[0]]])
    flows = numbers([given], context)
    if not any(f > 0 for f in flows) or not any(f < 0 for f in flows):
        raise num()
    return _solve(lambda rate: _net_value(rate, flows, 0), optional(args, 1, 0.1))


# Dates and times


def _date(value: Value, context: Context) -> datetime:
    return to_date(finite(number(value)), context.date1904)


def _today(context: Context) -> float:
    now = context.now
    return to_serial(datetime(now.year, now.month, now.day), context.date1904)


define("DATE", 3, 3, "v")(
    lambda args, context: date_serial(
        whole(args[0]), whole(args[1]), whole(args[2]), context.date1904
    )
)
define("YEAR", 1, 1, "v")(lambda args, context: _date(args[0], context).year)
define("MONTH", 1, 1, "v")(lambda args, context: _date(args[0], context).month)
define("DAY", 1, 1, "v")(lambda args, context: _date(args[0], context).day)


def _seconds(value: Value) -> int:
    serial = finite(number(value))
    if serial < 0 or serial >= 2_958_466:
        raise num()
    # Hours, minutes and seconds depend only on the fraction of a day.
    return math.floor((serial - math.floor(serial)) * 86_400 + 0.5) % 86_400


define("HOUR", 1, 1, "v")(lambda args, context: _seconds(args[0]) // 3600)
define("MINUTE", 1, 1, "v")(lambda args, context: _seconds(args[0]) // 60 % 60)
define("SECOND", 1, 1, "v")(lambda args, context: _seconds(args[0]) % 60)


@define("TIME", 3, 3, "v")
def _time(args: list[Value], context: Context) -> Value:
    parts = [whole(a) for a in args]
    total = parts[0] * 3600 + parts[1] * 60 + parts[2]
    if total < 0 or any(p > 32_767 for p in parts):
        raise num()
    return (total % 86_400) / 86_400


define("TODAY", 0, 0, "v")(lambda args, context: _today(context))


@define("NOW", 0, 0, "v")
def _now(args: list[Value], context: Context) -> Value:
    now = context.now
    return _today(context) + (now.hour * 3600 + now.minute * 60 + now.second) / 86_400


@define("WEEKDAY", 1, 2, "v")
def _weekday(args: list[Value], context: Context) -> Value:
    monday_first = _date(args[0], context).weekday()
    which = optional(args, 1, 1)
    if which == 1:
        return (monday_first + 1) % 7 + 1
    if which == 2:
        return monday_first + 1
    if which == 3:
        return monday_first
    raise num()


define("DAYS", 2, 2, "v")(
    lambda args, context: math.floor(finite(number(args[0])))
    - math.floor(finite(number(args[1])))
)
define("EDATE", 2, 2, "v")(
    lambda args, context: add_months(
        strict(args[0]), math.trunc(strict(args[1])), context.date1904, False
    )
)
define("EOMONTH", 2, 2, "v")(
    lambda args, context: add_months(
        strict(args[0]), math.trunc(strict(args[1])), context.date1904, True
    )
)


@define("DATEDIF", 3, 3, "v")
def _datedif(args: list[Value], context: Context) -> Value:
    first = math.floor(finite(number(args[0])))
    last = math.floor(finite(number(args[1])))
    if first > last:
        raise num()
    unit = text(args[2]).upper()
    if unit == "D":
        return last - first
    a, b = to_date(first, context.date1904), to_date(last, context.date1904)
    months = (b.year - a.year) * 12 + b.month - a.month - (1 if b.day < a.day else 0)
    if unit == "M":
        return months
    if unit == "Y":
        return months // 12
    if unit == "YM":
        return months % 12
    if unit in ("MD", "YD"):
        raise Unsupported(f'DATEDIF "{unit}" gives unreliable results in Excel')
    raise value_error()


@define("NETWORKDAYS", 2, 3, "vva")
def _networkdays(args: list[Value], context: Context) -> Value:
    first = math.floor(round15(finite(number(args[0]))))
    last = math.floor(round15(finite(number(args[1]))))
    sign = -1 if first > last else 1
    if sign < 0:
        first, last = last, first
    context.spend(last - first)
    holidays = {math.floor(v) for v in numbers([args[2]], context)} if len(args) > 2 else set()
    days = sum(
        1
        for serial in range(first, last + 1)
        if to_date(serial, context.date1904).weekday() < 5 and serial not in holidays
    )
    return sign * days
