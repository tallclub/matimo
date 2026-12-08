/**
 * Calculates the formulas of a workbook. A cell is either given a value Excel would give it, or
 * reported as not calculated with the reason. It is never given a guess.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_formula.py
 */

import {
  MAX_COLUMN,
  MAX_ROW,
  Unsupported,
  parseFormula,
  type Node,
  type Reference,
} from './formula-parse.js';
import {
  DIV,
  ExcelError,
  NA,
  NAME,
  NUM,
  REF,
  VALUE,
  arrayArea,
  compare,
  isArea,
  toBoolean,
  toNumber,
  toText,
  type Area,
  type Scalar,
  type Value,
} from './formula-values.js';
import { FUNCTIONS, finite, power, type Context } from './formula-functions.js';

export { Unsupported, ExcelError };

export interface SourceCell {
  /** The formula without its =, when the cell has one. */
  formula?: string;
  /** Why this formula is not calculated, when that is already known. */
  unsupported?: string;
  value: Scalar;
}

/** What the engine needs to know about a workbook. Rows and columns count from 1. */
export interface Book {
  sheets: string[];
  cell(sheet: string, row: number, column: number): SourceCell | undefined;
  /** The last row and column that hold anything. */
  extent(sheet: string): { row: number; column: number };
  /** The reference a defined name stands for, such as "Sheet1!$A$1:$A$9". */
  definedName(name: string): string | undefined;
  hidden(sheet: string, row: number): boolean;
  date1904: boolean;
}

export type Result = { value: Scalar } | { unsupported: string };

const MAX_WORK = 20_000_000;
const MAX_PENDING = 200_000;

/** Raised when a formula needs cells that are not calculated yet. */
class Pending {
  constructor(readonly keys: string[]) {}
}

interface Frame extends Context {
  sheet: string;
  /** Inside SUMPRODUCT, operators work cell by cell over blocks. */
  array: boolean;
}

export class Calculator {
  private readonly results = new Map<string, Result>();
  private readonly trees = new Map<string, Node>();
  private readonly now = new Date();
  private work = 0;

  constructor(private readonly book: Book) {}

  /** The value of one cell, calculating whatever it depends on. */
  evaluate(sheet: string, row: number, column: number): Result {
    const found = this.book.cell(sheet, row, column);
    if (!found?.formula) return { value: found?.value ?? null };
    const wanted = this.key(sheet, row, column);
    // A stack of our own, so a long chain of formulas cannot overflow the real one.
    const stack = [wanted];
    const waiting = new Set<string>();
    while (stack.length) {
      const key = stack[stack.length - 1];
      if (this.results.has(key)) {
        stack.pop();
        waiting.delete(key);
        continue;
      }
      try {
        this.results.set(key, this.run(key));
      } catch (error) {
        if (!(error instanceof Pending)) throw error;
        waiting.add(key);
        if (error.keys.some((k) => waiting.has(k))) {
          this.results.set(key, { unsupported: 'circular reference' });
        } else if (stack.length + error.keys.length > MAX_PENDING) {
          this.results.set(key, { unsupported: 'too many formulas depend on each other' });
        } else {
          stack.push(...error.keys);
        }
      }
    }
    return this.results.get(wanted)!;
  }

  private key(sheet: string, row: number, column: number): string {
    return `${this.book.sheets.indexOf(sheet)}:${row}:${column}`;
  }

  private place(key: string): [string, number, number] {
    const [sheet, row, column] = key.split(':').map(Number);
    return [this.book.sheets[sheet], row, column];
  }

  private run(key: string): Result {
    const [sheet, row, column] = this.place(key);
    const cell = this.book.cell(sheet, row, column)!;
    if (cell.unsupported) return { unsupported: cell.unsupported };
    const formula = cell.formula!;
    try {
      let tree = this.trees.get(formula);
      if (!tree) {
        tree = parseFormula(formula);
        this.trees.set(formula, tree);
      }
      const value = this.value(tree, this.frame(sheet, row, column));
      const result = this.single(value);
      // A formula that points at an empty cell shows 0.
      return { value: result === null ? 0 : result };
    } catch (error) {
      if (error instanceof ExcelError) return { value: error };
      if (error instanceof Unsupported) return { unsupported: error.message };
      if (error instanceof RangeError) return { unsupported: 'the formula is too large' };
      throw error;
    }
  }

  private single(value: Value): Scalar {
    if (!isArea(value)) {
      if (typeof value === 'number' && !Number.isFinite(value)) throw NUM;
      return value;
    }
    if (value.rows === 1 && value.columns === 1) return value.at(0, 0);
    throw new Unsupported(
      'the result is a block of cells; Excel would show one of them or spill, depending on the version'
    );
  }

  private frame(sheet: string, row: number, column: number): Frame {
    const spend = (cells: number) => {
      this.work += Math.max(cells, 1);
      if (this.work > MAX_WORK) throw new Unsupported('the workbook needs too much calculation');
    };
    return {
      sheet,
      row,
      column,
      array: false,
      date1904: this.book.date1904,
      now: this.now,
      spend,
      slice: (area, top, left, rows, columns) => {
        if (area.ref) {
          const ref = area.ref;
          return this.area({
            sheet: ref.sheet,
            row1: ref.row1 + top,
            column1: ref.column1 + left,
            row2: ref.row1 + top + rows - 1,
            column2: ref.column1 + left + columns - 1,
          });
        }
        if (top + rows > area.rows || left + columns > area.columns) throw REF;
        return arrayArea(
          Array.from({ length: rows }, (_, r) =>
            Array.from({ length: columns }, (_, c) => area.at(top + r, left + c))
          )
        );
      },
      skipped: (area, r, c, hidden) => {
        if (!area.ref) return false;
        const at = area.ref.row1 + r;
        if (hidden && this.book.hidden(area.ref.sheet, at)) return true;
        const cell = this.book.cell(area.ref.sheet, at, area.ref.column1 + c);
        return /^\s*(_xlfn\.)?SUBTOTAL\s*\(/i.test(cell?.formula ?? '');
      },
    };
  }

  private sheetName(name: string): string {
    const found = this.book.sheets.find((s) => s.toLowerCase() === name.toLowerCase());
    if (!found) throw REF;
    return found;
  }

  /** A block of cells. Their formulas must be calculated before it can be read. */
  private area(ref: Required<Reference>): Area {
    if (ref.row2 > MAX_ROW || ref.column2 > MAX_COLUMN || ref.row1 < 1 || ref.column1 < 1)
      throw REF;
    const rows = ref.row2 - ref.row1 + 1;
    const columns = ref.column2 - ref.column1 + 1;
    const extent = this.book.extent(ref.sheet);
    const usedRows = Math.max(0, Math.min(ref.row2, extent.row) - ref.row1 + 1);
    const usedColumns = Math.max(0, Math.min(ref.column2, extent.column) - ref.column1 + 1);
    this.work += usedRows * usedColumns;
    if (this.work > MAX_WORK) throw new Unsupported('the workbook needs too much calculation');

    let checked = false;
    const check = () => {
      if (checked) return;
      const pending: string[] = [];
      for (let r = 0; r < usedRows; r++) {
        for (let c = 0; c < usedColumns; c++) {
          const row = ref.row1 + r;
          const column = ref.column1 + c;
          if (!this.book.cell(ref.sheet, row, column)?.formula) continue;
          const key = this.key(ref.sheet, row, column);
          if (!this.results.has(key)) pending.push(key);
        }
      }
      if (pending.length) throw new Pending(pending);
      checked = true;
    };

    const read = (row: number, column: number): Scalar => {
      const cell = this.book.cell(ref.sheet, row, column);
      if (!cell) return null;
      if (!cell.formula) return cell.value;
      const result = this.results.get(this.key(ref.sheet, row, column));
      if (!result) throw new Pending([this.key(ref.sheet, row, column)]);
      if ('unsupported' in result) {
        throw new Unsupported(
          result.unsupported === 'circular reference'
            ? 'circular reference'
            : `it depends on a formula that is not calculated (${result.unsupported})`
        );
      }
      return result.value;
    };

    const single = rows === 1 && columns === 1;
    return {
      rows,
      columns,
      usedRows,
      usedColumns,
      ref,
      at: (r, c) => {
        if (r < 0 || c < 0 || r >= rows || c >= columns) throw REF;
        if (!single) check();
        return read(ref.row1 + r, ref.column1 + c);
      },
    };
  }

  private name(name: string, frame: Frame): Value {
    const target = this.book.definedName(name);
    if (target === undefined) throw NAME;
    const tree = parseFormula(target);
    if (tree.kind !== 'ref') throw new Unsupported(`the name ${name} is not a plain range`);
    return this.value(tree, frame);
  }

  private value(node: Node, frame: Frame): Value {
    frame.spend(1);
    switch (node.kind) {
      case 'number':
      case 'text':
      case 'boolean':
        return node.value;
      case 'missing':
        return null;
      case 'error':
        throw new ExcelError(node.value);
      case 'ref': {
        const sheet = node.ref.sheet === undefined ? frame.sheet : this.sheetName(node.ref.sheet);
        return this.area({ ...node.ref, sheet });
      }
      case 'name':
        return this.name(node.name, frame);
      case 'array':
        return arrayArea(node.rows.map((row) => row.map((item) => this.constant(item))));
      case 'unary':
        return this.lift([this.value(node.value, frame)], frame, ([v]) => {
          if (node.op === '+') return v;
          return node.op === '-' ? -toNumber(v) : toNumber(v) / 100;
        });
      case 'binary':
        if (node.op === ':') return this.span(node, frame);
        return this.lift(
          // Errors are held back so that the left side speaks first.
          [this.caught(node.left, frame), this.caught(node.right, frame)],
          frame,
          ([a, b]) => this.operate(node.op, a, b)
        );
      case 'call':
        return this.call(node.name, node.args, frame);
    }
  }

  private constant(node: Node): Scalar {
    if (node.kind === 'error') return new ExcelError(node.value);
    return (node as { value: number | string | boolean }).value;
  }

  private span(node: { left: Node; right: Node }, frame: Frame): Area {
    const [a, b] = [this.value(node.left, frame), this.value(node.right, frame)];
    if (!isArea(a) || !isArea(b) || !a.ref || !b.ref || a.ref.sheet !== b.ref.sheet) throw REF;
    return this.area({
      sheet: a.ref.sheet,
      row1: Math.min(a.ref.row1, b.ref.row1),
      column1: Math.min(a.ref.column1, b.ref.column1),
      row2: Math.max(a.ref.row2, b.ref.row2),
      column2: Math.max(a.ref.column2, b.ref.column2),
    });
  }

  private operate(op: string, a: Scalar, b: Scalar): Scalar {
    if (op === '&') {
      const joined = toText(a) + toText(b);
      if (joined.length > 32_767) throw VALUE;
      return joined;
    }
    if ('=<>'.includes(op[0])) {
      const difference = compare(a, b);
      if (op === '=') return difference === 0;
      if (op === '<>') return difference !== 0;
      if (op === '<') return difference < 0;
      if (op === '>') return difference > 0;
      return op === '<=' ? difference <= 0 : difference >= 0;
    }
    const x = toNumber(a);
    const y = toNumber(b);
    if (op === '+') return finite(x + y);
    if (op === '-') return finite(x - y);
    if (op === '*') return finite(x * y);
    if (op === '^') return power(x, y);
    if (y === 0) throw DIV;
    return finite(x / y);
  }

  /**
   * Apply something that works on single values. Over a block of cells this is an array formula,
   * which Excel only does in places such as SUMPRODUCT.
   */
  private lift(values: Value[], frame: Frame, run: (values: Scalar[]) => Scalar): Value {
    const blocks = values.filter(isArea).filter((v) => v.rows > 1 || v.columns > 1);
    const pick = (value: Value, r: number, c: number): Scalar => {
      if (!isArea(value)) return value;
      if (value.rows === 1 && value.columns === 1) return value.at(0, 0);
      // A single row or column repeats; anything else past the end is #N/A.
      const row = value.rows === 1 ? 0 : r;
      const column = value.columns === 1 ? 0 : c;
      return row < value.rows && column < value.columns ? value.at(row, column) : NA;
    };
    if (!blocks.length) return run(values.map((v) => pick(v, 0, 0)));
    if (!frame.array && blocks.some((b) => b.ref)) {
      throw new Unsupported(
        'it needs an array formula, which a normal cell does not calculate; use SUMPRODUCT, SUMIFS or COUNTIFS'
      );
    }
    const rows = Math.max(...blocks.map((b) => b.rows));
    const columns = Math.max(...blocks.map((b) => b.columns));
    frame.spend(rows * columns);
    if (rows * columns > 1_000_000) throw new Unsupported('an array formula over too many cells');
    return arrayArea(
      Array.from({ length: rows }, (_, r) =>
        Array.from({ length: columns }, (_, c) => {
          try {
            return run(values.map((v) => pick(v, r, c)));
          } catch (error) {
            if (error instanceof ExcelError) return error;
            throw error;
          }
        })
      )
    );
  }

  /** One argument as it is, with an error as a value rather than thrown. */
  private held(node: Node, frame: Frame): Value {
    try {
      return this.value(node, frame);
    } catch (error) {
      if (error instanceof ExcelError) return error;
      throw error;
    }
  }

  /** One argument as a single value, with an error as a value rather than thrown. */
  private caught(node: Node, frame: Frame): Value {
    try {
      const value = this.value(node, frame);
      return isArea(value) && value.rows === 1 && value.columns === 1 ? value.at(0, 0) : value;
    } catch (error) {
      if (error instanceof ExcelError) return error;
      throw error;
    }
  }

  private one(node: Node, frame: Frame): Scalar {
    const value = this.single(this.value(node, frame));
    if (value instanceof ExcelError) throw value;
    return value;
  }

  /** Functions that evaluate only the arguments they need. */
  private lazy(name: string, args: Node[], frame: Frame): Value | undefined {
    const need = (min: number, max: number) => {
      if (args.length < min || args.length > max) {
        throw new Unsupported(`${name} has the wrong number of arguments`);
      }
    };
    switch (name) {
      case 'IF': {
        need(2, 3);
        if (toBoolean(this.one(args[0], frame))) return this.value(args[1], frame) ?? 0;
        return args.length > 2 ? (this.value(args[2], frame) ?? 0) : false;
      }
      case 'IFERROR':
      case 'IFNA': {
        need(2, 2);
        const value = this.caught(args[0], frame);
        const failed = value instanceof ExcelError && (name === 'IFERROR' || value.code === '#N/A');
        if (failed) return this.value(args[1], frame);
        if (isArea(value)) throw new Unsupported(`${name} over a block of cells`);
        // IFNA lets other errors through, and they must stop what uses them at once.
        if (value instanceof ExcelError) throw value;
        return value;
      }
      case 'IFS': {
        need(2, 254);
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (toBoolean(this.one(args[i], frame))) return this.value(args[i + 1], frame);
        }
        throw NA;
      }
      case 'SWITCH': {
        need(3, 254);
        const wanted = this.one(args[0], frame);
        let i = 1;
        for (; i + 1 < args.length; i += 2) {
          const option = this.one(args[i], frame);
          if (typeof option === typeof wanted && compare(wanted, option) === 0) {
            return this.value(args[i + 1], frame);
          }
        }
        if (i < args.length) return this.value(args[i], frame);
        throw NA;
      }
      case 'CHOOSE': {
        need(2, 255);
        const index = Math.trunc(toNumber(this.one(args[0], frame)));
        if (index < 1 || index >= args.length) throw VALUE;
        return this.value(args[index], frame);
      }
      default:
        return undefined;
    }
  }

  private call(name: string, args: Node[], frame: Frame): Value {
    const chosen = this.lazy(name, args, frame);
    if (chosen !== undefined) return chosen;
    const found = FUNCTIONS.get(name);
    if (!found) throw new Unsupported(`the function ${name} is not calculated`);
    const [min, max] = found.arity;
    if (args.length < min || args.length > max) {
      throw new Unsupported(`${name} has the wrong number of arguments`);
    }
    const inner: Frame = name === 'SUMPRODUCT' ? { ...frame, array: true } : frame;
    const takes = (i: number) => found.takes[Math.min(i, found.takes.length - 1)];
    // ISERROR and its relatives are about errors, so errors reach them as values.
    const inspects = /^(IS(ERROR|ERR|NA|BLANK|NUMBER|TEXT|LOGICAL)|N)$/.test(name);
    const counts = name === 'COUNT' || name === 'COUNTA';
    // COUNTIF and its relatives can be asked to find an error.
    const criteria = /^(COUNTIFS?|SUMIFS?|AVERAGEIFS?|MINIFS|MAXIFS)$/.test(name);
    const values = args.map((arg, i) => {
      if (counts || (criteria && takes(i) === 'v')) return this.held(arg, inner);
      return inspects ? this.caught(arg, inner) : this.value(arg, inner);
    });
    // The place of the formula, for ROW() and COLUMN().
    const context: Context = inner;
    if (![...found.takes].includes('v')) return this.guard(found.run(values, context));
    const lifted = values.map((v, i) => (takes(i) === 'v' && args[i].kind !== 'missing' ? i : -1));
    const positions = lifted.filter((i) => i >= 0);
    let block: Value | undefined;
    const result = this.lift(
      positions.map((i) => values[i]),
      inner,
      (scalars) => {
        const filled = [...values];
        positions.forEach((position, i) => {
          const value = scalars[i];
          if (value instanceof ExcelError && !inspects && !criteria) throw value;
          filled[position] = value;
        });
        const out = found.run(filled, context);
        if (isArea(out)) {
          block = out;
          return null;
        }
        if (out instanceof ExcelError) throw out;
        return this.guard(out) as Scalar;
      }
    );
    return block ?? result;
  }

  private guard(value: Value): Value {
    if (typeof value === 'number' && !Number.isFinite(value)) throw NUM;
    if (value instanceof ExcelError) throw value;
    return value;
  }
}
