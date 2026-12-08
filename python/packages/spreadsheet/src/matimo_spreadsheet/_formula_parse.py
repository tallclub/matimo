"""Turns the text of an Excel formula into a tree. Nothing is evaluated here.

Mirrors: typescript/packages/spreadsheet/tools/shared/formula-parse.ts
A node is a tuple whose first item says what it is.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

MAX_ROW = 1_048_576
MAX_COLUMN = 16_384

Node = tuple[Any, ...]


class Unsupported(Exception):
    """A formula, or part of one, that this engine does not calculate."""


@dataclass(frozen=True)
class Reference:
    sheet: str | None
    row1: int
    column1: int
    row2: int
    column2: int


ERRORS = ("#DIV/0!", "#N/A", "#NAME?", "#NULL!", "#NUM!", "#REF!", "#VALUE!")
OPERATORS = (
    "<>", "<=", ">=", "+", "-", "*", "/", "^", "&", "=", "<", ">", "%",
    "(", ")", ",", ":", "{", "}", ";", "!",
)  # fmt: skip
# Words: references, names and function names, including $ and the dots of MODE.SNGL.
WORD = re.compile(r"(?:[^\W\d]|[$\\])(?:\w|[.$])*")
NUMBER = re.compile(r"(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?", re.ASCII)


def tokenize(text: str) -> list[tuple[str, str]]:
    tokens: list[tuple[str, str]] = []
    at = 0
    while at < len(text):
        ch = text[at]
        if ch.isspace():
            at += 1
            continue
        if ch in "\"'":
            value = []
            i = at + 1
            while True:
                if i >= len(text):
                    raise Unsupported("a quote is not closed")
                if text[i] == ch:
                    if text[i + 1 : i + 2] != ch:
                        break
                    i += 1
                value.append(text[i])
                i += 1
            tokens.append(("text" if ch == '"' else "quoted", "".join(value)))
            at = i + 1
            continue
        if ch == "#":
            rest = text[at : at + 12]
            error = next((e for e in ERRORS if rest.upper().startswith(e)), None)
            if error is None:
                raise Unsupported(f'"{rest}" is not understood')
            tokens.append(("error", error))
            at += len(error)
            continue
        # "2:5" is a pair of rows, which the parser puts together from two numbers.
        number = NUMBER.match(text, at)
        if number:
            tokens.append(("number", number.group()))
            at = number.end()
            continue
        word = WORD.match(text, at)
        if word:
            tokens.append(("word", word.group()))
            at = word.end()
            continue
        if ch == "[":
            raise Unsupported("table and external references are not calculated")
        op = next((o for o in OPERATORS if text.startswith(o, at)), None)
        if op is None:
            raise Unsupported(f'"{ch}" is not understood')
        tokens.append(("op", op))
        at += len(op)
    tokens.append(("end", ""))
    return tokens


def column_number(letters: str) -> int:
    total = 0
    for ch in letters.upper():
        total = total * 26 + ord(ch) - 64
    return total


CELL = re.compile(r"\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})", re.ASCII)
COLUMN_ONLY = re.compile(r"\$?([A-Za-z]{1,3})", re.ASCII)
ROW_ONLY = re.compile(r"\$?([1-9]\d{0,6})", re.ASCII)
LEVELS = (("=", "<>", "<", ">", "<=", ">="), ("&",), ("+", "-"), ("*", "/"), ("^",))


def _cell_of(word: str) -> tuple[int, int] | None:
    match = CELL.fullmatch(word)
    if not match:
        return None
    column, row = column_number(match[1]), int(match[2])
    return (row, column) if column <= MAX_COLUMN and row <= MAX_ROW else None


def _box(a: tuple[int, int], b: tuple[int, int], sheet: str | None) -> Node:
    return (
        "ref",
        Reference(sheet, min(a[0], b[0]), min(a[1], b[1]), max(a[0], b[0]), max(a[1], b[1])),
    )


class _Parser:
    def __init__(self, tokens: list[tuple[str, str]]) -> None:
        self.tokens = tokens
        self.at = 0
        self.depth = 0

    def peek(self, offset: int = 0) -> tuple[str, str]:
        return self.tokens[min(self.at + offset, len(self.tokens) - 1)]

    def next(self) -> tuple[str, str]:
        token = self.peek()
        self.at += 1
        return token

    def is_(self, value: str, offset: int = 0) -> bool:
        return self.peek(offset) == ("op", value)

    def expect(self, value: str) -> None:
        if not self.is_(value):
            raise Unsupported(f'"{value}" was expected')
        self.at += 1

    def formula(self) -> Node:
        node = self.expression()
        if self.peek()[0] != "end":
            raise Unsupported(f'"{self.peek()[1]}" is not understood there')
        return node

    def _deeper(self) -> None:
        self.depth += 1
        if self.depth > 100:
            raise Unsupported("the formula is nested too deeply")

    # Excel's order, loosest first: comparison, &, + -, * /, ^, %, sign, range.
    def expression(self) -> Node:
        self._deeper()
        node = self.binary(0)
        self.depth -= 1
        return node

    def binary(self, level: int) -> Node:
        if level == len(LEVELS):
            return self.percent()
        left = self.binary(level + 1)
        steps = 0
        while self.peek()[0] == "op" and self.peek()[1] in LEVELS[level]:
            steps += 1
            if steps > 500:
                raise Unsupported("the formula is too long")
            op = self.next()[1]
            left = ("binary", op, left, self.binary(level + 1))
        return left

    def percent(self) -> Node:
        node = self.sign()
        while self.is_("%"):
            self.at += 1
            node = ("unary", "%", node)
        return node

    def sign(self) -> Node:
        if self.is_("-") or self.is_("+"):
            op = self.next()[1]
            self._deeper()
            value = self.sign()
            self.depth -= 1
            return ("unary", op, value)
        return self.range()

    def range(self) -> Node:
        node = self.primary()
        # A:B between whole expressions, such as C2:INDEX(C2:C7,3).
        while self.is_(":"):
            self.at += 1
            node = ("binary", ":", node, self.primary())
        return node

    def primary(self) -> Node:
        kind, value = self.next()
        if kind == "number":
            if self.is_(":") and ROW_ONLY.fullmatch(value):
                return self.rows(value, None)
            return ("number", float(value))
        if kind in ("text", "error"):
            return (kind, value)
        if kind == "quoted":
            self.expect("!")
            return self.qualified(value)
        if (kind, value) == ("op", "("):
            node = self.expression()
            if self.is_(","):
                raise Unsupported("lists of ranges in brackets are not calculated")
            self.expect(")")
            return node
        if (kind, value) == ("op", "{"):
            return self.array()
        if kind != "word":
            raise Unsupported(f'"{value}" is misplaced' if value else "the formula is cut off")
        if self.is_("!"):
            self.at += 1
            return self.qualified(value)
        if self.is_("("):
            return self.call(value)
        return self.word(value, None)

    def qualified(self, sheet: str) -> Node:
        """What follows "Sheet!": a cell, a range, whole rows or columns, or a name."""
        kind, value = self.next()
        if kind == "number" and self.is_(":"):
            return self.rows(value, sheet)
        if kind == "error":
            return ("error", value)
        if kind != "word":
            raise Unsupported('a reference was expected after "!"')
        return self.word(value, sheet)

    def rows(self, first: str, sheet: str | None) -> Node:
        self.expect(":")
        second = self.next()[1]
        a, b = ROW_ONLY.fullmatch(first), ROW_ONLY.fullmatch(second)
        if not a or not b:
            raise Unsupported(f'"{first}:{second}" is not a range')
        return _box((int(a[1]), 1), (int(b[1]), MAX_COLUMN), sheet)

    def word(self, word: str, sheet: str | None) -> Node:
        upper = word.upper()
        if sheet is None and upper in ("TRUE", "FALSE"):
            return ("boolean", upper == "TRUE")
        first = _cell_of(word)
        if self.is_(":") and self.peek(1)[0] != "end":
            kind, other = self.peek(1)
            second = _cell_of(other) if kind == "word" else None
            if first and second and not self.is_("(", 2) and not self.is_("!", 2):
                self.at += 2
                return _box(first, second, sheet)
            # Whole columns, A:C, and whole rows written with $, $2:$5.
            left = COLUMN_ONLY.fullmatch(word)
            if not first and kind == "word" and left:
                right = COLUMN_ONLY.fullmatch(other)
                if right:
                    self.at += 2
                    a, b = column_number(left[1]), column_number(right[1])
                    if a > MAX_COLUMN or b > MAX_COLUMN:
                        raise Unsupported("a column is out of range")
                    return _box((1, a), (MAX_ROW, b), sheet)
            if ROW_ONLY.fullmatch(word):
                return self.rows(word, sheet)
        if first:
            return _box(first, first, sheet)
        if "$" in word:
            raise Unsupported(f'"{word}" is not a reference')
        return ("name", word, sheet)

    def call(self, name: str) -> Node:
        self.expect("(")
        args: list[Node] = []
        if not self.is_(")"):
            while True:
                empty = self.is_(",") or self.is_(")")
                args.append(("missing",) if empty else self.expression())
                if not self.is_(","):
                    break
                self.at += 1
        self.expect(")")
        return ("call", re.sub(r"^_XLFN\.(_XLWS\.)?", "", name.upper()), args)

    def array(self) -> Node:
        rows: list[list[Node]] = [[]]
        while True:
            node = self.sign()
            if node[0] == "unary" and node[1] == "-" and node[2][0] == "number":
                node = ("number", -node[2][1])
            if node[0] not in ("number", "text", "boolean", "error"):
                raise Unsupported("an array holds only fixed values")
            rows[-1].append(node)
            value = self.next()[1]
            if value == "}":
                break
            if value == ";":
                rows.append([])
            elif value != ",":
                raise Unsupported("the array is not closed")
        if any(len(row) != len(rows[0]) for row in rows):
            raise Unsupported("the rows of an array differ in length")
        return ("array", rows)


def parse_formula(text: str) -> Node:
    """Parse the text of a formula, with or without its leading =."""
    body = text[1:] if text.startswith("=") else text
    if len(body) > 8192:
        raise Unsupported("the formula is too long")
    return _Parser(tokenize(body)).formula()


# Functions added after Excel 2007. A file must store them as _xlfn.NAME, or Excel shows #NAME?.
NEWER = re.compile(
    r"CEILING\.MATH|CONCAT|DAYS|FLOOR\.MATH|IFNA|IFS|ISOWEEKNUM|MAXIFS|MINIFS|MODE\.SNGL|"
    r"PERCENTILE\.INC|QUARTILE\.INC|RANK\.EQ|STDEV\.[PS]|SWITCH|TEXTJOIN|VAR\.[PS]|XLOOKUP|"
    r"XMATCH|XOR"
)
CALLS = re.compile(r"""("(?:[^"]|"")*"|'(?:[^']|'')*')|([A-Za-z_][A-Za-z0-9_.]*)(?=\()""")


def _rename_calls(formula: str, rename: Any) -> str:
    """Rewrite the function names in a formula, leaving text in quotes as it is."""
    return CALLS.sub(lambda m: m[0] if m[1] else rename(m[2]), formula)


def to_file_formula(formula: str) -> str:
    """The form a formula takes inside an .xlsx file."""
    return _rename_calls(
        formula,
        lambda name: f"_xlfn.{name.upper()}" if NEWER.fullmatch(name.upper()) else name,
    )


def from_file_formula(formula: str) -> str:
    """The form a person types."""
    return _rename_calls(
        formula, lambda name: re.sub(r"^_xlfn\.(_xlws\.)?", "", name, flags=re.I)
    )


# Quoted text, table brackets, whole columns, whole rows, a cell, a number or any other word.
_SHIFTABLE = re.compile(
    r"(\"(?:[^\"]|\"\")*\"|'(?:[^']|'')*'|\[[^\]]*\])"
    r"|(\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3})(?![\w.(!])"
    r"|(\$?[0-9]+:\$?[0-9]+)"
    r"|(\$?[A-Za-z]{1,3}\$?[0-9]+)(?![\w.(!])"
    r"|([0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?|[^\W0-9][\w.]*|\\[\w.]*)"
)


def _letters_of(column: int) -> str:
    letters = ""
    while column > 0:
        column, remainder = divmod(column - 1, 26)
        letters = chr(65 + remainder) + letters
    return letters


def shift_formula(formula: str, rows: int, columns: int) -> str:
    """A shared formula as it reads some cells away: references without $ move with it."""

    def row(text: str) -> str:
        if text.startswith("$"):
            return text
        moved = int(text) + rows
        return str(moved) if 1 <= moved <= MAX_ROW else "#REF!"

    def column(text: str) -> str:
        if text.startswith("$"):
            return text
        moved = column_number(text) + columns
        return _letters_of(moved) if 1 <= moved <= MAX_COLUMN else "#REF!"

    def one(match: re.Match[str]) -> str:
        _, whole_columns, whole_rows, cell, _ = match.groups()
        if whole_columns:
            return ":".join(column(part) for part in whole_columns.split(":"))
        if whole_rows:
            return ":".join(row(part) for part in whole_rows.split(":"))
        if not cell:
            return match[0]
        parts = re.fullmatch(r"(\$?[A-Za-z]+)(\$?[0-9]+)", cell)
        assert parts
        moved = column(parts[1]) + row(parts[2])
        return "#REF!" if "#REF!" in moved else moved

    return _SHIFTABLE.sub(one, formula)


def malformed(formula: str) -> str | None:
    """Why a formula could not have been typed into Excel at all, or None if it could."""
    bare = re.sub(r"\"(?:[^\"]|\"\")*\"|'(?:[^']|'')*'", "s", formula).strip()
    if not bare:
        return "there is nothing after ="
    if re.search(r"[\"']", bare):
        return "a quote is not closed"
    closers = {")": "(", "}": "{", "]": "["}
    opened: list[str] = []
    for ch in bare:
        if ch in "({[":
            opened.append(ch)
        elif ch in closers and (not opened or opened.pop() != closers[ch]):
            return f'"{ch}" has no opening bracket'
    if opened:
        return f'"{opened[-1]}" is not closed'
    if re.search(r"[-+*/^&=<>,(:!]$", bare):
        return "it ends too early"
    if re.search(r"^[*/^&=<>,:!%]", bare):
        return f'it cannot start with "{bare[0]}"'
    if re.search(r"[-+*/^&=<>,(]\s*[*/^&]", bare):
        return "two operators stand side by side"
    return None
