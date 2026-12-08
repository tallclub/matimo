"""Calculates the formulas of a workbook.

A cell is either given a value Excel would give it, or reported as not calculated with the reason.
It is never given a guess.
Mirrors: typescript/packages/spreadsheet/tools/shared/formula.ts
"""

from __future__ import annotations

import math
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Protocol

from ._formula_functions import FUNCTIONS, Context, power
from ._formula_parse import MAX_COLUMN, MAX_ROW, Node, Reference, Unsupported, parse_formula
from ._formula_values import (
    Area,
    ExcelError,
    Scalar,
    Value,
    array_area,
    compare,
    div,
    is_number,
    kind,
    na,
    name_error,
    num,
    ref_error,
    to_boolean,
    to_number,
    to_text,
    value_error,
)

__all__ = ["Book", "Calculator", "ExcelError", "Result", "SourceCell", "Unsupported"]

MAX_WORK = 20_000_000
MAX_PENDING = 200_000
INSPECTS = re.compile(r"IS(ERROR|ERR|NA|BLANK|NUMBER|TEXT|LOGICAL)|N")
# COUNTIF and its relatives can be asked to find an error.
CRITERIA = re.compile(r"COUNTIFS?|SUMIFS?|AVERAGEIFS?|MINIFS|MAXIFS")


@dataclass(frozen=True)
class SourceCell:
    value: Scalar = None
    formula: str | None = None  # without its =
    unsupported: str | None = None  # why it is not calculated, when already known


class Book(Protocol):
    """What the engine needs to know about a workbook. Rows and columns count from 1."""

    sheets: list[str]
    date1904: bool

    def cell(self, sheet: str, row: int, column: int) -> SourceCell | None: ...

    def extent(self, sheet: str) -> tuple[int, int]:
        """The last row and column that hold anything."""

    def defined_name(self, name: str) -> str | None:
        """The reference a name stands for, such as "Sheet1!$A$1:$A$9"."""

    def hidden(self, sheet: str, row: int) -> bool: ...


@dataclass(frozen=True)
class Result:
    value: Scalar = None
    unsupported: str | None = None


class _Pending(Exception):
    """Raised when a formula needs cells that are not calculated yet."""

    def __init__(self, keys: list[tuple[str, int, int]]) -> None:
        super().__init__()
        self.keys = keys


Key = tuple[str, int, int]


class Calculator:
    def __init__(self, book: Book) -> None:
        self.book = book
        self.results: dict[Key, Result] = {}
        self.trees: dict[str, Node] = {}
        self.now = datetime.now()
        self.work = 0

    def evaluate(self, sheet: str, row: int, column: int) -> Result:
        """The value of one cell, calculating whatever it depends on."""
        found = self.book.cell(sheet, row, column)
        if found is None or found.formula is None:
            return Result(value=found.value if found else None)
        wanted = (sheet, row, column)
        # A long formula nests deeper than Python allows by default.
        limit = sys.getrecursionlimit()
        sys.setrecursionlimit(max(limit, 6000))
        try:
            # A stack of our own, so a long chain of formulas cannot overflow the real one.
            stack = [wanted]
            waiting: set[Key] = set()
            while stack:
                key = stack[-1]
                if key in self.results:
                    stack.pop()
                    waiting.discard(key)
                    continue
                try:
                    self.results[key] = self._run(key)
                except _Pending as pending:
                    waiting.add(key)
                    if any(k in waiting for k in pending.keys):
                        self.results[key] = Result(unsupported="circular reference")
                    elif len(stack) + len(pending.keys) > MAX_PENDING:
                        self.results[key] = Result(
                            unsupported="too many formulas depend on each other"
                        )
                    else:
                        stack.extend(pending.keys)
        finally:
            sys.setrecursionlimit(limit)
        return self.results[wanted]

    def _run(self, key: Key) -> Result:
        sheet, row, column = key
        cell = self.book.cell(sheet, row, column)
        assert cell and cell.formula is not None
        if cell.unsupported:
            return Result(None, cell.unsupported)
        try:
            tree = self.trees.get(cell.formula)
            if tree is None:
                tree = self.trees[cell.formula] = parse_formula(cell.formula)
            value = self._single(self._value(tree, self._context(sheet, row, column)))
            # A formula that points at an empty cell shows 0.
            return Result(value=0 if value is None else value)
        except ExcelError as error:
            return Result(value=ExcelError(error.code))
        except Unsupported as error:
            return Result(unsupported=str(error))
        except ZeroDivisionError:
            return Result(value=div())
        except OverflowError:
            return Result(value=num())
        except (RecursionError, MemoryError):
            return Result(unsupported="the formula is too large")

    def _single(self, value: Value) -> Scalar:
        if not isinstance(value, Area):
            if isinstance(value, float) and not math.isfinite(value):
                raise num()
            return value
        if value.rows == 1 and value.columns == 1:
            return value.at(0, 0)
        raise Unsupported(
            "the result is a block of cells; Excel would show one of them or spill, "
            "depending on the version"
        )

    def _spend(self, cells: int) -> None:
        self.work += max(cells, 1)
        if self.work > MAX_WORK:
            raise Unsupported("the workbook needs too much calculation")

    def _context(self, sheet: str, row: int, column: int) -> Context:
        def part(area: Area, top: int, left: int, rows: int, columns: int) -> Area:
            ref = area.ref
            if ref:
                return self._area(
                    Reference(
                        ref.sheet,
                        ref.row1 + top,
                        ref.column1 + left,
                        ref.row1 + top + rows - 1,
                        ref.column1 + left + columns - 1,
                    )
                )
            if top + rows > area.rows or left + columns > area.columns:
                raise ref_error()
            return array_area(
                [[area.at(top + r, left + c) for c in range(columns)] for r in range(rows)]
            )

        def skipped(area: Area, r: int, c: int, hidden: bool) -> bool:
            ref = area.ref
            if not ref:
                return False
            assert ref.sheet is not None
            at = ref.row1 + r
            if hidden and self.book.hidden(ref.sheet, at):
                return True
            cell = self.book.cell(ref.sheet, at, ref.column1 + c)
            formula = (cell.formula or "") if cell else ""
            return bool(re.match(r"\s*(_xlfn\.)?SUBTOTAL\s*\(", formula, re.I))

        return Context(
            sheet=sheet,
            row=row,
            column=column,
            date1904=self.book.date1904,
            now=self.now,
            spend=self._spend,
            slice=part,
            skipped=skipped,
        )

    def _sheet(self, name: str) -> str:
        found = next((s for s in self.book.sheets if s.lower() == name.lower()), None)
        if found is None:
            raise ref_error()
        return found

    def _area(self, ref: Reference) -> Area:
        """A block of cells. Their formulas must be calculated before it can be read."""
        if ref.row2 > MAX_ROW or ref.column2 > MAX_COLUMN or ref.row1 < 1 or ref.column1 < 1:
            raise ref_error()
        sheet = ref.sheet
        assert sheet is not None
        rows = ref.row2 - ref.row1 + 1
        columns = ref.column2 - ref.column1 + 1
        last_row, last_column = self.book.extent(sheet)
        used_rows = max(0, min(ref.row2, last_row) - ref.row1 + 1)
        used_columns = max(0, min(ref.column2, last_column) - ref.column1 + 1)
        self._spend(used_rows * used_columns)
        single = rows == 1 and columns == 1
        checked = False

        def check() -> None:
            nonlocal checked
            if checked:
                return
            pending = []
            for r in range(ref.row1, ref.row1 + used_rows):
                for c in range(ref.column1, ref.column1 + used_columns):
                    cell = self.book.cell(sheet, r, c)
                    if cell and cell.formula is not None and (sheet, r, c) not in self.results:
                        pending.append((sheet, r, c))
            if pending:
                raise _Pending(pending)
            checked = True

        def at(r: int, c: int) -> Scalar:
            if r < 0 or c < 0 or r >= rows or c >= columns:
                raise ref_error()
            if not single:
                check()
            return self._read(sheet, ref.row1 + r, ref.column1 + c)

        return Area(rows, columns, used_rows, used_columns, at, ref)

    def _read(self, sheet: str, row: int, column: int) -> Scalar:
        cell = self.book.cell(sheet, row, column)
        if cell is None:
            return None
        if cell.formula is None:
            return cell.value
        result = self.results.get((sheet, row, column))
        if result is None:
            raise _Pending([(sheet, row, column)])
        if result.unsupported is not None:
            if result.unsupported == "circular reference":
                raise Unsupported("circular reference")
            raise Unsupported(
                f"it depends on a formula that is not calculated ({result.unsupported})"
            )
        return result.value

    def _name(self, name: str, context: Context) -> Value:
        target = self.book.defined_name(name)
        if target is None:
            raise name_error()
        tree = parse_formula(target)
        if tree[0] != "ref":
            raise Unsupported(f"the name {name} is not a plain range")
        return self._value(tree, context)

    def _value(self, node: Node, context: Context) -> Value:
        context.spend(1)
        what = node[0]
        if what in ("number", "text", "boolean"):
            return node[1]
        if what == "missing":
            return None
        if what == "error":
            raise ExcelError(node[1])
        if what == "ref":
            ref: Reference = node[1]
            sheet = context.sheet if ref.sheet is None else self._sheet(ref.sheet)
            return self._area(replace(ref, sheet=sheet))
        if what == "name":
            return self._name(node[1], context)
        if what == "array":
            return array_area([[self._constant(item) for item in row] for row in node[1]])
        if what == "unary":
            op = node[1]

            def apply(values: list[Scalar]) -> Scalar:
                if op == "+":
                    return values[0]
                return -to_number(values[0]) if op == "-" else to_number(values[0]) / 100

            return self._lift([self._value(node[2], context)], context, apply)
        if what == "binary":
            op = node[1]
            if op == ":":
                return self._span(node, context)
            return self._lift(
                # Errors are held back so that the left side speaks first.
                [self._caught(node[2], context), self._caught(node[3], context)],
                context,
                lambda values: self._operate(op, values[0], values[1]),
            )
        return self._call(node[1], node[2], context)

    def _constant(self, node: Node) -> Scalar:
        return ExcelError(node[1]) if node[0] == "error" else node[1]

    def _span(self, node: Node, context: Context) -> Area:
        a, b = self._value(node[2], context), self._value(node[3], context)
        if not (isinstance(a, Area) and isinstance(b, Area) and a.ref and b.ref):
            raise ref_error()
        if a.ref.sheet != b.ref.sheet:
            raise ref_error()
        return self._area(
            Reference(
                a.ref.sheet,
                min(a.ref.row1, b.ref.row1),
                min(a.ref.column1, b.ref.column1),
                max(a.ref.row2, b.ref.row2),
                max(a.ref.column2, b.ref.column2),
            )
        )

    def _operate(self, op: str, a: Scalar, b: Scalar) -> Scalar:
        if op == "&":
            joined = to_text(a) + to_text(b)
            if len(joined) > 32_767:
                raise value_error()
            return joined
        if op[0] in "=<>":
            difference = compare(a, b)
            if op == "=":
                return difference == 0
            if op == "<>":
                return difference != 0
            if op == "<":
                return difference < 0
            if op == ">":
                return difference > 0
            return difference <= 0 if op == "<=" else difference >= 0
        x, y = to_number(a), to_number(b)
        if op == "^":
            return power(x, y)
        if op == "/":
            if y == 0:
                raise div()
            result = x / y
        else:
            result = x + y if op == "+" else x - y if op == "-" else x * y
        if not math.isfinite(result):
            raise num()
        return result

    def _lift(
        self, values: list[Value], context: Context, run: Callable[[list[Scalar]], Scalar]
    ) -> Value:
        """Apply something that works on single values.

        Over a block of cells this is an array formula, which Excel only does in places such as
        SUMPRODUCT.
        """
        blocks = [v for v in values if isinstance(v, Area) and (v.rows > 1 or v.columns > 1)]

        def pick(value: Value, r: int, c: int) -> Scalar:
            if not isinstance(value, Area):
                return value
            if value.rows == 1 and value.columns == 1:
                return value.at(0, 0)
            # A single row or column repeats; anything else past the end is #N/A.
            row = 0 if value.rows == 1 else r
            column = 0 if value.columns == 1 else c
            return value.at(row, column) if row < value.rows and column < value.columns else na()

        if not blocks:
            return run([pick(v, 0, 0) for v in values])
        if not context.array and any(b.ref for b in blocks):
            raise Unsupported(
                "it needs an array formula, which a normal cell does not calculate; "
                "use SUMPRODUCT, SUMIFS or COUNTIFS"
            )
        rows = max(b.rows for b in blocks)
        columns = max(b.columns for b in blocks)
        context.spend(rows * columns)
        if rows * columns > 1_000_000:
            raise Unsupported("an array formula over too many cells")

        def cell(r: int, c: int) -> Scalar:
            try:
                return run([pick(v, r, c) for v in values])
            except ExcelError as error:
                return ExcelError(error.code)

        return array_area([[cell(r, c) for c in range(columns)] for r in range(rows)])

    def _held(self, node: Node, context: Context) -> Value:
        """One argument as it is, with an error as a value rather than raised."""
        try:
            return self._value(node, context)
        except ExcelError as error:
            return ExcelError(error.code)

    def _caught(self, node: Node, context: Context) -> Value:
        """One argument as a single value, with an error as a value rather than raised."""
        try:
            value = self._value(node, context)
            if isinstance(value, Area) and value.rows == 1 and value.columns == 1:
                return value.at(0, 0)
            return value
        except ExcelError as error:
            return ExcelError(error.code)

    def _one(self, node: Node, context: Context) -> Scalar:
        value = self._single(self._value(node, context))
        if isinstance(value, ExcelError):
            raise ExcelError(value.code)
        return value

    def _lazy(self, name: str, args: list[Node], context: Context) -> tuple[bool, Value]:
        """Functions that evaluate only the arguments they need."""

        def need(least: int, most: int) -> None:
            if not least <= len(args) <= most:
                raise Unsupported(f"{name} has the wrong number of arguments")

        def zero(value: Value) -> Value:
            return 0 if value is None else value

        if name == "IF":
            need(2, 3)
            if to_boolean(self._one(args[0], context)):
                return True, zero(self._value(args[1], context))
            return True, zero(self._value(args[2], context)) if len(args) > 2 else False
        if name in ("IFERROR", "IFNA"):
            need(2, 2)
            value = self._caught(args[0], context)
            if isinstance(value, ExcelError) and (name == "IFERROR" or value.code == "#N/A"):
                return True, self._value(args[1], context)
            if isinstance(value, Area):
                raise Unsupported(f"{name} over a block of cells")
            if isinstance(value, ExcelError):
                raise ExcelError(value.code)
            return True, value
        if name == "IFS":
            need(2, 254)
            for i in range(0, len(args) - 1, 2):
                if to_boolean(self._one(args[i], context)):
                    return True, self._value(args[i + 1], context)
            raise na()
        if name == "SWITCH":
            need(3, 254)
            wanted = self._one(args[0], context)
            i = 1
            while i + 1 < len(args):
                option = self._one(args[i], context)
                if kind(option) == kind(wanted) and compare(wanted, option) == 0:
                    return True, self._value(args[i + 1], context)
                i += 2
            if i < len(args):
                return True, self._value(args[i], context)
            raise na()
        if name == "CHOOSE":
            need(2, 255)
            index = math.trunc(to_number(self._one(args[0], context)))
            if index < 1 or index >= len(args):
                raise value_error()
            return True, self._value(args[index], context)
        return False, None

    def _call(self, name: str, args: list[Node], context: Context) -> Value:
        chosen, value = self._lazy(name, args, context)
        if chosen:
            return value
        found = FUNCTIONS.get(name)
        if found is None:
            raise Unsupported(f"the function {name} is not calculated")
        if not found.least <= len(args) <= found.most:
            raise Unsupported(f"{name} has the wrong number of arguments")
        inner = replace(context, array=True) if name == "SUMPRODUCT" else context
        # ISERROR and its relatives are about errors, so errors reach them as values.
        inspects = bool(INSPECTS.fullmatch(name))
        criteria = bool(CRITERIA.fullmatch(name))
        kinds = [found.takes[min(i, len(found.takes) - 1)] for i in range(len(args))]
        values = []
        for arg, take in zip(args, kinds, strict=True):
            if name in ("COUNT", "COUNTA") or (criteria and take == "v"):
                values.append(self._held(arg, inner))
            elif inspects:
                values.append(self._caught(arg, inner))
            else:
                values.append(self._value(arg, inner))

        def run(arguments: list[Value]) -> Value:
            # Python raises where Excel has an error value, which IFERROR must be able to see.
            try:
                return found.run(arguments, inner)
            except ZeroDivisionError:
                raise div() from None
            except OverflowError:
                raise num() from None

        if "v" not in found.takes:
            return self._guard(run(values))
        positions = [i for i, arg in enumerate(args) if kinds[i] == "v" and arg[0] != "missing"]
        block: list[Area] = []

        def apply(scalars: list[Scalar]) -> Scalar:
            filled = list(values)
            for position, scalar in zip(positions, scalars, strict=True):
                if isinstance(scalar, ExcelError) and not inspects and not criteria:
                    raise ExcelError(scalar.code)
                filled[position] = scalar
            out = run(filled)
            if isinstance(out, Area):
                block.append(out)
                return None
            return self._guard(out)

        result = self._lift([values[i] for i in positions], inner, apply)
        return block[-1] if block else result

    def _guard(self, value: Value) -> Value:
        if is_number(value) and not math.isfinite(value):
            raise num()
        if isinstance(value, ExcelError):
            raise ExcelError(value.code)
        return value
