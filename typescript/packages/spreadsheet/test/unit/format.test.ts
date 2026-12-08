/**
 * Formatting a sheet.
 * Keep in step with python/packages/spreadsheet/tests/unit/test_format.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { ErrorCode } from '../../../core/src/errors/matimo-error';
import formatSheet from '../../tools/spreadsheet_format/index';
import writeRange from '../../tools/spreadsheet_write_range/index';
import readRange from '../../tools/spreadsheet_read_range/index';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });
const FIXTURES = path.join(__dirname, '../fixtures');

describe('spreadsheet_format', () => {
  let dir: string;
  let file: string;
  let roots: string | undefined;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo format '));
    file = path.join(dir, 'book.xlsx');
    roots = process.env.MATIMO_FILE_ROOTS;
    process.env.MATIMO_FILE_ROOTS = dir;
    await writeRange({
      filePath: file,
      values: [
        ['Item', 'Units', 'Price'],
        ['Pen', 12, 1.5],
        ['Ink', 3, 4],
      ],
    });
  });

  afterEach(() => {
    if (roots === undefined) delete process.env.MATIMO_FILE_ROOTS;
    else process.env.MATIMO_FILE_ROOTS = roots;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const apply = (request: Record<string, unknown>) =>
    formatSheet({ filePath: file, ...request } as Parameters<typeof formatSheet>[0]);
  const sheet = async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(file);
    return workbook.worksheets[0];
  };
  const part = async (name: string) =>
    (await JSZip.loadAsync(fs.readFileSync(file))).file(name)!.async('string');

  it('writes exactly the same file parts as the Python tool', async () => {
    fs.copyFileSync(path.join(FIXTURES, 'format/base.xlsx'), file);
    const requests = JSON.parse(
      fs.readFileSync(path.join(FIXTURES, 'format/requests.json'), 'utf8')
    );
    for (const [step, request] of requests.entries()) {
      await apply(request);
      for (const [name, where] of [
        ['sheet', 'xl/worksheets/sheet1.xml'],
        ['styles', 'xl/styles.xml'],
        ['workbook', 'xl/workbook.xml'],
      ]) {
        const expected = fs.readFileSync(
          path.join(FIXTURES, `format/after${step + 1}-${name}.xml`),
          'utf8'
        );
        expect(await part(where)).toBe(expected);
      }
    }
  });

  it('styles cells and keeps what a cell already had', async () => {
    await apply({ styles: [{ range: '1:1', bold: true, fillColor: '1f4e78' }] });
    const result = await apply({
      styles: [
        { range: 'A1', italic: true, align: 'center' },
        { range: 'C2:C3', numberFormat: 'number' },
        { range: 'B2:B3', numberFormat: '0 "pcs"', border: 'outline' },
      ],
    });
    expect(result).toMatchObject({ success: true, sheet: 'Sheet1', styledCells: 5 });
    const found = await sheet();
    expect(found.getCell('A1').font).toMatchObject({ bold: true, italic: true });
    expect(found.getCell('A1').fill).toMatchObject({ fgColor: { argb: 'FF1F4E78' } });
    expect(found.getCell('A1').alignment).toMatchObject({ horizontal: 'center' });
    expect(found.getCell('B1').font.italic).toBeFalsy();
    expect(found.getCell('C2').numFmt).toBe('#,##0.00');
    expect(found.getCell('B2').numFmt).toBe('0 "pcs"');
    expect(found.getCell('B2').border.top).toBeDefined();
    expect(found.getCell('B2').border.bottom).toBeUndefined();
    expect(found.getCell('B3').border.bottom).toBeDefined();
    expect(found.getCell('B2').value).toBe(12);
  });

  it('sizes, freezes, filters and merges', async () => {
    await writeRange({
      filePath: file,
      startCell: 'A5',
      values: [['A title much longer than any column']],
    });
    const result = await apply({
      columnWidths: { 'A:C': 'auto', E: 30 },
      rowHeights: { 1: 25 },
      freeze: 'B2',
      filter: 'A1:C3',
      merge: ['A5:C5'],
    });
    // The merged title does not widen column A; the filter buttons get room.
    expect(result.columnWidths).toEqual({ A: 10, B: 11, C: 11, E: 30 });
    expect(result).toMatchObject({ frozen: 'B2', filter: 'A1:C3', merged: 1, rowHeights: 1 });
    const found = await sheet();
    expect(found.getColumn(5).width).toBe(30);
    expect(found.getRow(1).height).toBe(25);
    expect(found.views[0]).toMatchObject({ state: 'frozen', xSplit: 1, ySplit: 1 });
    expect(found.autoFilter).toBe('A1:C3');
    expect(found.getCell('B5').isMerged).toBe(true);

    const undone = await apply({ freeze: 'none', filter: 'none', unmerge: ['A5'] });
    expect(undone).toMatchObject({ frozen: 'none', filter: 'none', unmerged: 1 });
    expect(await part('xl/workbook.xml')).not.toContain('_FilterDatabase');
    expect(await part('xl/worksheets/sheet1.xml')).not.toContain('mergeCell');
  });

  it('splits a column definition that covered several columns', async () => {
    await apply({ columnWidths: { 'B:D': 20 } });
    await apply({ columnWidths: { C: 40 } });
    const found = await sheet();
    expect([2, 3, 4].map((n) => found.getColumn(n).width)).toEqual([20, 40, 20]);
  });

  it('adds highlighting rules and drop-down lists, and removes them', async () => {
    await apply({
      highlights: [
        { range: 'B2:B3', when: 'lessThan', value: 5 },
        { range: 'B:B', when: 'top', value: 1, bold: true },
      ],
      validations: [{ range: 'D2:D9', values: ['Yes', 'No'] }],
    });
    let xml = await part('xl/worksheets/sheet1.xml');
    expect(xml).toContain('priority="2"');
    expect(xml).toContain('sqref="B1:B1048576"');
    expect(xml).toContain('<formula1>&quot;Yes,No&quot;</formula1>');
    const result = await apply({
      clearHighlights: ['B2'],
      validations: [{ range: 'D2:D9', type: 'none' }],
    });
    expect(result).toMatchObject({ clearedHighlights: 1, validations: 1 });
    xml = await part('xl/worksheets/sheet1.xml');
    expect(xml).not.toContain('conditionalFormatting');
    expect(xml).not.toContain('dataValidation');
  });

  it.each([
    [{}, 'nothing to change'],
    [{ freeze: 'A1' }, 'keeps nothing in view'],
    [{ styles: [{ range: 'A1', color: 'red' }] }, 'there is no setting "color"'],
    [{ styles: [{ range: 'A1' }] }, 'say what to change'],
    [{ styles: [{ range: 'A1', fillColor: 'red' }] }, 'six hex digits'],
    [{ styles: [{ range: 'A1', fontSize: 0 }] }, 'from 1 to 409'],
    [{ styles: [{ range: 'A1', border: 'left' }] }, 'use one of'],
    [{ styles: [{ range: 'Other!A1', bold: true }] }, 'sheet parameter'],
    [{ styles: [{ range: 'A1:Z5000', bold: true }] }, 'more than 50000'],
    [{ styles: 'bold' }, 'give a list'],
    [{ columnWidths: { 'A-C': 10 } }, 'not a column or row'],
    [{ columnWidths: ['A'] }, 'give an object'],
    [{ merge: ['A1:B1'] }, 'throw away the content of B1'],
    [{ merge: ['D1'] }, 'single cell'],
    [{ unmerge: ['A1'] }, 'no merged range'],
    [{ highlights: [{ range: 'A1', when: 'above' }] }, 'use one of'],
    [{ highlights: [{ range: 'A1', when: 'formula', value: '=SUM(' }] }, 'give a formula'],
    [{ highlights: [{ range: 'A1', when: 'greaterThan' }] }, 'compare with'],
    [{ validations: [{ range: 'A1', type: 'list' }] }, 'either values'],
    [{ validations: [{ range: 'A1', values: ['a,b'] }] }, 'without commas'],
    [{ validations: [{ range: 'A1', source: '=INDIRECT("A1")' }] }, 'give a range'],
    [{ validations: [{ range: 'A1', type: 'decimal' }] }, 'give min'],
    [{ validations: [{ range: 'A1', type: 'date', min: 'soon' }] }, 'give a date'],
    [{ validations: [{ range: 'A1', type: 'wholeNumber', min: 1.5 }] }, 'whole number'],
  ])('refuses %j and changes nothing', async (request, message) => {
    const before = fs.readFileSync(file);
    await expect(apply(request)).rejects.toThrow(message);
    await expect(apply(request)).rejects.toEqual(INVALID);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('changes nothing when a later setting is wrong', async () => {
    const before = fs.readFileSync(file);
    await expect(
      apply({ styles: [{ range: 'A1', bold: true }], merge: ['A1:B1'] })
    ).rejects.toEqual(INVALID);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('takes B2:B to mean from row 2 down', async () => {
    const result = await apply({
      styles: [{ range: 'B2:B', bold: true }],
      validations: [{ range: 'C2:C', values: ['a'] }],
    });
    expect(result.styledCells).toBe(2);
    expect(await part('xl/worksheets/sheet1.xml')).toContain('sqref="C2:C1048576"');
    expect((await readRange({ filePath: file, range: 'B2:C' })).range).toBe('B2:C3');
  });

  it.each(['=SUM(B2:B)', '=SUM(B:B3)', "=SUM('My sheet'!B2:B)"])(
    'refuses the half-open range in %s',
    async (formula) => {
      await expect(
        writeRange({ filePath: file, startCell: 'D1', values: [[formula]], allowFormulas: true })
      ).rejects.toThrow('only one row number');
    }
  );

  it.each(['=SUM(B2:B3)', '=SUM(B:B)', '=SUM($B$2:$B$3)', '="B2:B"', '=SUM(2:3)+0*LOG10(10)'])(
    'accepts the range in %s',
    async (formula) => {
      await expect(
        writeRange({ filePath: file, startCell: 'D9', values: [[formula]], allowFormulas: true })
      ).resolves.toMatchObject({ success: true });
    }
  );

  it('warns about a drop-down column that has no heading', async () => {
    const result = await apply({ validations: [{ range: 'D2:D', values: ['a'] }] });
    expect(result.warnings).toEqual([expect.stringContaining('Write one into D1')]);
    const headed = await apply({ validations: [{ range: 'C2:C', values: ['a'] }] });
    expect(headed).not.toHaveProperty('warnings');
  });

  it('reports a missing sheet or file', async () => {
    await expect(apply({ sheet: 'Nope', freeze: 'A2' })).rejects.toThrow('Sheet not found');
    await expect(
      formatSheet({ filePath: path.join(dir, 'none.xlsx'), freeze: 'A2' })
    ).rejects.toThrow('File not found');
  });
});
