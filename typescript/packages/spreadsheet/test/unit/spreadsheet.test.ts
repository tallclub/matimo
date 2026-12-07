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
      { name: 'Sheet1', rows: 1, columns: 1 },
      { name: 'Second', rows: 3, columns: 2 },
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
});
