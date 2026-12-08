"""Formatting of a sheet: cell styles, sizes, frozen panes, filters, merged cells, highlighting
rules and drop-down lists. Everything is checked before the file is changed.

Mirrors: typescript/packages/spreadsheet/tools/shared/format.ts
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from matimo.errors import MatimoError

from ._formula_parse import to_file_formula
from ._formula_values import ExcelError
from ._workbook import (
    MAX_CELLS,
    address,
    date_value,
    formula_problem,
    invalid,
    parse_cell,
    parse_range,
)
from ._xlsx_file import Box, SheetXml, XlsxFile, box_of, column_name
from ._xml import (
    Element,
    attribute,
    child_of,
    children_of,
    element,
    escape_text,
    parse_xml,
    set_attribute,
    write_xml,
)

MAX_ROW = 1_048_576
MAX_COLUMN = 16_384
MAX_ITEMS = 200

NUMBER_FORMATS = {
    "general": "General",
    "integer": "#,##0",
    "number": "#,##0.00",
    "percent": "0%",
    "date": "yyyy-mm-dd",
    "datetime": "yyyy-mm-dd hh:mm",
    "time": "hh:mm:ss",
    "text": "@",
}
BUILT_IN_FORMATS = {"General": 0, "#,##0": 3, "#,##0.00": 4, "0%": 9, "0.00%": 10, "@": 49}


def _wrong(where: str, reason: str) -> MatimoError:
    return invalid("Invalid formatting", {"setting": where, "reason": f"{where}: {reason}"})


def _plain(value: Any) -> str:
    """A value as text, written as the TypeScript tools write it."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return str(int(value))
    return str(value)


def _list(value: Any, where: str) -> list[Any]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise _wrong(where, "give a list.")
    if len(value) > MAX_ITEMS:
        raise _wrong(where, f"{MAX_ITEMS} entries at most.")
    return value


def _settings(value: Any, where: str, known: list[str]) -> dict[str, Any]:
    """An object whose settings are all known; unknown ones are named so the call can be fixed."""
    if not isinstance(value, dict):
        raise _wrong(where, f"give an object with settings such as {', '.join(known[:3])}.")
    given = {key: v for key, v in value.items() if v is not None}
    unknown = next((key for key in given if key not in known), None)
    if unknown is not None:
        raise _wrong(
            where, f'there is no setting "{unknown}". The settings are: {", ".join(known)}.'
        )
    return given


def _choice(value: Any, where: str, options: list[str]) -> str:
    if not isinstance(value, str) or value not in options:
        raise _wrong(where, f"use one of: {', '.join(options)}.")
    return value


def _flag(value: Any, where: str) -> bool:
    if isinstance(value, bool):
        return value
    if value in ("true", "false"):
        return bool(value == "true")
    raise _wrong(where, "use true or false.")


def _size(value: Any, where: str, low: float, high: float) -> int | float:
    number = value
    if isinstance(value, str) and value.strip():
        try:
            number = float(value)
        except ValueError:
            number = None
    if (
        isinstance(number, bool)
        or not isinstance(number, int | float)
        or not low <= number <= high
    ):
        raise _wrong(where, f"give a number from {_plain(low)} to {_plain(high)}.")
    if isinstance(number, float) and number.is_integer():
        return int(number)
    return number


def _colour(value: Any, where: str) -> str:
    """#1F4E78 as Excel writes it, with full opacity."""
    match = re.fullmatch(r"#?([0-9a-fA-F]{6})", _plain(value))
    if not match:
        raise _wrong(where, "write a colour as six hex digits, such as #1F4E78.")
    return f"FF{match[1].upper()}"


def _box_in(sheet: SheetXml, value: Any, where: str, open_ended: bool = False) -> Box:
    """A range on this sheet. Whole rows and columns stop at the data, unless open_ended."""
    if not isinstance(value, str) or not value:
        raise _wrong(where, "give a range such as A1:D1.")
    found = parse_range(value)
    if found.sheet is not None and found.sheet.lower() != sheet.name.lower():
        raise _wrong(where, "name the sheet with the sheet parameter, not inside the range.")
    used_row, used_column = sheet.extent()
    end_row = found.end_row
    if end_row is None:
        end_row = MAX_ROW if open_ended else max(used_row, found.start_row)
    end_column = found.end_column
    if end_column is None:
        end_column = MAX_COLUMN if open_ended else max(used_column, found.start_column)
    return Box(found.start_row, found.start_column, end_row, end_column)


def _ref_of(box: Box) -> str:
    first = f"{column_name(box.column1)}{box.row1}"
    last = f"{column_name(box.column2)}{box.row2}"
    return first if first == last else f"{first}:{last}"


def _overlap(a: Box, b: Box) -> bool:
    return (
        a.row1 <= b.row2
        and b.row1 <= a.row2
        and a.column1 <= b.column2
        and b.column1 <= a.column2
    )


def _cells_in(box: Box) -> int:
    return (box.row2 - box.row1 + 1) * (box.column2 - box.column1 + 1)


def _remove_children(parent: Element, drop: Callable[[Element], bool]) -> None:
    parent.children = [c for c in parent.children if not (isinstance(c, Element) and drop(c))]


def _position(children: list[Element | str], item: Element) -> int:
    return next(i for i, c in enumerate(children) if c is item)


# ------------------------------------------------------------------ cell styles

BORDERS = ["all", "outline", "top", "bottom", "none"]
STYLE_SETTINGS = [
    "range",
    "numberFormat",
    "bold",
    "italic",
    "underline",
    "strikethrough",
    "fontName",
    "fontSize",
    "fontColor",
    "fillColor",
    "border",
    "borderColor",
    "align",
    "verticalAlign",
    "wrap",
]


@dataclass
class Style:
    box: Box
    number_format: str | None = None
    font: dict[str, Any] = field(default_factory=dict)
    fill: str | None = None
    border: str | None = None
    border_color: str = "FFBFBFBF"
    alignment: dict[str, str] = field(default_factory=dict)


def _read_style(sheet: SheetXml, value: Any, where: str) -> Style:
    given = _settings(value, where, STYLE_SETTINGS)
    style = Style(_box_in(sheet, given.get("range"), f"{where}.range"))
    if len(given) < 2:
        raise _wrong(where, "say what to change besides the range.")
    for key in ("bold", "italic", "underline", "strikethrough"):
        if key in given:
            style.font[key] = _flag(given[key], f"{where}.{key}")
    if "fontName" in given:
        name = _plain(given["fontName"])
        if not name or len(name) > 31:
            raise _wrong(f"{where}.fontName", "give a font name.")
        style.font["fontName"] = name
    if "fontSize" in given:
        style.font["fontSize"] = _size(given["fontSize"], f"{where}.fontSize", 1, 409)
    if "fontColor" in given:
        style.font["fontColor"] = _colour(given["fontColor"], f"{where}.fontColor")
    if "align" in given:
        style.alignment["horizontal"] = _choice(
            given["align"], f"{where}.align", ["left", "center", "right"]
        )
    if "verticalAlign" in given:
        chosen = _choice(
            given["verticalAlign"], f"{where}.verticalAlign", ["top", "middle", "bottom"]
        )
        style.alignment["vertical"] = "center" if chosen == "middle" else chosen
    if "wrap" in given:
        style.alignment["wrapText"] = "1" if _flag(given["wrap"], f"{where}.wrap") else "0"
    if "numberFormat" in given:
        text = _plain(given["numberFormat"])
        code = NUMBER_FORMATS.get(text.lower(), text)
        if not code or len(code) > 255 or code.count('"') % 2:
            raise _wrong(
                f"{where}.numberFormat",
                f"use {', '.join(NUMBER_FORMATS)} or an Excel format such as \"₹#,##0.00\".",
            )
        style.number_format = code
    if "fillColor" in given:
        if _plain(given["fillColor"]).lower() == "none":
            style.fill = "none"
        else:
            style.fill = _colour(given["fillColor"], f"{where}.fillColor")
    if "border" in given:
        style.border = _choice(given["border"], f"{where}.border", BORDERS)
    if "borderColor" in given:
        style.border_color = _colour(given["borderColor"], f"{where}.borderColor")
    return style


class _StyleSheet:
    def __init__(self, file: XlsxFile) -> None:
        self.root = file.styles()
        self.prefix = self.root.prefix

    def make(
        self,
        local: str,
        attributes: dict[str, Any] | None = None,
        children: list[Any] | None = None,
    ) -> Element:
        return element(f"{self.prefix}{local}", attributes or {}, children or [])

    def holder(self, local: str, before: list[str]) -> Element:
        found = child_of(self.root, local)
        if found is None:
            found = self.make(local)
            at = next(
                (
                    i
                    for i, c in enumerate(self.root.children)
                    if isinstance(c, Element) and c.local in before
                ),
                len(self.root.children),
            )
            self.root.children.insert(at, found)
        return found

    def index(self, holder: Element, item: Element) -> int:
        """The position of an item in a list of the style sheet, adding it when it is new."""
        items = [c for c in holder.children if isinstance(c, Element)]
        written = write_xml(item)
        found = next((i for i, other in enumerate(items) if write_xml(other) == written), -1)
        if found >= 0:
            return found
        holder.children.append(item)
        set_attribute(holder, "count", len(items) + 1)
        return len(items)

    def copy(self, holder: Element, at: int, local: str) -> Element:
        items = [c for c in holder.children if isinstance(c, Element)]
        if at < len(items):
            source = items[at]
        else:
            source = items[0] if items else self.make(local)
        copied = parse_xml(write_xml(source)).children[0]
        assert isinstance(copied, Element)
        return copied

    def replace(self, parent: Element, local: str, child: Element | None) -> None:
        _remove_children(parent, lambda c: c.local == local)
        if child is not None:
            parent.children.append(child)

    def font(self, base: int, wanted: dict[str, Any]) -> int:
        fonts = self.holder("fonts", ["fills", "borders", "cellStyleXfs", "cellXfs"])
        font = self.copy(fonts, base, "font")
        switches = {"bold": "b", "italic": "i", "strikethrough": "strike", "underline": "u"}
        for key, local in switches.items():
            if key in wanted:
                self.replace(font, local, self.make(local) if wanted[key] else None)
        if "fontSize" in wanted:
            self.replace(font, "sz", self.make("sz", {"val": wanted["fontSize"]}))
        if "fontColor" in wanted:
            self.replace(font, "color", self.make("color", {"rgb": wanted["fontColor"]}))
        if "fontName" in wanted:
            self.replace(font, "name", self.make("name", {"val": wanted["fontName"]}))
            # A theme font would override the name.
            self.replace(font, "scheme", None)
        return self.index(fonts, font)

    def fill(self, rgb: str) -> int:
        if rgb == "none":
            return 0
        fills = self.holder("fills", ["borders", "cellStyleXfs", "cellXfs"])
        pattern = self.make(
            "patternFill",
            {"patternType": "solid"},
            [self.make("fgColor", {"rgb": rgb}), self.make("bgColor", {"indexed": 64})],
        )
        return self.index(fills, self.make("fill", {}, [pattern]))

    def border(self, base: int, sides: dict[str, bool], rgb: str) -> int:
        borders = self.holder("borders", ["cellStyleXfs", "cellXfs"])
        old = self.copy(borders, base, "border")
        border = self.make("border")
        border.attributes = old.attributes
        for side in ("left", "right", "top", "bottom", "diagonal"):
            kept = child_of(old, side)
            if side not in sides:
                border.children.append(kept if kept is not None else self.make(side))
            elif sides[side]:
                color = self.make("color", {"rgb": rgb})
                border.children.append(self.make(side, {"style": "thin"}, [color]))
            else:
                border.children.append(self.make(side))
        return self.index(borders, border)

    def number_format(self, code: str) -> int:
        if code in BUILT_IN_FORMATS:
            return BUILT_IN_FORMATS[code]
        formats = self.holder("numFmts", ["fonts", "fills", "borders", "cellXfs"])
        known = children_of(formats, "numFmt")
        for item in known:
            if attribute(item, "formatCode") == code:
                return int(attribute(item, "numFmtId") or 0)
        used = [int(attribute(f, "numFmtId") or 0) for f in known]
        number = max([163, *used]) + 1
        formats.children.append(self.make("numFmt", {"numFmtId": number, "formatCode": code}))
        set_attribute(formats, "count", len(known) + 1)
        return number

    def derive(self, base: int, style: Style, sides: dict[str, bool]) -> int:
        """The style that is `base` with the wanted changes. `sides` says which borders to set."""
        holder = self.holder("cellXfs", ["cellStyles", "dxfs", "tableStyles"])
        wanted = self.copy(holder, base, "xf")

        def current(name: str) -> int:
            return int(attribute(wanted, name) or 0)

        def use(name: str, number: int, apply: str) -> None:
            set_attribute(wanted, name, number)
            set_attribute(wanted, apply, 1)

        if style.number_format is not None:
            use("numFmtId", self.number_format(style.number_format), "applyNumberFormat")
        if style.font:
            use("fontId", self.font(current("fontId"), style.font), "applyFont")
        if style.fill is not None:
            use("fillId", self.fill(style.fill), "applyFill")
        if sides:
            number = self.border(current("borderId"), sides, style.border_color)
            use("borderId", number, "applyBorder")
        if style.alignment:
            alignment = child_of(wanted, "alignment")
            if alignment is None:
                alignment = self.make("alignment")
                wanted.children.insert(0, alignment)
            for key, value in style.alignment.items():
                set_attribute(alignment, key, value)
            set_attribute(wanted, "applyAlignment", 1)
        return self.index(holder, wanted)

    def difference(self, font: dict[str, Any], fill: str | None) -> int:
        """A style used by highlighting rules: only what differs from the cell's own."""
        holder = self.holder("dxfs", ["tableStyles", "colors", "extLst"])
        difference = self.make("dxf")
        parts: list[Element] = []
        if font.get("bold"):
            parts.append(self.make("b"))
        if font.get("italic"):
            parts.append(self.make("i"))
        if font.get("fontColor"):
            parts.append(self.make("color", {"rgb": font["fontColor"]}))
        if parts:
            difference.children.append(self.make("font", {}, parts))
        if fill:
            pattern = self.make("patternFill", {}, [self.make("bgColor", {"rgb": fill})])
            difference.children.append(self.make("fill", {}, [pattern]))
        return self.index(holder, difference)


def _sides_for(style: Style, row: int, column: int) -> dict[str, bool]:
    box, border = style.box, style.border
    if border is None:
        return {}
    if border in ("all", "none"):
        return dict.fromkeys(("left", "right", "top", "bottom"), border == "all")
    sides: dict[str, bool] = {}
    if border == "outline":
        if column == box.column1:
            sides["left"] = True
        if column == box.column2:
            sides["right"] = True
    if border in ("outline", "top") and row == box.row1:
        sides["top"] = True
    if border in ("outline", "bottom") and row == box.row2:
        sides["bottom"] = True
    return sides


def _apply_styles(file: XlsxFile, sheet: SheetXml, styles: list[Style]) -> int:
    if not styles:
        return 0
    sheet_styles = _StyleSheet(file)
    cells = 0
    for style in styles:
        made: dict[tuple[Any, ...], int] = {}
        for row in range(style.box.row1, style.box.row2 + 1):
            for column in range(style.box.column1, style.box.column2 + 1):
                base = sheet.style(row, column)
                sides = _sides_for(style, row, column)
                key = (base, *sides.items())
                if key not in made:
                    made[key] = sheet_styles.derive(base, style, sides)
                sheet.set_style(row, column, made[key])
                cells += 1
    return cells


# ------------------------------------------------------------------ sizes


def _sizes(
    value: Any,
    where: str,
    read: Callable[[str], int | None],
    amount: Callable[[Any, str], Any],
) -> list[tuple[int, Any]]:
    """{"A": 20, "C:E": "auto"} as one entry for each column or row."""
    if value is None:
        return []
    if not isinstance(value, dict):
        raise _wrong(where, 'give an object, such as {"A": 24, "B:D": 12}.')
    found: list[tuple[int, Any]] = []
    for key, given in value.items():
        parts = [read(part.strip()) for part in str(key).split(":")[:2]]
        first, last = parts[0], parts[-1]
        if first is None or last is None or last < first or last - first > 500:
            raise _wrong(where, f'"{key}" is not a column or row, or not a short enough span.')
        wanted = amount(given, f"{where}.{key}")
        found.extend((number, wanted) for number in range(first, last + 1))
    return found


def _column_of(name: str) -> int | None:
    return parse_cell(f"{name}1")[1] if re.fullmatch(r"[A-Za-z]{1,3}", name) else None


def _row_of(name: str) -> int | None:
    if re.fullmatch(r"[1-9][0-9]{0,6}", name) and int(name) <= MAX_ROW:
        return int(name)
    return None


def _fitted_width(file: XlsxFile, sheet: SheetXml, column: int) -> int:
    """A width that shows the longest value of a column, in characters."""
    longest = 0
    last = sheet.extent()[0]
    # A title merged across columns says nothing about the width of one of them.
    merged = [box for _, box in _merged_boxes(sheet) if box.column2 > box.column1]
    # A filter button covers the end of its heading.
    filtered = child_of(sheet.edit_root(), "autoFilter")
    headings = [box_of(attribute(filtered, "ref") or "A1")] if filtered is not None else []
    headings += [table.ref for table in sheet.tables() if table.header]
    for row in range(1, last + 1):
        if any(_overlap(box, Box(row, column, row, column)) for box in merged):
            continue
        value = sheet.value(row, column)
        if value is None:
            continue
        if isinstance(value, int | float) and not isinstance(value, bool):
            style = sheet.style(row, column)
            code = file.format_code(style)
            if file.shows_date(style):
                length = min(len(code), 20) if code and not code.startswith("[") else 11
            else:
                # Thousands separators, two decimals and a sign such as a currency one.
                whole = len(str(math.trunc(abs(value))))
                extra = (0 if float(value).is_integer() else 3) + (1 if value < 0 else 0)
                extra += 2 if code else 0
                length = min(whole + (whole - 1) // 3 + extra, 20)
        else:
            if isinstance(value, ExcelError):
                text = value.code
            else:
                text = _plain(value)
            length = max(len(line) for line in text.split("\n"))
        if any(h.row1 == row and h.column1 <= column <= h.column2 for h in headings):
            length += 3
        longest = max(longest, length)
    return min(60, max(8, math.ceil(longest * 1.1) + 2))


# ------------------------------------------------------------------ view, filter, merge


def _freeze(sheet: SheetXml, row: int, column: int) -> None:
    views = sheet.child("sheetViews")
    view = child_of(views, "sheetView")
    if view is None:
        view = sheet.make("sheetView", {"workbookViewId": 0})
        views.children.append(view)
    _remove_children(view, lambda c: c.local in ("pane", "selection"))
    down, across = row - 1, column - 1
    if not down and not across:
        return
    corner = address(row, column)
    pane = "bottomRight" if down and across else "bottomLeft" if down else "topRight"
    attributes: dict[str, Any] = {}
    if across:
        attributes["xSplit"] = across
    if down:
        attributes["ySplit"] = down
    attributes.update({"topLeftCell": corner, "activePane": pane, "state": "frozen"})
    view.children[0:0] = [
        sheet.make("pane", attributes),
        sheet.make("selection", {"pane": pane, "activeCell": corner, "sqref": corner}),
    ]


def _filter_name(file: XlsxFile, sheet: SheetXml, box: Box | None) -> None:
    """Excel records the filtered range under a hidden name as well."""
    book = file.workbook()
    position = file.sheet_position(sheet.name)
    names = child_of(book, "definedNames")
    if names is not None:
        _remove_children(
            names,
            lambda c: attribute(c, "name") == "_xlnm._FilterDatabase"
            and attribute(c, "localSheetId") == str(position),
        )
    if box is not None:
        if names is None:
            names = element(f"{book.prefix}definedNames")
            at = 0
            for i, child in enumerate(book.children):
                if isinstance(child, Element) and child.local in (
                    "sheets",
                    "functionGroups",
                    "externalReferences",
                ):
                    at = i + 1
            book.children.insert(at, names)
        doubled = sheet.name.replace("'", "''")
        ref = (
            f"'{doubled}'!${column_name(box.column1)}${box.row1}"
            f":${column_name(box.column2)}${box.row2}"
        )
        names.children.append(
            element(
                f"{book.prefix}definedName",
                {"name": "_xlnm._FilterDatabase", "localSheetId": position, "hidden": 1},
                [escape_text(ref).replace('"', "&quot;")],
            )
        )
    if names is not None and not any(isinstance(c, Element) for c in names.children):
        del book.children[_position(book.children, names)]


def _set_filter(file: XlsxFile, sheet: SheetXml, box: Box | None) -> None:
    _remove_children(sheet.edit_root(), lambda c: c.local == "autoFilter")
    if box is not None:
        set_attribute(sheet.insert("autoFilter"), "ref", _ref_of(box))
    _filter_name(file, sheet, box)


def _merged_boxes(sheet: SheetXml) -> list[tuple[Element, Box]]:
    holder = child_of(sheet.edit_root(), "mergeCells")
    if holder is None:
        return []
    return [
        (node, box_of(attribute(node, "ref") or "A1"))
        for node in children_of(holder, "mergeCell")
    ]


def _change_merges(sheet: SheetXml, merge: list[Box], unmerge: list[Box]) -> None:
    if not merge and not unmerge:
        return
    holder = sheet.child("mergeCells")
    for box in unmerge:
        found = [node for node, other in _merged_boxes(sheet) if _overlap(other, box)]
        if not found:
            raise _wrong("unmerge", f"there is no merged range at {_ref_of(box)}.")
        _remove_children(holder, lambda c: any(c is node for node in found))
    for box in merge:
        if _cells_in(box) < 2:
            raise _wrong("merge", f"{_ref_of(box)} is a single cell.")
        other = next((b for _, b in _merged_boxes(sheet) if _overlap(b, box)), None)
        if other is not None:
            raise _wrong(
                "merge", f"{_ref_of(box)} overlaps the merged range {_ref_of(other)}."
            )
        table = next((t for t in sheet.tables() if _overlap(t.ref, box)), None)
        if table is not None:
            raise _wrong("merge", f'Excel cannot merge cells inside the table "{table.name}".')
        for row in range(box.row1, box.row2 + 1):
            for column in range(box.column1, box.column2 + 1):
                if (row, column) == (box.row1, box.column1):
                    continue
                if sheet.value(row, column) not in (None, "") or sheet.formula(row, column):
                    raise _wrong(
                        "merge",
                        f"merging {_ref_of(box)} would throw away the content of "
                        f"{address(row, column)}. Move or clear it first.",
                    )
        holder.children.append(sheet.make("mergeCell", {"ref": _ref_of(box)}))
    count = len(children_of(holder, "mergeCell"))
    if count:
        set_attribute(holder, "count", count)
    else:
        root = sheet.edit_root()
        del root.children[_position(root.children, holder)]


# ------------------------------------------------------------------ highlighting rules

COMPARISONS = {
    "greaterThan": "greaterThan",
    "greaterOrEqual": "greaterThanOrEqual",
    "lessThan": "lessThan",
    "lessOrEqual": "lessThanOrEqual",
    "equal": "equal",
    "notEqual": "notEqual",
    "between": "between",
}
CONDITIONS = [
    *COMPARISONS,
    "contains",
    "duplicate",
    "unique",
    "top",
    "bottom",
    "formula",
    "colorScale",
    "dataBar",
]
HIGHLIGHT_SETTINGS = [
    "range",
    "when",
    "value",
    "value2",
    "fillColor",
    "fontColor",
    "bold",
    "italic",
]


def _operand(value: Any, where: str) -> str:
    """A value to compare with, as it is written inside a rule."""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int | float) and math.isfinite(value):
        return _plain(value)
    if not isinstance(value, str):
        raise _wrong(where, "give a number or text to compare with.")
    if re.fullmatch(r"-?[0-9]+(\.[0-9]+)?", value):
        return value
    date = date_value(value)
    if date is not None:
        return _plain(date.date)
    if len(value) > 255:
        raise _wrong(where, "255 characters at most.")
    doubled = value.replace('"', '""')
    return f'"{doubled}"'


@dataclass
class Highlight:
    box: Box
    when: str
    values: list[str] = field(default_factory=list)
    text: str = ""
    count: int | float = 10
    font: dict[str, Any] = field(default_factory=dict)
    fill: str | None = None


def _read_highlight(sheet: SheetXml, value: Any, where: str) -> Highlight:
    given = _settings(value, where, HIGHLIGHT_SETTINGS)
    box = _box_in(sheet, given.get("range"), f"{where}.range", True)
    when = _choice(given.get("when"), f"{where}.when", CONDITIONS)
    highlight = Highlight(box, when)
    if when in COMPARISONS:
        highlight.values.append(_operand(given.get("value"), f"{where}.value"))
        if when == "between":
            highlight.values.append(_operand(given.get("value2"), f"{where}.value2"))
    elif when == "contains":
        highlight.text = _plain(given.get("value", ""))
        if not highlight.text or len(highlight.text) > 255:
            raise _wrong(f"{where}.value", "give the text to look for.")
    elif when in ("top", "bottom"):
        if "value" in given:
            highlight.count = _size(given["value"], f"{where}.value", 1, 1000)
    elif when == "formula":
        formula = _plain(given.get("value", ""))
        problem = (
            formula_problem(formula[1:]) if formula.startswith("=") else "start it with ="
        )
        if problem:
            raise _wrong(f"{where}.value", f"give a formula such as =$B2>100 ({problem}).")
        highlight.values.append(to_file_formula(formula[1:]))
    for key in ("bold", "italic"):
        if key in given:
            highlight.font[key] = _flag(given[key], f"{where}.{key}")
    if "fontColor" in given:
        highlight.font["fontColor"] = _colour(given["fontColor"], f"{where}.fontColor")
    if "fillColor" in given:
        highlight.fill = _colour(given["fillColor"], f"{where}.fillColor")
    if when not in ("colorScale", "dataBar") and not highlight.fill and not highlight.font:
        highlight.fill = "FFFFC7CE"
    return highlight


def _add_highlights(file: XlsxFile, sheet: SheetXml, highlights: list[Highlight]) -> None:
    if not highlights:
        return
    styles = _StyleSheet(file)
    priority = max(
        [
            0,
            *(
                int(attribute(rule, "priority") or 0)
                for holder in children_of(sheet.edit_root(), "conditionalFormatting")
                for rule in children_of(holder, "cfRule")
            ),
        ]
    )
    for item in highlights:
        first = f"{column_name(item.box.column1)}{item.box.row1}"
        rule = sheet.make("cfRule")

        def put(attributes: dict[str, Any], target: Element = rule) -> None:
            for key, value in attributes.items():
                set_attribute(target, key, value)

        def formula(text: str) -> Element:
            return sheet.make("formula", {}, [escape_text(text).replace('"', "&quot;")])

        if item.when in ("colorScale", "dataBar"):
            put({"type": item.when})
            points: list[Element] = [
                sheet.make("cfvo", {"type": "min"}),
                sheet.make("cfvo", {"type": "max"}),
            ]
            shades = (
                [item.fill or "FF638EC6"]
                if item.when == "dataBar"
                else ["FFF8696B", item.fill or "FF63BE7B"]
            )
            colors = [sheet.make("color", {"rgb": rgb}) for rgb in shades]
            rule.children.append(sheet.make(item.when, {}, [*points, *colors]))
        else:
            number = styles.difference(item.font, item.fill)
            if item.when in COMPARISONS:
                put({"type": "cellIs", "dxfId": number, "operator": COMPARISONS[item.when]})
                rule.children.extend(formula(v) for v in item.values)
            elif item.when == "contains":
                put(
                    {
                        "type": "containsText",
                        "dxfId": number,
                        "operator": "containsText",
                        "text": item.text,
                    }
                )
                doubled = item.text.replace('"', '""')
                rule.children.append(formula(f'NOT(ISERROR(SEARCH("{doubled}",{first})))'))
            elif item.when in ("duplicate", "unique"):
                put({"type": f"{item.when}Values", "dxfId": number})
            elif item.when == "formula":
                put({"type": "expression", "dxfId": number})
                rule.children.append(formula(item.values[0]))
            else:
                put({"type": "top10", "dxfId": number, "rank": int(item.count)})
                if item.when == "bottom":
                    put({"bottom": 1})
        priority += 1
        put({"priority": priority})
        holder = sheet.insert("conditionalFormatting")
        set_attribute(holder, "sqref", _ref_of(item.box))
        holder.children.append(rule)


def _clear_ranges(parent: Element, local: str, boxes: list[Box]) -> None:
    """Take the ranges that touch any of `boxes` out of the rules, dropping emptied ones."""

    def emptied(node: Element) -> bool:
        if node.local != local:
            return False
        kept = [
            ref
            for ref in (attribute(node, "sqref") or "").split(" ")
            if ref and not any(_overlap(box_of(ref), box) for box in boxes)
        ]
        if kept:
            set_attribute(node, "sqref", " ".join(kept))
        return not kept

    _remove_children(parent, emptied)


# ------------------------------------------------------------------ validation

VALIDATION_TYPES = ["list", "wholeNumber", "decimal", "date", "textLength", "none"]
VALIDATION_SETTINGS = ["range", "type", "values", "source", "min", "max", "message"]
FILE_TYPES = {"wholeNumber": "whole"}
SOURCE = re.compile(
    r"(('([^']|'')+'|[\w.]+)!)?\$?[A-Z]{1,3}\$?[0-9]+:\$?[A-Z]{1,3}\$?[0-9]+", re.IGNORECASE
)


@dataclass
class Validation:
    box: Box
    type: str
    formulas: list[str] = field(default_factory=list)
    operator: str | None = None
    message: str | None = None


def _read_validation(sheet: SheetXml, value: Any, where: str) -> Validation:
    given = _settings(value, where, VALIDATION_SETTINGS)
    box = _box_in(sheet, given.get("range"), f"{where}.range", True)
    kind = _choice(given.get("type", "list"), f"{where}.type", VALIDATION_TYPES)
    validation = Validation(box, kind)
    if "message" in given:
        validation.message = _plain(given["message"])[:225]
    if kind == "list":
        if ("values" in given) == ("source" in given):
            raise _wrong(
                where, "give either values, a list of choices, or source, a range holding them."
            )
        if "source" in given:
            source = _plain(given["source"]).removeprefix("=")
            if not SOURCE.fullmatch(source):
                raise _wrong(f"{where}.source", "give a range such as A2:A9 or Lists!$A$1:$A$5.")
            validation.formulas.append(source)
        else:
            choices = [_plain(c) for c in _list(given["values"], f"{where}.values")]
            joined = ",".join(choices)
            if not choices or any("," in c for c in choices) or len(joined) > 255:
                raise _wrong(
                    f"{where}.values",
                    "give choices without commas, 255 characters in all. "
                    "For more, put them in cells and use source.",
                )
            doubled = joined.replace('"', '""')
            validation.formulas.append(f'"{doubled}"')
    elif kind != "none":

        def limit(key: str) -> str:
            raw = given[key]
            if kind == "date":
                date = date_value(_plain(raw))
                if date is None:
                    raise _wrong(f"{where}.{key}", "give a date such as 2026-01-31.")
                return _plain(date.date)
            number = _size(raw, f"{where}.{key}", -1e15, 1e15)
            if kind != "decimal" and not float(number).is_integer():
                raise _wrong(f"{where}.{key}", "give a whole number.")
            return _plain(number)

        has_min, has_max = "min" in given, "max" in given
        if not has_min and not has_max:
            raise _wrong(where, "give min, max or both.")
        if has_min:
            validation.formulas.append(limit("min"))
        if has_max:
            validation.formulas.append(limit("max"))
        validation.operator = (
            "between"
            if has_min and has_max
            else "greaterThanOrEqual"
            if has_min
            else "lessThanOrEqual"
        )
    return validation


def _set_validations(sheet: SheetXml, validations: list[Validation]) -> None:
    if not validations:
        return
    holder = sheet.child("dataValidations")
    for item in validations:
        # A cell can have only one rule, so the old ones on these cells go first.
        _clear_ranges(holder, "dataValidation", [item.box])
        if item.type == "none":
            continue
        attributes: dict[str, Any] = {
            "type": FILE_TYPES.get(item.type, item.type),
            "allowBlank": 1,
            "showInputMessage": 1,
            "showErrorMessage": 1,
        }
        if item.operator:
            attributes["operator"] = item.operator
        if item.message:
            attributes["error"] = item.message
        attributes["sqref"] = _ref_of(item.box)
        rule = sheet.make("dataValidation", attributes)
        for i, text in enumerate(item.formulas):
            escaped = escape_text(text).replace('"', "&quot;")
            rule.children.append(sheet.make(f"formula{i + 1}", {}, [escaped]))
        holder.children.append(rule)
    count = len(children_of(holder, "dataValidation"))
    if count:
        set_attribute(holder, "count", count)
    else:
        root = sheet.edit_root()
        del root.children[_position(root.children, holder)]


def _unlabelled(sheet: SheetXml, validations: list[Validation]) -> list[str]:
    """Columns that got a rule but have no heading, though the other columns do."""
    used_column = sheet.extent()[1]
    if all(sheet.value(1, column) in (None, "") for column in range(1, used_column + 1)):
        return []
    columns: dict[int, None] = {}
    for item in validations:
        box = item.box
        if item.type == "none" or box.column2 - box.column1 > 25:
            continue
        for column in range(box.column1, box.column2 + 1):
            if box.row1 > 1 and sheet.value(1, column) in (None, ""):
                columns[column] = None
    return [
        f"Column {column_name(column)} has a drop-down or limit but no heading. "
        f"Write one into {column_name(column)}1 with spreadsheet_write_range."
        for column in columns
    ]


# ------------------------------------------------------------------ the whole request


def apply_format(file: XlsxFile, sheet: SheetXml, request: dict[str, Any]) -> dict[str, Any]:
    """Check the whole request, then change the file."""
    styles = [
        _read_style(sheet, v, f"styles[{i}]")
        for i, v in enumerate(_list(request.get("styles"), "styles"))
    ]
    total = sum(_cells_in(s.box) for s in styles)
    if total > MAX_CELLS:
        raise _wrong(
            "styles", f"{total} cells is more than {MAX_CELLS}. Format smaller ranges."
        )
    widths = _sizes(
        request.get("columnWidths"),
        "columnWidths",
        _column_of,
        lambda given, where: "auto" if given == "auto" else _size(given, where, 0, 255),
    )
    heights = _sizes(
        request.get("rowHeights"),
        "rowHeights",
        _row_of,
        lambda given, where: _size(given, where, 0, 409),
    )
    freeze_at = None if request.get("freeze") is None else _plain(request["freeze"])
    frozen = None
    if freeze_at is not None:
        frozen = (1, 1) if freeze_at.lower() == "none" else parse_cell(freeze_at)
        if frozen == (1, 1) and freeze_at.lower() != "none":
            raise _wrong(
                "freeze",
                "A1 keeps nothing in view. Use A2 to keep the first row, or none to remove.",
            )
    filter_at = None if request.get("filter") is None else _plain(request["filter"])
    filtered = None
    if filter_at is not None and filter_at.lower() != "none":
        filtered = _box_in(sheet, filter_at, "filter")
        table = next((t for t in sheet.tables() if _overlap(t.ref, filtered)), None)
        if table is not None:
            raise _wrong("filter", f'the table "{table.name}" already has its own filter.')

    def boxes(name: str, open_ended: bool = False) -> list[Box]:
        return [
            _box_in(sheet, v, f"{name}[{i}]", open_ended)
            for i, v in enumerate(_list(request.get(name), name))
        ]

    merge = boxes("merge")
    unmerge = boxes("unmerge")
    highlights = [
        _read_highlight(sheet, v, f"highlights[{i}]")
        for i, v in enumerate(_list(request.get("highlights"), "highlights"))
    ]
    cleared = boxes("clearHighlights", True)
    validations = [
        _read_validation(sheet, v, f"validations[{i}]")
        for i, v in enumerate(_list(request.get("validations"), "validations"))
    ]
    if (
        not any((styles, widths, heights, frozen, merge, unmerge, highlights, cleared))
        and not validations
        and filter_at is None
    ):
        raise _wrong(
            "request",
            "nothing to change. Give styles, columnWidths, rowHeights, freeze, filter, merge, "
            "unmerge, highlights, clearHighlights or validations.",
        )

    _change_merges(sheet, merge, unmerge)
    styled_cells = _apply_styles(file, sheet, styles)
    applied: dict[str, Any] = {}
    if styled_cells:
        applied["styledCells"] = styled_cells
    if filter_at is not None:
        _set_filter(file, sheet, filtered)
        applied["filter"] = _ref_of(filtered) if filtered else "none"
    if widths:
        applied["columnWidths"] = {}
        for column, wanted in widths:
            width = _fitted_width(file, sheet, column) if wanted == "auto" else wanted
            sheet.set_column_width(column, width)
            applied["columnWidths"][column_name(column)] = width
    for row, height in heights:
        sheet.set_row_height(row, height)
    if heights:
        applied["rowHeights"] = len(heights)
    if frozen:
        _freeze(sheet, *frozen)
        applied["frozen"] = "none" if frozen == (1, 1) else address(*frozen)
    if merge:
        applied["merged"] = len(merge)
    if unmerge:
        applied["unmerged"] = len(unmerge)
    if cleared:
        _clear_ranges(sheet.edit_root(), "conditionalFormatting", cleared)
        applied["clearedHighlights"] = len(cleared)
    _add_highlights(file, sheet, highlights)
    if highlights:
        applied["highlights"] = len(highlights)
    _set_validations(sheet, validations)
    if validations:
        applied["validations"] = len(validations)
    warnings = _unlabelled(sheet, validations)
    if warnings:
        applied["warnings"] = warnings
    sheet.update_dimension()
    return applied
