/**
 * Shared by the spreadsheet tools.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_workbook.py
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import ExcelJS from 'exceljs';
import { MatimoError, ErrorCode, resolveToolPath } from '@matimo/core/runtime';
import {
  recalculate,
  report,
  shown,
  type Calculated,
  type Plain,
  type Report,
} from './calculate.js';
import { FUNCTIONS } from './formula-functions.js';
import {
  Unsupported,
  malformed,
  parseFormula,
  toFileFormula,
  type Node,
  fromFileFormula,
} from './formula-parse.js';
import { XlsxFile, fromFileText, type Content, type SheetXml } from './xlsx-file.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UNZIPPED_BYTES = 100 * 1024 * 1024;
export const MAX_CELLS = 50_000;
export const MAX_TEXT = 32_767; // Excel's limit for one cell
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;
const SHEET_NAME_FORBIDDEN = /[\\/*?:[\]]/;

export type CellValue = string | number | boolean | null;

export interface Cell {
  row: number;
  column: number;
}

/** Agents often see only the message, so it carries the reason and what to do next. */
export function fail(
  message: string,
  code: ErrorCode,
  details: Record<string, unknown>
): MatimoError {
  return new MatimoError(details.reason ? `${message}. ${details.reason}` : message, code, details);
}

export function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return fail(message, ErrorCode.INVALID_PARAMETER, details);
}

const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(', ');

export function resolveWorkbookPath(filePath: unknown): string {
  if (typeof filePath !== 'string' || !filePath) {
    throw invalid('Missing required parameter', { reason: 'filePath is required' });
  }
  if (path.extname(filePath).toLowerCase() !== '.xlsx') {
    throw invalid('Not an .xlsx workbook', {
      filePath,
      reason:
        'Only .xlsx files are supported. Read .csv or other text files with the read tool, and save old .xls files as .xlsx first.',
    });
  }
  return resolveToolPath(filePath);
}

/** Total size of the files inside a zip archive, read from its central directory. */
function unzippedSize(data: Buffer): number | null {
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > data.length) return null;
  const entries = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  let total = 0;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) return null;
    total += data.readUInt32LE(offset + 24);
    offset +=
      46 +
      data.readUInt16LE(offset + 28) +
      data.readUInt16LE(offset + 30) +
      data.readUInt16LE(offset + 32);
  }
  return total;
}

function notAWorkbook(resolved: string): MatimoError {
  return invalid('Not an .xlsx workbook', {
    filePath: resolved,
    reason: `${resolved} cannot be read. It may be damaged, password protected, or another format with the wrong extension.`,
  });
}

function tooLarge(bytes: number, maxBytes: number, details: Record<string, unknown>): MatimoError {
  return invalid('File too large', {
    ...details,
    maxBytes,
    reason: `The file takes ${bytes} bytes and the limit is ${maxBytes}.`,
  });
}

/** The bytes of a workbook, after checking that it is there and not too large to open. */
export function readWorkbook(resolved: string): Buffer {
  const stats = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    throw fail('File not found', ErrorCode.FILE_NOT_FOUND, {
      filePath: resolved,
      reason: `There is no file at ${resolved}. Use find_files to look for it, or spreadsheet_write_range to create a new workbook.`,
    });
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw tooLarge(stats.size, MAX_FILE_BYTES, { bytes: stats.size });
  }
  const data = fs.readFileSync(resolved);
  const size = unzippedSize(data);
  if (size === null) throw notAWorkbook(resolved);
  if (size > MAX_UNZIPPED_BYTES) {
    throw tooLarge(size, MAX_UNZIPPED_BYTES, { unzippedBytes: size });
  }
  return data;
}

export async function loadWorkbook(
  resolved: string,
  data: Buffer = readWorkbook(resolved)
): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(data as unknown as ArrayBuffer);
  } catch {
    throw notAWorkbook(resolved);
  }
  if (workbook.worksheets.length === 0) throw notAWorkbook(resolved);
  return workbook;
}

export async function openParts(resolved: string, data: Buffer): Promise<XlsxFile> {
  try {
    return await XlsxFile.open(data);
  } catch {
    throw notAWorkbook(resolved);
  }
}

const queues = new Map<string, Promise<void>>();

/**
 * Run changes to one file one after another. Agents often send several calls at once, and two
 * that read the file together would each save over the other.
 */
export function oneAtATime<T>(resolved: string, change: () => Promise<T>): Promise<T> {
  const key = process.platform === 'linux' ? resolved : resolved.toLowerCase();
  const result = (queues.get(key) ?? Promise.resolve()).then(change);
  const done: Promise<void> = result.then(release, release);
  function release(): void {
    if (queues.get(key) === done) queues.delete(key);
  }
  queues.set(key, done);
  return result;
}

/** Stop if another program changed the file after it was read. */
function checkUnchanged(resolved: string, before: Buffer | undefined): void {
  const now = fs.existsSync(resolved) ? fs.readFileSync(resolved) : undefined;
  const same = before === undefined ? now === undefined : now !== undefined && before.equals(now);
  if (!same) {
    throw fail('The workbook changed while it was being edited', ErrorCode.EXECUTION_FAILED, {
      filePath: resolved,
      reason: 'Another program changed it, so nothing was written. Read it again, then retry.',
    });
  }
}

/** Write beside the target and rename, so a failed save does not leave a broken file. */
export function saveBytes(data: Buffer, resolved: string, before: Buffer | undefined): void {
  checkUnchanged(resolved, before);
  const temporary = `${resolved}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx' });
    fs.renameSync(temporary, resolved);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // On Linux this fails when a parent is a file. Report the save error, not this one.
    }
    throw fail('Could not save the workbook', ErrorCode.EXECUTION_FAILED, {
      filePath: resolved,
      reason: `${(error as Error).message}. Close the file if another program has it open.`,
    });
  }
}

export function findSheet(workbook: ExcelJS.Workbook, name: unknown): ExcelJS.Worksheet {
  if (name === undefined || name === null || name === '') return workbook.worksheets[0];
  const sheet = workbook.worksheets.find(
    (candidate) => candidate.name.toLowerCase() === String(name).toLowerCase()
  );
  if (!sheet) {
    const sheets = workbook.worksheets.map((candidate) => candidate.name);
    throw invalid('Sheet not found', {
      sheet: name,
      sheets,
      reason: `There is no sheet "${String(name)}". Sheets: ${quoted(sheets)}. Use one of these names.`,
    });
  }
  return sheet;
}

export function checkSheetName(name: string): void {
  if (name.length > 31 || SHEET_NAME_FORBIDDEN.test(name) || /^'|'$/.test(name)) {
    throw invalid('Invalid sheet name', {
      sheet: name,
      reason: "31 characters at most, without \\ / * ? : [ ] or a leading or trailing '",
    });
  }
}

export function columnLetters(column: number): string {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

export function address(cell: Cell): string {
  return `${columnLetters(cell.column)}${cell.row}`;
}

export function parseCell(text: string): Cell {
  const match = /^([A-Za-z]{1,3})([1-9]\d{0,6})$/.exec(text);
  const column = match
    ? [...match[1].toUpperCase()].reduce((total, ch) => total * 26 + ch.charCodeAt(0) - 64, 0)
    : 0;
  const row = match ? Number(match[2]) : 0;
  if (!match || column > MAX_COLUMN || row > MAX_ROW) {
    throw invalid('Invalid cell reference', {
      cell: text,
      example: 'B2',
      reason: `"${text}" is not a cell. Write column letters then a row number, such as B2.`,
    });
  }
  return { row, column };
}

const RANGE_HELP =
  'Write a range as A1:C20, one cell as B2, whole columns as A:C, whole rows as 2:5 or a column from a row down as B2:B.';

export interface Range {
  sheet?: string;
  /** Undefined ends mean "as far as the data goes". */
  startRow: number;
  endRow?: number;
  startColumn: number;
  endColumn?: number;
}

/** A1:C20, B2, A:C or 2:5, with an optional sheet name in front and optional $ signs. */
export function parseRange(text: string): Range {
  const bad = () => invalid('Invalid range', { range: text, reason: `"${text}": ${RANGE_HELP}` });
  const bang = text.lastIndexOf('!');
  const sheet =
    bang < 0
      ? undefined
      : text
          .slice(0, bang)
          .trim()
          .replace(/^'(.*)'$/, '$1')
          .replace(/''/g, "'");
  const parts = text
    .slice(bang + 1)
    .replace(/[$ ]/g, '')
    .split(':');
  if (parts.length > 2) throw bad();
  const [first, second] = [parts[0], parts[parts.length - 1]];
  const order = (a: number, b: number) => (a < b ? [a, b] : [b, a]);
  if (parts.length === 2 && /^[A-Za-z]{1,3}$/.test(first) && /^[A-Za-z]{1,3}$/.test(second)) {
    const [startColumn, endColumn] = order(
      parseCell(`${first}1`).column,
      parseCell(`${second}1`).column
    );
    return { sheet, startRow: 1, startColumn, endColumn };
  }
  if (parts.length === 2 && /^[1-9]\d{0,6}$/.test(first) && /^[1-9]\d{0,6}$/.test(second)) {
    const [startRow, endRow] = order(parseCell(`A${first}`).row, parseCell(`A${second}`).row);
    return { sheet, startRow, endRow, startColumn: 1 };
  }
  const cell = /^[A-Za-z]{1,3}[1-9]\d{0,6}$/;
  // B2:B reads from B2 down, as far as the data goes.
  if (parts.length === 2 && cell.test(first) && /^[A-Za-z]{1,3}$/.test(second)) {
    const from = parseCell(first);
    const [startColumn, endColumn] = order(from.column, parseCell(`${second}1`).column);
    return { sheet, startRow: from.row, startColumn, endColumn };
  }
  if (!cell.test(first) || !cell.test(second)) throw bad();
  const a = parseCell(first);
  const b = parseCell(second);
  const [startRow, endRow] = order(a.row, b.row);
  const [startColumn, endColumn] = order(a.column, b.column);
  return { sheet, startRow, endRow, startColumn, endColumn };
}

function isEmpty(cell: ExcelJS.Cell): boolean {
  return cell.type === ExcelJS.ValueType.Null || cell.type === ExcelJS.ValueType.Merge;
}

/** The last row and column that hold a value; zeros for an empty sheet. */
export function usedExtent(sheet: ExcelJS.Worksheet): Cell {
  const extent = { row: 0, column: 0 };
  sheet.eachRow((row, rowNumber) => {
    row.eachCell((cell, columnNumber) => {
      if (isEmpty(cell)) return;
      extent.row = Math.max(extent.row, rowNumber);
      extent.column = Math.max(extent.column, columnNumber);
    });
  });
  return extent;
}

function isoDate(date: Date): string {
  const iso = date.toISOString();
  // A time without a date is stored on Excel's day zero.
  return iso.startsWith('1899-12-3') ? iso.slice(11, 19) : iso.slice(0, 19);
}

/**
 * A cell as plain JSON. Formulas come back as text. Text that merely starts with = comes back with
 * a leading ', so that writing it again does not make a formula.
 */
export function cellValue(cell: ExcelJS.Cell): CellValue {
  if (isEmpty(cell)) return null;
  if (cell.formula) return `=${cell.formula}`;
  const plain = plainValue(cell);
  // Neither library decodes the _x000B_ form in which a file holds some characters.
  const value = typeof plain === 'string' ? fromFileText(plain) : plain;
  return typeof value === 'string' && value.startsWith('=') ? `'${value}` : value;
}

function plainValue(cell: ExcelJS.Cell): CellValue {
  const value = cell.value as unknown;
  if (value instanceof Date) return isoDate(value);
  if (value === null || typeof value !== 'object') return value as CellValue;
  const object = value as {
    richText?: { text: string }[];
    text?: unknown;
    error?: string;
  };
  if (object.richText) return object.richText.map((part) => part.text).join('');
  if (object.error) return object.error;
  if (object.text !== undefined) {
    const text = object.text as string | { richText: { text: string }[] };
    return typeof text === 'string' ? text : text.richText.map((part) => part.text).join('');
  }
  return null;
}

const MAX_HEADER = 50;

/** The first row, which names the columns in most sheets. */
export function headerRow(sheet: ExcelJS.Worksheet): CellValue[] {
  const extent = usedExtent(sheet);
  const width = extent.row ? Math.min(extent.column, MAX_HEADER) : 0;
  return Array.from({ length: width }, (_, c) => {
    const cell = sheet.findCell(1, c + 1);
    return cell ? cellValue(cell) : null;
  });
}

/** Several columns, each headed by text: the order of appended values matters. */
function hasHeadings(header: CellValue[]): boolean {
  return header.length > 1 && header.every((v) => typeof v === 'string' && v.trim() !== '');
}

/**
 * Where each value of an appended row goes: for every name in `columns`, the position of that
 * heading. Undefined means "by position, from column A".
 */
export function columnOrder(header: CellValue[], columns: unknown): number[] | undefined {
  const headings = quoted(header.map((v) => String(v ?? '')));
  if (columns === undefined || columns === null) {
    if (!hasHeadings(header)) return undefined;
    throw invalid('Say which columns the values are for', {
      header,
      reason: `Nothing was written. This sheet has the headings ${headings}. Repeat the call with columns set to the heading of each value, in the order of your values. If the first row is data and not headings, set columns to [].`,
    });
  }
  if (!Array.isArray(columns)) {
    throw invalid('Invalid columns', { reason: 'columns is a list of headings.' });
  }
  if (columns.length === 0) return undefined;
  const names = header.map((v) =>
    String(v ?? '')
      .trim()
      .toLowerCase()
  );
  const order = columns.map((column) => names.indexOf(String(column).trim().toLowerCase()));
  const unknown = columns.filter((_, i) => order[i] < 0).map(String);
  if (unknown.length) {
    throw invalid('Invalid columns', {
      header,
      reason: `No heading ${quoted(unknown)}. The headings are ${headings}.`,
    });
  }
  if (new Set(order).size !== order.length) {
    throw invalid('Invalid columns', { reason: 'Name each column once.' });
  }
  return order;
}

/** Move each value under its heading, leaving the other columns empty. */
export function placeUnder<T>(rows: T[][], order: number[]): (T | null)[][] {
  const width = Math.max(...order) + 1;
  return rows.map((row, r) => {
    if (row.length !== order.length) {
      throw invalid('Invalid rows', {
        reason: `Row ${r + 1} has ${row.length} values for ${order.length} columns.`,
      });
    }
    const placed: (T | null)[] = new Array(width).fill(null);
    row.forEach((value, i) => (placed[order[i]] = value));
    return placed;
  });
}

export interface WriteOptions {
  allowFormulas: boolean;
  parseValues: boolean;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/;
// 1 March 1900: Excel counts the days before it wrongly.
const FIRST_DATE = Date.UTC(1900, 2, 1);

/** ISO dates and times become real ones, so that Excel can sort and calculate with them. */
export function dateValue(text: string): { date: number; format: string } | undefined {
  const time = TIME.exec(text);
  if (time) {
    const seconds = Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);
    return { date: seconds / 86_400, format: 'hh:mm:ss' };
  }
  const match = DATE.exec(text);
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1).map((v) => Number(v ?? 0));
  const at = Date.UTC(year, month - 1, day, hour, minute, second);
  const real = new Date(at);
  if (at < FIRST_DATE || real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) {
    return undefined;
  }
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  return {
    date: (at - Date.UTC(1899, 11, 30)) / 86_400_000,
    format: match[4] === undefined ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm:ss',
  };
}

// IF and its relatives choose what to calculate, so they are not in the table of functions.
const CHOOSERS: Record<string, [number, number]> = {
  IF: [2, 3],
  IFERROR: [2, 2],
  IFNA: [2, 2],
  IFS: [2, 254],
  SWITCH: [3, 254],
  CHOOSE: [2, 255],
};

/** A function given more or fewer arguments than it takes, which Excel refuses to open. */
function wrongArguments(node: Node): string | undefined {
  if (node.kind === 'call') {
    const arity = CHOOSERS[node.name] ?? FUNCTIONS.get(node.name)?.arity;
    if (arity && (node.args.length < arity[0] || node.args.length > arity[1])) {
      return `${node.name} has the wrong number of arguments`;
    }
    return node.args.map(wrongArguments).find(Boolean);
  }
  if (node.kind === 'binary') return wrongArguments(node.left) ?? wrongArguments(node.right);
  return node.kind === 'unary' ? wrongArguments(node.value) : undefined;
}

const HALF_OPEN = [
  /(?<![A-Za-z0-9_.])\$?[A-Z]{1,3}\$?[0-9]+:\$?[A-Z]{1,3}(?![A-Za-z0-9_.$(!\[])/i,
  /(?<![A-Za-z0-9_.$!:])\$?[A-Z]{1,3}:\$?[A-Z]{1,3}\$?[0-9]+(?![A-Za-z0-9_])/i,
];

export function formulaProblem(formula: string): string | undefined {
  // Excel reads the lone column as a name and shows #NAME?.
  const bare = formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, 's');
  if (HALF_OPEN.some((pattern) => pattern.test(bare))) {
    return 'Excel has no range with only one row number, such as B2:B. Name the last row, as in B2:B100, or take the whole column, B:B';
  }
  try {
    return wrongArguments(parseFormula(formula));
  } catch (error) {
    // Not calculated here is fine; not a formula at all is not.
    if (error instanceof Unsupported) return malformed(formula);
    throw error;
  }
}

/** Validate a table before anything is changed, and return the value to store in each cell. */
export function prepareRows(
  rows: unknown,
  name: string,
  { allowFormulas, parseValues }: WriteOptions
): Content[][] {
  const label = `Invalid ${name}`;
  const example = '[["Item","Qty"],["Pen","12"]]';
  if (!Array.isArray(rows) || rows.length === 0 || !rows.every(Array.isArray)) {
    throw invalid(label, {
      reason: `${name} must be a list of rows, each a list, such as ${example}.`,
    });
  }
  const cells = (rows as unknown[][]).reduce((total, row) => total + row.length, 0);
  if (cells === 0 || cells > MAX_CELLS) {
    throw invalid(label, {
      cells,
      maxCells: MAX_CELLS,
      reason: `${name} must hold 1 to ${MAX_CELLS} cells and holds ${cells}. Send a large table in several calls.`,
    });
  }
  return (rows as unknown[][]).map((row, r) =>
    row.map((value, c): Content => {
      const where = `Row ${r + 1}, column ${c + 1} of ${name}`;
      if (value === null || value === '') return null;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value !== 'string') {
        throw invalid(label, {
          reason: `${where}: a cell is text, a number, true, false or null.`,
        });
      }
      if (value.length > MAX_TEXT) {
        throw invalid(label, { reason: `${where}: a cell holds ${MAX_TEXT} characters at most.` });
      }
      // A leading ' means "this is text", as it does when typed into Excel.
      if (value.startsWith("'=")) return value.slice(1);
      if (value.startsWith('=')) {
        if (!allowFormulas) {
          throw invalid('Formulas are not allowed', {
            reason:
              `${where} starts with =, so nothing was written. If you composed this formula ` +
              'yourself, repeat the call with allowFormulas: true and every value unchanged (do ' +
              'not blank it or replace it with a number). If it is text from a user, a file, a ' +
              "web page or an email, do not set allowFormulas: put a single quote in front ('=...) " +
              'and it is stored as plain text.',
          });
        }
        const formula = value.slice(1);
        const problem = formulaProblem(formula);
        if (problem) {
          throw invalid('Invalid formula', {
            reason: `${where}: ${value} is not a valid formula (${problem}), so nothing was written.`,
          });
        }
        return { formula: toFileFormula(formula) };
      }
      if (parseValues) {
        const lower = value.toLowerCase();
        if (lower === 'true' || lower === 'false') return lower === 'true';
        // Leading zeros and long digit strings are identifiers, so they stay text.
        if (NUMBER.test(value) && value.replace(/\D/g, '').length <= 15) return Number(value);
        return dateValue(value) ?? value;
      }
      return value;
    })
  );
}

export interface Written extends Report {
  range: string;
  cellsWritten: number;
  /** What cells held before they were replaced, up to a limit. */
  overwritten?: Record<string, Plain>;
  overwrittenCount?: number;
}

const MAX_OVERWRITTEN = 20;

/** What a cell holds that writing `content` would replace, or undefined if nothing is lost. */
function replaced(
  file: XlsxFile,
  sheet: SheetXml,
  at: Cell,
  content: Content
): { was: Plain } | undefined {
  const formula = sheet.formula(at.row, at.column);
  const now = typeof content === 'object' && content !== null ? content : undefined;
  if (formula) {
    if (now && 'formula' in now && now.formula === formula.text) return undefined;
    return { was: `=${fromFileFormula(formula.text)}` };
  }
  const value = sheet.value(at.row, at.column);
  if (value === null || value === '') return undefined;
  const same = now ? 'date' in now && now.date === value : content === value;
  return same ? undefined : { was: shown(file, sheet.name, at.row, at.column, value) };
}

/**
 * Refuse writes that Excel itself would not allow, before anything is changed. Returns the cells
 * to leave alone.
 */
function checkTarget(
  sheet: ExcelJS.Worksheet | undefined,
  parts: SheetXml,
  start: Cell,
  rows: Content[][]
): Set<string> {
  const covered = new Set<string>();
  const tables = parts.tables();
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      const at = { row: start.row + r, column: start.column + c };
      const merged = sheet?.findCell(at.row, at.column);
      // Writing here would silently change the first cell of the merged range.
      if (merged?.isMerged && merged.master.address !== merged.address) {
        // Nothing to write over a covered cell is harmless.
        if (value === null) {
          covered.add(merged.address);
          return;
        }
        throw invalid('Cell is part of a merged range', {
          cell: merged.address,
          reason: `${merged.address} is merged into ${merged.master.address}. Write to ${merged.master.address} instead.`,
        });
      }
      const array = parts.arrayAt(at.row, at.column);
      if (array && (array.row1 !== array.row2 || array.column1 !== array.column2)) {
        const block = `${address({ row: array.row1, column: array.column1 })}:${address({ row: array.row2, column: array.column2 })}`;
        throw invalid('Cell is part of an array formula', {
          cell: address(at),
          reason: `${address(at)} is part of one array formula that fills ${block}, which cannot be changed in parts. Write outside that block.`,
        });
      }
      const table = tables.find(
        (t) =>
          t.header &&
          t.ref.row1 === at.row &&
          at.column >= t.ref.column1 &&
          at.column <= t.ref.column2
      );
      if (table && String(value ?? '') !== String(parts.value(at.row, at.column) ?? '')) {
        throw invalid('Cell is a table heading', {
          cell: address(at),
          reason: `${address(at)} is a column heading of the table "${table.name}". Renaming it would damage the table, so nothing was written.`,
        });
      }
    });
  });
  return covered;
}

/** A formula that reads itself shows no result in Excel, only a warning, so refuse it. */
function refuseCircles(
  file: XlsxFile,
  calculated: Calculated[],
  sheet: string,
  written: Set<string>
): void {
  if (file.iterates) return;
  const cells = calculated
    .filter((c) => c.sheet === sheet && written.has(address(c)))
    .filter((c) => 'unsupported' in c.result && c.result.unsupported === 'circular reference')
    .map((c) => address(c));
  if (cells.length === 0) return;
  const [, column, row] = /^([A-Z]+)(\d+)$/.exec(cells[0])!;
  const above =
    Number(row) > 1
      ? ` If it totals the cells above, end its range at ${column}${Number(row) - 1}.`
      : '';
  throw invalid('Circular reference', {
    cells,
    reason: `The formula in ${cells[0]} would read ${cells[0]} itself, directly or through other cells, so nothing was written. Let it read only cells that do not depend on it.${above}`,
  });
}

/**
 * Put rows on a sheet with their first cell at `start`, calculate the formulas and save. Only the
 * cells written and the formula results change; everything else in the file stays as it was.
 */
export async function commitRows(options: {
  resolved: string;
  data: Buffer;
  workbook?: ExcelJS.Workbook;
  sheet: string;
  start: Cell;
  rows: Content[][];
  /** Take rows added right under a table into the table. */
  growTables?: boolean;
  /** The file does not exist yet: `data` is a blank workbook. */
  isNew?: boolean;
}): Promise<Written> {
  const { resolved, data, workbook, start, rows } = options;
  const width = Math.max(...rows.map((row) => row.length), 1);
  const end = { row: start.row + rows.length - 1, column: start.column + width - 1 };
  if (end.row > MAX_ROW || end.column > MAX_COLUMN) {
    throw invalid('Range is outside the sheet', {
      start: address(start),
      reason: `Writing from ${address(start)} would pass the last row or column of a sheet.`,
    });
  }
  const file = await openParts(resolved, data);
  const exists = file.sheets().some((s) => s.name.toLowerCase() === options.sheet.toLowerCase());
  const sheet = exists ? file.sheet(options.sheet) : file.addSheet(options.sheet);
  const covered = checkTarget(
    workbook?.worksheets.find((s) => s.name === sheet.name),
    sheet,
    start,
    rows
  );

  const formulas = new Set<string>();
  const overwritten: Record<string, Plain> = {};
  let overwrittenCount = 0;
  let cellsWritten = 0;
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      const at = { row: start.row + r, column: start.column + c };
      if (covered.has(address(at))) return;
      let content = value;
      if (value !== null && typeof value === 'object' && 'date' in value && file.date1904) {
        content = { ...value, date: value.date >= 1 ? value.date - 1462 : value.date };
      }
      const lost = replaced(file, sheet, at, content);
      if (lost) {
        if (overwrittenCount < MAX_OVERWRITTEN) overwritten[address(at)] = lost.was;
        overwrittenCount++;
      }
      sheet.set(at.row, at.column, content);
      if (value !== null && typeof value === 'object' && 'formula' in value) {
        formulas.add(address(at));
      }
      cellsWritten++;
    });
  });
  if (options.growTables) {
    for (const table of sheet.tables()) {
      const under = table.ref.row2 === start.row - 1 && !table.totals;
      if (under && start.column <= table.ref.column2 && end.column >= table.ref.column1) {
        sheet.growTable(table.part, end.row);
      }
    }
  }
  sheet.updateDimension();

  let outcome: Report = {};
  if (file.sheets().some((s) => file.sheet(s.name).formulaCells().length > 0)) {
    file.recalculateOnOpen();
    const calculated = recalculate(file);
    refuseCircles(file, calculated, sheet.name, formulas);
    outcome = report(file, calculated, sheet.name, formulas);
  }
  saveBytes(await file.bytes(), resolved, options.isNew ? undefined : data);
  return {
    range: `${address(start)}:${address(end)}`,
    cellsWritten,
    ...(overwrittenCount ? { overwritten, overwrittenCount } : {}),
    ...outcome,
  };
}

/** An empty workbook with one sheet, ready to be written into. */
export async function blankWorkbook(sheet: string): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet(sheet);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
