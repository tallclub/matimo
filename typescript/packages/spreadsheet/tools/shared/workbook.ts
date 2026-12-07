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

export function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, details);
}

export function resolveWorkbookPath(filePath: unknown): string {
  if (typeof filePath !== 'string' || !filePath) {
    throw invalid('Missing required parameter', { reason: 'filePath is required' });
  }
  if (path.extname(filePath).toLowerCase() !== '.xlsx') {
    throw invalid('Not an .xlsx workbook', { filePath, reason: 'only .xlsx files are supported' });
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

export async function loadWorkbook(resolved: string): Promise<ExcelJS.Workbook> {
  const stats = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    throw new MatimoError('File not found', ErrorCode.FILE_NOT_FOUND, { filePath: resolved });
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw invalid('File too large', { bytes: stats.size, maxBytes: MAX_FILE_BYTES });
  }
  const data = fs.readFileSync(resolved);
  const size = unzippedSize(data);
  if (size === null) {
    throw invalid('Not an .xlsx workbook', { filePath: resolved });
  }
  if (size > MAX_UNZIPPED_BYTES) {
    throw invalid('File too large', { unzippedBytes: size, maxBytes: MAX_UNZIPPED_BYTES });
  }
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(data as unknown as ArrayBuffer);
  } catch {
    throw invalid('Not an .xlsx workbook', { filePath: resolved });
  }
  if (workbook.worksheets.length === 0) {
    throw invalid('Not an .xlsx workbook', { filePath: resolved });
  }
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
    throw new MatimoError('Could not save the workbook', ErrorCode.EXECUTION_FAILED, {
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
    throw invalid('Sheet not found', {
      sheet: name,
      sheets: workbook.worksheets.map((candidate) => candidate.name),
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
    throw invalid('Invalid cell reference', { cell: text, example: 'B2' });
  }
  return { row, column };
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

/** A cell as plain JSON. Formulas come back as text and are never calculated. */
export function cellValue(cell: ExcelJS.Cell): CellValue {
  if (isEmpty(cell)) return null;
  if (cell.formula) return `=${cell.formula}`;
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
  if (!Array.isArray(rows) || rows.length === 0 || !rows.every(Array.isArray)) {
    throw invalid(`Invalid ${name}`, { reason: `${name} must be a list of rows, each a list` });
  }
  const cells = (rows as unknown[][]).reduce((total, row) => total + row.length, 0);
  if (cells === 0 || cells > MAX_CELLS) {
    throw invalid(`Invalid ${name}`, { cells, maxCells: MAX_CELLS });
  }
  return (rows as unknown[][]).map((row) =>
    row.map((value) => {
      if (value === null || value === '') return null;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value !== 'string') {
        throw invalid(`Invalid ${name}`, {
          reason: 'a cell is text, a number, true, false or null',
        });
      }
      if (value.length > MAX_TEXT) {
        throw invalid(`Invalid ${name}`, { reason: `a cell holds ${MAX_TEXT} characters at most` });
      }
      if (value.startsWith('=')) {
        if (!allowFormulas) {
          throw invalid('Formulas are not allowed', {
            value: value.slice(0, 80),
            reason: 'set allowFormulas to write a value that starts with =',
          });
        }
        return { formula: value.slice(1) } as ExcelJS.CellValue;
      }
      if (parseValues) {
        if (value === 'true' || value === 'false') return value === 'true';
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
    throw invalid('Range is outside the sheet', { start: address(start) });
  }
  let cellsWritten = 0;
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      sheet.getCell(start.row + r, start.column + c).value = value;
      cellsWritten++;
    });
  });
  return { range: `${address(start)}:${address(end)}`, cellsWritten };
}
