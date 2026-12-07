/**
 * Shared by the spreadsheet tools.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_workbook.py
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import ExcelJS from 'exceljs';
import { MatimoError, ErrorCode, resolveToolPath } from '@matimo/core/runtime';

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

export async function loadWorkbook(resolved: string): Promise<ExcelJS.Workbook> {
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
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(data as unknown as ArrayBuffer);
  } catch {
    throw notAWorkbook(resolved);
  }
  if (workbook.worksheets.length === 0) throw notAWorkbook(resolved);
  return workbook;
}

/** Write beside the target and rename, so a failed save does not leave a broken file. */
export async function saveWorkbook(workbook: ExcelJS.Workbook, resolved: string): Promise<void> {
  const data = Buffer.from(await workbook.xlsx.writeBuffer());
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
  'Write a range as A1:C20, one cell as B2, whole columns as A:C or whole rows as 2:5.';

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
 * A cell as plain JSON. Formulas come back as text and are never calculated. Text that merely
 * starts with = comes back with a leading ', so that writing it again does not make a formula.
 */
export function cellValue(cell: ExcelJS.Cell): CellValue {
  if (isEmpty(cell)) return null;
  if (cell.formula) return `=${cell.formula}`;
  const value = plainValue(cell);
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

/** The value Excel last stored for a formula cell, if there is one. */
export function storedResult(cell: ExcelJS.Cell): CellValue {
  if (!cell.formula) return null;
  const result = cell.result as unknown;
  if (result === undefined || result === null || result === '') return null;
  if (result instanceof Date) return isoDate(result);
  if (typeof result === 'object') return (result as { error?: string }).error ?? null;
  return result as CellValue;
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

/** Validate a table before anything is changed, and return the value to store in each cell. */
export function prepareRows(
  rows: unknown,
  name: string,
  { allowFormulas, parseValues }: WriteOptions
): ExcelJS.CellValue[][] {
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
    row.map((value, c) => {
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
        return { formula: value.slice(1) } as ExcelJS.CellValue;
      }
      if (parseValues) {
        const lower = value.toLowerCase();
        if (lower === 'true' || lower === 'false') return lower === 'true';
        // Leading zeros and long digit strings are identifiers, so they stay text.
        if (NUMBER.test(value) && value.replace(/\D/g, '').length <= 15) return Number(value);
      }
      return value;
    })
  );
}

/** Put rows on the sheet with their first cell at `start`, and return the range covered. */
export function writeRows(
  sheet: ExcelJS.Worksheet,
  start: Cell,
  rows: ExcelJS.CellValue[][]
): { range: string; cellsWritten: number } {
  const width = Math.max(...rows.map((row) => row.length), 1);
  const end = { row: start.row + rows.length - 1, column: start.column + width - 1 };
  if (end.row > MAX_ROW || end.column > MAX_COLUMN) {
    throw invalid('Range is outside the sheet', {
      start: address(start),
      reason: `Writing from ${address(start)} would pass the last row or column of a sheet.`,
    });
  }
  let cellsWritten = 0;
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      const cell = sheet.getCell(start.row + r, start.column + c);
      // Writing here would silently change the first cell of the merged range.
      if (cell.isMerged && cell.master.address !== cell.address) {
        // Nothing to write over a covered cell is harmless.
        if (value === null) return;
        throw invalid('Cell is part of a merged range', {
          cell: cell.address,
          reason: `${cell.address} is merged into ${cell.master.address}. Write to ${cell.master.address} instead.`,
        });
      }
      cell.value = value;
      cellsWritten++;
    });
  });
  return { range: `${address(start)}:${address(end)}`, cellsWritten };
}
