"""Excel counts days from the end of 1899.

Dates before 1 March 1900 are not calculated, because Excel believes 1900 had a 29 February.
Mirrors: typescript/packages/spreadsheet/tools/shared/formula-dates.ts
"""

from __future__ import annotations

import calendar
import math
from datetime import datetime, timedelta

from ._formula_parse import Unsupported
from ._formula_values import num

EPOCH = datetime(1899, 12, 30)
SHIFT_1904 = 1462


def to_date(serial: float, date1904: bool) -> datetime:
    days = serial + (SHIFT_1904 if date1904 else 0)
    if days < 0 or days >= 2_958_466:
        raise num()
    if days < 61:
        raise Unsupported("dates before 1 March 1900 are not calculated")
    # Round to the millisecond, so that 0.5625 is exactly 13:30.
    return EPOCH + timedelta(milliseconds=math.floor(days * 86_400_000 + 0.5))


def to_serial(date: datetime, date1904: bool) -> float:
    return (date - EPOCH).total_seconds() / 86_400 - (SHIFT_1904 if date1904 else 0)


def date_serial(year: int, month: int, day: int, date1904: bool) -> float:
    """DATE as Excel does it: months and days past the end roll over."""
    full = year + 1900 if 0 <= year < 1900 else year
    if not 1900 <= full <= 9999:
        raise num()
    if abs(month) > 32_767 or abs(day) > 32_767:
        raise Unsupported("DATE with a month or day beyond 32767")
    full += (month - 1) // 12
    if not 1 <= full <= 9999:
        raise num()
    serial = to_serial(datetime(full, (month - 1) % 12 + 1, 1), date1904) + day - 1
    # 2958465 is 31 December 9999, the last date Excel has.
    if not 0 <= serial <= 2_958_465:
        raise num()
    return serial


def add_months(serial: float, months: int, date1904: bool, end: bool) -> float:
    """The same day some months away, or the last day of that month when it is shorter."""
    date = to_date(math.floor(serial), date1904)
    year, month = divmod(date.year * 12 + date.month - 1 + months, 12)
    if not 1 <= year <= 9999:
        raise num()
    last = calendar.monthrange(year, month + 1)[1]
    return to_serial(datetime(year, month + 1, last if end else min(date.day, last)), date1904)
