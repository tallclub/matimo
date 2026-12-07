/**
 * Spreadsheet Append Rows tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_append_rows/executor.py
 */

import {
  findSheet,
  loadWorkbook,
  prepareRows,
  resolveWorkbookPath,
  saveWorkbook,
  usedExtent,
  writeRows,
} from '../shared/workbook.js';

interface Params {
  filePath: string;
  sheet?: string;
  rows: unknown;
  allowFormulas?: boolean;
  parseValues?: boolean;
}

export default async function appendRows(params: Params) {
  const resolved = resolveWorkbookPath(params.filePath);
  const rows = prepareRows(params.rows, 'rows', {
    allowFormulas: params.allowFormulas === true,
    parseValues: params.parseValues !== false,
  });
  const workbook = await loadWorkbook(resolved);
  const sheet = findSheet(workbook, params.sheet);
  const { range } = writeRows(sheet, { row: usedExtent(sheet).row + 1, column: 1 }, rows);
  await saveWorkbook(workbook, resolved);
  return {
    success: true,
    filePath: resolved,
    sheet: sheet.name,
    range,
    rowsAppended: rows.length,
  };
}
