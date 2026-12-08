/**
 * Spreadsheet Append Rows tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_append_rows/executor.py
 */

import {
  columnOrder,
  commitRows,
  findSheet,
  headerRow,
  loadWorkbook,
  oneAtATime,
  placeUnder,
  prepareRows,
  readWorkbook,
  resolveWorkbookPath,
  usedExtent,
} from '../shared/workbook.js';

interface Params {
  filePath: string;
  sheet?: string;
  rows: unknown;
  columns?: unknown;
  allowFormulas?: boolean;
  parseValues?: boolean;
}

export default async function appendRows(params: Params) {
  const resolved = resolveWorkbookPath(params.filePath);
  return oneAtATime(resolved, () => apply(params, resolved));
}

async function apply(params: Params, resolved: string) {
  const rows = prepareRows(params.rows, 'rows', {
    allowFormulas: params.allowFormulas === true,
    parseValues: params.parseValues !== false,
  });
  const data = readWorkbook(resolved);
  const workbook = await loadWorkbook(resolved, data);
  const sheet = findSheet(workbook, params.sheet);
  const header = headerRow(sheet);
  const order = columnOrder(header, params.columns);
  const { cellsWritten: _, ...written } = await commitRows({
    resolved,
    data,
    workbook,
    sheet: sheet.name,
    start: { row: usedExtent(sheet).row + 1, column: 1 },
    rows: order ? placeUnder(rows, order) : rows,
    growTables: true,
  });
  return {
    success: true,
    filePath: resolved,
    sheet: sheet.name,
    ...written,
    rowsAppended: rows.length,
    header,
  };
}
