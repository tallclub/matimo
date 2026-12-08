/**
 * Writing without losing anything, and calculating formulas.
 * Keep in step with python/packages/spreadsheet/tests/unit/test_workbook_write.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { ErrorCode } from '../../../core/src/errors/matimo-error';
import readRange from '../../tools/spreadsheet_read_range/index';
import writeRange from '../../tools/spreadsheet_write_range/index';
import appendRows from '../../tools/spreadsheet_append_rows/index';
import { malformed, shiftFormula } from '../../tools/shared/formula-parse';
import { parseXml, writeXml } from '../../tools/shared/xml';
import { commitRows } from '../../tools/shared/workbook';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });
// Made by Excel itself: a table, a chart, a picture, a comment and dragged-down formulas.
const EXCEL_MADE = path.join(__dirname, '../fixtures/excel-made.xlsx');

const part = async (file: string, name: string): Promise<string | undefined> =>
  (await JSZip.loadAsync(fs.readFileSync(file))).file(name)?.async('string');

describe('spreadsheet writing and calculation', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo calc '));
    file = path.join(dir, 'book.xlsx');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (values: unknown[][], extra: Record<string, unknown> = {}) =>
    writeRange({ filePath: file, values, allowFormulas: true, ...extra });
  const read = (extra: Record<string, unknown> = {}) => readRange({ filePath: file, ...extra });
  const stored = async (address: string, sheet?: string) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(file);
    return (sheet ? workbook.getWorksheet(sheet)! : workbook.worksheets[0]).getCell(address);
  };

  it('keeps everything it did not change in a workbook made by Excel', async () => {
    fs.copyFileSync(EXCEL_MADE, file);
    const added = await appendRows({
      filePath: file,
      sheet: 'Sales',
      columns: ['Item', 'Qty', 'Price', 'Total', 'Day'],
      rows: [
        ['Glue', '3', '100', '=B6*C6', '2026-05-25'],
        ['Tape', '7', '2', '=B7*C7', '2026-06-30'],
      ],
      allowFormulas: true,
    });
    expect(added).toMatchObject({
      range: 'A6:E7',
      computed: { D6: 300, D7: 14 },
      notCalculated: { H4: 'the function INDIRECT is not calculated' },
    });
    // The first cell of a dragged-down formula: the others must keep theirs.
    await write([['=B2*C2*2']], { sheet: 'Sales', startCell: 'D2' });

    const result = await read({ sheet: 'Sales', range: 'D2:D7' });
    expect(result.rows).toEqual([
      ['=B2*C2*2'],
      ['=B3*C3'],
      ['=B4*C4'],
      ['=B5*C5'],
      ['=B6*C6'],
      ['=B7*C7'],
    ]);
    expect(result.computed).toEqual({ D2: 36, D3: 20, D4: 0, D5: 4, D6: 300, D7: 14 });
    const summary = await read({ sheet: 'Summary of year' });
    expect(summary.computed).toEqual({ A1: 748, A2: 57 });

    for (const name of [
      'xl/charts/chart1.xml',
      'xl/drawings/drawing1.xml',
      'xl/comments1.xml',
      'xl/drawings/vmlDrawing1.vml',
      'xl/theme/theme1.xml',
      'xl/sharedStrings.xml',
    ]) {
      expect(await part(file, name)).toBe(await part(EXCEL_MADE, name));
    }
    const picture = async (from: string) =>
      (await JSZip.loadAsync(fs.readFileSync(from)))
        .file('xl/media/image1.png')!
        .async('nodebuffer');
    expect(await picture(file)).toEqual(await picture(EXCEL_MADE));
    // The table takes in the new rows, and Excel is asked to calculate again.
    expect(await part(file, 'xl/tables/table1.xml')).toContain('ref="A1:E7"');
    expect(await part(file, 'xl/workbook.xml')).toContain('fullCalcOnLoad="1"');
    expect(await part(file, 'xl/calcChain.xml')).toBeUndefined();
  });

  it('refuses to rename a table heading', async () => {
    fs.copyFileSync(EXCEL_MADE, file);
    const before = fs.readFileSync(file);
    await expect(write([['Product']], { sheet: 'Sales', startCell: 'A1' })).rejects.toThrow(
      'column heading of the table "SalesTable"'
    );
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    // Writing the same heading again is no change.
    await expect(write([['Item']], { sheet: 'Sales' })).resolves.toMatchObject({ success: true });
  });

  it('reports values, errors and what it could not calculate', async () => {
    const result = await write([
      ['2', '=A1*3', '=1/0', '=INDIRECT("A1")', '=SUM(A1:B1)'],
      ['=C1+1', '="a"&A1', '=A1>1', '=B2', '=Z9'],
    ]);
    expect(result).toMatchObject({
      computed: { B1: 6, C1: '#DIV/0!', E1: 8, A2: '#DIV/0!', B2: 'a2', C2: true, D2: 'a2', E2: 0 },
      formulaErrors: { C1: '#DIV/0!', A2: '#DIV/0!' },
      notCalculated: { D1: 'the function INDIRECT is not calculated' },
    });
    expect((await stored('B1')).result).toBe(6);
  });

  it('keeps stored results current, and says what a change broke', async () => {
    await write([['10', '2', '=A1/B1']]);
    await write([['=Sheet1!C1*100']], { sheet: 'Other sheet' });
    expect((await stored('A1', 'Other sheet')).result).toBe(500);
    const changed = await write([['0']], { sheet: 'Sheet1', startCell: 'B1' });
    expect(changed.formulaErrors).toEqual({ C1: '#DIV/0!', "'Other sheet'!A1": '#DIV/0!' });
    expect(changed.computed).toBeUndefined();
    // An error that was already there is not news.
    const again = await write([['x']], { sheet: 'Sheet1', startCell: 'D1' });
    expect(again.formulaErrors).toBeUndefined();
  });

  it('gives the stored value of a formula it cannot calculate', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('S').addRow([1, { formula: 'INDIRECT("A1")', result: 7 }]);
    await workbook.xlsx.writeFile(file);
    const result = await read();
    expect(result.computed).toEqual({ B1: 7 });
    expect(result.notCalculated).toEqual({ B1: 'the function INDIRECT is not calculated' });
  });

  it.each([
    ['=SUM(', 'not closed'],
    ['=1+', 'ends too early'],
    ['=IF(1)', 'wrong number of arguments'],
    ['=ABS(1,2)', 'wrong number of arguments'],
    ['="open', 'quote'],
    ['=A1+*2', 'side by side'],
    ['=)', 'no opening bracket'],
    ['=', 'nothing after'],
  ])('refuses %s, which Excel could not open', async (formula, said) => {
    await expect(write([[formula]])).rejects.toThrow(said);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('accepts a formula it cannot calculate but Excel can', async () => {
    const result = await write([['1', '=OFFSET(A1,0,0)', '=SUM(Table1[Qty])', '=SUMM(A1)']]);
    expect(Object.keys(result.notCalculated!)).toEqual(['B1', 'C1', 'D1']);
  });

  it('stores newer functions the way a file must, and shows them as typed', async () => {
    await write([['1', '=IFS(A1=1,"one")']]);
    expect(await part(file, 'xl/worksheets/sheet1.xml')).toContain('_xlfn.IFS(');
    const result = await read();
    expect(result.rows).toEqual([[1, '=IFS(A1=1,"one")']]);
    expect(result.computed).toEqual({ B1: 'one' });
  });

  it('stores ISO dates and times as real ones', async () => {
    const result = await write([
      ['2026-01-05', '2026-03-15 14:30', '08:15:00', '=B1-A1', '=MONTH(A1)', '2026-02-30'],
    ]);
    expect(result.computed).toMatchObject({ E1: 1 });
    expect(result.computed!.D1).toBeCloseTo(69 + 14.5 / 24, 9);
    expect((await read()).rows[0]).toEqual([
      '2026-01-05T00:00:00',
      '2026-03-15T14:30:00',
      '08:15:00',
      '=B1-A1',
      '=MONTH(A1)',
      '2026-02-30',
    ]);
    // Columns that hold dates are widened, so Excel does not show ########.
    const sheet = (await part(file, 'xl/worksheets/sheet1.xml'))!;
    expect([...sheet.matchAll(/<col min="(\d+)"[^>]*width="([\d.]+)"/g)].map((m) => m[1])).toEqual([
      '1',
      '2',
      '3',
    ]);
    // Reading a date and writing it back keeps it a date.
    await write([['2026-01-06T00:00:00']], { startCell: 'A1' });
    expect((await stored('A1')).value).toBeInstanceOf(Date);
    await write([['2026-01-05']], { startCell: 'G1', parseValues: false });
    expect((await stored('G1')).value).toBe('2026-01-05');
  });

  it('works in a workbook that counts days from 1904', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = true;
    workbook.addWorksheet('S').addRow(['x']);
    await workbook.xlsx.writeFile(file);
    const result = await write([['2026-01-05', '=YEAR(A2)', '=A2']], { startCell: 'A2' });
    expect(result.computed).toMatchObject({ B2: 2026 });
    expect((await read({ range: 'A2' })).rows).toEqual([['2026-01-05T00:00:00']]);
  });

  it('keeps the look of a cell it writes into', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.getCell('A1').value = 1;
    sheet.getCell('A1').numFmt = '#,##0.00';
    sheet.getCell('A1').font = { bold: true };
    sheet.getColumn(2).font = { italic: true };
    await workbook.xlsx.writeFile(file);
    await write([['5', 'new']]);
    expect((await stored('A1')).numFmt).toBe('#,##0.00');
    expect((await stored('A1')).font.bold).toBe(true);
    expect((await stored('B1')).font.italic).toBe(true);
  });

  it('refuses to change part of an array formula', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.addRow([1]);
    sheet.addRow([2]);
    sheet.getCell('B1').value = {
      formula: 'A1:A2*2',
      shareType: 'array',
      ref: 'B1:B2',
    } as ExcelJS.CellValue;
    await workbook.xlsx.writeFile(file);
    await expect(write([['9']], { startCell: 'B2' })).rejects.toEqual(INVALID);
    await expect(write([['9']], { startCell: 'A1' })).resolves.toMatchObject({ success: true });
  });

  it('keeps awkward text exactly', async () => {
    const texts = [
      '<a & "b">',
      "it's\ttabbed\nand broken",
      '  spaced  ',
      'ctrl\u000bchar',
      '_x0041_',
    ];
    await write([texts]);
    expect((await read()).rows).toEqual([texts]);
  });

  it('places new cells and rows in their order', async () => {
    await write([['c']], { startCell: 'C3' });
    await write([['a']], { startCell: 'A3' });
    await write([['b']], { startCell: 'B1' });
    await write([['d']], { startCell: 'D5' });
    const sheet = (await part(file, 'xl/worksheets/sheet1.xml'))!;
    expect([...sheet.matchAll(/<c r="([A-Z]+\d+)"/g)].map((m) => m[1])).toEqual([
      'B1',
      'A3',
      'C3',
      'D5',
    ]);
    expect(sheet).toContain('ref="A1:D5"');
  });
});

describe('formula text', () => {
  it.each([
    ['A1+$B$2+C$3+$D4', 'C3+$B$2+E$3+$D6'],
    ['SUM(A:A)+SUM($2:3)', 'SUM(C:C)+SUM($2:5)'],
    ['"A1"&LOG10(A1)&\'A1\'!B2&A1_total', '"A1"&LOG10(C3)&\'A1\'!D4&A1_total'],
    ['1E5+Table1[A1]', '1E5+Table1[A1]'],
  ])('moves %s', (formula, moved) => {
    expect(shiftFormula(formula, 2, 2)).toBe(moved);
  });

  it('marks a reference moved off the sheet', () => {
    expect(shiftFormula('A1+1', -1, 0)).toBe('#REF!+1');
  });

  it('knows what is not a formula', () => {
    expect(malformed('SUM(A1:A2)')).toBeUndefined();
    expect(malformed('"(" & A1')).toBeUndefined();
    expect(malformed('{1,2')).toBeDefined();
  });

  it('reads and writes XML without losing anything', () => {
    const source =
      '<?xml version="1.0"?><!-- c --><x:a xmlns:x="u" q=\'say "hi"\'><x:b/><![CDATA[<z>]]>t &amp; u</x:a>';
    expect(writeXml(parseXml(source))).toBe(
      '<?xml version="1.0"?><!-- c --><x:a xmlns:x="u" q="say &quot;hi&quot;"><x:b/><![CDATA[<z>]]>t &amp; u</x:a>'
    );
    expect(() => parseXml('<a><b></a>')).toThrow();
    expect(() => parseXml('<a>')).toThrow();
  });
});

describe('spreadsheet writes an agent can trust', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo safe '));
    file = path.join(dir, 'book.xlsx');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (values: unknown[][], extra: Record<string, unknown> = {}) =>
    writeRange({ filePath: file, values, allowFormulas: true, ...extra });
  const rows = async () => (await readRange({ filePath: file })).rows;

  it('applies calls made at the same time one after another', async () => {
    await write([['n']]);
    const added = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => appendRows({ filePath: file, rows: [[n]] }))
    );
    expect(added.map((a) => a.range)).toEqual(['A2:A2', 'A3:A3', 'A4:A4', 'A5:A5', 'A6:A6']);
    expect(await rows()).toEqual([['n'], [1], [2], [3], [4], [5]]);
  });

  it('carries on with the next call after one fails', async () => {
    await write([['n']]);
    const [bad, good] = await Promise.allSettled([
      appendRows({ filePath: file, rows: [[1]], columns: ['Missing'] }),
      appendRows({ filePath: file, rows: [[2]] }),
    ]);
    expect(bad.status).toBe('rejected');
    expect(good.status).toBe('fulfilled');
    expect(await rows()).toEqual([['n'], [2]]);
  });

  it('does not save over a change made by another program', async () => {
    await write([['n']]);
    const stale = fs.readFileSync(file);
    await write([['changed']]);
    const options = { resolved: file, sheet: 'Sheet1', start: { row: 1, column: 1 }, rows: [[1]] };
    await expect(commitRows({ ...options, data: stale })).rejects.toThrow(
      'changed while it was being edited'
    );
    await expect(commitRows({ ...options, data: stale, isNew: true })).rejects.toThrow(
      'changed while it was being edited'
    );
    expect(await rows()).toEqual([['changed']]);
  });

  it('refuses a formula that reads itself, and writes nothing', async () => {
    await write([['Units'], [12], [3]]);
    const before = fs.readFileSync(file);
    await expect(write([['Total', '=SUM(B1:B4)']], { startCell: 'A4' })).rejects.toThrow(
      /formula in B4 would read B4 itself.*end its range at B3/
    );
    await expect(write([['=B1+1', '=A1+1']])).rejects.toEqual(INVALID);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('allows a circle in a workbook that asks for iterative calculation', async () => {
    await write([[1]]);
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    const book = await zip.file('xl/workbook.xml')!.async('string');
    zip.file(
      'xl/workbook.xml',
      book.replace(/<calcPr[^>]*\/>/, '').replace('</sheets>', '</sheets><calcPr iterate="1"/>')
    );
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const result = await write([['=B1+1']], { startCell: 'B1' });
    expect(result.notCalculated).toEqual({ B1: 'circular reference' });
  });

  it('says what a write replaced', async () => {
    const first = await write([['Clip', 5, true, '2026-01-31', '=B1*2']]);
    expect(first).not.toHaveProperty('overwritten');
    const same = await write([['Clip', 5, true, '2026-01-31', '=B1*2']]);
    expect(same).not.toHaveProperty('overwritten');
    const changed = await write([['Total', 6, 1, '2026-02-01', 10]]);
    expect(changed.overwritten).toEqual({
      A1: 'Clip',
      B1: 5,
      C1: true,
      D1: '2026-01-31T00:00:00',
      E1: '=B1*2',
    });
    expect(changed.overwrittenCount).toBe(5);
    const cleared = await write([[null]]);
    expect(cleared.overwritten).toEqual({ A1: 'Total' });
  });

  it('limits the list of replaced cells but counts them all', async () => {
    const values = Array.from({ length: 30 }, (_, i) => [i]);
    await write(values);
    const result = await write(values.map(() => ['x']));
    expect(Object.keys(result.overwritten!)).toHaveLength(20);
    expect(result.overwrittenCount).toBe(30);
  });
});
