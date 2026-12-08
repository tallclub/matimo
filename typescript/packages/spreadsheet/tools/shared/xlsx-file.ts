/**
 * An .xlsx file opened as its parts. Only the cells that are changed are rewritten, so charts,
 * images, macros, pivot tables and anything else in the file stay as they were.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_xlsx_file.py
 */

import JSZip from 'jszip';
import { shiftFormula } from './formula-parse.js';
import { ExcelError, type Scalar } from './formula-values.js';
import {
  attribute,
  childOf,
  childrenOf,
  element,
  escapeXml,
  isElement,
  localName,
  parseXml,
  rootOf,
  setAttribute,
  textOf,
  writeXml,
  type XmlElement,
} from './xml.js';

/** What can be put in a cell. */
export type Content =
  null | number | boolean | string | { formula: string } | { date: number; format: string };

export interface CellFormula {
  /** Without the =. */
  text: string;
  /** Set for a cell that belongs to an array formula or a data table. */
  array?: { ref: Box; first: boolean };
}

export interface Box {
  row1: number;
  column1: number;
  row2: number;
  column2: number;
}

const RELATIONSHIPS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
// The order of the parts of a worksheet, which Excel insists on.
const SHEET_ORDER = [
  'sheetPr',
  'dimension',
  'sheetViews',
  'sheetFormatPr',
  'cols',
  'sheetData',
  'sheetCalcPr',
  'sheetProtection',
  'protectedRanges',
  'scenarios',
  'autoFilter',
  'sortState',
  'dataConsolidate',
  'customSheetViews',
  'mergeCells',
  'phoneticPr',
  'conditionalFormatting',
  'dataValidations',
  'hyperlinks',
  'printOptions',
  'pageMargins',
  'pageSetup',
  'headerFooter',
  'rowBreaks',
  'colBreaks',
  'customProperties',
  'cellWatches',
  'ignoredErrors',
  'smartTags',
  'drawing',
  'legacyDrawing',
  'legacyDrawingHF',
  'picture',
  'oleObjects',
  'controls',
  'webPublishItems',
  'tableParts',
  'extLst',
];
// Date formats that Excel has built in, which a file names only by number.
const BUILT_IN_DATES = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51,
  52, 53, 54, 55, 56, 57, 58,
]);

export function columnName(column: number): string {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

export function cellOfAddress(text: string): { row: number; column: number } {
  const match = /^\$?([A-Z]+)\$?(\d+)$/i.exec(text);
  if (!match) throw new Error(`bad cell address ${text}`);
  let column = 0;
  for (const ch of match[1].toUpperCase()) column = column * 26 + ch.charCodeAt(0) - 64;
  return { row: Number(match[2]), column };
}

export function boxOf(ref: string): Box {
  const [first, second = first] = ref.split(':');
  const a = cellOfAddress(first);
  const b = cellOfAddress(second);
  return { row1: a.row, column1: a.column, row2: b.row, column2: b.column };
}

export function isDateFormat(code: string): boolean {
  const bare = code
    .split(';')[0]
    .replace(/"[^"]*"|\\.|_.|\*./g, '')
    .replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
  return /[dmhysDMHYS]/.test(bare) && !/General/i.test(bare);
}

/** Excel writes characters XML cannot hold as _x000B_, so a literal one must be marked too. */
function toFileText(text: string): string {
  return text
    .replace(/_(x[0-9A-Fa-f]{4}_)/g, '_x005F_$1')
    .replace(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g,
      (ch) => `_x${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`
    );
}

export function fromFileText(text: string): string {
  return text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  );
}

/** The text of a shared or inline string, rich or plain, without phonetic guides. */
function richText(node: XmlElement): string {
  return node.children
    .filter(isElement)
    .map((child) => {
      if (localName(child) === 't') return textOf(child);
      if (localName(child) === 'r') return childrenOf(child, 't').map(textOf).join('');
      return '';
    })
    .join('');
}

export class XlsxFile {
  private readonly trees = new Map<string, XmlElement>();
  private readonly changed = new Set<string>();
  private readonly opened = new Map<string, SheetXml>();
  private readonly dates = new Map<number, boolean>();
  private strings?: string[];
  private readonly book: string;

  private constructor(
    private readonly zip: JSZip,
    private readonly parts: Map<string, string>
  ) {
    const main = this.relationships('').find((r) => r.type.endsWith('/officeDocument'));
    this.book = main?.target ?? 'xl/workbook.xml';
  }

  static async open(data: Buffer): Promise<XlsxFile> {
    const zip = await JSZip.loadAsync(data);
    const parts = new Map<string, string>();
    for (const [name, entry] of Object.entries(zip.files)) {
      if (/\.(xml|rels)$/i.test(name) && !entry.dir) parts.set(name, await entry.async('string'));
    }
    return new XlsxFile(zip, parts);
  }

  has(part: string): boolean {
    return this.parts.has(part);
  }

  read(part: string): XmlElement {
    let tree = this.trees.get(part);
    if (!tree) {
      const source = this.parts.get(part);
      if (source === undefined) throw new Error(`the workbook has no part ${part}`);
      tree = parseXml(source);
      this.trees.set(part, tree);
    }
    return rootOf(tree);
  }

  /** The same, for a part that is about to be changed. */
  edit(part: string): XmlElement {
    const root = this.read(part);
    this.changed.add(part);
    return root;
  }

  add(part: string, source: string): void {
    this.parts.set(part, source);
    this.trees.delete(part);
    this.changed.add(part);
  }

  private remove(part: string): void {
    this.parts.delete(part);
    this.trees.delete(part);
    this.changed.delete(part);
    this.zip.remove(part);
  }

  private static relsPath(part: string): string {
    const slash = part.lastIndexOf('/') + 1;
    return `${part.slice(0, slash)}_rels/${part.slice(slash)}.rels`;
  }

  /** What a part points to, with targets as paths inside the file. */
  relationships(part: string): { id: string; type: string; target: string }[] {
    const rels = XlsxFile.relsPath(part);
    if (!this.has(rels)) return [];
    const base = part.slice(0, part.lastIndexOf('/') + 1);
    return childrenOf(this.read(rels), 'Relationship').map((r) => {
      const target = attribute(r, 'Target') ?? '';
      const path = target.startsWith('/') ? target.slice(1) : base + target;
      const steps: string[] = [];
      for (const step of path.split('/')) {
        if (step === '..') steps.pop();
        else if (step !== '.') steps.push(step);
      }
      return {
        id: attribute(r, 'Id') ?? '',
        type: attribute(r, 'Type') ?? '',
        target: attribute(r, 'TargetMode') === 'External' ? target : steps.join('/'),
      };
    });
  }

  private bookChild(local: string): XmlElement | undefined {
    return childOf(this.read(this.book), local);
  }

  /** The worksheets in order. Chart sheets have no cells and are left out. */
  sheets(): { name: string; part: string }[] {
    const targets = new Map(this.relationships(this.book).map((r) => [r.id, r]));
    return childrenOf(this.bookChild('sheets')!, 'sheet').flatMap((sheet) => {
      const id = sheet.attributes.find(([key]) => /(^|:)id$/.test(key) && key !== 'id')?.[1];
      const found = id ? targets.get(id) : undefined;
      if (!found?.type.endsWith('/worksheet')) return [];
      return [{ name: attribute(sheet, 'name') ?? '', part: found.target }];
    });
  }

  sheet(name: string): SheetXml {
    const wanted = name.toLowerCase();
    let sheet = this.opened.get(wanted);
    if (!sheet) {
      const found = this.sheets().find((s) => s.name.toLowerCase() === wanted);
      if (!found) throw new Error(`no sheet ${name}`);
      sheet = new SheetXml(this, found.part, found.name);
      this.opened.set(wanted, sheet);
    }
    return sheet;
  }

  get date1904(): boolean {
    const properties = this.bookChild('workbookPr');
    return !!properties && /^(1|true)$/.test(attribute(properties, 'date1904') ?? '');
  }

  /** Whether the workbook asks for circular formulas to be worked out in steps. */
  get iterates(): boolean {
    const settings = this.bookChild('calcPr');
    return !!settings && /^(1|true)$/.test(attribute(settings, 'iterate') ?? '');
  }

  /** Names that stand for cells. A name local to one sheet counts only when no other has it. */
  definedName(name: string): string | undefined {
    const wanted = name.toLowerCase();
    const found = childrenOf(this.bookChild('definedNames') ?? element('x'), 'definedName').filter(
      (n) => attribute(n, 'name')?.toLowerCase() === wanted
    );
    const global = found.find((n) => attribute(n, 'localSheetId') === undefined);
    const chosen = global ?? (found.length === 1 ? found[0] : undefined);
    return chosen ? textOf(chosen) : undefined;
  }

  sharedString(index: number): string {
    if (!this.strings) {
      const part = this.relationships(this.book).find((r) => r.type.endsWith('/sharedStrings'));
      this.strings =
        part && this.has(part.target)
          ? childrenOf(this.read(part.target), 'si').map((si) => fromFileText(richText(si)))
          : [];
    }
    return this.strings[index] ?? '';
  }

  private stylesPart(): string {
    const found = this.relationships(this.book).find((r) => r.type.endsWith('/styles'));
    if (!found) throw new Error('the workbook has no styles');
    return found.target;
  }

  private cellFormats(): XmlElement[] {
    const formats = childOf(this.read(this.stylesPart()), 'cellXfs');
    return formats ? childrenOf(formats, 'xf') : [];
  }

  private formatCodes(): Map<number, string> {
    const list = childOf(this.read(this.stylesPart()), 'numFmts');
    return new Map(
      childrenOf(list ?? element('x'), 'numFmt').map((f) => [
        Number(attribute(f, 'numFmtId')),
        attribute(f, 'formatCode') ?? '',
      ])
    );
  }

  /** Whether cells with this style show their number as a date or a time. */
  showsDate(style: number): boolean {
    let known = this.dates.get(style);
    if (known === undefined) {
      const format = this.cellFormats()[style];
      const id = format ? Number(attribute(format, 'numFmtId') ?? 0) : 0;
      const code = this.formatCodes().get(id);
      known = code === undefined ? BUILT_IN_DATES.has(id) : isDateFormat(code);
      this.dates.set(style, known);
    }
    return known;
  }

  /** The style sheet, about to be changed. */
  styles(): XmlElement {
    return this.edit(this.stylesPart());
  }

  /** The workbook part, about to be changed. */
  workbook(): XmlElement {
    return this.edit(this.book);
  }

  /** Where a sheet stands among all sheets, chart sheets included. */
  sheetPosition(name: string): number {
    return childrenOf(this.bookChild('sheets')!, 'sheet').findIndex(
      (s) => attribute(s, 'name')?.toLowerCase() === name.toLowerCase()
    );
  }

  /** The number format of a style when the file spells it out. */
  formatCode(style: number): string | undefined {
    const format = this.cellFormats()[style];
    const id = format ? Number(attribute(format, 'numFmtId') ?? 0) : 0;
    return this.formatCodes().get(id) ?? (id ? '[built-in]' : undefined);
  }

  /** The style that is `base` with another number format, adding it if the file lacks it. */
  numberStyle(base: number, code: string): number {
    const styles = this.edit(this.stylesPart());
    const prefix = styles.name.slice(0, styles.name.indexOf(':') + 1);
    const codes = this.formatCodes();
    let id = [...codes].find(([, c]) => c === code)?.[0];
    if (id === undefined) {
      id = Math.max(163, ...codes.keys()) + 1;
      let list = childOf(styles, 'numFmts');
      if (!list) {
        // numFmts is the first thing a style sheet holds.
        list = element(`${prefix}numFmts`);
        styles.children.unshift(list);
      }
      list.children.push(element(`${prefix}numFmt`, { numFmtId: id, formatCode: code }));
      setAttribute(list, 'count', childrenOf(list, 'numFmt').length);
    }
    const holder = childOf(styles, 'cellXfs')!;
    const formats = childrenOf(holder, 'xf');
    const wanted: XmlElement = parseXml(
      writeXml(formats[base] ?? formats[0] ?? element(`${prefix}xf`))
    ).children[0] as XmlElement;
    setAttribute(wanted, 'numFmtId', id);
    setAttribute(wanted, 'applyNumberFormat', 1);
    const written = writeXml(wanted);
    const existing = formats.findIndex((f) => writeXml(f) === written);
    if (existing >= 0) return existing;
    holder.children.push(wanted);
    setAttribute(holder, 'count', formats.length + 1);
    return formats.length;
  }

  /** Ask Excel to calculate everything again when it opens the file. */
  recalculateOnOpen(): void {
    const root = this.edit(this.book);
    let settings = childOf(root, 'calcPr');
    if (!settings) {
      const prefix = root.name.slice(0, root.name.indexOf(':') + 1);
      settings = element(`${prefix}calcPr`);
      const before = ['sheets', 'functionGroups', 'externalReferences', 'definedNames'];
      let at = 0;
      root.children.forEach((child, i) => {
        if (isElement(child) && before.includes(localName(child))) at = i + 1;
      });
      root.children.splice(at, 0, settings);
    }
    setAttribute(settings, 'fullCalcOnLoad', 1);
    this.dropCalculationChain();
  }

  /** The chain lists formula cells; Excel rebuilds it, and a stale one is reported as damage. */
  private dropCalculationChain(): void {
    const chain = this.relationships(this.book).find((r) => r.type.endsWith('/calcChain'));
    if (!chain) return;
    this.remove(chain.target);
    const rels = this.edit(XlsxFile.relsPath(this.book));
    rels.children = rels.children.filter((c) => !isElement(c) || attribute(c, 'Id') !== chain.id);
    const types = this.edit('[Content_Types].xml');
    types.children = types.children.filter(
      (c) => !isElement(c) || attribute(c, 'PartName') !== `/${chain.target}`
    );
  }

  addSheet(name: string): SheetXml {
    const base = this.book.slice(0, this.book.lastIndexOf('/') + 1);
    let number = 1;
    while (this.has(`${base}worksheets/sheet${number}.xml`)) number++;
    const part = `${base}worksheets/sheet${number}.xml`;
    this.add(
      part,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        `xmlns:r="${RELATIONSHIPS}"><sheetData/></worksheet>`
    );
    const rels = this.edit(XlsxFile.relsPath(this.book));
    const used = new Set(childrenOf(rels, 'Relationship').map((r) => attribute(r, 'Id')));
    let id = 1;
    while (used.has(`rId${id}`)) id++;
    rels.children.push(
      element('Relationship', {
        Id: `rId${id}`,
        Type: `${RELATIONSHIPS}/worksheet`,
        Target: `/${part}`,
      })
    );
    this.edit('[Content_Types].xml').children.push(
      element('Override', {
        PartName: `/${part}`,
        ContentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
      })
    );
    const root = this.edit(this.book);
    const list = childOf(root, 'sheets')!;
    const ids = childrenOf(list, 'sheet').map((s) => Number(attribute(s, 'sheetId')));
    const prefix = list.name.slice(0, list.name.indexOf(':') + 1);
    let namespace = root.attributes.find(([k, v]) => k.startsWith('xmlns:') && v === RELATIONSHIPS);
    if (!namespace) {
      setAttribute(root, 'xmlns:r', RELATIONSHIPS);
      namespace = ['xmlns:r', RELATIONSHIPS];
    }
    list.children.push(
      element(`${prefix}sheet`, {
        name,
        sheetId: Math.max(0, ...ids) + 1,
        [`${namespace[0].slice(6)}:id`]: `rId${id}`,
      })
    );
    return this.sheet(name);
  }

  async bytes(): Promise<Buffer> {
    for (const part of this.changed) {
      const tree = this.trees.get(part);
      if (tree) this.parts.set(part, writeXml(tree));
      this.zip.file(part, this.parts.get(part)!, { createFolders: false });
    }
    return this.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }
}

interface Row {
  element: XmlElement;
  cells: Map<number, XmlElement>;
}

/** One worksheet. Rows and columns count from 1. */
export class SheetXml {
  private readonly root: XmlElement;
  private readonly data: XmlElement;
  private readonly rows = new Map<number, Row>();
  private readonly prefix: string;
  /** Formulas written once and shared by a block of cells: the first cell and its text. */
  private readonly shared = new Map<string, { row: number; column: number; text: string }>();
  private readonly arrays: Box[] = [];
  /** Column widths set here, which may still grow. */
  private readonly widened = new Map<number, XmlElement>();
  private lastRow = 0;
  private lastColumn = 0;

  constructor(
    private readonly file: XlsxFile,
    readonly part: string,
    readonly name: string
  ) {
    this.root = file.read(part);
    this.data = childOf(this.root, 'sheetData')!;
    this.prefix = this.root.name.slice(0, this.root.name.indexOf(':') + 1);
    let rowNumber = 0;
    for (const row of childrenOf(this.data, 'row')) {
      // r may be left out, meaning "the next one".
      rowNumber = Number(attribute(row, 'r') ?? rowNumber + 1);
      const cells = new Map<number, XmlElement>();
      let column = 0;
      for (const cell of childrenOf(row, 'c')) {
        const address = attribute(cell, 'r');
        column = address ? cellOfAddress(address).column : column + 1;
        if (!address) setAttribute(cell, 'r', `${columnName(column)}${rowNumber}`);
        cells.set(column, cell);
        this.note(cell, rowNumber, column);
      }
      if (attribute(row, 'r') === undefined) setAttribute(row, 'r', rowNumber);
      this.rows.set(rowNumber, { element: row, cells });
    }
  }

  private note(cell: XmlElement, row: number, column: number): void {
    const formula = childOf(cell, 'f');
    if (formula) {
      const type = attribute(formula, 't');
      const ref = attribute(formula, 'ref');
      if (type === 'shared' && ref) {
        this.shared.set(attribute(formula, 'si') ?? '', { row, column, text: textOf(formula) });
      }
      if ((type === 'array' || type === 'dataTable') && ref) this.arrays.push(boxOf(ref));
    }
    if (formula || childOf(cell, 'v') || childOf(cell, 'is')) {
      this.lastRow = Math.max(this.lastRow, row);
      this.lastColumn = Math.max(this.lastColumn, column);
    }
  }

  /** The last row and column that hold anything. */
  extent(): { row: number; column: number } {
    return { row: this.lastRow, column: this.lastColumn };
  }

  private find(row: number, column: number): XmlElement | undefined {
    return this.rows.get(row)?.cells.get(column);
  }

  hidden(row: number): boolean {
    const found = this.rows.get(row);
    return !!found && /^(1|true)$/.test(attribute(found.element, 'hidden') ?? '');
  }

  style(row: number, column: number): number {
    const cell = this.find(row, column);
    return Number((cell && attribute(cell, 's')) ?? 0);
  }

  arrayAt(row: number, column: number): Box | undefined {
    return this.arrays.find(
      (a) => row >= a.row1 && row <= a.row2 && column >= a.column1 && column <= a.column2
    );
  }

  formula(row: number, column: number): CellFormula | undefined {
    const array = this.arrayAt(row, column);
    if (array) {
      const master = this.find(array.row1, array.column1);
      const text = master && childOf(master, 'f');
      const first = row === array.row1 && column === array.column1;
      return { text: (text && textOf(text)) || 'TABLE()', array: { ref: array, first } };
    }
    const cell = this.find(row, column);
    const found = cell && childOf(cell, 'f');
    if (!found) return undefined;
    if (attribute(found, 't') !== 'shared') return { text: textOf(found) };
    const master = this.shared.get(attribute(found, 'si') ?? '');
    if (!master) return { text: textOf(found) };
    return { text: shiftFormula(master.text, row - master.row, column - master.column) };
  }

  /** Every cell that has a formula of its own. */
  formulaCells(): { row: number; column: number }[] {
    const found: { row: number; column: number }[] = [];
    for (const [row, { cells }] of this.rows) {
      for (const [column, cell] of cells) {
        if (childOf(cell, 'f')) found.push({ row, column });
      }
    }
    return found.sort((a, b) => a.row - b.row || a.column - b.column);
  }

  /** The value the file holds for a cell: typed in, or the last result of its formula. */
  value(row: number, column: number): Scalar {
    const cell = this.find(row, column);
    if (!cell) return null;
    const type = attribute(cell, 't') ?? 'n';
    if (type === 'inlineStr') {
      const inline = childOf(cell, 'is');
      return inline ? fromFileText(richText(inline)) : null;
    }
    const holder = childOf(cell, 'v');
    if (!holder) return null;
    const text = textOf(holder);
    if (type === 's') return this.file.sharedString(Number(text));
    if (type === 'str') return fromFileText(text);
    if (type === 'b') return text === '1' || text === 'true';
    if (type === 'e') return new ExcelError(text);
    if (type === 'd') return text;
    return text === '' ? null : Number(text);
  }

  private row(row: number): Row {
    let found = this.rows.get(row);
    if (found) return found;
    const created = element(`${this.prefix}row`, { r: row });
    // Rows are kept in order; new ones usually belong at the end.
    let at = this.data.children.length;
    while (at > 0) {
      const before = this.data.children[at - 1];
      if (isElement(before) && Number(attribute(before, 'r')) < row) break;
      at--;
    }
    this.data.children.splice(at, 0, created);
    found = { element: created, cells: new Map() };
    this.rows.set(row, found);
    return found;
  }

  /** The style a new cell takes from its row or column. */
  private inherited(row: number, column: number): number {
    const line = this.rows.get(row)?.element;
    if (line && /^(1|true)$/.test(attribute(line, 'customFormat') ?? '')) {
      return Number(attribute(line, 's') ?? 0);
    }
    const columns = childOf(this.root, 'cols');
    const found = childrenOf(columns ?? element('x'), 'col').find(
      (c) => Number(attribute(c, 'min')) <= column && column <= Number(attribute(c, 'max'))
    );
    return Number((found && attribute(found, 'style')) ?? 0);
  }

  private cell(row: number, column: number): XmlElement {
    const line = this.row(row);
    let found = line.cells.get(column);
    if (found) return found;
    found = element(`${this.prefix}c`, { r: `${columnName(column)}${row}` });
    const style = this.inherited(row, column);
    if (style) setAttribute(found, 's', style);
    const siblings = line.element.children;
    let at = siblings.length;
    while (at > 0) {
      const before = siblings[at - 1];
      if (isElement(before) && cellOfAddress(attribute(before, 'r')!).column < column) break;
      at--;
    }
    siblings.splice(at, 0, found);
    line.cells.set(column, found);
    // spans is a hint that would now be wrong.
    setAttribute(line.element, 'spans', undefined);
    return found;
  }

  private clear(cell: XmlElement): void {
    cell.children = cell.children.filter(
      (c) => !isElement(c) || !['f', 'v', 'is'].includes(localName(c))
    );
    for (const name of ['t', 'cm', 'vm']) setAttribute(cell, name, undefined);
  }

  /** Give every cell that shares a formula with this one its own copy. */
  private unshare(row: number, column: number): void {
    const cell = this.find(row, column);
    const formula = cell && childOf(cell, 'f');
    if (!formula || attribute(formula, 't') !== 'shared' || !attribute(formula, 'ref')) return;
    const group = attribute(formula, 'si') ?? '';
    const master = this.shared.get(group);
    if (!master) return;
    for (const [at, line] of this.rows) {
      for (const [across, other] of line.cells) {
        const found = childOf(other, 'f');
        if (!found || attribute(found, 't') !== 'shared') continue;
        if ((attribute(found, 'si') ?? '') !== group) continue;
        const text = shiftFormula(master.text, at - master.row, across - master.column);
        found.attributes = [];
        found.children = [escapeXml(text)];
      }
    }
    this.shared.delete(group);
  }

  set(row: number, column: number, content: Content): void {
    this.file.edit(this.part);
    this.unshare(row, column);
    const at = this.arrays.findIndex((a) => a.row1 === row && a.column1 === column);
    if (at >= 0) this.arrays.splice(at, 1);
    if (content === null && !this.find(row, column)) return;
    const cell = this.cell(row, column);
    this.clear(cell);
    const add = (name: string, text: string, attributes: Record<string, string> = {}) =>
      element(`${this.prefix}${name}`, attributes, [escapeXml(text)]);
    if (content === null) return;
    if (typeof content === 'number') {
      cell.children.unshift(add('v', String(content)));
    } else if (typeof content === 'boolean') {
      setAttribute(cell, 't', 'b');
      cell.children.unshift(add('v', content ? '1' : '0'));
    } else if (typeof content === 'string') {
      setAttribute(cell, 't', 'inlineStr');
      const text = element(`${this.prefix}t`, { 'xml:space': 'preserve' }, [
        // Newlines stay as they are inside text; only markup characters are escaped.
        toFileText(content).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      ]);
      cell.children.unshift(element(`${this.prefix}is`, {}, [text]));
    } else if ('formula' in content) {
      cell.children.unshift(add('f', content.formula));
    } else {
      const style = this.style(row, column);
      if (!this.file.showsDate(style)) {
        setAttribute(cell, 's', this.file.numberStyle(style, content.format));
      }
      cell.children.unshift(add('v', String(content.date)));
      // A date does not fit the usual width and would show as ########.
      this.widen(column, content.format.length + 2);
    }
    this.lastRow = Math.max(this.lastRow, row);
    this.lastColumn = Math.max(this.lastColumn, column);
  }

  /** The worksheet element, about to be changed. */
  editRoot(): XmlElement {
    this.file.edit(this.part);
    return this.root;
  }

  /** A direct child of the worksheet, created where Excel expects it when missing. */
  child(local: string): XmlElement {
    const root = this.editRoot();
    return childOf(root, local) ?? this.insert(local);
  }

  /** Add a new child of the worksheet in the order the file format requires. */
  insert(local: string): XmlElement {
    const root = this.editRoot();
    const added = element(`${this.prefix}${local}`);
    const rank = SHEET_ORDER.indexOf(local);
    const after = root.children.findIndex(
      (c) => isElement(c) && SHEET_ORDER.indexOf(localName(c)) > rank
    );
    root.children.splice(after < 0 ? root.children.length : after, 0, added);
    return added;
  }

  /** An element with this sheet's namespace prefix. */
  make(
    local: string,
    attributes: Record<string, string | number> = {},
    children: (XmlElement | string)[] = []
  ): XmlElement {
    return element(`${this.prefix}${local}`, attributes, children);
  }

  setStyle(row: number, column: number, style: number): void {
    this.file.edit(this.part);
    setAttribute(this.cell(row, column), 's', style);
  }

  setRowHeight(row: number, height: number): void {
    this.file.edit(this.part);
    const line = this.row(row).element;
    setAttribute(line, 'ht', height);
    setAttribute(line, 'customHeight', 1);
  }

  /** Set the width of one column, splitting a definition that covered several. */
  setColumnWidth(column: number, width: number): void {
    const columns = this.child('cols');
    const defined = childrenOf(columns, 'col');
    const found = defined.find(
      (c) => Number(attribute(c, 'min')) <= column && column <= Number(attribute(c, 'max'))
    );
    const piece = (from: number, to: number) => {
      const copy = this.make('col');
      copy.attributes = found ? found.attributes.map(([k, v]) => [k, v]) : [];
      setAttribute(copy, 'min', from);
      setAttribute(copy, 'max', to);
      return copy;
    };
    const target = piece(column, column);
    setAttribute(target, 'width', width);
    setAttribute(target, 'customWidth', 1);
    setAttribute(target, 'bestFit', undefined);
    if (!found) {
      const next = defined.find((c) => Number(attribute(c, 'min')) > column);
      const at = next ? columns.children.indexOf(next) : columns.children.length;
      columns.children.splice(at, 0, target);
      return;
    }
    const from = Number(attribute(found, 'min'));
    const to = Number(attribute(found, 'max'));
    const pieces = [target];
    if (from < column) pieces.unshift(piece(from, column - 1));
    if (to > column) pieces.push(piece(column + 1, to));
    columns.children.splice(columns.children.indexOf(found), 1, ...pieces);
  }

  /** Give a column a width, unless the sheet already says how wide it is. */
  private widen(column: number, width: number): void {
    const mine = this.widened.get(column);
    if (mine) {
      setAttribute(mine, 'width', Math.max(width, Number(attribute(mine, 'width'))));
      return;
    }
    let columns = childOf(this.root, 'cols');
    if (!columns) {
      columns = element(`${this.prefix}cols`);
      this.root.children.splice(this.root.children.indexOf(this.data), 0, columns);
    }
    const defined = childrenOf(columns, 'col');
    const covered = defined.some(
      (c) => Number(attribute(c, 'min')) <= column && column <= Number(attribute(c, 'max'))
    );
    if (covered) return;
    const added = element(`${this.prefix}col`, {
      min: column,
      max: column,
      width,
      customWidth: 1,
    });
    this.widened.set(column, added);
    // Columns are listed from left to right.
    const next = defined.find((c) => Number(attribute(c, 'min')) > column);
    columns.children.splice(
      next ? columns.children.indexOf(next) : columns.children.length,
      0,
      added
    );
  }

  /** Store the result of a formula beside it; undefined stores none. */
  setResult(row: number, column: number, result: Scalar | undefined): void {
    const cell = this.find(row, column);
    const formula = cell && childOf(cell, 'f');
    if (!cell || !formula) return;
    this.file.edit(this.part);
    cell.children = cell.children.filter(
      (c) => !isElement(c) || !['v', 'is'].includes(localName(c))
    );
    setAttribute(cell, 't', undefined);
    if (result === undefined || result === null) return;
    let text = String(result);
    if (typeof result === 'string') {
      setAttribute(cell, 't', 'str');
      text = toFileText(result);
    } else if (typeof result === 'boolean') {
      setAttribute(cell, 't', 'b');
      text = result ? '1' : '0';
    } else if (result instanceof ExcelError) {
      setAttribute(cell, 't', 'e');
      text = result.code;
    }
    const value = element(`${this.prefix}v`, {}, [
      text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    ]);
    cell.children.splice(cell.children.indexOf(formula) + 1, 0, value);
  }

  /** The recorded size of the sheet, which some readers rely on. */
  updateDimension(): void {
    const found = childOf(this.root, 'dimension');
    if (!found || !this.lastRow) return;
    this.file.edit(this.part);
    const ref = attribute(found, 'ref') ?? 'A1';
    const old = boxOf(ref);
    const first = `${columnName(old.column1)}${old.row1}`;
    const last = `${columnName(Math.max(old.column2, this.lastColumn))}${Math.max(old.row2, this.lastRow)}`;
    setAttribute(found, 'ref', first === last ? first : `${first}:${last}`);
  }

  /** The tables of this sheet: their part, the cells they cover and whether they end in totals. */
  tables(): { part: string; name: string; ref: Box; header: boolean; totals: boolean }[] {
    return this.file
      .relationships(this.part)
      .filter((r) => r.type.endsWith('/table') && this.file.has(r.target))
      .map((r) => {
        const table = this.file.read(r.target);
        return {
          part: r.target,
          name: attribute(table, 'displayName') ?? attribute(table, 'name') ?? '',
          ref: boxOf(attribute(table, 'ref') ?? 'A1'),
          header: attribute(table, 'headerRowCount') !== '0',
          totals: Number(attribute(table, 'totalsRowCount') ?? 0) > 0,
        };
      });
  }

  /** Make a table take in the rows added right under it, as Excel does when you type there. */
  growTable(part: string, lastRow: number): void {
    const table = this.file.edit(part);
    for (const target of [table, childOf(table, 'autoFilter')]) {
      if (!target) continue;
      const box = boxOf(attribute(target, 'ref') ?? 'A1');
      setAttribute(
        target,
        'ref',
        `${columnName(box.column1)}${box.row1}:${columnName(box.column2)}${lastRow}`
      );
    }
  }
}
