"""An .xlsx file opened as its parts. Only the cells that are changed are rewritten, so charts,
images, macros, pivot tables and anything else in the file stay as they were.

Mirrors: typescript/packages/spreadsheet/tools/shared/xlsx-file.ts
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass
from typing import Any

from ._formula_parse import shift_formula
from ._formula_values import ExcelError, Scalar
from ._xml import (
    Element,
    attribute,
    child_of,
    children_of,
    element,
    escape_text,
    parse_xml,
    root_of,
    set_attribute,
    text_of,
    write_xml,
)

RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
# Date formats that Excel has built in, which a file names only by number.
BUILT_IN_DATES = {*range(14, 23), *range(27, 37), 45, 46, 47, *range(50, 59)}
CONTROL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]")


@dataclass(frozen=True)
class Formula:
    formula: str  # without the =, in the form a file takes


@dataclass(frozen=True)
class DateValue:
    date: float  # days since 30 December 1899
    format: str


# What can be put in a cell.
Content = None | float | int | bool | str | Formula | DateValue


@dataclass(frozen=True)
class Box:
    row1: int
    column1: int
    row2: int
    column2: int

    def holds(self, row: int, column: int) -> bool:
        return self.row1 <= row <= self.row2 and self.column1 <= column <= self.column2


@dataclass(frozen=True)
class CellFormula:
    text: str  # without the =
    array: Box | None = None  # the block of an array formula or a data table
    first: bool = True


@dataclass(frozen=True)
class Table:
    part: str
    name: str
    ref: Box
    header: bool
    totals: bool


def column_name(column: int) -> str:
    letters = ""
    while column > 0:
        column, remainder = divmod(column - 1, 26)
        letters = chr(65 + remainder) + letters
    return letters


def cell_of_address(text: str) -> tuple[int, int]:
    match = re.fullmatch(r"\$?([A-Za-z]+)\$?([0-9]+)", text)
    if not match:
        raise ValueError(f"bad cell address {text}")
    column = 0
    for ch in match[1].upper():
        column = column * 26 + ord(ch) - 64
    return int(match[2]), column


def box_of(ref: str) -> Box:
    first, _, second = ref.partition(":")
    a, b = cell_of_address(first), cell_of_address(second or first)
    return Box(a[0], a[1], b[0], b[1])


def is_date_format(code: str) -> bool:
    bare = re.sub(r'"[^"]*"|\\.|_.|\*.', "", code.split(";")[0])
    bare = re.sub(r"\[(?!h+\]|m+\]|s+\])[^\]]*\]", "", bare, flags=re.IGNORECASE)
    return bool(re.search(r"[dmhys]", bare, re.IGNORECASE)) and "general" not in bare.lower()


def to_file_text(text: str) -> str:
    """Excel writes characters XML cannot hold as _x000B_, so a literal one must be marked too."""
    marked = re.sub(r"_(x[0-9A-Fa-f]{4}_)", r"_x005F_\1", text)
    return CONTROL.sub(lambda m: f"_x{ord(m[0]):04X}_", marked)


def from_file_text(text: str) -> str:
    return re.sub(r"_x([0-9A-Fa-f]{4})_", lambda m: chr(int(m[1], 16)), text)


def number_text(value: float) -> str:
    if isinstance(value, int) or (value.is_integer() and abs(value) < 1e15):
        return str(int(value))
    return repr(value)


def _rich_text(node: Element) -> str:
    """The text of a shared or inline string, rich or plain, without phonetic guides."""
    parts: list[str] = []
    for child in node.children:
        if not isinstance(child, Element):
            continue
        if child.local == "t":
            parts.append(text_of(child))
        elif child.local == "r":
            parts.extend(text_of(t) for t in children_of(child, "t"))
    return "".join(parts)


def _truthy(value: str | None) -> bool:
    return value in ("1", "true")


@dataclass(frozen=True)
class Relationship:
    id: str
    type: str
    target: str  # a path inside the file


def _rels_path(part: str) -> str:
    folder, slash, name = part.rpartition("/")
    return f"{folder}{slash}_rels/{name}.rels"


class XlsxFile:
    def __init__(self, data: bytes) -> None:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            self._entries = [(item, archive.read(item)) for item in archive.infolist()]
        self._parts: dict[str, str] = {
            item.filename: content.decode("utf-8-sig")
            for item, content in self._entries
            if item.filename.lower().endswith((".xml", ".rels")) and not item.is_dir()
        }
        self._trees: dict[str, Element] = {}
        self._changed: dict[str, None] = {}  # an ordered set
        self._removed: set[str] = set()
        self._opened: dict[str, SheetXml] = {}
        self._dates: dict[int, bool] = {}
        self._strings: list[str] | None = None
        main = next(
            (r for r in self.relationships("") if r.type.endswith("/officeDocument")), None
        )
        self._book = main.target if main else "xl/workbook.xml"

    def has(self, part: str) -> bool:
        return part in self._parts

    def read(self, part: str) -> Element:
        tree = self._trees.get(part)
        if tree is None:
            source = self._parts.get(part)
            if source is None:
                raise ValueError(f"the workbook has no part {part}")
            tree = self._trees[part] = parse_xml(source)
        return root_of(tree)

    def edit(self, part: str) -> Element:
        """The same as read, for a part that is about to be changed."""
        root = self.read(part)
        self._changed[part] = None
        return root

    def add(self, part: str, source: str) -> None:
        self._parts[part] = source
        self._trees.pop(part, None)
        self._changed[part] = None

    def _remove(self, part: str) -> None:
        self._parts.pop(part, None)
        self._trees.pop(part, None)
        self._changed.pop(part, None)
        self._removed.add(part)

    def relationships(self, part: str) -> list[Relationship]:
        """What a part points to."""
        rels = _rels_path(part)
        if not self.has(rels):
            return []
        base = part[: part.rfind("/") + 1]
        found = []
        for item in children_of(self.read(rels), "Relationship"):
            target = attribute(item, "Target") or ""
            path = target[1:] if target.startswith("/") else base + target
            steps: list[str] = []
            for step in path.split("/"):
                if step == "..":
                    if steps:
                        steps.pop()
                elif step != ".":
                    steps.append(step)
            external = attribute(item, "TargetMode") == "External"
            found.append(
                Relationship(
                    attribute(item, "Id") or "",
                    attribute(item, "Type") or "",
                    target if external else "/".join(steps),
                )
            )
        return found

    def _book_child(self, local: str) -> Element | None:
        return child_of(self.read(self._book), local)

    def sheets(self) -> list[tuple[str, str]]:
        """(name, part) of the worksheets in order. Chart sheets have no cells and are left out."""
        targets = {r.id: r for r in self.relationships(self._book)}
        holder = self._book_child("sheets")
        assert holder is not None
        found = []
        for sheet in children_of(holder, "sheet"):
            key = next((v for k, v in sheet.attributes if k.endswith(":id")), None)
            target = targets.get(key) if key else None
            if target and target.type.endswith("/worksheet"):
                found.append((attribute(sheet, "name") or "", target.target))
        return found

    def sheet(self, name: str) -> SheetXml:
        wanted = name.lower()
        sheet = self._opened.get(wanted)
        if sheet is None:
            found = next((s for s in self.sheets() if s[0].lower() == wanted), None)
            if found is None:
                raise ValueError(f"no sheet {name}")
            sheet = self._opened[wanted] = SheetXml(self, found[1], found[0])
        return sheet

    @property
    def date1904(self) -> bool:
        properties = self._book_child("workbookPr")
        return properties is not None and _truthy(attribute(properties, "date1904"))

    @property
    def iterates(self) -> bool:
        """Whether the workbook asks for circular formulas to be worked out in steps."""
        settings = self._book_child("calcPr")
        return settings is not None and _truthy(attribute(settings, "iterate"))

    def defined_name(self, name: str) -> str | None:
        """Names that stand for cells. A name local to a sheet counts only when no other has it."""
        holder = self._book_child("definedNames")
        found = [
            n
            for n in (children_of(holder, "definedName") if holder is not None else [])
            if (attribute(n, "name") or "").lower() == name.lower()
        ]
        chosen = next((n for n in found if attribute(n, "localSheetId") is None), None)
        if chosen is None and len(found) == 1:
            chosen = found[0]
        return text_of(chosen) if chosen is not None else None

    def shared_string(self, index: int) -> str:
        if self._strings is None:
            part = next(
                (
                    r.target
                    for r in self.relationships(self._book)
                    if r.type.endswith("/sharedStrings")
                ),
                None,
            )
            self._strings = (
                [from_file_text(_rich_text(si)) for si in children_of(self.read(part), "si")]
                if part and self.has(part)
                else []
            )
        return self._strings[index] if 0 <= index < len(self._strings) else ""

    def _styles_part(self) -> str:
        found = next(
            (r for r in self.relationships(self._book) if r.type.endswith("/styles")), None
        )
        if found is None:
            raise ValueError("the workbook has no styles")
        return found.target

    def _cell_formats(self) -> list[Element]:
        holder = child_of(self.read(self._styles_part()), "cellXfs")
        return children_of(holder, "xf") if holder is not None else []

    def _format_codes(self) -> dict[int, str]:
        holder = child_of(self.read(self._styles_part()), "numFmts")
        return {
            int(attribute(f, "numFmtId") or 0): attribute(f, "formatCode") or ""
            for f in (children_of(holder, "numFmt") if holder is not None else [])
        }

    def shows_date(self, style: int) -> bool:
        """Whether cells with this style show their number as a date or a time."""
        known = self._dates.get(style)
        if known is None:
            formats = self._cell_formats()
            number = (
                int(attribute(formats[style], "numFmtId") or 0)
                if 0 <= style < len(formats)
                else 0
            )
            code = self._format_codes().get(number)
            known = number in BUILT_IN_DATES if code is None else is_date_format(code)
            self._dates[style] = known
        return known

    def number_style(self, base: int, code: str) -> int:
        """The style that is `base` with another number format, adding it if the file lacks it."""
        styles = self.edit(self._styles_part())
        prefix = styles.prefix
        codes = self._format_codes()
        number = next((k for k, v in codes.items() if v == code), None)
        if number is None:
            number = max(163, *codes.keys(), 0) + 1
            holder = child_of(styles, "numFmts")
            if holder is None:
                # numFmts is the first thing a style sheet holds.
                holder = element(f"{prefix}numFmts")
                styles.children.insert(0, holder)
            holder.children.append(
                element(f"{prefix}numFmt", {"numFmtId": number, "formatCode": code})
            )
            set_attribute(holder, "count", len(children_of(holder, "numFmt")))
        holder = child_of(styles, "cellXfs")
        assert holder is not None
        formats = children_of(holder, "xf")
        if 0 <= base < len(formats):
            source = formats[base]
        else:
            source = formats[0] if formats else element(f"{prefix}xf")
        wanted = root_of(parse_xml(write_xml(source)))
        set_attribute(wanted, "numFmtId", number)
        set_attribute(wanted, "applyNumberFormat", 1)
        written = write_xml(wanted)
        existing = next((i for i, f in enumerate(formats) if write_xml(f) == written), None)
        if existing is not None:
            return existing
        holder.children.append(wanted)
        set_attribute(holder, "count", len(formats) + 1)
        return len(formats)

    def format_code(self, style: int) -> str | None:
        """The number format of a style when the file spells it out."""
        formats = self._cell_formats()
        number = int(attribute(formats[style], "numFmtId") or 0) if style < len(formats) else 0
        code = self._format_codes().get(number)
        if code is not None:
            return code
        return "[built-in]" if number else None

    def styles(self) -> Element:
        """The style sheet, about to be changed."""
        return self.edit(self._styles_part())

    def workbook(self) -> Element:
        """The workbook part, about to be changed."""
        return self.edit(self._book)

    def sheet_position(self, name: str) -> int:
        """Where a sheet stands among all sheets, chart sheets included."""
        holder = self._book_child("sheets")
        assert holder is not None
        names = [(attribute(s, "name") or "").lower() for s in children_of(holder, "sheet")]
        return names.index(name.lower())

    def recalculate_on_open(self) -> None:
        """Ask Excel to calculate everything again when it opens the file."""
        root = self.edit(self._book)
        settings = child_of(root, "calcPr")
        if settings is None:
            settings = element(f"{root.prefix}calcPr")
            before = ("sheets", "functionGroups", "externalReferences", "definedNames")
            at = 0
            for i, child in enumerate(root.children):
                if isinstance(child, Element) and child.local in before:
                    at = i + 1
            root.children.insert(at, settings)
        set_attribute(settings, "fullCalcOnLoad", 1)
        self._drop_calculation_chain()

    def _drop_calculation_chain(self) -> None:
        """The chain lists formula cells; Excel rebuilds it, and a stale one reads as damage."""
        chain = next(
            (r for r in self.relationships(self._book) if r.type.endswith("/calcChain")), None
        )
        if chain is None:
            return
        self._remove(chain.target)
        rels = self.edit(_rels_path(self._book))
        rels.children = [
            c
            for c in rels.children
            if not isinstance(c, Element) or attribute(c, "Id") != chain.id
        ]
        types = self.edit("[Content_Types].xml")
        types.children = [
            c
            for c in types.children
            if not isinstance(c, Element) or attribute(c, "PartName") != f"/{chain.target}"
        ]

    def add_sheet(self, name: str) -> SheetXml:
        base = self._book[: self._book.rfind("/") + 1]
        number = 1
        while self.has(f"{base}worksheets/sheet{number}.xml"):
            number += 1
        part = f"{base}worksheets/sheet{number}.xml"
        self.add(
            part,
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            f'xmlns:r="{RELATIONSHIPS}"><sheetData/></worksheet>',
        )
        rels = self.edit(_rels_path(self._book))
        used = {attribute(r, "Id") for r in children_of(rels, "Relationship")}
        key = 1
        while f"rId{key}" in used:
            key += 1
        rels.children.append(
            element(
                "Relationship",
                {"Id": f"rId{key}", "Type": f"{RELATIONSHIPS}/worksheet", "Target": f"/{part}"},
            )
        )
        self.edit("[Content_Types].xml").children.append(
            element(
                "Override",
                {
                    "PartName": f"/{part}",
                    "ContentType": "application/vnd.openxmlformats-officedocument."
                    "spreadsheetml.worksheet+xml",
                },
            )
        )
        root = self.edit(self._book)
        holder = child_of(root, "sheets")
        assert holder is not None
        ids = [int(attribute(s, "sheetId") or 0) for s in children_of(holder, "sheet")]
        namespace = next(
            (k for k, v in root.attributes if k.startswith("xmlns:") and v == RELATIONSHIPS),
            None,
        )
        if namespace is None:
            namespace = "xmlns:r"
            set_attribute(root, namespace, RELATIONSHIPS)
        holder.children.append(
            element(
                f"{holder.prefix}sheet",
                {
                    "name": name,
                    "sheetId": max([0, *ids]) + 1,
                    f"{namespace[6:]}:id": f"rId{key}",
                },
            )
        )
        return self.sheet(name)

    def to_bytes(self) -> bytes:
        for part in self._changed:
            tree = self._trees.get(part)
            if tree is not None:
                self._parts[part] = write_xml(tree)
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            written = set()
            for item, content in self._entries:
                name = item.filename
                if name in self._removed:
                    continue
                if name in self._changed:
                    content = self._parts[name].encode()
                archive.writestr(item, content, compress_type=zipfile.ZIP_DEFLATED)
                written.add(name)
            for part in self._changed:
                if part not in written:
                    archive.writestr(part, self._parts[part].encode())
        return buffer.getvalue()


@dataclass
class _Row:
    element: Element
    cells: dict[int, Element]


_SHEET_ORDER = (
    "sheetPr dimension sheetViews sheetFormatPr cols sheetData sheetCalcPr sheetProtection "
    "protectedRanges scenarios autoFilter sortState dataConsolidate customSheetViews mergeCells "
    "phoneticPr conditionalFormatting dataValidations hyperlinks printOptions pageMargins "
    "pageSetup headerFooter rowBreaks colBreaks customProperties cellWatches ignoredErrors "
    "smartTags drawing legacyDrawing legacyDrawingHF picture oleObjects controls webPublishItems "
    "tableParts extLst"
).split()


class SheetXml:
    """One worksheet. Rows and columns count from 1."""

    def __init__(self, file: XlsxFile, part: str, name: str) -> None:
        self.file, self.part, self.name = file, part, name
        self._root = file.read(part)
        data = child_of(self._root, "sheetData")
        assert data is not None
        self._data = data
        self._prefix = self._root.prefix
        self._rows: dict[int, _Row] = {}
        # Formulas written once and shared by a block: the first cell and its text.
        self._shared: dict[str, tuple[int, int, str]] = {}
        self._arrays: list[Box] = []
        self._widened: dict[int, Element] = {}  # column widths set here, which may still grow
        self._last_row = 0
        self._last_column = 0
        row_number = 0
        for row in children_of(self._data, "row"):
            # r may be left out, meaning "the next one".
            given = attribute(row, "r")
            row_number = int(given) if given else row_number + 1
            cells: dict[int, Element] = {}
            column = 0
            for cell in children_of(row, "c"):
                address = attribute(cell, "r")
                column = cell_of_address(address)[1] if address else column + 1
                if not address:
                    set_attribute(cell, "r", f"{column_name(column)}{row_number}")
                cells[column] = cell
                self._note(cell, row_number, column)
            if given is None:
                set_attribute(row, "r", row_number)
            self._rows[row_number] = _Row(row, cells)

    def _note(self, cell: Element, row: int, column: int) -> None:
        formula = child_of(cell, "f")
        if formula is not None:
            kind = attribute(formula, "t")
            ref = attribute(formula, "ref")
            if kind == "shared" and ref:
                self._shared[attribute(formula, "si") or ""] = (row, column, text_of(formula))
            if kind in ("array", "dataTable") and ref:
                self._arrays.append(box_of(ref))
        if (
            formula is not None
            or child_of(cell, "v") is not None
            or child_of(cell, "is") is not None
        ):
            self._last_row = max(self._last_row, row)
            self._last_column = max(self._last_column, column)

    def extent(self) -> tuple[int, int]:
        """The last row and column that hold anything."""
        return self._last_row, self._last_column

    def _find(self, row: int, column: int) -> Element | None:
        found = self._rows.get(row)
        return found.cells.get(column) if found else None

    def hidden(self, row: int) -> bool:
        found = self._rows.get(row)
        return found is not None and _truthy(attribute(found.element, "hidden"))

    def style(self, row: int, column: int) -> int:
        cell = self._find(row, column)
        return int((attribute(cell, "s") if cell is not None else None) or 0)

    def array_at(self, row: int, column: int) -> Box | None:
        return next((a for a in self._arrays if a.holds(row, column)), None)

    def formula(self, row: int, column: int) -> CellFormula | None:
        array = self.array_at(row, column)
        if array:
            master = self._find(array.row1, array.column1)
            found = child_of(master, "f") if master is not None else None
            text = (text_of(found) if found is not None else "") or "TABLE()"
            return CellFormula(text, array, (row, column) == (array.row1, array.column1))
        cell = self._find(row, column)
        found = child_of(cell, "f") if cell is not None else None
        if found is None:
            return None
        if attribute(found, "t") != "shared":
            return CellFormula(text_of(found))
        shared = self._shared.get(attribute(found, "si") or "")
        if shared is None:
            return CellFormula(text_of(found))
        first_row, first_column, text = shared
        return CellFormula(shift_formula(text, row - first_row, column - first_column))

    def formula_cells(self) -> list[tuple[int, int]]:
        """Every cell that has a formula of its own."""
        return sorted(
            (row, column)
            for row, line in self._rows.items()
            for column, cell in line.cells.items()
            if child_of(cell, "f") is not None
        )

    def value(self, row: int, column: int) -> Scalar:
        """The value the file holds for a cell: typed in, or the last result of its formula."""
        cell = self._find(row, column)
        if cell is None:
            return None
        kind = attribute(cell, "t") or "n"
        if kind == "inlineStr":
            inline = child_of(cell, "is")
            return from_file_text(_rich_text(inline)) if inline is not None else None
        holder = child_of(cell, "v")
        if holder is None:
            return None
        text = text_of(holder)
        if kind == "s":
            return self.file.shared_string(int(text))
        if kind == "str":
            return from_file_text(text)
        if kind == "b":
            return text in ("1", "true")
        if kind == "e":
            return ExcelError(text)
        if kind == "d":
            return text
        return None if text == "" else float(text)

    def _row(self, row: int) -> _Row:
        found = self._rows.get(row)
        if found:
            return found
        created = element(f"{self._prefix}row", {"r": row})
        # Rows are kept in order; new ones usually belong at the end.
        at = len(self._data.children)
        while at > 0:
            before = self._data.children[at - 1]
            if isinstance(before, Element) and int(attribute(before, "r") or 0) < row:
                break
            at -= 1
        self._data.children.insert(at, created)
        found = self._rows[row] = _Row(created, {})
        return found

    def _inherited(self, row: int, column: int) -> int:
        """The style a new cell takes from its row or column."""
        line = self._rows.get(row)
        if line and _truthy(attribute(line.element, "customFormat")):
            return int(attribute(line.element, "s") or 0)
        columns = child_of(self._root, "cols")
        for item in children_of(columns, "col") if columns is not None else []:
            if int(attribute(item, "min") or 0) <= column <= int(attribute(item, "max") or 0):
                return int(attribute(item, "style") or 0)
        return 0

    def _cell(self, row: int, column: int) -> Element:
        line = self._row(row)
        found = line.cells.get(column)
        if found is not None:
            return found
        found = element(f"{self._prefix}c", {"r": f"{column_name(column)}{row}"})
        style = self._inherited(row, column)
        if style:
            set_attribute(found, "s", style)
        siblings = line.element.children
        at = len(siblings)
        while at > 0:
            before = siblings[at - 1]
            if isinstance(before, Element):
                if cell_of_address(attribute(before, "r") or "")[1] < column:
                    break
            at -= 1
        siblings.insert(at, found)
        line.cells[column] = found
        # spans is a hint that would now be wrong.
        set_attribute(line.element, "spans", None)
        return found

    def _clear(self, cell: Element) -> None:
        cell.children = [
            c
            for c in cell.children
            if not isinstance(c, Element) or c.local not in ("f", "v", "is")
        ]
        for name in ("t", "cm", "vm"):
            set_attribute(cell, name, None)

    def _unshare(self, row: int, column: int) -> None:
        """Give every cell that shares a formula with this one its own copy."""
        cell = self._find(row, column)
        formula = child_of(cell, "f") if cell is not None else None
        if (
            formula is None
            or attribute(formula, "t") != "shared"
            or not attribute(formula, "ref")
        ):
            return
        group = attribute(formula, "si") or ""
        shared = self._shared.get(group)
        if shared is None:
            return
        first_row, first_column, text = shared
        for at, line in self._rows.items():
            for across, other in line.cells.items():
                found = child_of(other, "f")
                if found is None or attribute(found, "t") != "shared":
                    continue
                if (attribute(found, "si") or "") != group:
                    continue
                moved = shift_formula(text, at - first_row, across - first_column)
                found.attributes = []
                found.children = [escape_text(moved)]
        del self._shared[group]

    def set(self, row: int, column: int, content: Content) -> None:
        self.file.edit(self.part)
        self._unshare(row, column)
        self._arrays = [a for a in self._arrays if (a.row1, a.column1) != (row, column)]
        if content is None and self._find(row, column) is None:
            return
        cell = self._cell(row, column)
        self._clear(cell)
        if content is None:
            return

        def add(name: str, text: str) -> None:
            cell.children.insert(
                0, element(f"{self._prefix}{name}", {}, [escape_text(text)])
            )

        if isinstance(content, bool):
            set_attribute(cell, "t", "b")
            add("v", "1" if content else "0")
        elif isinstance(content, int | float):
            add("v", number_text(content))
        elif isinstance(content, str):
            set_attribute(cell, "t", "inlineStr")
            text = element(
                f"{self._prefix}t",
                {"xml:space": "preserve"},
                [escape_text(to_file_text(content))],
            )
            cell.children.insert(0, element(f"{self._prefix}is", {}, [text]))
        elif isinstance(content, Formula):
            add("f", content.formula)
        else:
            style = self.style(row, column)
            if not self.file.shows_date(style):
                set_attribute(cell, "s", self.file.number_style(style, content.format))
            add("v", number_text(content.date))
            # A date does not fit the usual width and would show as ########.
            self._widen(column, len(content.format) + 2)
        self._last_row = max(self._last_row, row)
        self._last_column = max(self._last_column, column)

    def edit_root(self) -> Element:
        """The worksheet element, about to be changed."""
        self.file.edit(self.part)
        return self._root

    def child(self, local: str) -> Element:
        """A direct child of the worksheet, created where Excel expects it when missing."""
        found = child_of(self.edit_root(), local)
        return found if found is not None else self.insert(local)

    def insert(self, local: str) -> Element:
        """Add a new child of the worksheet in the order the file format requires."""
        root = self.edit_root()
        added = element(f"{self._prefix}{local}")
        rank = _SHEET_ORDER.index(local)
        at = next(
            (
                i
                for i, c in enumerate(root.children)
                if isinstance(c, Element)
                and c.local in _SHEET_ORDER
                and _SHEET_ORDER.index(c.local) > rank
            ),
            len(root.children),
        )
        root.children.insert(at, added)
        return added

    def make(
        self,
        local: str,
        attributes: dict[str, Any] | None = None,
        children: list[Any] | None = None,
    ) -> Element:
        """An element with this sheet's namespace prefix."""
        return element(f"{self._prefix}{local}", attributes or {}, children or [])

    def set_style(self, row: int, column: int, style: int) -> None:
        self.file.edit(self.part)
        set_attribute(self._cell(row, column), "s", style)

    def set_row_height(self, row: int, height: float) -> None:
        self.file.edit(self.part)
        line = self._row(row).element
        set_attribute(line, "ht", height)
        set_attribute(line, "customHeight", 1)

    def set_column_width(self, column: int, width: float) -> None:
        """Set the width of one column, splitting a definition that covered several."""
        columns = self.child("cols")
        defined = children_of(columns, "col")
        found = next(
            (
                c
                for c in defined
                if int(attribute(c, "min") or 0) <= column <= int(attribute(c, "max") or 0)
            ),
            None,
        )

        def piece(first: int, last: int) -> Element:
            copy = self.make("col")
            if found is not None:
                copy.attributes = [list(pair) for pair in found.attributes]
            set_attribute(copy, "min", first)
            set_attribute(copy, "max", last)
            return copy

        target = piece(column, column)
        set_attribute(target, "width", width)
        set_attribute(target, "customWidth", 1)
        set_attribute(target, "bestFit", None)
        if found is None:
            after = next((c for c in defined if int(attribute(c, "min") or 0) > column), None)
            at = len(columns.children) if after is None else columns.children.index(after)
            columns.children.insert(at, target)
            return
        first, last = int(attribute(found, "min") or 0), int(attribute(found, "max") or 0)
        pieces = [target]
        if first < column:
            pieces.insert(0, piece(first, column - 1))
        if last > column:
            pieces.append(piece(column + 1, last))
        at = columns.children.index(found)
        columns.children[at : at + 1] = pieces

    def _widen(self, column: int, width: int) -> None:
        """Give a column a width, unless the sheet already says how wide it is."""
        mine = self._widened.get(column)
        if mine is not None:
            set_attribute(mine, "width", max(width, int(attribute(mine, "width") or 0)))
            return
        columns = child_of(self._root, "cols")
        if columns is None:
            columns = element(f"{self._prefix}cols")
            self._root.children.insert(self._root.children.index(self._data), columns)
        defined = children_of(columns, "col")
        if any(
            int(attribute(c, "min") or 0) <= column <= int(attribute(c, "max") or 0)
            for c in defined
        ):
            return
        added = element(
            f"{self._prefix}col",
            {"min": column, "max": column, "width": width, "customWidth": 1},
        )
        self._widened[column] = added
        # Columns are listed from left to right.
        after = next((c for c in defined if int(attribute(c, "min") or 0) > column), None)
        at = len(columns.children) if after is None else columns.children.index(after)
        columns.children.insert(at, added)

    def set_result(self, row: int, column: int, result: Scalar) -> None:
        """Store the result of a formula beside it; None stores none."""
        cell = self._find(row, column)
        formula = child_of(cell, "f") if cell is not None else None
        if cell is None or formula is None:
            return
        self.file.edit(self.part)
        cell.children = [
            c
            for c in cell.children
            if not isinstance(c, Element) or c.local not in ("v", "is")
        ]
        set_attribute(cell, "t", None)
        if result is None:
            return
        if isinstance(result, bool):
            set_attribute(cell, "t", "b")
            text = "1" if result else "0"
        elif isinstance(result, str):
            set_attribute(cell, "t", "str")
            text = to_file_text(result)
        elif isinstance(result, ExcelError):
            set_attribute(cell, "t", "e")
            text = result.code
        else:
            text = number_text(result)
        value = element(f"{self._prefix}v", {}, [escape_text(text)])
        cell.children.insert(cell.children.index(formula) + 1, value)

    def update_dimension(self) -> None:
        """The recorded size of the sheet, which some readers rely on."""
        found = child_of(self._root, "dimension")
        if found is None or not self._last_row:
            return
        self.file.edit(self.part)
        old = box_of(attribute(found, "ref") or "A1")
        first = f"{column_name(old.column1)}{old.row1}"
        last = (
            f"{column_name(max(old.column2, self._last_column))}"
            f"{max(old.row2, self._last_row)}"
        )
        set_attribute(found, "ref", first if first == last else f"{first}:{last}")

    def tables(self) -> list[Table]:
        found = []
        for item in self.file.relationships(self.part):
            if not item.type.endswith("/table") or not self.file.has(item.target):
                continue
            table = self.file.read(item.target)
            found.append(
                Table(
                    item.target,
                    attribute(table, "displayName") or attribute(table, "name") or "",
                    box_of(attribute(table, "ref") or "A1"),
                    attribute(table, "headerRowCount") != "0",
                    int(attribute(table, "totalsRowCount") or 0) > 0,
                )
            )
        return found

    def grow_table(self, part: str, last_row: int) -> None:
        """Make a table take in the rows added right under it, as Excel does when you type there."""
        table = self.file.edit(part)
        for target in (table, child_of(table, "autoFilter")):
            if target is None:
                continue
            box = box_of(attribute(target, "ref") or "A1")
            set_attribute(
                target,
                "ref",
                f"{column_name(box.column1)}{box.row1}:{column_name(box.column2)}{last_row}",
            )
