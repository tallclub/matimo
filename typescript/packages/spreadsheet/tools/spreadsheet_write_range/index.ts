/**
 * Spreadsheet Write Range tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_write_range/executor.py
 */

import fs from 'fs';
import ExcelJS from 'exceljs';
import {
  checkSheetName,
  loadWorkbook,
  parseCell,
  prepareRows,
  resolveWorkbookPath,
  saveWorkbook,
  writeRows,
} from '../shared/workbook.js';

interface Params {
  filePath: string;
  sheet?: string;
  startCell?: string;
  values: unknown;
  allowFormulas?: boolean;
  parseValues?: boolean;
}

export default async function writeRange(params: Params) {
  const resolved = resolveWorkbookPath(params.filePath);
  // Check every value before touching the file.
  const rows = prepareRows(params.values, 'values', {
    allowFormulas: params.allowFormulas === true,
    parseValues: params.parseValues !== false,
  });
  const start = parseCell(params.startCell || 'A1');
  const created = !fs.existsSync(resolved);
  const workbook = created ? new ExcelJS.Workbook() : await loadWorkbook(resolved);

  const wanted = params.sheet ? String(params.sheet) : '';
  let sheet = wanted
    ? workbook.worksheets.find((s) => s.name.toLowerCase() === wanted.toLowerCase())
    : workbook.worksheets[0];
  const sheetCreated = !sheet;
  if (!sheet) {
    const name = wanted || 'Sheet1';
    checkSheetName(name);
    sheet = workbook.addWorksheet(name);
  }

  const written = writeRows(sheet, start, rows);
  await saveWorkbook(workbook, resolved);
  return {
    success: true,
    filePath: resolved,
    sheet: sheet.name,
    ...written,
    created,
    sheetCreated,
  };
}
