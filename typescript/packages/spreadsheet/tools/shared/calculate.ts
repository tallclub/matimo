/**
 * Calculates the formulas of an opened .xlsx file.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_calculate.py
 */

import { Calculator, type Book, type Result } from './formula.js';
import { ExcelError, type Scalar } from './formula-values.js';
import { columnName, type XlsxFile } from './xlsx-file.js';

/** A value as the tools return it. */
export type Plain = string | number | boolean | null;

function bookOf(file: XlsxFile): Book {
  return {
    sheets: file.sheets().map((s) => s.name),
    date1904: file.date1904,
    cell(sheet, row, column) {
      const found = file.sheet(sheet);
      const formula = found.formula(row, column);
      if (formula) {
        return {
          formula: formula.text,
          value: null,
          ...(formula.array ? { unsupported: 'array formulas are not calculated' } : {}),
        };
      }
      const value = found.value(row, column);
      return value === null ? undefined : { value };
    },
    extent: (sheet) => file.sheet(sheet).extent(),
    definedName: (name) => file.definedName(name),
    hidden: (sheet, row) => file.sheet(sheet).hidden(row),
  };
}

export function calculatorOf(file: XlsxFile): Calculator {
  return new Calculator(bookOf(file));
}

/** A day number as ISO text, or as a time of day when it has no date. */
function isoDay(serial: number, date1904: boolean): string {
  const days = serial + (date1904 && serial >= 1 ? 1462 : 0);
  const iso = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86_400) * 1000).toISOString();
  return serial >= 0 && serial < 1 ? iso.slice(11, 19) : iso.slice(0, 19);
}

/** A cell's value as JSON: dates as ISO text, errors as their code. */
export function shown(file: XlsxFile, sheet: string, row: number, column: number, value: Scalar) {
  if (value instanceof ExcelError) return value.code;
  if (typeof value !== 'number') return value as Plain;
  const isDate = file.showsDate(file.sheet(sheet).style(row, column));
  return isDate && value >= 0 && value < 2_958_466 ? isoDay(value, file.date1904) : value;
}

export interface Calculated {
  sheet: string;
  row: number;
  column: number;
  result: Result;
  /** What the file held for this cell before. */
  before: Scalar;
}

/**
 * Calculate every formula and store the results in the file, so that anything that reads it sees
 * current values. A formula that cannot be calculated is left without a stored result, because an
 * old one could now be wrong.
 */
export function recalculate(file: XlsxFile): Calculated[] {
  const calculator = calculatorOf(file);
  const found: Calculated[] = [];
  for (const { name } of file.sheets()) {
    const sheet = file.sheet(name);
    for (const { row, column } of sheet.formulaCells()) {
      const result = calculator.evaluate(name, row, column);
      found.push({ sheet: name, row, column, result, before: sheet.value(row, column) });
    }
  }
  for (const { sheet, row, column, result } of found) {
    const target = file.sheet(sheet);
    // The results of an array formula spread over cells this does not rewrite.
    if (target.arrayAt(row, column)) continue;
    target.setResult(row, column, 'value' in result ? result.value : undefined);
  }
  return found;
}

export interface Report {
  computed?: Record<string, Plain>;
  formulaErrors?: Record<string, string>;
  notCalculated?: Record<string, string>;
}

const MAX_COMPUTED = 100;
const MAX_PROBLEMS = 20;

/** What a change means for the formulas: the ones written, and others it broke. */
export function report(
  file: XlsxFile,
  calculated: Calculated[],
  target: string,
  written: Set<string>
): Report {
  const computed: Record<string, Plain> = {};
  const errors: Record<string, string> = {};
  const unknown: Record<string, string> = {};
  const room = (record: object, limit: number) => Object.keys(record).length < limit;
  // The cells just written come first, so the limits never hide them.
  const isNew = (c: Calculated) =>
    c.sheet === target && written.has(`${columnName(c.column)}${c.row}`);
  for (const item of [...calculated.filter(isNew), ...calculated.filter((c) => !isNew(c))]) {
    const { sheet, row, column, result, before } = item;
    const cell = `${columnName(column)}${row}`;
    const where = sheet === target ? cell : `${/^\w+$/.test(sheet) ? sheet : `'${sheet}'`}!${cell}`;
    const fresh = isNew(item);
    if ('unsupported' in result) {
      if ((fresh || before !== null) && room(unknown, MAX_PROBLEMS)) {
        unknown[where] = result.unsupported;
      }
      continue;
    }
    const { value } = result;
    if (fresh && room(computed, MAX_COMPUTED)) {
      computed[where] = shown(file, sheet, row, column, value);
    }
    const already = before instanceof ExcelError && !fresh;
    if (value instanceof ExcelError && !already && room(errors, MAX_PROBLEMS)) {
      errors[where] = value.code;
    }
  }
  return {
    ...(Object.keys(computed).length ? { computed } : {}),
    ...(Object.keys(errors).length ? { formulaErrors: errors } : {}),
    ...(Object.keys(unknown).length ? { notCalculated: unknown } : {}),
  };
}
