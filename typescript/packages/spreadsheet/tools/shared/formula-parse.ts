/**
 * Turns the text of an Excel formula into a tree. Nothing is evaluated here.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_formula_parse.py
 */

export const MAX_ROW = 1_048_576;
export const MAX_COLUMN = 16_384;

/** A formula, or part of one, that this engine does not calculate. The message says what. */
export class Unsupported extends Error {}

export interface Reference {
  sheet?: string;
  row1: number;
  column1: number;
  row2: number;
  column2: number;
}

export type Node =
  | { kind: 'number'; value: number }
  | { kind: 'text'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'error'; value: string }
  | { kind: 'missing' }
  | { kind: 'ref'; ref: Reference }
  | { kind: 'name'; name: string; sheet?: string }
  | { kind: 'array'; rows: Node[][] }
  | { kind: 'unary'; op: '-' | '+' | '%'; value: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'call'; name: string; args: Node[] };

interface Token {
  type: 'number' | 'text' | 'error' | 'word' | 'quoted' | 'op' | 'end';
  value: string;
}

const ERRORS = ['#DIV/0!', '#N/A', '#NAME?', '#NULL!', '#NUM!', '#REF!', '#VALUE!'];
const OPERATORS = [
  '<>',
  '<=',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '^',
  '&',
  '=',
  '<',
  '>',
  '%',
  '(',
  ')',
  ',',
  ':',
  '{',
  '}',
  ';',
  '!',
];
// Words: references, names and function names, including $ and the dots of MODE.SNGL.
const WORD = /^[\p{L}_$\\][\p{L}\p{N}_.$]*/u;
const NUMBER = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const ch = text[at];
    if (/\s/.test(ch)) {
      at++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let value = '';
      let i = at + 1;
      for (;;) {
        if (i >= text.length) throw new Unsupported('a quote is not closed');
        if (text[i] === ch) {
          if (text[i + 1] !== ch) break;
          i++;
        }
        value += text[i++];
      }
      tokens.push({ type: ch === '"' ? 'text' : 'quoted', value });
      at = i + 1;
      continue;
    }
    const rest = text.slice(at);
    if (ch === '#') {
      const error = ERRORS.find((e) => rest.toUpperCase().startsWith(e));
      if (!error) throw new Unsupported(`"${rest.slice(0, 12)}" is not understood`);
      tokens.push({ type: 'error', value: error });
      at += error.length;
      continue;
    }
    const number = NUMBER.exec(rest);
    // "2:5" is a pair of rows, which the parser puts together from two numbers.
    if (number) {
      tokens.push({ type: 'number', value: number[0] });
      at += number[0].length;
      continue;
    }
    const word = WORD.exec(rest);
    if (word) {
      tokens.push({ type: 'word', value: word[0] });
      at += word[0].length;
      continue;
    }
    if (ch === '[') throw new Unsupported('table and external references are not calculated');
    const op = OPERATORS.find((o) => rest.startsWith(o));
    if (!op) throw new Unsupported(`"${ch}" is not understood`);
    tokens.push({ type: 'op', value: op });
    at += op.length;
  }
  tokens.push({ type: 'end', value: '' });
  return tokens;
}

export function columnNumber(letters: string): number {
  let total = 0;
  for (const ch of letters.toUpperCase()) total = total * 26 + ch.charCodeAt(0) - 64;
  return total;
}

const CELL = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/;
const COLUMN_ONLY = /^\$?([A-Za-z]{1,3})$/;
const ROW_ONLY = /^\$?([1-9]\d{0,6})$/;

function cellOf(word: string): { row: number; column: number } | null {
  const match = CELL.exec(word);
  if (!match) return null;
  const column = columnNumber(match[1]);
  const row = Number(match[2]);
  return column <= MAX_COLUMN && row <= MAX_ROW ? { row, column } : null;
}

function box(a: [number, number], b: [number, number], sheet?: string): Node {
  return {
    kind: 'ref',
    ref: {
      sheet,
      row1: Math.min(a[0], b[0]),
      column1: Math.min(a[1], b[1]),
      row2: Math.max(a[0], b[0]),
      column2: Math.max(a[1], b[1]),
    },
  };
}

class Parser {
  private at = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.at + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const token = this.peek();
    this.at++;
    return token;
  }

  private is(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token.type === 'op' && token.value === value;
  }

  private expect(value: string): void {
    if (!this.is(value)) throw new Unsupported(`"${value}" was expected`);
    this.at++;
  }

  formula(): Node {
    const node = this.expression();
    if (this.peek().type !== 'end') {
      throw new Unsupported(`"${this.peek().value}" is not understood there`);
    }
    return node;
  }

  // Excel's order, loosest first: comparison, &, + -, * /, ^, %, sign, range.
  private expression(): Node {
    if (++this.depth > 100) throw new Unsupported('the formula is nested too deeply');
    const node = this.binary(0);
    this.depth--;
    return node;
  }

  private static readonly LEVELS = [
    ['=', '<>', '<', '>', '<=', '>='],
    ['&'],
    ['+', '-'],
    ['*', '/'],
    ['^'],
  ];

  private binary(level: number): Node {
    if (level === Parser.LEVELS.length) return this.percent();
    let left = this.binary(level + 1);
    let steps = 0;
    while (this.peek().type === 'op' && Parser.LEVELS[level].includes(this.peek().value)) {
      if (++steps > 500) throw new Unsupported('the formula is too long');
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.binary(level + 1) };
    }
    return left;
  }

  private percent(): Node {
    let node = this.sign();
    while (this.is('%')) {
      this.at++;
      node = { kind: 'unary', op: '%', value: node };
    }
    return node;
  }

  private sign(): Node {
    if (this.is('-') || this.is('+')) {
      const op = this.next().value as '-' | '+';
      if (++this.depth > 100) throw new Unsupported('the formula is nested too deeply');
      const value = this.sign();
      this.depth--;
      return { kind: 'unary', op, value };
    }
    return this.range();
  }

  private range(): Node {
    let node = this.primary();
    // A:B between whole expressions, such as C2:INDEX(C2:C7,3).
    while (this.is(':')) {
      this.at++;
      node = { kind: 'binary', op: ':', left: node, right: this.primary() };
    }
    return node;
  }

  private primary(): Node {
    const token = this.next();
    if (token.type === 'number') {
      if (this.is(':') && ROW_ONLY.test(token.value)) return this.rows(token.value);
      return { kind: 'number', value: Number(token.value) };
    }
    if (token.type === 'text') return { kind: 'text', value: token.value };
    if (token.type === 'error') return { kind: 'error', value: token.value };
    if (token.type === 'quoted') {
      this.expect('!');
      return this.qualified(token.value);
    }
    if (token.type === 'op' && token.value === '(') {
      const node = this.expression();
      if (this.is(',')) throw new Unsupported('lists of ranges in brackets are not calculated');
      this.expect(')');
      return node;
    }
    if (token.type === 'op' && token.value === '{') return this.array();
    if (token.type !== 'word') {
      throw new Unsupported(
        token.value ? `"${token.value}" is misplaced` : 'the formula is cut off'
      );
    }
    if (this.is('!')) {
      this.at++;
      return this.qualified(token.value);
    }
    if (this.is('(')) return this.call(token.value);
    return this.word(token.value);
  }

  /** What follows "Sheet!": a cell, a range, whole rows or columns, or a name. */
  private qualified(sheet: string): Node {
    const token = this.next();
    if (token.type === 'number' && this.is(':')) return this.rows(token.value, sheet);
    if (token.type === 'error') return { kind: 'error', value: token.value };
    if (token.type !== 'word') throw new Unsupported('a reference was expected after "!"');
    return this.word(token.value, sheet);
  }

  private rows(first: string, sheet?: string): Node {
    this.expect(':');
    const second = this.next().value;
    const a = ROW_ONLY.exec(first);
    const b = ROW_ONLY.exec(second);
    if (!a || !b) throw new Unsupported(`"${first}:${second}" is not a range`);
    return box([Number(a[1]), 1], [Number(b[1]), MAX_COLUMN], sheet);
  }

  private word(word: string, sheet?: string): Node {
    const upper = word.toUpperCase();
    if (!sheet && (upper === 'TRUE' || upper === 'FALSE')) {
      return { kind: 'boolean', value: upper === 'TRUE' };
    }
    const first = cellOf(word);
    if (this.is(':') && this.peek(1).type !== 'end') {
      const other = this.peek(1);
      const second = other.type === 'word' ? cellOf(other.value) : null;
      if (first && second && !this.is('(', 2) && !this.is('!', 2)) {
        this.at += 2;
        return box([first.row, first.column], [second.row, second.column], sheet);
      }
      // Whole columns, A:C, and whole rows written with $, $2:$5.
      if (!first && other.type === 'word' && COLUMN_ONLY.test(word)) {
        const right = COLUMN_ONLY.exec(other.value);
        if (right) {
          this.at += 2;
          const a = columnNumber(COLUMN_ONLY.exec(word)![1]);
          const b = columnNumber(right[1]);
          if (a > MAX_COLUMN || b > MAX_COLUMN) throw new Unsupported('a column is out of range');
          return box([1, a], [MAX_ROW, b], sheet);
        }
      }
      if (ROW_ONLY.test(word)) return this.rows(word, sheet);
    }
    if (first) return box([first.row, first.column], [first.row, first.column], sheet);
    if (word.includes('$')) throw new Unsupported(`"${word}" is not a reference`);
    return { kind: 'name', name: word, sheet };
  }

  private call(name: string): Node {
    this.expect('(');
    const args: Node[] = [];
    if (!this.is(')')) {
      for (;;) {
        args.push(this.is(',') || this.is(')') ? { kind: 'missing' } : this.expression());
        if (!this.is(',')) break;
        this.at++;
      }
    }
    this.expect(')');
    return { kind: 'call', name: name.toUpperCase().replace(/^_XLFN\.(_XLWS\.)?/, ''), args };
  }

  private array(): Node {
    const rows: Node[][] = [[]];
    for (;;) {
      let node = this.sign();
      if (node.kind === 'unary' && node.op === '-' && node.value.kind === 'number') {
        node = { kind: 'number', value: -node.value.value };
      }
      if (!['number', 'text', 'boolean', 'error'].includes(node.kind)) {
        throw new Unsupported('an array holds only fixed values');
      }
      rows[rows.length - 1].push(node);
      const token = this.next();
      if (token.value === '}') break;
      if (token.value === ';') rows.push([]);
      else if (token.value !== ',') throw new Unsupported('the array is not closed');
    }
    if (rows.some((row) => row.length !== rows[0].length)) {
      throw new Unsupported('the rows of an array differ in length');
    }
    return { kind: 'array', rows };
  }
}

/** Parse the text of a formula, with or without its leading =. */
export function parseFormula(text: string): Node {
  const body = text.startsWith('=') ? text.slice(1) : text;
  if (body.length > 8192) throw new Unsupported('the formula is too long');
  return new Parser(tokenize(body)).formula();
}

// Functions added after Excel 2007. A file must store them as _xlfn.NAME, or Excel shows #NAME?.
const NEWER =
  /^(CEILING\.MATH|CONCAT|DAYS|FLOOR\.MATH|IFNA|IFS|ISOWEEKNUM|MAXIFS|MINIFS|MODE\.SNGL|PERCENTILE\.INC|QUARTILE\.INC|RANK\.EQ|STDEV\.[PS]|SWITCH|TEXTJOIN|VAR\.[PS]|XLOOKUP|XMATCH|XOR)$/;

/** Rewrite the function names in a formula, leaving text in quotes as it is. */
function renameCalls(formula: string, rename: (name: string) => string): string {
  return formula.replace(
    /("(?:[^"]|"")*"|'(?:[^']|'')*')|([A-Za-z_][A-Za-z0-9_.]*)(?=\()/g,
    (whole, quoted: string | undefined, name: string) => (quoted ? whole : rename(name))
  );
}

/** The form a formula takes inside an .xlsx file. */
export function toFileFormula(formula: string): string {
  return renameCalls(formula, (name) =>
    NEWER.test(name.toUpperCase()) ? `_xlfn.${name.toUpperCase()}` : name
  );
}

/** The form a person types. */
export function fromFileFormula(formula: string): string {
  return renameCalls(formula, (name) => name.replace(/^_xlfn\.(_xlws\.)?/i, ''));
}

// Quoted text, table brackets, whole columns, whole rows, a cell, a number or any other word.
const SHIFTABLE =
  /("(?:[^"]|"")*"|'(?:[^']|'')*'|\[[^\]]*\])|(\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3})(?![\p{L}\p{N}_.(!])|(\$?\d+:\$?\d+)|(\$?[A-Za-z]{1,3}\$?\d+)(?![\p{L}\p{N}_.(!])|(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|[\p{L}_\][\p{L}\p{N}_.]*)/gu;

function lettersOf(column: number): string {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

/** A shared formula as it reads some cells away: references without $ move with it. */
export function shiftFormula(formula: string, rows: number, columns: number): string {
  const row = (text: string) => {
    if (text.startsWith('$')) return text;
    const moved = Number(text) + rows;
    return moved >= 1 && moved <= MAX_ROW ? String(moved) : '#REF!';
  };
  const column = (text: string) => {
    if (text.startsWith('$')) return text;
    const moved = columnNumber(text) + columns;
    return moved >= 1 && moved <= MAX_COLUMN ? lettersOf(moved) : '#REF!';
  };
  return formula.replace(
    SHIFTABLE,
    (whole, _quoted, wholeColumns?: string, wholeRows?: string, cell?: string) => {
      if (wholeColumns) return wholeColumns.split(':').map(column).join(':');
      if (wholeRows) return wholeRows.split(':').map(row).join(':');
      if (!cell) return whole;
      const [, across, down] = /^(\$?[A-Za-z]+)(\$?\d+)$/.exec(cell)!;
      const moved = column(across) + row(down);
      return moved.includes('#REF!') ? '#REF!' : moved;
    }
  );
}

/** Why a formula could not have been typed into Excel at all, or undefined if it could. */
export function malformed(formula: string): string | undefined {
  const bare = formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, 's').trim();
  if (!bare) return 'there is nothing after =';
  if (/["']/.test(bare)) return 'a quote is not closed';
  const closers: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
  const open: string[] = [];
  for (const ch of bare) {
    if (ch === '(' || ch === '{' || ch === '[') open.push(ch);
    else if (closers[ch] && open.pop() !== closers[ch]) return `"${ch}" has no opening bracket`;
  }
  if (open.length) return `"${open[open.length - 1]}" is not closed`;
  if (/[-+*/^&=<>,(:!]$/.test(bare)) return 'it ends too early';
  if (/^[*/^&=<>,:!%]/.test(bare)) return `it cannot start with "${bare[0]}"`;
  if (/[-+*/^&=<>,(]\s*[*/^&]/.test(bare)) return 'two operators stand side by side';
  return undefined;
}
