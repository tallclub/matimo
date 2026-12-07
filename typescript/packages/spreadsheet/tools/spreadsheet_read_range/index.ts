/**
 * Spreadsheet Read Range tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_read_range/executor.py
 */

import {
  MAX_CELLS,
  address,
  cellValue,
  findSheet,
  invalid,
  loadWorkbook,
  parseCell,
  resolveWorkbookPath,
  usedExtent,
  type CellValue,
} from '../shared/workbook.js';

const MAX_ROWS = 5000;

interface Params {
  filePath: string;
  sheet?: string;
  range?: string;
  maxRows?: number;
}

export default async function readRange(params: Params) {
  const { maxRows = 200 } = params;
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS) {
    throw invalid('Invalid maxRows', { maxRows, reason: `1 to ${MAX_ROWS}` });
  }
  const resolved = resolveWorkbookPath(params.filePath);
  const workbook = await loadWorkbook(resolved);
  const sheet = findSheet(workbook, params.sheet);

  let start = { row: 1, column: 1 };
  let end = usedExtent(sheet);
  if (params.range) {
    const parts = String(params.range).split(':');
    if (parts.length > 2) throw invalid('Invalid range', { range: params.range });
    const first = parseCell(parts[0]);
    const second = parseCell(parts[parts.length - 1]);
    start = {
      row: Math.min(first.row, second.row),
      column: Math.min(first.column, second.column),
    };
    end = {
      row: Math.max(first.row, second.row),
      column: Math.max(first.column, second.column),
    };
  }

  const wanted = Math.max(end.row - start.row + 1, 0);
  const width = Math.max(end.column - start.column + 1, 0);
  if (width > MAX_CELLS)
    throw invalid('Range is too wide', { columns: width, maxCells: MAX_CELLS });
  const count = width === 0 ? 0 : Math.min(wanted, maxRows, Math.floor(MAX_CELLS / width));
  const rows: CellValue[][] = [];
  for (let r = start.row; r < start.row + count; r++) {
    const row: CellValue[] = [];
    // findCell does not create cells that are not there, unlike getCell.
    for (let c = start.column; c <= end.column; c++) {
      const cell = sheet.findCell(r, c);
      row.push(cell ? cellValue(cell) : null);
    }
    rows.push(row);
  }

  return {
    success: true,
    filePath: resolved,
    sheet: sheet.name,
    range: count
      ? `${address(start)}:${address({ row: start.row + count - 1, column: end.column })}`
      : '',
    rows,
    rowCount: rows.length,
    truncated: count < wanted,
  };
}
