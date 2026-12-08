import fs from 'fs';
import path from 'path';
import { describe, expect, it } from '@jest/globals';
import { Calculator, ExcelError, type Book, type SourceCell } from '../../tools/shared/formula';
import { columnNumber, fromFileFormula, toFileFormula } from '../../tools/shared/formula-parse';

// Expected values come from real Excel, except those marked "documented".
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../fixtures/formula-cases.json'), 'utf8')
);

type Cell = number | string | boolean | null;

/** A workbook held in memory: rows of values per sheet, plus single cells set by address. */
export function memoryBook(
  sheets: Record<string, Cell[][]>,
  cells: Record<string, string | Cell> = {},
  names: Record<string, string> = {},
  hidden: number[] = []
): Book {
  const found = new Map<string, SourceCell>();
  const extents = new Map<string, { row: number; column: number }>();
  const put = (sheet: string, row: number, column: number, value: Cell) => {
    if (value === null) return;
    const formula = typeof value === 'string' && value.startsWith('=');
    found.set(
      `${sheet}!${row}:${column}`,
      formula ? { formula: (value as string).slice(1), value: null } : { value }
    );
    const extent = extents.get(sheet) ?? { row: 0, column: 0 };
    extents.set(sheet, {
      row: Math.max(extent.row, row),
      column: Math.max(extent.column, column),
    });
  };
  for (const [sheet, rows] of Object.entries(sheets)) {
    rows.forEach((row, r) => row.forEach((value, c) => put(sheet, r + 1, c + 1, value)));
  }
  for (const [address, value] of Object.entries(cells)) {
    const [, sheet, letters, row] = /^(?:(.+)!)?([A-Z]+)(\d+)$/.exec(address)!;
    put(sheet ?? Object.keys(sheets)[0], Number(row), columnNumber(letters), value);
  }
  return {
    sheets: Object.keys(sheets),
    cell: (sheet, row, column) => found.get(`${sheet}!${row}:${column}`),
    extent: (sheet) => extents.get(sheet) ?? { row: 0, column: 0 },
    definedName: (name) =>
      Object.entries(names).find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1],
    hidden: (_, row) => hidden.includes(row),
    date1904: false,
  };
}

const plain = (value: unknown) => (value instanceof ExcelError ? value.code : value);

describe('formula engine against Excel', () => {
  const cells: Record<string, string | Cell> = {};
  for (const [letter, values] of Object.entries(fixture.columns as Record<string, number[]>)) {
    values.forEach((value, i) => (cells[`${letter}${i + 1}`] = value));
  }

  interface Case {
    formula: string;
    cell: string;
    expected?: unknown;
    unsupported?: boolean;
  }
  const cases: [string, Case][] = fixture.cases.map((c: Case) => [c.formula, c]);

  it.each(cases)('%s', (_, item) => {
    // One formula at a time, as Excel was asked.
    const calculator = new Calculator(
      memoryBook(fixture.sheets, { ...cells, [item.cell]: item.formula }, fixture.names)
    );
    const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(item.cell)!;
    const result = calculator.evaluate('Data', Number(row), columnNumber(letters));
    if (item.unsupported) {
      expect(result).toHaveProperty('unsupported');
      return;
    }
    expect(result).not.toHaveProperty('unsupported');
    const value = plain((result as { value: unknown }).value);
    if (typeof item.expected === 'number') {
      expect(typeof value).toBe('number');
      const tolerance = Math.max(Math.abs(item.expected) * 1e-9, 1e-12);
      expect(Math.abs((value as number) - item.expected)).toBeLessThanOrEqual(tolerance);
    } else {
      expect(value).toBe(item.expected);
    }
  });
});

describe('formula engine limits and chains', () => {
  const run = (cells: Record<string, string | Cell>, at = 'A1', hidden: number[] = []) => {
    const calculator = new Calculator(memoryBook({ S: [], 'My Data': [[5]] }, cells, {}, hidden));
    const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(at)!;
    return calculator.evaluate('S', Number(row), columnNumber(letters));
  };
  const value = (cells: Record<string, string | Cell>, at = 'A1', hidden: number[] = []) =>
    plain((run(cells, at, hidden) as { value: unknown }).value);
  const reason = (cells: Record<string, string | Cell>, at = 'A1') =>
    (run(cells, at) as { unsupported: string }).unsupported;

  it('follows a chain of formulas far longer than the call stack', () => {
    const cells: Record<string, string | Cell> = { A1: 1 };
    for (let r = 2; r <= 20_000; r++) cells[`A${r}`] = `=A${r - 1}+1`;
    expect(value(cells, 'A20000')).toBe(20_000);
  });

  it('adds up a column of formulas', () => {
    const cells: Record<string, string | Cell> = { B1: '=SUM(A1:A500)' };
    for (let r = 1; r <= 500; r++) cells[`A${r}`] = `=${r}*2`;
    expect(value(cells, 'B1')).toBe(250_500);
  });

  it('reports circular references and what depends on them', () => {
    expect(reason({ A1: '=B1', B1: '=A1' })).toMatch('circular');
    expect(reason({ A1: '=A1+1' })).toMatch('circular');
    expect(reason({ A1: '=SUM(A1:A3)' })).toMatch('circular');
    expect(reason({ A1: '=B1+1', B1: '=C1', C1: '=B1' })).toMatch('circular');
  });

  it('does not call a branch that is not taken circular', () => {
    expect(value({ A1: '=IF(FALSE,B1,7)', B1: '=A1' })).toBe(7);
  });

  it.each([
    ['=OFFSET(B1,1,0)', 'OFFSET'],
    ['=INDIRECT("B1")', 'INDIRECT'],
    ['=SUM(Table1[Qty])', 'table'],
    ['=[1]Sheet1!A1', 'external'],
    ['=B1:B3*2', 'array formula'],
    ['=B1:B3', 'block of cells'],
    ['=TEXT(1,"[$-409]h:mm")', 'format'],
    ['=SUM(', 'cut off'],
    ['=1+', 'cut off'],
    ['=IFERROR(NOSUCH(1),0)', 'NOSUCH'],
    ['="1/2/2025"+1', 'date or time'],
  ])('does not guess at %s', (formula, said) => {
    expect(reason({ A1: formula, B1: 1 })).toMatch(said);
  });

  it('passes on that a cell depends on one that is not calculated', () => {
    expect(reason({ A1: '=B1+1', B1: '=RAND()' })).toMatch('RAND');
  });

  it('reads other sheets, and reports a missing one as #REF!', () => {
    expect(value({ A1: "='My Data'!A1*2" })).toBe(10);
    expect(value({ A1: '=Nowhere!A1' })).toBe('#REF!');
  });

  it('leaves hidden rows and other subtotals out of SUBTOTAL', () => {
    const cells = { A1: 1, A2: 2, A3: '=SUBTOTAL(9,A1:A2)', A4: 10 };
    expect(value({ ...cells, B1: '=SUBTOTAL(9,A1:A4)' }, 'B1')).toBe(13);
    expect(value({ ...cells, B1: '=SUBTOTAL(109,A1:A4)' }, 'B1', [4])).toBe(3);
    expect(value({ ...cells, B1: '=SUBTOTAL(9,A1:A4)' }, 'B1', [4])).toBe(13);
  });

  it('accepts the file form of newer functions', () => {
    expect(value({ A1: '=_xlfn.CONCAT("a","b")' })).toBe('ab');
  });

  it('shows an empty reference as 0 and keeps errors from inside blocks', () => {
    expect(value({ A1: '=Z99' })).toBe(0);
    expect(value({ A1: '=SUM(B1:B2)', B1: '=1/0', B2: 1 })).toBe('#DIV/0!');
    expect(value({ A1: '=COUNT(B1:B2)', B1: '=1/0', B2: 1 })).toBe(1);
    expect(value({ A1: '=SUMPRODUCT(--ISNUMBER(SEARCH("a",B1:B3)))', B1: 'cat', B2: 'dog' })).toBe(
      1
    );
  });

  it('stops a formula that would run without end', () => {
    expect(reason({ A1: '=SUMPRODUCT((B:B=1)*(C:Z=1))', B1048576: 1, Z1: 1 })).toMatch(/too/);
  });
});

describe('formula text forms', () => {
  it('adds and removes the prefix files need for newer functions', () => {
    const typed = '=XLOOKUP(A1,B:B,C:C)&"IFS("&SUM(IFS(D1,1))';
    const stored = '=_xlfn.XLOOKUP(A1,B:B,C:C)&"IFS("&SUM(_xlfn.IFS(D1,1))';
    expect(toFileFormula(typed)).toBe(stored);
    expect(toFileFormula(stored)).toBe(stored);
    expect(fromFileFormula(stored)).toBe(typed);
  });
});
