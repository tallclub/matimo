/**
 * Spreadsheet tools. Keep in step with python/packages/spreadsheet/tests/unit/test_spreadsheet.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import ExcelJS from 'exceljs';
import { ErrorCode } from '../../../core/src/errors/matimo-error';
import listSheets from '../../tools/spreadsheet_list_sheets/index';
import readRange from '../../tools/spreadsheet_read_range/index';
import writeRange from '../../tools/spreadsheet_write_range/index';
import appendRows from '../../tools/spreadsheet_append_rows/index';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });

describe('spreadsheet tools', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo sheet '));
    file = path.join(dir, 'book.xlsx');
  });

  afterEach(() => {
    delete process.env.MATIMO_FILE_ROOTS;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const rows = async (extra: Record<string, unknown> = {}) =>
    (await readRange({ filePath: file, ...extra })).rows;

  it('creates a workbook, converting plain numbers and booleans', async () => {
    const result = await writeRange({
      filePath: file,
      values: [
        ['Item', 'Qty', 'Ok', 'Code', 'Id', 'Price'],
        ['Pen', '12', 'true', '00123', '1234567890123456', '1.50'],
        ['Ink', 3, false, '', null, -2.5],
      ],
    });
    expect(result).toMatchObject({
      success: true,
      sheet: 'Sheet1',
      range: 'A1:F3',
      cellsWritten: 18,
      created: true,
    });
    expect(await rows()).toEqual([
      ['Item', 'Qty', 'Ok', 'Code', 'Id', 'Price'],
      ['Pen', 12, true, '00123', '1234567890123456', 1.5],
      ['Ink', 3, false, null, null, -2.5],
    ]);
  });

  it('keeps text as text when parseValues is false', async () => {
    await writeRange({ filePath: file, values: [['12', 'true']], parseValues: false });
    expect(await rows()).toEqual([['12', 'true']]);
  });

  it('refuses formulas unless allowed, without touching the file', async () => {
    await expect(writeRange({ filePath: file, values: [['=1+1']] })).rejects.toEqual(INVALID);
    expect(fs.existsSync(file)).toBe(false);
    await writeRange({ filePath: file, values: [['2', '=A1*2']], allowFormulas: true });
    expect(await rows()).toEqual([[2, '=A1*2']]);
    await expect(appendRows({ filePath: file, rows: [['=cmd']] })).rejects.toEqual(INVALID);
    expect(await rows()).toEqual([[2, '=A1*2']]);
  });

  it('writes at a start cell and into a new sheet, keeping the rest', async () => {
    await writeRange({ filePath: file, values: [['keep']] });
    const written = await writeRange({
      filePath: file,
      sheet: 'Second',
      startCell: 'B3',
      values: [['x']],
    });
    expect(written).toMatchObject({ range: 'B3:B3', created: false });
    expect((await listSheets({ filePath: file })).sheets).toEqual([
      { name: 'Sheet1', rows: 1, columns: 1, header: ['keep'] },
      { name: 'Second', rows: 3, columns: 2, header: [null, null] },
    ]);
    expect(await rows()).toEqual([['keep']]);
    expect(await rows({ sheet: 'second' })).toEqual([
      [null, null],
      [null, null],
      [null, 'x'],
    ]);
  });

  it('appends after the last row that holds data', async () => {
    await writeRange({ filePath: file, values: [['h'], ['1']] });
    const result = await appendRows({ filePath: file, rows: [['2'], ['3']] });
    expect(result).toMatchObject({ range: 'A3:A4', rowsAppended: 2 });
    expect(await rows()).toEqual([['h'], [1], [2], [3]]);
  });

  it('clears a cell with an empty string and shrinks the used range', async () => {
    await writeRange({ filePath: file, values: [['a', 'b']] });
    await writeRange({ filePath: file, startCell: 'B1', values: [['']] });
    expect((await listSheets({ filePath: file })).sheets[0]).toMatchObject({ columns: 1 });
  });

  it('reads a range and reports truncation', async () => {
    await writeRange({
      filePath: file,
      values: [
        ['1', '2'],
        ['3', '4'],
        ['5', '6'],
      ],
    });
    expect(await readRange({ filePath: file, range: 'B2:A1' })).toMatchObject({
      range: 'A1:B2',
      rows: [
        [1, 2],
        [3, 4],
      ],
      truncated: false,
    });
    expect(await readRange({ filePath: file, maxRows: 1 })).toMatchObject({
      range: 'A1:B1',
      rowCount: 1,
      truncated: true,
    });
    // Reading beyond the data does not change what the sheet uses.
    expect(await rows({ range: 'C9' })).toEqual([[null]]);
  });

  it('returns dates as ISO text and rich text as plain text', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.getCell('A1').value = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    sheet.getCell('A1').numFmt = 'yyyy-mm-dd hh:mm:ss';
    sheet.getCell('B1').value = { richText: [{ text: 'a' }, { text: 'b' }] };
    sheet.mergeCells('C1:D1');
    sheet.getCell('C1').value = 'merged';
    await workbook.xlsx.writeFile(file);
    expect(await rows()).toEqual([['2026-01-02T03:04:05', 'ab', 'merged']]);
  });

  it('rejects bad input', async () => {
    await writeRange({ filePath: file, values: [['a']] });
    const bad: [() => Promise<unknown>, unknown][] = [
      [() => readRange({ filePath: path.join(dir, 'a.csv') }), INVALID],
      [() => readRange({ filePath: '' }), INVALID],
      [() => readRange({ filePath: file, sheet: 'nope' }), INVALID],
      [() => readRange({ filePath: file, range: 'A0' }), INVALID],
      [() => readRange({ filePath: file, range: 'A1:B2:C3' }), INVALID],
      [() => readRange({ filePath: file, range: 'XFE1' }), INVALID],
      [() => readRange({ filePath: file, maxRows: 0 }), INVALID],
      [() => writeRange({ filePath: file, values: [] }), INVALID],
      [() => writeRange({ filePath: file, values: ['a'] }), INVALID],
      [() => writeRange({ filePath: file, values: [[{}]] }), INVALID],
      [() => writeRange({ filePath: file, values: [['x'.repeat(32768)]] }), INVALID],
      [() => writeRange({ filePath: file, sheet: 'a/b', values: [['a']] }), INVALID],
      [() => writeRange({ filePath: file, startCell: '1A', values: [['a']] }), INVALID],
      [
        () => listSheets({ filePath: path.join(dir, 'missing.xlsx') }),
        expect.objectContaining({ code: ErrorCode.FILE_NOT_FOUND }),
      ],
    ];
    for (const [call, error] of bad) {
      await expect(call()).rejects.toEqual(error);
    }
    expect(await rows()).toEqual([['a']]);
  });

  it('rejects a file that is not a workbook', async () => {
    fs.writeFileSync(file, 'not a zip');
    await expect(listSheets({ filePath: file })).rejects.toEqual(INVALID);
  });

  it('stays inside MATIMO_FILE_ROOTS', async () => {
    const inside = path.join(dir, 'inside');
    fs.mkdirSync(inside);
    process.env.MATIMO_FILE_ROOTS = inside;
    await expect(writeRange({ filePath: file, values: [['a']] })).rejects.toEqual(
      expect.objectContaining({ code: ErrorCode.POLICY_DENIED })
    );
    expect(fs.existsSync(file)).toBe(false);
  });

  it('declares approval on every tool, in both SDKs alike', () => {
    const root = path.resolve(__dirname, '../..');
    const python = path.resolve(
      root,
      '../../../python/packages/spreadsheet/src/matimo_spreadsheet/tools'
    );
    for (const name of fs.readdirSync(path.join(root, 'tools')).filter((n) => n !== 'shared')) {
      const read = (base: string) =>
        yaml.load(fs.readFileSync(path.join(base, name, 'definition.yaml'), 'utf8')) as Record<
          string,
          unknown
        >;
      const ours = read(path.join(root, 'tools'));
      const theirs = read(python);
      expect(ours.requires_approval).toBe(true);
      expect({ ...ours, execution: undefined }).toEqual({ ...theirs, execution: undefined });
    }
  });

  it('reports a workbook that cannot be saved', async () => {
    fs.writeFileSync(path.join(dir, 'blocked'), '');
    await expect(
      writeRange({ filePath: path.join(dir, 'blocked', 'a.xlsx'), values: [['x']] })
    ).rejects.toEqual(expect.objectContaining({ code: ErrorCode.EXECUTION_FAILED }));
  });

  it('says what went wrong and what to do in the message itself', async () => {
    await writeRange({ filePath: file, values: [['a']] });
    await writeRange({ filePath: file, sheet: '2026 Sales', values: [['b']] });
    await expect(readRange({ filePath: file, sheet: 'sales' })).rejects.toThrow(
      'Sheet not found. There is no sheet "sales". Sheets: "Sheet1", "2026 Sales". Use one of these names.'
    );
    await expect(writeRange({ filePath: file, values: [['x', '=A1']] })).rejects.toThrow(
      /Row 1, column 2 of values starts with =, so nothing was written\..*allowFormulas: true.*single quote/
    );
    await expect(readRange({ filePath: path.join(dir, 'data.csv') })).rejects.toThrow(
      /with the read tool/
    );
    await expect(
      appendRows({ filePath: path.join(dir, 'no.xlsx'), rows: [['x']] })
    ).rejects.toThrow(/File not found\..*spreadsheet_write_range to create/);
    await expect(readRange({ filePath: file, range: 'top' })).rejects.toThrow(
      /"top": Write a range/
    );
    await expect(readRange({ filePath: file, range: 'A0' })).rejects.toThrow(/Invalid range/);
  });

  it('reads whole columns, whole rows and a sheet named in the range', async () => {
    await writeRange({
      filePath: file,
      sheet: "Bob's data",
      values: [
        ['a', 'b', 'c'],
        ['1', '2', '3'],
        ['4', '5', '6'],
      ],
    });
    expect(await rows({ range: 'B:C' })).toEqual([
      ['b', 'c'],
      [2, 3],
      [5, 6],
    ]);
    expect(await rows({ range: '3:2' })).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(await rows({ range: "'Bob''s data'!$B$2:$B$3" })).toEqual([[2], [5]]);
    expect(await rows({ range: "Bob's data!A1", sheet: "bob's data" })).toEqual([['a']]);
    await expect(readRange({ filePath: file, range: 'Other!A1', sheet: 'Sheet1' })).rejects.toThrow(
      /Give one of them/
    );
  });

  it('says where to read on when it leaves rows out', async () => {
    await writeRange({ filePath: file, values: [['1'], ['2'], ['3'], ['4'], ['5']] });
    const first = await readRange({ filePath: file, maxRows: 2 });
    expect(first).toMatchObject({ totalRows: 5, truncated: true, nextRange: 'A3:A5' });
    const rest = await readRange({ filePath: file, range: first.nextRange });
    expect(rest.rows).toEqual([[3], [4], [5]]);
    expect(rest).not.toHaveProperty('nextRange');
    expect(rest).not.toHaveProperty('computed');
  });

  it('gives the value of a formula beside its text, with or without a stored one', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.addRow([2, { formula: 'A1*2', result: 4 }, { formula: 'A1*0', result: 0 }]);
    sheet.addRow([null, { formula: 'A1*3' }]);
    await workbook.xlsx.writeFile(file);
    const result = await readRange({ filePath: file });
    expect(result.rows).toEqual([
      [2, '=A1*2', '=A1*0'],
      [null, '=A1*3', null],
    ]);
    expect(result.computed).toEqual({ B1: 4, C1: 0, B2: 6 });
  });

  it('stores TRUE and False as booleans, and says when it adds a sheet', async () => {
    const created = await writeRange({ filePath: file, values: [['TRUE', 'False', '007']] });
    expect(created.sheetCreated).toBe(true);
    expect(await rows()).toEqual([[true, false, '007']]);
    const again = await writeRange({ filePath: file, values: [['x']] });
    expect(again.sheetCreated).toBe(false);
  });

  it("stores text after a leading ' as text, and keeps it text when written back", async () => {
    await writeRange({ filePath: file, values: [['comment']] });
    const added = await appendRows({ filePath: file, rows: [["'=HYPERLINK(1)"]] });
    expect(added.header).toEqual(['comment']);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(file);
    const cell = workbook.worksheets[0].getCell('A2');
    expect(cell.formula).toBeUndefined();
    expect(cell.value).toBe('=HYPERLINK(1)');
    const read = await readRange({ filePath: file });
    expect(read.rows).toEqual([['comment'], ["'=HYPERLINK(1)"]]);
    expect(read).not.toHaveProperty('computed');
    await writeRange({ filePath: file, values: read.rows });
    expect(await rows()).toEqual(read.rows);
  });

  it('places appended values under their headings', async () => {
    await writeRange({
      filePath: file,
      values: [
        ['Price', 'Item', 'Qty'],
        ['1', 'Pen', '2'],
      ],
    });
    await expect(appendRows({ filePath: file, rows: [['Ink', '4', '3']] })).rejects.toThrow(
      'This sheet has the headings "Price", "Item", "Qty".'
    );
    await appendRows({ filePath: file, columns: ['item', 'QTY '], rows: [['Ink', '4']] });
    expect((await rows())[2]).toEqual([null, 'Ink', 4]);
    await appendRows({ filePath: file, columns: [], rows: [['9', 'Pad', '1']] });
    expect((await rows())[3]).toEqual([9, 'Pad', 1]);
    const append = (columns: unknown, row: string[]) =>
      appendRows({ filePath: file, columns, rows: [row] });
    await expect(append(['Cost'], ['1'])).rejects.toThrow('No heading "Cost".');
    await expect(append(['Item', 'item'], ['1', '2'])).rejects.toThrow('Name each column once.');
    await expect(append(['Item'], ['1', '2'])).rejects.toThrow('Row 1 has 2 values for 1 columns.');
    await expect(append('Item', ['1'])).rejects.toThrow('columns is a list of headings.');
    expect(await rows()).toHaveLength(4);
  });

  it('accepts nothing over a cell that a merged range covers', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.getCell('A1').value = 'Draft';
    sheet.mergeCells('A1:C1');
    await workbook.xlsx.writeFile(file);
    const written = await writeRange({ filePath: file, values: [['Final', null, '']] });
    expect(written.cellsWritten).toBe(1);
    expect(await rows()).toEqual([['Final']]);
  });

  it('refuses to write inside a merged range, naming its first cell', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.getCell('A1').value = 'title';
    sheet.mergeCells('A1:B1');
    await workbook.xlsx.writeFile(file);
    await expect(writeRange({ filePath: file, startCell: 'B1', values: [['x']] })).rejects.toThrow(
      'B1 is merged into A1. Write to A1 instead.'
    );
    expect(await rows()).toEqual([['title']]);
  });
});
