/**
 * The values formulas work with, and Excel's rules for converting and comparing them.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_formula_values.py
 */

import { Unsupported, type Reference } from './formula-parse.js';

/** An Excel error value such as #DIV/0!. Thrown to propagate, and caught by IFERROR. */
export class ExcelError {
  constructor(readonly code: string) {}
}

export const DIV = new ExcelError('#DIV/0!');
export const NA = new ExcelError('#N/A');
export const NAME = new ExcelError('#NAME?');
export const NUM = new ExcelError('#NUM!');
export const REF = new ExcelError('#REF!');
export const VALUE = new ExcelError('#VALUE!');

/** null is an empty cell. */
export type Scalar = number | string | boolean | null | ExcelError;

/** A block of values: a range of cells or an array. */
export interface Area {
  rows: number;
  columns: number;
  /** Rows and columns that can hold something; the rest of a whole column is empty. */
  usedRows: number;
  usedColumns: number;
  at(row: number, column: number): Scalar;
  ref?: Required<Reference>;
}

export type Value = Scalar | Area;

export function isArea(value: Value): value is Area {
  return typeof value === 'object' && value !== null && !(value instanceof ExcelError);
}

export function arrayArea(data: Scalar[][]): Area {
  return {
    rows: data.length,
    columns: data[0]?.length ?? 0,
    usedRows: data.length,
    usedColumns: data[0]?.length ?? 0,
    at: (row, column) => data[row][column],
  };
}

const NUMERIC = /^[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d*)?([eE][+-]?\d+)?%?$/;

/** The number a piece of text stands for, as when Excel adds "2" to 1. Null when it is not one. */
export function textToNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!/\d/.test(trimmed) || !NUMERIC.test(trimmed)) return null;
  const percent = trimmed.endsWith('%');
  const number = Number(trimmed.replace(/[,%]/g, ''));
  if (!Number.isFinite(number)) return null;
  return percent ? number / 100 : number;
}

export function toNumber(value: Scalar): number {
  if (value instanceof ExcelError) throw value;
  if (value === null) return 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  const number = textToNumber(value);
  if (number !== null) return number;
  // Excel reads dates in text by the machine's locale, so they are not guessed at here.
  if (/^\s*\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}/.test(value) || /^\s*\d{1,2}:\d{2}/.test(value)) {
    throw new Unsupported(`the text "${value}" would be read as a date or time`);
  }
  throw VALUE;
}

/** A number the way Excel shows it when it joins it to text: 15 significant digits. */
export function numberToText(value: number): string {
  if (value === 0) return '0';
  const [mantissa, power] = value.toExponential(14).split('e');
  const sign = value < 0 ? '-' : '';
  const digits = mantissa.replace(/[-.]/g, '').replace(/0+$/, '');
  const exponent = Number(power);
  if (Math.abs(exponent) < 20) {
    const whole = exponent < 0 ? '0' : digits.slice(0, exponent + 1).padEnd(exponent + 1, '0');
    const rest = exponent < 0 ? '0'.repeat(-exponent - 1) + digits : digits.slice(exponent + 1);
    const plain = rest ? `${whole}.${rest}` : whole;
    // The sign does not count towards the length.
    if (plain.length <= 20) return sign + plain;
  }
  const tail = digits.length > 1 ? `.${digits.slice(1)}` : '';
  const size = String(Math.abs(exponent)).padStart(2, '0');
  return `${sign}${digits[0]}${tail}E${exponent < 0 ? '-' : '+'}${size}`;
}

export function toText(value: Scalar): string {
  if (value instanceof ExcelError) throw value;
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return typeof value === 'number' ? numberToText(value) : value;
}

export function toBoolean(value: Scalar): boolean {
  if (value instanceof ExcelError) throw value;
  if (value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const upper = value.toUpperCase();
  if (upper === 'TRUE') return true;
  if (upper === 'FALSE') return false;
  throw VALUE;
}

/** Excel compares numbers to 15 significant digits, so 0.1+0.2 equals 0.3. */
export function round15(value: number): number {
  return Number(value.toPrecision(15));
}

const RANK: Record<string, number> = { number: 0, string: 1, boolean: 2 };

/** Excel puts punctuation and spaces first, then digits, then letters, ignoring case. */
function sortKey(text: string): string {
  return [...text.toUpperCase()]
    .map((ch) => (/\p{L}/u.test(ch) ? '2' : /\p{N}/u.test(ch) ? '1' : '0') + ch)
    .join('');
}

/** Negative, zero or positive. Numbers sort before text and text before booleans. */
export function compare(a: Scalar, b: Scalar): number {
  if (a instanceof ExcelError) throw a;
  if (b instanceof ExcelError) throw b;
  // An empty cell counts as 0, "" or FALSE, whichever the other side is.
  const blank = (other: Scalar) =>
    typeof other === 'string' ? '' : typeof other === 'boolean' ? false : 0;
  const x = a === null ? blank(b) : a;
  const y = b === null ? blank(a) : b;
  const kind = RANK[typeof x] - RANK[typeof y];
  if (kind !== 0) return kind;
  if (typeof x === 'string') {
    const left = sortKey(x);
    const right = sortKey(y as string);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return round15(Number(x)) - round15(Number(y));
}

/** A pattern with * ? and ~ as Excel uses them, matching the whole text unless told otherwise. */
export function wildcard(pattern: string, whole = true): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '~' && '*?~'.includes(pattern[i + 1] ?? '')) {
      source += `\\${pattern[++i]}`;
    } else if (ch === '*') {
      source += '[\\s\\S]*';
    } else if (ch === '?') {
      source += '[\\s\\S]';
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(whole ? `^${source}$` : source, 'i');
}

/** The test COUNTIF and SUMIF apply to each cell, from a criterion such as ">5" or "p*". */
export function criterion(wanted: Scalar): (value: Scalar) => boolean {
  if (wanted instanceof ExcelError) {
    return (value) => value instanceof ExcelError && value.code === wanted.code;
  }
  if (typeof wanted === 'boolean') return (value) => value === wanted;
  if (typeof wanted === 'number') {
    return (value) =>
      !(value instanceof ExcelError) &&
      (typeof value === 'number' || typeof value === 'string') &&
      textOrNumber(value) !== null &&
      round15(textOrNumber(value)!) === round15(wanted);
  }
  const text = wanted ?? '';
  const [, op = '', operand] = /^(<>|<=|>=|=|<|>)?([\s\S]*)$/.exec(text)!;
  const number = textToNumber(operand);
  const boolean = /^(true|false)$/i.test(operand) ? operand.toUpperCase() === 'TRUE' : null;

  const equals = (value: Scalar): boolean => {
    if (value instanceof ExcelError) return value.code === operand.toUpperCase();
    if (operand === '') return value === null || value === '';
    if (number !== null) {
      const found = textOrNumber(value);
      return found !== null && round15(found) === round15(number);
    }
    if (boolean !== null) return value === boolean;
    return typeof value === 'string' && wildcard(operand).test(value);
  };

  if (op === '') return equals;
  // "=" alone means truly empty, and "<>" alone means anything at all.
  if (op === '=') return operand === '' ? (value) => value === null : equals;
  if (op === '<>') return operand === '' ? (value) => value !== null : (value) => !equals(value);
  const passes = (difference: number) =>
    op === '<'
      ? difference < 0
      : op === '>'
        ? difference > 0
        : op === '<='
          ? difference <= 0
          : difference >= 0;
  if (number !== null) {
    return (value) => typeof value === 'number' && passes(round15(value) - round15(number));
  }
  return (value) => typeof value === 'string' && passes(compare(value, operand));
}

function textOrNumber(value: Scalar): number | null {
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? textToNumber(value) : null;
}
