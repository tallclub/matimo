/**
 * The Excel functions this engine calculates. A function that is not here is reported by name.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_formula_functions.py
 */

import { Unsupported } from './formula-parse.js';
import { formatValue } from './formula-text.js';
import {
  DIV,
  ExcelError,
  NA,
  NUM,
  REF,
  VALUE,
  arrayArea,
  compare,
  criterion,
  isArea,
  round15,
  textToNumber,
  toBoolean,
  toNumber,
  toText,
  wildcard,
  type Area,
  type Scalar,
  type Value,
} from './formula-values.js';
import { dateFunctions } from './formula-dates.js';

export interface Context {
  /** The cell that holds the formula. */
  row: number;
  column: number;
  date1904: boolean;
  now: Date;
  /** Count work, so a formula cannot run without end. */
  spend(cells: number): void;
  /** Part of a block, as a block. Rows and columns count from 0. */
  slice(area: Area, row: number, column: number, rows: number, columns: number): Area;
  /** True for a cell SUBTOTAL leaves out. */
  skipped(area: Area, row: number, column: number, hidden: boolean): boolean;
}

export interface ExcelFunction {
  /** Fewest and most arguments. */
  arity: [number, number];
  /**
   * One letter per parameter, the last one repeating: "a" takes a block of cells as it is,
   * "v" takes one value.
   */
  takes: string;
  run(args: Value[], context: Context): Value;
}

export const FUNCTIONS = new Map<string, ExcelFunction>();

export function define(
  names: string,
  min: number,
  max: number,
  takes: string,
  run: ExcelFunction['run']
): void {
  for (const name of names.split(' ')) FUNCTIONS.set(name, { arity: [min, max], takes, run });
}

const MANY = 255;

/** Visit the cells of a block that can hold something. */
export function each(
  area: Area,
  context: Context,
  visit: (value: Scalar, row: number, column: number) => void
): void {
  context.spend(area.usedRows * area.usedColumns);
  for (let r = 0; r < area.usedRows; r++) {
    for (let c = 0; c < area.usedColumns; c++) visit(area.at(r, c), r, c);
  }
}

export function scalar(value: Value): Scalar {
  if (!isArea(value)) return value;
  if (value.rows === 1 && value.columns === 1) return value.at(0, 0);
  throw new Unsupported('a block of cells is used where one value is needed');
}

const number = (value: Value) => toNumber(scalar(value));
const text = (value: Value) => toText(scalar(value));
const boolean = (value: Value) => toBoolean(scalar(value));
const given = (args: Value[], index: number) => args.length > index;
const optional = (args: Value[], index: number, fallback: number) =>
  given(args, index) ? number(args[index]) : fallback;

/** For the functions that came from the Analysis ToolPak, which refuse TRUE and FALSE. */
function strict(value: Value): number {
  if (typeof scalar(value) === 'boolean') throw VALUE;
  return number(value);
}

function whole(value: Value): number {
  return Math.trunc(round15(number(value)));
}

export function finite(value: number): number {
  if (!Number.isFinite(value)) throw NUM;
  return value;
}

/**
 * The numbers an aggregate such as SUM works on. Text and booleans inside a block are ignored,
 * while those typed into the formula are converted.
 */
function numbers(args: Value[], context: Context): number[] {
  const found: number[] = [];
  for (const arg of args) {
    if (isArea(arg)) {
      each(arg, context, (value) => {
        if (value instanceof ExcelError) throw value;
        if (typeof value === 'number') found.push(value);
      });
    } else {
      found.push(toNumber(arg));
    }
  }
  return found;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function mean(values: number[]): number {
  if (!values.length) throw DIV;
  return sum(values) / values.length;
}

function variance(values: number[], sample: boolean): number {
  if (values.length < (sample ? 2 : 1)) throw DIV;
  const middle = mean(values);
  return sum(values.map((v) => (v - middle) ** 2)) / (values.length - (sample ? 1 : 0));
}

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);

function percentile(values: number[], fraction: number): number {
  if (!values.length || fraction < 0 || fraction > 1) throw NUM;
  const order = sorted(values);
  const place = fraction * (order.length - 1);
  const low = Math.floor(place);
  const high = Math.ceil(place);
  return order[low] + (order[high] - order[low]) * (place - low);
}

function median(values: number[]): number {
  return percentile(values, 0.5);
}

const AGGREGATES: Record<string, (values: number[]) => number> = {
  SUM: sum,
  AVERAGE: mean,
  MIN: (v) => (v.length ? v.reduce((a, b) => Math.min(a, b)) : 0),
  MAX: (v) => (v.length ? v.reduce((a, b) => Math.max(a, b)) : 0),
  PRODUCT: (v) => (v.length ? v.reduce((a, b) => a * b, 1) : 0),
  MEDIAN: median,
  'STDEV STDEV.S': (v) => Math.sqrt(variance(v, true)),
  'STDEVP STDEV.P': (v) => Math.sqrt(variance(v, false)),
  'VAR VAR.S': (v) => variance(v, true),
  'VARP VAR.P': (v) => variance(v, false),
};
for (const [names, run] of Object.entries(AGGREGATES)) {
  define(names, 1, MANY, 'a', (args, context) => finite(run(numbers(args, context))));
}

define('MODE MODE.SNGL', 1, MANY, 'a', (args, context) => {
  const counts = new Map<number, number>();
  const given = args.map((arg) => (isArea(arg) ? arg : arrayArea([[arg]])));
  for (const value of numbers(given, context)) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: number | undefined;
  let most = 1;
  for (const [value, count] of counts) if (count > most) [best, most] = [value, count];
  if (best === undefined) throw NA;
  return best;
});

define('COUNT', 1, MANY, 'a', (args, context) => {
  let count = 0;
  for (const arg of args) {
    if (isArea(arg)) each(arg, context, (v) => (count += typeof v === 'number' ? 1 : 0));
    else if (arg instanceof ExcelError) continue;
    else if (typeof arg !== 'string' || textToNumber(arg) !== null) count++;
  }
  return count;
});

define('COUNTA', 1, MANY, 'a', (args, context) => {
  let count = 0;
  for (const arg of args) {
    if (isArea(arg)) each(arg, context, (v) => (count += v === null ? 0 : 1));
    else count++;
  }
  return count;
});

define('COUNTBLANK', 1, 1, 'a', ([area], context) => {
  if (!isArea(area)) throw VALUE;
  let filled = 0;
  each(area, context, (v) => (filled += v === null || v === '' ? 0 : 1));
  return area.rows * area.columns - filled;
});

for (const name of ['LARGE', 'SMALL']) {
  define(name, 2, 2, 'av', ([area, k], context) => {
    const order = sorted(numbers([area], context));
    // Excel rounds a fractional place down for SMALL and up for LARGE.
    const wanted = number(k);
    if (wanted < 1 || wanted > order.length) throw NUM;
    const place = name === 'SMALL' ? Math.floor(wanted) : Math.ceil(wanted);
    return name === 'SMALL' ? order[place - 1] : order[order.length - place];
  });
}

define('RANK RANK.EQ', 2, 3, 'vav', (args, context) => {
  const wanted = number(args[0]);
  const all = numbers([args[1]], context);
  const ascending = given(args, 2) && number(args[2]) !== 0;
  if (!all.includes(wanted)) throw NA;
  return 1 + all.filter((v) => (ascending ? v < wanted : v > wanted)).length;
});

define('PERCENTILE PERCENTILE.INC', 2, 2, 'av', ([area, k], context) =>
  percentile(numbers([area], context), number(k))
);
define('QUARTILE QUARTILE.INC', 2, 2, 'av', ([area, q], context) =>
  percentile(numbers([area], context), whole(q) / 4)
);

define('SUMPRODUCT', 1, MANY, 'a', (args, context) => {
  const emptyCell = (a: Value) => isArea(a) && a.rows * a.columns === 1 && a.at(0, 0) === null;
  if (args.some(emptyCell)) throw VALUE;
  const blocks = args.map((arg) => (isArea(arg) ? arg : arrayArea([[arg]])));
  const [{ rows, columns }] = blocks;
  if (blocks.some((b) => b.rows !== rows || b.columns !== columns)) throw VALUE;
  let total = 0;
  const usedRows = Math.max(...blocks.map((b) => b.usedRows));
  const usedColumns = Math.max(...blocks.map((b) => b.usedColumns));
  context.spend(usedRows * usedColumns * blocks.length);
  for (let r = 0; r < usedRows; r++) {
    for (let c = 0; c < usedColumns; c++) {
      let product = 1;
      for (const block of blocks) {
        const value = block.at(r, c);
        if (value instanceof ExcelError) throw value;
        product *= typeof value === 'number' ? value : 0;
      }
      total += product;
    }
  }
  return total;
});

define('SUBTOTAL', 2, MANY, 'va', ([code, ...areas], context) => {
  const asked = whole(code);
  const hidden = asked > 100;
  const kind = hidden ? asked - 100 : asked;
  const found: number[] = [];
  let filled = 0;
  for (const area of areas) {
    if (!isArea(area)) throw VALUE;
    each(area, context, (value, r, c) => {
      if (context.skipped(area, r, c, hidden)) return;
      if (value instanceof ExcelError) throw value;
      if (value !== null) filled++;
      if (typeof value === 'number') found.push(value);
    });
  }
  const names = [
    'AVERAGE',
    '',
    '',
    'MAX',
    'MIN',
    'PRODUCT',
    'STDEV STDEV.S',
    'STDEVP STDEV.P',
    'SUM',
    'VAR VAR.S',
    'VARP VAR.P',
  ];
  if (kind === 2) return found.length;
  if (kind === 3) return filled;
  const name = names[kind - 1];
  if (!name) throw VALUE;
  return finite(AGGREGATES[name](found));
});

/* Conditions */

function area(value: Value): Area {
  if (!isArea(value)) throw VALUE;
  return value;
}

/** Visit the positions that pass every (range, criterion) pair. */
function matching(
  pairs: Value[],
  context: Context,
  visit: (row: number, column: number) => void
): { total: number; blanksPass: boolean; visited: number } {
  const tests: { block: Area; test: (v: Scalar) => boolean }[] = [];
  for (let i = 0; i < pairs.length; i += 2) {
    if (i + 1 >= pairs.length) throw VALUE;
    tests.push({ block: area(pairs[i]), test: criterion(scalar(pairs[i + 1])) });
  }
  const [{ block: first }] = tests;
  if (tests.some((t) => t.block.rows !== first.rows || t.block.columns !== first.columns)) {
    throw VALUE;
  }
  const rows = Math.max(...tests.map((t) => t.block.usedRows));
  const columns = Math.max(...tests.map((t) => t.block.usedColumns));
  context.spend(rows * columns * tests.length);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      if (tests.every((t) => t.test(t.block.at(r, c)))) visit(r, c);
    }
  }
  return {
    total: first.rows * first.columns,
    blanksPass: tests.every((t) => t.test(null)),
    visited: rows * columns,
  };
}

/** The numbers of `values` at the positions that pass. */
function selected(values: Area, pairs: Value[], context: Context): number[] {
  const found: number[] = [];
  const range = area(pairs[0]);
  if (values.rows !== range.rows || values.columns !== range.columns) throw VALUE;
  matching(pairs, context, (r, c) => {
    const value = values.at(r, c);
    if (value instanceof ExcelError) throw value;
    if (typeof value === 'number') found.push(value);
  });
  return found;
}

function countMatching(pairs: Value[], context: Context): number {
  let count = 0;
  const seen = matching(pairs, context, () => count++);
  return seen.blanksPass ? count + seen.total - seen.visited : count;
}

define('COUNTIF', 2, 2, 'av', (args, context) => countMatching(args, context));
define('COUNTIFS', 2, MANY, 'av'.repeat(128), (args, context) => countMatching(args, context));

/** SUMIF takes a third range by its top left corner and gives it the shape of the first. */
function aligned(args: Value[], context: Context): Area {
  const range = area(args[0]);
  if (!given(args, 2)) return range;
  return context.slice(area(args[2]), 0, 0, range.rows, range.columns);
}

define('SUMIF', 2, 3, 'ava', (args, context) =>
  sum(selected(aligned(args, context), args.slice(0, 2), context))
);
define('AVERAGEIF', 2, 3, 'ava', (args, context) =>
  mean(selected(aligned(args, context), args.slice(0, 2), context))
);

const pairsTail = 'a' + 'av'.repeat(127);
define('SUMIFS', 3, MANY, pairsTail, ([values, ...pairs], context) =>
  sum(selected(area(values), pairs, context))
);
define('AVERAGEIFS', 3, MANY, pairsTail, ([values, ...pairs], context) =>
  mean(selected(area(values), pairs, context))
);
define('MINIFS', 3, MANY, pairsTail, ([values, ...pairs], context) =>
  AGGREGATES.MIN(selected(area(values), pairs, context))
);
define('MAXIFS', 3, MANY, pairsTail, ([values, ...pairs], context) =>
  AGGREGATES.MAX(selected(area(values), pairs, context))
);

/* Arithmetic */

const unary: Record<string, (v: number) => number> = {
  ABS: Math.abs,
  SIGN: Math.sign,
  INT: (v) => Math.floor(round15(v)),
  SQRT: (v) => {
    if (v < 0) throw NUM;
    return Math.sqrt(v);
  },
  EXP: Math.exp,
  LN: (v) => {
    if (v <= 0) throw NUM;
    return Math.log(v);
  },
  LOG10: (v) => {
    if (v <= 0) throw NUM;
    return Math.log10(v);
  },
};
for (const [name, run] of Object.entries(unary)) {
  define(name, 1, 1, 'v', ([v]) => finite(run(number(v))));
}
define('PI', 0, 0, 'v', () => Math.PI);
define('LOG', 1, 2, 'v', (args) => {
  const value = number(args[0]);
  const base = optional(args, 1, 10);
  if (value <= 0 || base <= 0) throw NUM;
  if (base === 1) throw DIV;
  return round15(Math.log(value) / Math.log(base));
});
define('POWER', 2, 2, 'v', ([a, b]) => power(number(a), number(b)));

export function power(base: number, exponent: number): number {
  if (base === 0 && exponent === 0) throw NUM;
  if (base === 0 && exponent < 0) throw DIV;
  return finite(base ** exponent);
}

/** Round at a number of decimals the way Excel does: on the 15 digits it shows. */
export function roundTo(value: number, digits: number, how: (v: number) => number): number {
  const places = Math.max(-308, Math.min(308, Math.trunc(digits)));
  const factor = 10 ** Math.abs(places);
  const shifted = round15(places >= 0 ? Math.abs(value) * factor : Math.abs(value) / factor);
  if (!Number.isFinite(shifted)) return value;
  const rounded = how(shifted);
  return Math.sign(value) * (places >= 0 ? rounded / factor : rounded * factor);
}

define('ROUND', 2, 2, 'v', ([v, d]) => roundTo(number(v), number(d), Math.round));
define('ROUNDUP', 2, 2, 'v', ([v, d]) => roundTo(number(v), number(d), Math.ceil));
define('ROUNDDOWN', 2, 2, 'v', ([v, d]) => roundTo(number(v), number(d), Math.floor));
define('TRUNC', 1, 2, 'v', (args) => roundTo(number(args[0]), optional(args, 1, 0), Math.floor));
define('MROUND', 2, 2, 'v', ([v, m]) => {
  const value = strict(v);
  const multiple = strict(m);
  if (multiple === 0) return 0;
  if (value * multiple < 0) throw NUM;
  return round15(Math.round(round15(value / multiple)) * multiple);
});
define('CEILING', 2, 2, 'v', ([v, s]) => toMultiple(number(v), number(s), Math.ceil, 0));
define('FLOOR', 2, 2, 'v', ([v, s]) => toMultiple(number(v), number(s), Math.floor, null));

function toMultiple(
  value: number,
  step: number,
  how: (v: number) => number,
  atZero: number | null
): number {
  if (value === 0) return 0;
  if (step === 0) {
    if (atZero === null) throw DIV;
    return atZero;
  }
  if (value > 0 && step < 0) throw NUM;
  return round15(how(round15(value / step)) * step);
}

define('MOD', 2, 2, 'v', ([a, b]) => {
  const value = number(a);
  const divisor = number(b);
  if (divisor === 0) throw DIV;
  // Excel gives up past this quotient.
  if (Math.abs(value / divisor) >= 1.125e12) throw NUM;
  const rest = value % divisor;
  return rest !== 0 && rest < 0 !== divisor < 0 ? rest + divisor : rest;
});
define('QUOTIENT', 2, 2, 'v', ([a, b]) => {
  const value = strict(a);
  const divisor = strict(b);
  if (divisor === 0) throw DIV;
  return Math.trunc(value / divisor);
});
define('ISEVEN', 1, 1, 'v', ([v]) => Math.trunc(strict(v)) % 2 === 0);
define('ISODD', 1, 1, 'v', ([v]) => Math.abs(Math.trunc(strict(v)) % 2) === 1);

/* Logic and information. IF, IFERROR and others that skip arguments live in the evaluator. */

function logicals(args: Value[], context: Context): boolean[] {
  const found: boolean[] = [];
  for (const arg of args) {
    if (isArea(arg)) {
      each(arg, context, (value) => {
        if (value instanceof ExcelError) throw value;
        if (typeof value === 'number' || typeof value === 'boolean') found.push(toBoolean(value));
      });
    } else if (typeof arg !== 'string' || /^(true|false)$/i.test(arg)) {
      found.push(toBoolean(arg));
    }
  }
  if (!found.length) throw VALUE;
  return found;
}

define('AND', 1, MANY, 'a', (args, context) => logicals(args, context).every(Boolean));
define('OR', 1, MANY, 'a', (args, context) => logicals(args, context).some(Boolean));
define(
  'XOR',
  1,
  MANY,
  'a',
  (args, context) => logicals(args, context).filter(Boolean).length % 2 === 1
);
define('NOT', 1, 1, 'v', ([v]) => !boolean(v));
define('TRUE', 0, 0, 'v', () => true);
define('FALSE', 0, 0, 'v', () => false);
define('NA', 0, 0, 'v', () => NA);

define('ISBLANK', 1, 1, 'v', ([v]) => scalar(v) === null);
define('ISNUMBER', 1, 1, 'v', ([v]) => typeof scalar(v) === 'number');
define('ISTEXT', 1, 1, 'v', ([v]) => typeof scalar(v) === 'string');
define('ISLOGICAL', 1, 1, 'v', ([v]) => typeof scalar(v) === 'boolean');
define('ISERROR', 1, 1, 'v', ([v]) => scalar(v) instanceof ExcelError);
define('ISERR', 1, 1, 'v', ([v]) => {
  const value = scalar(v);
  return value instanceof ExcelError && value.code !== '#N/A';
});
define('ISNA', 1, 1, 'v', ([v]) => {
  const value = scalar(v);
  return value instanceof ExcelError && value.code === '#N/A';
});
define('N', 1, 1, 'v', ([v]) => {
  const value = scalar(v);
  if (value instanceof ExcelError) return value;
  return typeof value === 'number' ? value : value === true ? 1 : 0;
});

/* Lookup */

/** A single value counts as a block of one. */
function block(value: Value): Area {
  if (value instanceof ExcelError) throw value;
  return isArea(value) ? value : arrayArea([[value]]);
}

interface Line {
  size: number;
  /** Positions that can hold something. */
  used: number;
  at(index: number): Scalar;
}

function line(block: Area): Line {
  if (block.columns === 1) {
    return { size: block.rows, used: block.usedRows, at: (i) => block.at(i, 0) };
  }
  if (block.rows === 1) {
    return { size: block.columns, used: block.usedColumns, at: (i) => block.at(0, i) };
  }
  throw NA;
}

const sameKind = (a: Scalar, b: Scalar) => typeof a === typeof b;

function exact(
  wanted: Scalar,
  values: Line,
  context: Context,
  { pattern = false, fromEnd = false } = {}
): number {
  const match = pattern && typeof wanted === 'string' ? wildcard(wanted) : null;
  context.spend(values.used);
  for (let step = 0; step < values.used; step++) {
    const i = fromEnd ? values.used - 1 - step : step;
    const value = values.at(i);
    if (value === null || value instanceof ExcelError || !sameKind(value, wanted)) continue;
    if (match ? match.test(value as string) : compare(value, wanted) === 0) return i;
  }
  return -1;
}

/** Excel's search of sorted values: the last one not past what is wanted. */
function sortedSearch(wanted: Scalar, values: Line, context: Context, descending = false): number {
  let low = 0;
  let high = values.used - 1;
  let found = -1;
  while (low <= high) {
    context.spend(1);
    const middle = (low + high) >> 1;
    let probe = middle;
    // Cells of another type are stepped over.
    while (probe <= high) {
      const value = values.at(probe);
      if (value !== null && !(value instanceof ExcelError) && sameKind(value, wanted)) break;
      probe++;
    }
    if (probe > high) {
      high = middle - 1;
      continue;
    }
    const difference = compare(values.at(probe), wanted);
    if (descending ? difference >= 0 : difference <= 0) {
      found = probe;
      low = probe + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

function lookupValue(value: Value): Scalar {
  const wanted = scalar(value);
  if (wanted instanceof ExcelError) throw wanted;
  return wanted === null ? 0 : wanted;
}

function tableLookup(args: Value[], context: Context, vertical: boolean): Value {
  const wanted = lookupValue(args[0]);
  if (!isArea(args[1]) && !(args[1] instanceof ExcelError)) {
    throw typeof args[1] === 'string' ? VALUE : NA;
  }
  const table = block(args[1]);
  const index = whole(args[2]);
  const approximate = given(args, 3) ? boolean(args[3]) : true;
  if (index < 1) throw VALUE;
  if (index > (vertical ? table.columns : table.rows)) throw REF;
  const keys: Line = vertical
    ? { size: table.rows, used: table.usedRows, at: (i) => table.at(i, 0) }
    : { size: table.columns, used: table.usedColumns, at: (i) => table.at(0, i) };
  const found = approximate
    ? sortedSearch(wanted, keys, context)
    : exact(wanted, keys, context, { pattern: true });
  if (found < 0) throw NA;
  return vertical ? table.at(found, index - 1) : table.at(index - 1, found);
}

define('VLOOKUP', 3, 4, 'vavv', (args, context) => tableLookup(args, context, true));
define('HLOOKUP', 3, 4, 'vavv', (args, context) => tableLookup(args, context, false));

define('MATCH', 2, 3, 'vav', (args, context) => {
  const wanted = lookupValue(args[0]);
  // Excel finds nothing in a single value that is not a range or an array.
  if (!isArea(args[1])) throw NA;
  const values = line(args[1]);
  const kind = optional(args, 2, 1);
  const found =
    kind === 0
      ? exact(wanted, values, context, { pattern: true })
      : sortedSearch(wanted, values, context, kind < 0);
  if (found < 0) throw NA;
  return found + 1;
});

/** The position XLOOKUP and XMATCH choose, or -1. */
function xFind(
  wanted: Scalar,
  values: Line,
  matchMode: number,
  searchMode: number,
  context: Context
): number {
  if (![0, -1, 1, 2].includes(matchMode) || ![1, -1, 2, -2].includes(searchMode)) throw VALUE;
  const fromEnd = searchMode === -1;
  const found = exact(wanted, values, context, { pattern: matchMode === 2, fromEnd });
  if (found >= 0 || matchMode === 0 || matchMode === 2) return found;
  // The nearest value below or above.
  let best = -1;
  context.spend(values.used);
  for (let i = 0; i < values.used; i++) {
    const value = values.at(i);
    if (value === null || value instanceof ExcelError || !sameKind(value, wanted)) continue;
    const difference = compare(value, wanted);
    if (matchMode === -1 ? difference > 0 : difference < 0) continue;
    if (
      best < 0 ||
      (matchMode === -1 ? compare(value, values.at(best)) > 0 : compare(value, values.at(best)) < 0)
    ) {
      best = i;
    }
  }
  return best;
}

define('XMATCH', 2, 4, 'vavv', (args, context) => {
  const found = xFind(
    lookupValue(args[0]),
    line(area(args[1])),
    optional(args, 2, 0),
    optional(args, 3, 1),
    context
  );
  if (found < 0) throw NA;
  return found + 1;
});

define('XLOOKUP', 3, 6, 'vaavvv', (args, context) => {
  const keys = area(args[1]);
  const results = area(args[2]);
  const values = line(keys);
  const vertical = keys.columns === 1;
  if (values.size !== (vertical ? results.rows : results.columns)) throw VALUE;
  const found = xFind(
    lookupValue(args[0]),
    values,
    optional(args, 4, 0),
    optional(args, 5, 1),
    context
  );
  if (found < 0) {
    // An argument left out between commas arrives as null.
    if (given(args, 3) && args[3] !== null) return args[3];
    throw NA;
  }
  const result = vertical
    ? context.slice(results, found, 0, 1, results.columns)
    : context.slice(results, 0, found, results.rows, 1);
  return result.rows === 1 && result.columns === 1 ? result.at(0, 0) : result;
});

define('INDEX', 2, 3, 'avv', (args, context) => {
  const table = block(args[0]);
  let row = whole(args[1]);
  let column = given(args, 2) ? whole(args[2]) : 0;
  // INDEX(A1:G1, 3) counts along the single row.
  if (!given(args, 2) && table.rows === 1) [row, column] = [1, row];
  else if (!given(args, 2) && table.columns === 1) column = 1;
  if (row < 0 || column < 0) throw VALUE;
  if (row > table.rows || column > table.columns) throw REF;
  return context.slice(
    table,
    row ? row - 1 : 0,
    column ? column - 1 : 0,
    row ? 1 : table.rows,
    column ? 1 : table.columns
  );
});

define('ROW', 0, 1, 'a', (args, context) => {
  if (!args.length) return context.row;
  const block = area(args[0]);
  if (!block.ref || block.rows > 1) throw new Unsupported('ROW takes one cell here');
  return block.ref.row1;
});
define('COLUMN', 0, 1, 'a', (args, context) => {
  if (!args.length) return context.column;
  const block = area(args[0]);
  if (!block.ref || block.columns > 1) throw new Unsupported('COLUMN takes one cell here');
  return block.ref.column1;
});
define('ROWS', 1, 1, 'a', ([v]) => (isArea(v) ? v.rows : 1));
define('COLUMNS', 1, 1, 'a', ([v]) => (isArea(v) ? v.columns : 1));

/* Text */

const MAX_TEXT = 32_767;

function limited(value: string): string {
  if (value.length > MAX_TEXT) throw VALUE;
  return value;
}

function count(value: Value): number {
  const found = whole(value);
  if (found < 0) throw VALUE;
  return found;
}

function joined(args: Value[], context: Context, skipEmpty: boolean, separator: string): string {
  const parts: string[] = [];
  let length = 0;
  const add = (value: Scalar) => {
    const part = toText(value);
    if (skipEmpty && part === '') return;
    length += part.length + separator.length;
    if (length > MAX_TEXT + separator.length) throw VALUE;
    parts.push(part);
  };
  for (const arg of args) {
    if (isArea(arg)) each(arg, context, add);
    else add(arg);
  }
  return parts.join(separator);
}

define('CONCAT', 1, MANY, 'a', (args, context) => joined(args, context, false, ''));
define('CONCATENATE', 1, MANY, 'v', (args) => limited(args.map(text).join('')));
define('TEXTJOIN', 3, MANY, 'vva', ([separator, skip, ...rest], context) =>
  joined(rest, context, boolean(skip), text(separator))
);

define('LEFT', 1, 2, 'v', (args) => text(args[0]).slice(0, given(args, 1) ? count(args[1]) : 1));
define('RIGHT', 1, 2, 'v', (args) => {
  const value = text(args[0]);
  const length = given(args, 1) ? count(args[1]) : 1;
  return value.slice(Math.max(value.length - length, 0));
});
define('MID', 3, 3, 'v', ([v, start, length]) => {
  const from = whole(start);
  if (from < 1) throw VALUE;
  return text(v).slice(from - 1, from - 1 + count(length));
});
define('LEN', 1, 1, 'v', ([v]) => text(v).length);
define('LOWER', 1, 1, 'v', ([v]) => text(v).toLowerCase());
define('UPPER', 1, 1, 'v', ([v]) => text(v).toUpperCase());
define('PROPER', 1, 1, 'v', ([v]) =>
  text(v)
    .toLowerCase()
    .replace(
      /(^|[^\p{L}])(\p{L})/gu,
      (_, before: string, letter: string) => before + letter.toUpperCase()
    )
);
define('TRIM', 1, 1, 'v', ([v]) => text(v).replace(/ +/g, ' ').replace(/^ | $/g, ''));
define('SUBSTITUTE', 3, 4, 'v', (args) => {
  const value = text(args[0]);
  const old = text(args[1]);
  const replacement = text(args[2]);
  const which = given(args, 3) ? whole(args[3]) : null;
  if (which !== null && which < 1) throw VALUE;
  if (!old) return value;
  const parts = value.split(old);
  if (which === null) return limited(parts.join(replacement));
  if (which >= parts.length) return value;
  return limited(parts.slice(0, which).join(old) + replacement + parts.slice(which).join(old));
});
define('REPLACE', 4, 4, 'v', ([v, start, length, replacement]) => {
  const value = text(v);
  const from = whole(start);
  if (from < 1 || count(length) > MAX_TEXT) throw VALUE;
  return limited(
    value.slice(0, from - 1) + text(replacement) + value.slice(from - 1 + count(length))
  );
});

function position(args: Value[], pattern: boolean): number {
  const wanted = text(args[0]);
  const within = text(args[1]);
  const from = given(args, 2) ? whole(args[2]) : 1;
  if (from < 1 || from > within.length + 1) throw VALUE;
  const rest = within.slice(from - 1);
  const found = pattern ? (wildcard(wanted, false).exec(rest)?.index ?? -1) : rest.indexOf(wanted);
  if (found < 0) throw VALUE;
  return found + from;
}
define('FIND', 2, 3, 'v', (args) => position(args, false));
define('SEARCH', 2, 3, 'v', (args) => position(args, true));

define('REPT', 2, 2, 'v', ([v, times]) => {
  const value = text(v);
  const copies = count(times);
  if (value.length * copies > MAX_TEXT) throw VALUE;
  return value.repeat(copies);
});
define('EXACT', 2, 2, 'v', ([a, b]) => text(a) === text(b));
define('VALUE', 1, 1, 'v', ([v]) => {
  const value = scalar(v);
  if (typeof value === 'boolean') throw VALUE;
  return toNumber(value);
});
define('CHAR', 1, 1, 'v', ([v]) => {
  const code = whole(v);
  if (code < 1 || code > 255) throw VALUE;
  if (code > 127)
    throw new Unsupported('CHAR above 127 depends on the machine that opens the file');
  return String.fromCharCode(code);
});
define('CODE', 1, 1, 'v', ([v]) => {
  const value = text(v);
  if (!value) throw VALUE;
  const code = value.charCodeAt(0);
  if (code > 127)
    throw new Unsupported('CODE above 127 depends on the machine that opens the file');
  return code;
});
define('TEXT', 2, 2, 'v', ([v, format], context) => {
  const value = scalar(v);
  if (value instanceof ExcelError) throw value;
  if (typeof scalar(format) === 'boolean') throw VALUE;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string' && textToNumber(value) === null) return value;
  return formatValue(toNumber(value), text(format), context.date1904);
});

/* Money */

function growth(rate: number, periods: number): number {
  return finite((1 + rate) ** periods);
}

define('PMT', 3, 5, 'v', (args) => {
  const [rate, periods, present] = args.map(number);
  const future = optional(args, 3, 0);
  const type = optional(args, 4, 0) ? 1 : 0;
  if (periods === 0) throw NUM;
  if (rate === 0) return -(present + future) / periods;
  const q = growth(rate, periods);
  const divisor = (1 + rate * type) * (q - 1);
  if (divisor === 0) throw DIV;
  return finite(-(rate * (present * q + future)) / divisor);
});
define('FV', 3, 5, 'v', (args) => {
  const [rate, periods, payment] = args.map(number);
  const present = optional(args, 3, 0);
  const type = optional(args, 4, 0) ? 1 : 0;
  if (rate === 0) return -(present + payment * periods);
  const q = growth(rate, periods);
  return finite(-(present * q + (payment * (1 + rate * type) * (q - 1)) / rate));
});
define('PV', 3, 5, 'v', (args) => {
  const [rate, periods, payment] = args.map(number);
  const future = optional(args, 3, 0);
  const type = optional(args, 4, 0) ? 1 : 0;
  if (rate === 0) return -(future + payment * periods);
  const q = growth(rate, periods);
  if (q === 0) throw DIV;
  return finite(-(future + (payment * (1 + rate * type) * (q - 1)) / rate) / q);
});
define('NPER', 3, 5, 'v', (args) => {
  const [rate, payment, present] = args.map(number);
  const future = optional(args, 3, 0);
  const type = optional(args, 4, 0) ? 1 : 0;
  if (rate === 0) {
    if (payment === 0) throw DIV;
    return -(present + future) / payment;
  }
  const level = payment * (1 + rate * type);
  if (level + present * rate === 0) throw DIV;
  const ratio = (level - future * rate) / (level + present * rate);
  if (ratio <= 0 || rate <= -1) throw NUM;
  return finite(Math.log(ratio) / Math.log(1 + rate));
});

/** The rate at which a function reaches zero, by Newton's method. */
function solve(f: (rate: number) => number, guess: number): number {
  let rate = guess;
  for (let i = 0; i < 100; i++) {
    const value = f(rate);
    const step = 1e-6;
    const slope = (f(rate + step) - f(rate - step)) / (2 * step);
    if (!Number.isFinite(value) || !Number.isFinite(slope) || slope === 0) break;
    const next = rate - value / slope;
    if (Math.abs(next - rate) < 1e-12) return next;
    rate = next;
  }
  throw new Unsupported('RATE or IRR found no answer from that guess; try another guess');
}

define('RATE', 3, 6, 'v', (args) => {
  const [periods, payment, present] = args.map(number);
  const future = optional(args, 3, 0);
  const type = optional(args, 4, 0) ? 1 : 0;
  return solve(
    (rate) => {
      if (Math.abs(rate) < 1e-12) return present + payment * periods + future;
      const q = (1 + rate) ** periods;
      return present * q + (payment * (1 + rate * type) * (q - 1)) / rate + future;
    },
    optional(args, 5, 0.1)
  );
});

const netValue = (rate: number, flows: number[], first: number) =>
  flows.reduce((total, flow, i) => total + flow / (1 + rate) ** (i + first), 0);

define('NPV', 2, MANY, 'va', ([rate, ...flows], context) => {
  const r = number(rate);
  if (r === -1) throw DIV;
  return finite(netValue(r, numbers(flows, context), 1));
});
define('IRR', 1, 2, 'av', (args, context) => {
  const flows = numbers([isArea(args[0]) ? args[0] : arrayArea([[args[0]]])], context);
  if (!flows.some((f) => f > 0) || !flows.some((f) => f < 0)) throw NUM;
  return solve((rate) => netValue(rate, flows, 0), optional(args, 1, 0.1));
});

dateFunctions(define, { number, whole, strict, scalar, optional, numbers, text });
