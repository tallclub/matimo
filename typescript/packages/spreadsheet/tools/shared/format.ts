/**
 * Formatting of a sheet: cell styles, sizes, frozen panes, filters, merged cells, highlighting
 * rules and drop-down lists. Everything is checked before the file is changed.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_format.py
 */

import {
  attribute,
  childOf,
  childrenOf,
  element,
  escapeXml,
  isElement,
  localName,
  parseXml,
  setAttribute,
  writeXml,
  type XmlElement,
} from './xml.js';
import { boxOf, columnName, type Box, type SheetXml, type XlsxFile } from './xlsx-file.js';
import { ExcelError } from './formula-values.js';
import { toFileFormula } from './formula-parse.js';
import {
  address,
  dateValue,
  formulaProblem,
  invalid,
  MAX_CELLS,
  parseCell,
  parseRange,
} from './workbook.js';

const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const MAX_ITEMS = 200;

export interface FormatRequest {
  styles?: unknown;
  columnWidths?: unknown;
  rowHeights?: unknown;
  freeze?: unknown;
  filter?: unknown;
  merge?: unknown;
  unmerge?: unknown;
  highlights?: unknown;
  clearHighlights?: unknown;
  validations?: unknown;
}

type Settings = Record<string, unknown>;

const NUMBER_FORMATS: Record<string, string> = {
  general: 'General',
  integer: '#,##0',
  number: '#,##0.00',
  percent: '0%',
  date: 'yyyy-mm-dd',
  datetime: 'yyyy-mm-dd hh:mm',
  time: 'hh:mm:ss',
  text: '@',
};
const BUILT_IN_FORMATS: Record<string, number> = {
  General: 0,
  '#,##0': 3,
  '#,##0.00': 4,
  '0%': 9,
  '0.00%': 10,
  '@': 49,
};

function wrong(where: string, reason: string) {
  return invalid('Invalid formatting', { setting: where, reason: `${where}: ${reason}` });
}

function list(value: unknown, where: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw wrong(where, 'give a list.');
  if (value.length > MAX_ITEMS) throw wrong(where, `${MAX_ITEMS} entries at most.`);
  return value;
}

/** An object whose settings are all known; unknown ones are named so the call can be fixed. */
function settings(value: unknown, where: string, known: string[]): Settings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw wrong(where, `give an object with settings such as ${known.slice(0, 3).join(', ')}.`);
  }
  const given = Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined && v !== null)
  );
  const unknown = Object.keys(given).find((key) => !known.includes(key));
  if (unknown !== undefined) {
    throw wrong(where, `there is no setting "${unknown}". The settings are: ${known.join(', ')}.`);
  }
  return given;
}

function choice<T extends string>(value: unknown, where: string, options: readonly T[]): T {
  if (!options.includes(value as T)) throw wrong(where, `use one of: ${options.join(', ')}.`);
  return value as T;
}

function flag(value: unknown, where: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 'false') return value === 'true';
  throw wrong(where, 'use true or false.');
}

function size(value: unknown, where: string, low: number, high: number): number {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof number !== 'number' || !(number >= low && number <= high)) {
    throw wrong(where, `give a number from ${low} to ${high}.`);
  }
  return number;
}

/** #1F4E78 as Excel writes it, with full opacity. */
function colour(value: unknown, where: string): string {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(String(value));
  if (!match) throw wrong(where, 'write a colour as six hex digits, such as #1F4E78.');
  return `FF${match[1].toUpperCase()}`;
}

/** A range on this sheet. Whole rows and columns stop at the data, unless `open` is set. */
function boxIn(sheet: SheetXml, value: unknown, where: string, open = false): Box {
  if (typeof value !== 'string' || !value) throw wrong(where, 'give a range such as A1:D1.');
  const range = parseRange(value);
  if (range.sheet !== undefined && range.sheet.toLowerCase() !== sheet.name.toLowerCase()) {
    throw wrong(where, 'name the sheet with the sheet parameter, not inside the range.');
  }
  const used = sheet.extent();
  return {
    row1: range.startRow,
    column1: range.startColumn,
    row2: range.endRow ?? (open ? MAX_ROW : Math.max(used.row, range.startRow)),
    column2: range.endColumn ?? (open ? MAX_COLUMN : Math.max(used.column, range.startColumn)),
  };
}

function refOf(box: Box): string {
  const first = `${columnName(box.column1)}${box.row1}`;
  const last = `${columnName(box.column2)}${box.row2}`;
  return first === last ? first : `${first}:${last}`;
}

function overlap(a: Box, b: Box): boolean {
  return a.row1 <= b.row2 && b.row1 <= a.row2 && a.column1 <= b.column2 && b.column1 <= a.column2;
}

function cellsIn(box: Box): number {
  return (box.row2 - box.row1 + 1) * (box.column2 - box.column1 + 1);
}

// ------------------------------------------------------------------ cell styles

interface Style {
  box: Box;
  numberFormat?: string;
  font: Settings;
  fill?: string;
  border?: 'all' | 'outline' | 'top' | 'bottom' | 'none';
  borderColor: string;
  alignment: Record<string, string>;
}

const BORDERS = ['all', 'outline', 'top', 'bottom', 'none'] as const;
const STYLE_SETTINGS = [
  'range',
  'numberFormat',
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'fontName',
  'fontSize',
  'fontColor',
  'fillColor',
  'border',
  'borderColor',
  'align',
  'verticalAlign',
  'wrap',
];

function readStyle(sheet: SheetXml, value: unknown, where: string): Style {
  const given = settings(value, where, STYLE_SETTINGS);
  const box = boxIn(sheet, given.range, `${where}.range`);
  if (Object.keys(given).length < 2) throw wrong(where, 'say what to change besides the range.');
  const font: Settings = {};
  for (const key of ['bold', 'italic', 'underline', 'strikethrough']) {
    if (key in given) font[key] = flag(given[key], `${where}.${key}`);
  }
  if ('fontName' in given) {
    const name = String(given.fontName);
    if (!name || name.length > 31) throw wrong(`${where}.fontName`, 'give a font name.');
    font.fontName = name;
  }
  if ('fontSize' in given) font.fontSize = size(given.fontSize, `${where}.fontSize`, 1, 409);
  if ('fontColor' in given) font.fontColor = colour(given.fontColor, `${where}.fontColor`);
  const alignment: Record<string, string> = {};
  if ('align' in given) {
    alignment.horizontal = choice(given.align, `${where}.align`, ['left', 'center', 'right']);
  }
  if ('verticalAlign' in given) {
    const chosen = choice(given.verticalAlign, `${where}.verticalAlign`, [
      'top',
      'middle',
      'bottom',
    ]);
    alignment.vertical = chosen === 'middle' ? 'center' : chosen;
  }
  if ('wrap' in given) alignment.wrapText = flag(given.wrap, `${where}.wrap`) ? '1' : '0';
  let numberFormat: string | undefined;
  if ('numberFormat' in given) {
    const text = String(given.numberFormat);
    numberFormat = NUMBER_FORMATS[text.toLowerCase()] ?? text;
    if (!numberFormat || numberFormat.length > 255 || (numberFormat.split('"').length - 1) % 2) {
      throw wrong(
        `${where}.numberFormat`,
        `use ${Object.keys(NUMBER_FORMATS).join(', ')} or an Excel format such as "₹#,##0.00".`
      );
    }
  }
  return {
    box,
    numberFormat,
    font,
    fill:
      'fillColor' in given
        ? String(given.fillColor).toLowerCase() === 'none'
          ? 'none'
          : colour(given.fillColor, `${where}.fillColor`)
        : undefined,
    border:
      'border' in given
        ? choice<NonNullable<Style['border']>>(given.border, `${where}.border`, BORDERS)
        : undefined,
    borderColor:
      'borderColor' in given ? colour(given.borderColor, `${where}.borderColor`) : 'FFBFBFBF',
    alignment,
  };
}

class StyleSheet {
  private readonly root: XmlElement;
  private readonly prefix: string;

  constructor(private readonly file: XlsxFile) {
    this.root = file.styles();
    this.prefix = this.root.name.slice(0, this.root.name.indexOf(':') + 1);
  }

  private make(
    local: string,
    attributes: Record<string, string | number> = {},
    children: XmlElement[] = []
  ): XmlElement {
    return element(`${this.prefix}${local}`, attributes, children);
  }

  private holder(local: string, before: string[]): XmlElement {
    let found = childOf(this.root, local);
    if (!found) {
      found = this.make(local);
      const at = this.root.children.findIndex((c) => isElement(c) && before.includes(localName(c)));
      this.root.children.splice(at < 0 ? this.root.children.length : at, 0, found);
    }
    return found;
  }

  /** The position of `item` in a list of the style sheet, adding it when it is new. */
  private index(holder: XmlElement, item: XmlElement): number {
    const items = holder.children.filter(isElement);
    const written = writeXml(item);
    const found = items.findIndex((other) => writeXml(other) === written);
    if (found >= 0) return found;
    holder.children.push(item);
    setAttribute(holder, 'count', items.length + 1);
    return items.length;
  }

  private copy(holder: XmlElement, at: number, local: string): XmlElement {
    const items = holder.children.filter(isElement);
    const source = items[at] ?? items[0] ?? this.make(local);
    return parseXml(writeXml(source)).children[0] as XmlElement;
  }

  private replace(parent: XmlElement, local: string, child: XmlElement | undefined): void {
    parent.children = parent.children.filter((c) => !isElement(c) || localName(c) !== local);
    if (child) parent.children.push(child);
  }

  private font(base: number, wanted: Settings): number {
    const fonts = this.holder('fonts', ['fills', 'borders', 'cellStyleXfs', 'cellXfs']);
    const font = this.copy(fonts, base, 'font');
    const switches = { bold: 'b', italic: 'i', strikethrough: 'strike', underline: 'u' };
    for (const [key, local] of Object.entries(switches)) {
      if (key in wanted) this.replace(font, local, wanted[key] ? this.make(local) : undefined);
    }
    if ('fontSize' in wanted) {
      this.replace(font, 'sz', this.make('sz', { val: wanted.fontSize as number }));
    }
    if ('fontColor' in wanted) {
      this.replace(font, 'color', this.make('color', { rgb: wanted.fontColor as string }));
    }
    if ('fontName' in wanted) {
      this.replace(font, 'name', this.make('name', { val: wanted.fontName as string }));
      // A theme font would override the name.
      this.replace(font, 'scheme', undefined);
    }
    return this.index(fonts, font);
  }

  private fill(rgb: string): number {
    if (rgb === 'none') return 0;
    const fills = this.holder('fills', ['borders', 'cellStyleXfs', 'cellXfs']);
    return this.index(
      fills,
      this.make('fill', {}, [
        this.make('patternFill', { patternType: 'solid' }, [
          this.make('fgColor', { rgb }),
          this.make('bgColor', { indexed: 64 }),
        ]),
      ])
    );
  }

  private border(base: number, sides: Record<string, boolean>, rgb: string): number {
    const borders = this.holder('borders', ['cellStyleXfs', 'cellXfs']);
    const old = this.copy(borders, base, 'border');
    const border = this.make('border');
    border.attributes = old.attributes;
    for (const side of ['left', 'right', 'top', 'bottom', 'diagonal']) {
      const kept = childOf(old, side);
      if (!(side in sides)) {
        border.children.push(kept ?? this.make(side));
      } else if (sides[side]) {
        border.children.push(this.make(side, { style: 'thin' }, [this.make('color', { rgb })]));
      } else {
        border.children.push(this.make(side));
      }
    }
    return this.index(borders, border);
  }

  private numberFormat(code: string): number {
    if (code in BUILT_IN_FORMATS) return BUILT_IN_FORMATS[code];
    const formats = this.holder('numFmts', ['fonts', 'fills', 'borders', 'cellXfs']);
    const known = childrenOf(formats, 'numFmt');
    const found = known.find((f) => attribute(f, 'formatCode') === code);
    if (found) return Number(attribute(found, 'numFmtId'));
    const id = Math.max(163, ...known.map((f) => Number(attribute(f, 'numFmtId')))) + 1;
    formats.children.push(this.make('numFmt', { numFmtId: id, formatCode: code }));
    setAttribute(formats, 'count', known.length + 1);
    return id;
  }

  /** The style that is `base` with the wanted changes. `sides` says which borders to set. */
  derive(base: number, style: Style, sides: Record<string, boolean>): number {
    const holder = this.holder('cellXfs', ['cellStyles', 'dxfs', 'tableStyles']);
    const format = this.copy(holder, base, 'xf');
    const current = (name: string) => Number(attribute(format, name) ?? 0);
    const use = (name: string, id: number, apply: string) => {
      setAttribute(format, name, id);
      setAttribute(format, apply, 1);
    };
    if (style.numberFormat !== undefined) {
      use('numFmtId', this.numberFormat(style.numberFormat), 'applyNumberFormat');
    }
    if (Object.keys(style.font).length) {
      use('fontId', this.font(current('fontId'), style.font), 'applyFont');
    }
    if (style.fill !== undefined) use('fillId', this.fill(style.fill), 'applyFill');
    if (Object.keys(sides).length) {
      use('borderId', this.border(current('borderId'), sides, style.borderColor), 'applyBorder');
    }
    if (Object.keys(style.alignment).length) {
      let alignment = childOf(format, 'alignment');
      if (!alignment) {
        alignment = this.make('alignment');
        format.children.unshift(alignment);
      }
      for (const [key, value] of Object.entries(style.alignment)) {
        setAttribute(alignment, key, value);
      }
      setAttribute(format, 'applyAlignment', 1);
    }
    return this.index(holder, format);
  }

  /** A style used by highlighting rules: only what differs from the cell's own. */
  difference(font: Settings, fill: string | undefined): number {
    const holder = this.holder('dxfs', ['tableStyles', 'colors', 'extLst']);
    const difference = this.make('dxf');
    const parts: XmlElement[] = [];
    if (font.bold) parts.push(this.make('b'));
    if (font.italic) parts.push(this.make('i'));
    if (font.fontColor) parts.push(this.make('color', { rgb: font.fontColor as string }));
    if (parts.length) difference.children.push(this.make('font', {}, parts));
    if (fill) {
      difference.children.push(
        this.make('fill', {}, [this.make('patternFill', {}, [this.make('bgColor', { rgb: fill })])])
      );
    }
    return this.index(holder, difference);
  }
}

function sidesFor(style: Style, row: number, column: number): Record<string, boolean> {
  const { box, border } = style;
  if (border === undefined) return {};
  if (border === 'all') return { left: true, right: true, top: true, bottom: true };
  if (border === 'none') return { left: false, right: false, top: false, bottom: false };
  const sides: Record<string, boolean> = {};
  if (border === 'outline') {
    if (column === box.column1) sides.left = true;
    if (column === box.column2) sides.right = true;
  }
  if ((border === 'outline' || border === 'top') && row === box.row1) sides.top = true;
  if ((border === 'outline' || border === 'bottom') && row === box.row2) sides.bottom = true;
  return sides;
}

function applyStyles(file: XlsxFile, sheet: SheetXml, styles: Style[]): number {
  if (!styles.length) return 0;
  const sheetStyles = new StyleSheet(file);
  let cells = 0;
  for (const style of styles) {
    const made = new Map<string, number>();
    for (let row = style.box.row1; row <= style.box.row2; row++) {
      for (let column = style.box.column1; column <= style.box.column2; column++) {
        const base = sheet.style(row, column);
        const sides = sidesFor(style, row, column);
        const key = `${base}|${Object.entries(sides).join(';')}`;
        let found = made.get(key);
        if (found === undefined) {
          found = sheetStyles.derive(base, style, sides);
          made.set(key, found);
        }
        sheet.setStyle(row, column, found);
        cells++;
      }
    }
  }
  return cells;
}

// ------------------------------------------------------------------ sizes

/** {"A": 20, "C:E": "auto"} as one entry for each column or row. */
function sizes(
  value: unknown,
  where: string,
  read: (name: string) => number | undefined,
  amount: (given: unknown, where: string) => number | 'auto'
): [number, number | 'auto'][] {
  if (value === undefined || value === null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw wrong(where, 'give an object, such as {"A": 24, "B:D": 12}.');
  }
  return Object.entries(value).flatMap(([key, given]) => {
    const [first, last = first] = key.split(':').map((part) => read(part.trim()));
    if (first === undefined || last === undefined || last < first || last - first > 500) {
      throw wrong(where, `"${key}" is not a column or row, or not a short enough span.`);
    }
    const wanted = amount(given, `${where}.${key}`);
    return Array.from(
      { length: last - first + 1 },
      (_, i) => [first + i, wanted] as [number, number | 'auto']
    );
  });
}

const columnOf = (name: string) =>
  /^[A-Za-z]{1,3}$/.test(name) ? parseCell(`${name}1`).column : undefined;
const rowOf = (name: string) =>
  /^[1-9]\d{0,6}$/.test(name) && Number(name) <= MAX_ROW ? Number(name) : undefined;

/** A width that shows the longest value of a column, in characters. */
function fittedWidth(file: XlsxFile, sheet: SheetXml, column: number): number {
  let longest = 0;
  const last = sheet.extent().row;
  // A title merged across columns says nothing about the width of one of them.
  const merged = mergedBoxes(sheet)
    .map((m) => m.box)
    .filter((box) => box.column2 > box.column1);
  // A filter button covers the end of its heading.
  const filtered = childOf(sheet.editRoot(), 'autoFilter');
  const headings = [
    ...(filtered ? [boxOf(attribute(filtered, 'ref') ?? 'A1')] : []),
    ...sheet
      .tables()
      .filter((t) => t.header)
      .map((t) => t.ref),
  ];
  for (let row = 1; row <= last; row++) {
    if (
      merged.some((box) => overlap(box, { row1: row, row2: row, column1: column, column2: column }))
    )
      continue;
    const value = sheet.value(row, column);
    if (value === null) continue;
    let length: number;
    if (typeof value === 'number') {
      const code = file.formatCode(sheet.style(row, column));
      if (file.showsDate(sheet.style(row, column))) {
        length = code && !code.startsWith('[') ? Math.min(code.length, 20) : 11;
      } else {
        // Thousands separators, two decimals and a sign such as a currency one.
        const whole = Math.trunc(Math.abs(value)).toString().length;
        const extra = (Number.isInteger(value) ? 0 : 3) + (value < 0 ? 1 : 0) + (code ? 2 : 0);
        length = Math.min(whole + Math.floor((whole - 1) / 3) + extra, 20);
      }
    } else {
      const text = value instanceof ExcelError ? value.code : String(value);
      length = Math.max(...text.split('\n').map((line) => [...line].length));
    }
    if (headings.some((h) => h.row1 === row && column >= h.column1 && column <= h.column2)) {
      length += 3;
    }
    longest = Math.max(longest, length);
  }
  return Math.min(60, Math.max(8, Math.ceil(longest * 1.1) + 2));
}

// ------------------------------------------------------------------ view, filter, merge

function freeze(sheet: SheetXml, cell: { row: number; column: number }): void {
  const views = sheet.child('sheetViews');
  let view = childOf(views, 'sheetView');
  if (!view) {
    view = sheet.make('sheetView', { workbookViewId: 0 });
    views.children.push(view);
  }
  view.children = view.children.filter(
    (c) => !isElement(c) || !['pane', 'selection'].includes(localName(c))
  );
  const down = cell.row - 1;
  const across = cell.column - 1;
  if (!down && !across) return;
  const corner = address(cell);
  const pane = down && across ? 'bottomRight' : down ? 'bottomLeft' : 'topRight';
  const attributes: Record<string, string | number> = {};
  if (across) attributes.xSplit = across;
  if (down) attributes.ySplit = down;
  view.children.unshift(
    sheet.make('pane', { ...attributes, topLeftCell: corner, activePane: pane, state: 'frozen' }),
    sheet.make('selection', { pane, activeCell: corner, sqref: corner })
  );
}

/** Excel records the filtered range under a hidden name as well. */
function filterName(file: XlsxFile, sheet: SheetXml, box: Box | undefined): void {
  const book = file.workbook();
  const prefix = book.name.slice(0, book.name.indexOf(':') + 1);
  const position = file.sheetPosition(sheet.name);
  let names = childOf(book, 'definedNames');
  if (names) {
    names.children = names.children.filter(
      (c) =>
        !isElement(c) ||
        attribute(c, 'name') !== '_xlnm._FilterDatabase' ||
        attribute(c, 'localSheetId') !== String(position)
    );
  }
  if (box) {
    if (!names) {
      names = element(`${prefix}definedNames`);
      let at = 0;
      book.children.forEach((c, i) => {
        if (
          isElement(c) &&
          ['sheets', 'functionGroups', 'externalReferences'].includes(localName(c))
        )
          at = i + 1;
      });
      book.children.splice(at, 0, names);
    }
    const quoted = `'${sheet.name.replace(/'/g, "''")}'`;
    const ref = `${quoted}!$${columnName(box.column1)}$${box.row1}:$${columnName(box.column2)}$${box.row2}`;
    names.children.push(
      element(
        `${prefix}definedName`,
        { name: '_xlnm._FilterDatabase', localSheetId: position, hidden: 1 },
        [escapeXml(ref)]
      )
    );
  }
  if (names && !names.children.some(isElement)) {
    book.children.splice(book.children.indexOf(names), 1);
  }
}

function setFilter(file: XlsxFile, sheet: SheetXml, box: Box | undefined): void {
  const root = sheet.editRoot();
  root.children = root.children.filter((c) => !isElement(c) || localName(c) !== 'autoFilter');
  if (box) setAttribute(sheet.insert('autoFilter'), 'ref', refOf(box));
  filterName(file, sheet, box);
}

function mergedBoxes(sheet: SheetXml): { node: XmlElement; box: Box }[] {
  const holder = childOf(sheet.editRoot(), 'mergeCells');
  return childrenOf(holder ?? element('x'), 'mergeCell').map((node) => ({
    node,
    box: boxOf(attribute(node, 'ref') ?? 'A1'),
  }));
}

function changeMerges(sheet: SheetXml, merge: Box[], unmerge: Box[]): void {
  if (!merge.length && !unmerge.length) return;
  const holder = sheet.child('mergeCells');
  for (const box of unmerge) {
    const found = mergedBoxes(sheet).filter((m) => overlap(m.box, box));
    if (!found.length) throw wrong('unmerge', `there is no merged range at ${refOf(box)}.`);
    holder.children = holder.children.filter((c) => !found.some((m) => m.node === c));
  }
  for (const box of merge) {
    if (cellsIn(box) < 2) throw wrong('merge', `${refOf(box)} is a single cell.`);
    const other = mergedBoxes(sheet).find((m) => overlap(m.box, box));
    if (other) throw wrong('merge', `${refOf(box)} overlaps the merged range ${refOf(other.box)}.`);
    const table = sheet.tables().find((t) => overlap(t.ref, box));
    if (table) throw wrong('merge', `Excel cannot merge cells inside the table "${table.name}".`);
    for (let row = box.row1; row <= box.row2; row++) {
      for (let column = box.column1; column <= box.column2; column++) {
        if (row === box.row1 && column === box.column1) continue;
        const value = sheet.value(row, column);
        if ((value !== null && value !== '') || sheet.formula(row, column)) {
          throw wrong(
            'merge',
            `merging ${refOf(box)} would throw away the content of ${address({ row, column })}. Move or clear it first.`
          );
        }
      }
    }
    holder.children.push(sheet.make('mergeCell', { ref: refOf(box) }));
  }
  const count = childrenOf(holder, 'mergeCell').length;
  if (count) setAttribute(holder, 'count', count);
  else {
    const root = sheet.editRoot();
    root.children.splice(root.children.indexOf(holder), 1);
  }
}

// ------------------------------------------------------------------ highlighting rules

const COMPARISONS: Record<string, string> = {
  greaterThan: 'greaterThan',
  greaterOrEqual: 'greaterThanOrEqual',
  lessThan: 'lessThan',
  lessOrEqual: 'lessThanOrEqual',
  equal: 'equal',
  notEqual: 'notEqual',
  between: 'between',
};
const CONDITIONS = [
  ...Object.keys(COMPARISONS),
  'contains',
  'duplicate',
  'unique',
  'top',
  'bottom',
  'formula',
  'colorScale',
  'dataBar',
];
const HIGHLIGHT_SETTINGS = [
  'range',
  'when',
  'value',
  'value2',
  'fillColor',
  'fontColor',
  'bold',
  'italic',
];

/** A value to compare with, as it is written inside a rule. */
function operand(value: unknown, where: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value !== 'string') throw wrong(where, 'give a number or text to compare with.');
  if (/^-?\d+(\.\d+)?$/.test(value)) return value;
  const date = dateValue(value);
  if (date) return String(date.date);
  if (value.length > 255) throw wrong(where, '255 characters at most.');
  return `"${value.replace(/"/g, '""')}"`;
}

interface Highlight {
  box: Box;
  when: string;
  values: string[];
  text: string;
  count: number;
  font: Settings;
  fill?: string;
}

function readHighlight(sheet: SheetXml, value: unknown, where: string): Highlight {
  const given = settings(value, where, HIGHLIGHT_SETTINGS);
  const box = boxIn(sheet, given.range, `${where}.range`, true);
  const when = choice(given.when, `${where}.when`, CONDITIONS);
  const highlight: Highlight = { box, when, values: [], text: '', count: 10, font: {} };
  if (when in COMPARISONS) {
    highlight.values.push(operand(given.value, `${where}.value`));
    if (when === 'between') highlight.values.push(operand(given.value2, `${where}.value2`));
  } else if (when === 'contains') {
    highlight.text = String(given.value ?? '');
    if (!highlight.text || highlight.text.length > 255) {
      throw wrong(`${where}.value`, 'give the text to look for.');
    }
  } else if (when === 'top' || when === 'bottom') {
    if ('value' in given) highlight.count = size(given.value, `${where}.value`, 1, 1000);
  } else if (when === 'formula') {
    const formula = String(given.value ?? '');
    const problem = formula.startsWith('=') ? formulaProblem(formula.slice(1)) : 'start it with =';
    if (problem) {
      throw wrong(`${where}.value`, `give a formula such as =$B2>100 (${problem}).`);
    }
    highlight.values.push(toFileFormula(formula.slice(1)));
  }
  if ('bold' in given) highlight.font.bold = flag(given.bold, `${where}.bold`);
  if ('italic' in given) highlight.font.italic = flag(given.italic, `${where}.italic`);
  if ('fontColor' in given) {
    highlight.font.fontColor = colour(given.fontColor, `${where}.fontColor`);
  }
  if ('fillColor' in given) highlight.fill = colour(given.fillColor, `${where}.fillColor`);
  if (when !== 'colorScale' && when !== 'dataBar' && !highlight.fill) {
    if (!Object.keys(highlight.font).length) highlight.fill = 'FFFFC7CE';
  }
  return highlight;
}

function addHighlights(file: XlsxFile, sheet: SheetXml, highlights: Highlight[]): void {
  if (!highlights.length) return;
  const styles = new StyleSheet(file);
  let priority = Math.max(
    0,
    ...childrenOf(sheet.editRoot(), 'conditionalFormatting').flatMap((c) =>
      childrenOf(c, 'cfRule').map((r) => Number(attribute(r, 'priority') ?? 0))
    )
  );
  for (const item of highlights) {
    const first = `${columnName(item.box.column1)}${item.box.row1}`;
    const rule = sheet.make('cfRule');
    const set = (attributes: Record<string, string | number>) => {
      for (const [key, value] of Object.entries(attributes)) setAttribute(rule, key, value);
    };
    const formula = (text: string) => sheet.make('formula', {}, [escapeXml(text)]);
    if (item.when === 'colorScale' || item.when === 'dataBar') {
      set({ type: item.when });
      const points = [sheet.make('cfvo', { type: 'min' }), sheet.make('cfvo', { type: 'max' })];
      const shades =
        item.when === 'dataBar' ? [item.fill ?? 'FF638EC6'] : ['FFF8696B', item.fill ?? 'FF63BE7B'];
      rule.children.push(
        sheet.make(item.when, {}, [...points, ...shades.map((rgb) => sheet.make('color', { rgb }))])
      );
    } else {
      const dxfId = styles.difference(item.font, item.fill);
      if (item.when in COMPARISONS) {
        set({ type: 'cellIs', dxfId, operator: COMPARISONS[item.when] });
        rule.children.push(...item.values.map(formula));
      } else if (item.when === 'contains') {
        set({ type: 'containsText', dxfId, operator: 'containsText', text: item.text });
        const quoted = item.text.replace(/"/g, '""');
        rule.children.push(formula(`NOT(ISERROR(SEARCH("${quoted}",${first})))`));
      } else if (item.when === 'duplicate' || item.when === 'unique') {
        set({ type: `${item.when}Values`, dxfId });
      } else if (item.when === 'formula') {
        set({ type: 'expression', dxfId });
        rule.children.push(formula(item.values[0]));
      } else {
        set({ type: 'top10', dxfId, rank: Math.trunc(item.count) });
        if (item.when === 'bottom') set({ bottom: 1 });
      }
    }
    set({ priority: ++priority });
    const holder = sheet.insert('conditionalFormatting');
    setAttribute(holder, 'sqref', refOf(item.box));
    holder.children.push(rule);
  }
}

/** The ranges of a sqref attribute that do not touch any of `boxes`. */
function remaining(node: XmlElement, boxes: Box[]): string[] {
  return (attribute(node, 'sqref') ?? '')
    .split(' ')
    .filter((ref) => ref && !boxes.some((box) => overlap(boxOf(ref), box)));
}

function clearRanges(parent: XmlElement, local: string, boxes: Box[]): void {
  parent.children = parent.children.filter((child) => {
    if (!isElement(child) || localName(child) !== local) return true;
    const kept = remaining(child, boxes);
    if (kept.length) setAttribute(child, 'sqref', kept.join(' '));
    return kept.length > 0;
  });
}

// ------------------------------------------------------------------ validation

const VALIDATION_TYPES = ['list', 'wholeNumber', 'decimal', 'date', 'textLength', 'none'];
const VALIDATION_SETTINGS = ['range', 'type', 'values', 'source', 'min', 'max', 'message'];

interface Validation {
  box: Box;
  type: string;
  formulas: string[];
  operator?: string;
  message?: string;
}

function readValidation(sheet: SheetXml, value: unknown, where: string): Validation {
  const given = settings(value, where, VALIDATION_SETTINGS);
  const box = boxIn(sheet, given.range, `${where}.range`, true);
  const type = choice(given.type ?? 'list', `${where}.type`, VALIDATION_TYPES);
  const validation: Validation = { box, type, formulas: [] };
  if ('message' in given) validation.message = String(given.message).slice(0, 225);
  if (type === 'list') {
    if ((given.values === undefined) === (given.source === undefined)) {
      throw wrong(where, 'give either values, a list of choices, or source, a range holding them.');
    }
    if (given.source !== undefined) {
      const source = String(given.source).replace(/^=/, '');
      if (!/^(('([^']|'')+'|[\w.]+)!)?\$?[A-Z]{1,3}\$?\d+:\$?[A-Z]{1,3}\$?\d+$/i.test(source)) {
        throw wrong(`${where}.source`, 'give a range such as A2:A9 or Lists!$A$1:$A$5.');
      }
      validation.formulas.push(source);
    } else {
      const choices = list(given.values, `${where}.values`).map(String);
      const joined = choices.join(',');
      if (!choices.length || choices.some((c) => c.includes(',')) || joined.length > 255) {
        throw wrong(
          `${where}.values`,
          'give choices without commas, 255 characters in all. For more, put them in cells and use source.'
        );
      }
      validation.formulas.push(`"${joined.replace(/"/g, '""')}"`);
    }
  } else if (type !== 'none') {
    const limit = (key: 'min' | 'max') => {
      const raw = given[key];
      if (type === 'date') {
        const date = dateValue(String(raw));
        if (!date) throw wrong(`${where}.${key}`, 'give a date such as 2026-01-31.');
        return String(date.date);
      }
      const number = size(raw, `${where}.${key}`, -1e15, 1e15);
      if (type !== 'decimal' && !Number.isInteger(number)) {
        throw wrong(`${where}.${key}`, 'give a whole number.');
      }
      return String(number);
    };
    const hasMin = given.min !== undefined;
    const hasMax = given.max !== undefined;
    if (!hasMin && !hasMax) throw wrong(where, 'give min, max or both.');
    if (hasMin) validation.formulas.push(limit('min'));
    if (hasMax) validation.formulas.push(limit('max'));
    validation.operator =
      hasMin && hasMax ? 'between' : hasMin ? 'greaterThanOrEqual' : 'lessThanOrEqual';
  }
  return validation;
}

const FILE_TYPES: Record<string, string> = { wholeNumber: 'whole' };

function setValidations(sheet: SheetXml, validations: Validation[]): void {
  if (!validations.length) return;
  const holder = sheet.child('dataValidations');
  for (const item of validations) {
    // A cell can have only one rule, so the old ones on these cells go first.
    clearRanges(holder, 'dataValidation', [item.box]);
    if (item.type === 'none') continue;
    const attributes: Record<string, string | number> = {
      type: FILE_TYPES[item.type] ?? item.type,
      allowBlank: 1,
      showInputMessage: 1,
      showErrorMessage: 1,
    };
    if (item.operator) attributes.operator = item.operator;
    if (item.message) attributes.error = item.message;
    const rule = sheet.make('dataValidation', { ...attributes, sqref: refOf(item.box) });
    item.formulas.forEach((text, i) => {
      rule.children.push(sheet.make(`formula${i + 1}`, {}, [escapeXml(text)]));
    });
    holder.children.push(rule);
  }
  const count = childrenOf(holder, 'dataValidation').length;
  if (count) setAttribute(holder, 'count', count);
  else {
    const root = sheet.editRoot();
    root.children.splice(root.children.indexOf(holder), 1);
  }
}

/** Columns that got a rule but have no heading, though the other columns do. */
function unlabelled(sheet: SheetXml, validations: Validation[]): string[] {
  const used = sheet.extent();
  const headed = Array.from({ length: used.column }, (_, i) => sheet.value(1, i + 1)).some(
    (v) => v !== null && v !== ''
  );
  if (!headed) return [];
  const columns = new Set<number>();
  for (const { box, type } of validations) {
    if (type === 'none' || box.column2 - box.column1 > 25) continue;
    for (let column = box.column1; column <= box.column2; column++) {
      const heading = sheet.value(1, column);
      if (box.row1 > 1 && (heading === null || heading === '')) columns.add(column);
    }
  }
  return [...columns].map(
    (column) =>
      `Column ${columnName(column)} has a drop-down or limit but no heading. Write one into ${columnName(column)}1 with spreadsheet_write_range.`
  );
}

// ------------------------------------------------------------------ the whole request

export interface Applied {
  styledCells?: number;
  columnWidths?: Record<string, number>;
  rowHeights?: number;
  frozen?: string;
  filter?: string;
  merged?: number;
  unmerged?: number;
  highlights?: number;
  clearedHighlights?: number;
  validations?: number;
  warnings?: string[];
}

/** Check the whole request, then change the file. */
export function format(file: XlsxFile, sheet: SheetXml, request: FormatRequest): Applied {
  const styles = list(request.styles, 'styles').map((v, i) => readStyle(sheet, v, `styles[${i}]`));
  const total = styles.reduce((sum, s) => sum + cellsIn(s.box), 0);
  if (total > MAX_CELLS) {
    throw wrong('styles', `${total} cells is more than ${MAX_CELLS}. Format smaller ranges.`);
  }
  const widths = sizes(request.columnWidths, 'columnWidths', columnOf, (given, where) =>
    given === 'auto' ? 'auto' : size(given, where, 0, 255)
  );
  const heights = sizes(request.rowHeights, 'rowHeights', rowOf, (given, where) =>
    size(given, where, 0, 409)
  );
  const text = (value: unknown) =>
    value === undefined || value === null ? undefined : String(value);
  const freezeAt = text(request.freeze);
  const frozen =
    freezeAt === undefined
      ? undefined
      : freezeAt.toLowerCase() === 'none'
        ? { row: 1, column: 1 }
        : parseCell(freezeAt);
  if (frozen && frozen.row === 1 && frozen.column === 1 && freezeAt!.toLowerCase() !== 'none') {
    throw wrong(
      'freeze',
      'A1 keeps nothing in view. Use A2 to keep the first row, or none to remove.'
    );
  }
  const filterAt = text(request.filter);
  const filtered =
    filterAt === undefined || filterAt.toLowerCase() === 'none'
      ? undefined
      : boxIn(sheet, filterAt, 'filter');
  if (filtered) {
    const table = sheet.tables().find((t) => overlap(t.ref, filtered));
    if (table) throw wrong('filter', `the table "${table.name}" already has its own filter.`);
  }
  const boxes = (value: unknown, where: string) =>
    list(value, where).map((v, i) => boxIn(sheet, v, `${where}[${i}]`));
  const merge = boxes(request.merge, 'merge');
  const unmerge = boxes(request.unmerge, 'unmerge');
  const highlights = list(request.highlights, 'highlights').map((v, i) =>
    readHighlight(sheet, v, `highlights[${i}]`)
  );
  const cleared = list(request.clearHighlights, 'clearHighlights').map((v, i) =>
    boxIn(sheet, v, `clearHighlights[${i}]`, true)
  );
  const validations = list(request.validations, 'validations').map((v, i) =>
    readValidation(sheet, v, `validations[${i}]`)
  );
  const nothing =
    !styles.length &&
    !widths.length &&
    !heights.length &&
    !frozen &&
    filterAt === undefined &&
    !merge.length &&
    !unmerge.length &&
    !highlights.length &&
    !cleared.length &&
    !validations.length;
  if (nothing) {
    throw wrong(
      'request',
      'nothing to change. Give styles, columnWidths, rowHeights, freeze, filter, merge, unmerge, highlights, clearHighlights or validations.'
    );
  }

  changeMerges(sheet, merge, unmerge);
  const styledCells = applyStyles(file, sheet, styles);
  const applied: Applied = {};
  if (styledCells) applied.styledCells = styledCells;
  if (filterAt !== undefined) {
    setFilter(file, sheet, filtered);
    applied.filter = filtered ? refOf(filtered) : 'none';
  }
  if (widths.length) {
    applied.columnWidths = {};
    for (const [column, wanted] of widths) {
      const width = wanted === 'auto' ? fittedWidth(file, sheet, column) : wanted;
      sheet.setColumnWidth(column, width);
      applied.columnWidths[columnName(column)] = width;
    }
  }
  for (const [row, height] of heights) sheet.setRowHeight(row, height as number);
  if (heights.length) applied.rowHeights = heights.length;
  if (frozen) {
    freeze(sheet, frozen);
    applied.frozen = frozen.row === 1 && frozen.column === 1 ? 'none' : address(frozen);
  }
  if (merge.length) applied.merged = merge.length;
  if (unmerge.length) applied.unmerged = unmerge.length;
  if (cleared.length) {
    clearRanges(sheet.editRoot(), 'conditionalFormatting', cleared);
    applied.clearedHighlights = cleared.length;
  }
  addHighlights(file, sheet, highlights);
  if (highlights.length) applied.highlights = highlights.length;
  setValidations(sheet, validations);
  if (validations.length) applied.validations = validations.length;
  const warnings = unlabelled(sheet, validations);
  if (warnings.length) applied.warnings = warnings;
  sheet.updateDimension();
  return applied;
}
