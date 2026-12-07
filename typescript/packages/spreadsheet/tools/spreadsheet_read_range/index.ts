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
  parseRange,
  resolveWorkbookPath,
  storedResult,
  usedExtent,
  type CellValue,
  type Range,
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
    throw invalid('Invalid maxRows', {
      maxRows,
      reason: `maxRows is a whole number from 1 to ${MAX_ROWS}. To read further, give a range.`,
    });
  }
  const resolved = resolveWorkbookPath(params.filePath);
  const asked: Range | undefined = params.range ? parseRange(String(params.range)) : undefined;
  if (
    asked?.sheet &&
    params.sheet &&
    asked.sheet.toLowerCase() !== String(params.sheet).toLowerCase()
  ) {
    throw invalid('Invalid range', {
      range: params.range,
      reason: `The range names the sheet "${asked.sheet}" and sheet names "${params.sheet}". Give one of them.`,
    });
  }
  const workbook = await loadWorkbook(resolved);
  const sheet = findSheet(workbook, params.sheet || asked?.sheet);

  const extent = usedExtent(sheet);
  const start = { row: asked?.startRow ?? 1, column: asked?.startColumn ?? 1 };
  const end = { row: asked?.endRow ?? extent.row, column: asked?.endColumn ?? extent.column };

  const wanted = Math.max(end.row - start.row + 1, 0);
  const width = Math.max(end.column - start.column + 1, 0);
  if (width > MAX_CELLS) {
    throw invalid('Range is too wide', {
      columns: width,
      maxCells: MAX_CELLS,
      reason: `The range has ${width} columns. Ask for fewer.`,
    });
  }
  const count = width === 0 ? 0 : Math.min(wanted, maxRows, Math.floor(MAX_CELLS / width));
  const rows: CellValue[][] = [];
  const computed: Record<string, CellValue> = {};
  for (let r = start.row; r < start.row + count; r++) {
    const row: CellValue[] = [];
    // findCell does not create cells that are not there, unlike getCell.
    for (let c = start.column; c <= end.column; c++) {
      const cell = sheet.findCell(r, c);
      row.push(cell ? cellValue(cell) : null);
      const result = cell ? storedResult(cell) : null;
      if (result !== null) computed[address({ row: r, column: c })] = result;
    }
    rows.push(row);
  }

  const truncated = count < wanted;
  return {
    success: true,
    filePath: resolved,
    sheet: sheet.name,
    range: count
      ? `${address(start)}:${address({ row: start.row + count - 1, column: end.column })}`
      : '',
    rows,
    rowCount: rows.length,
    totalRows: wanted,
    truncated,
    ...(truncated
      ? {
          nextRange: `${address({ row: start.row + count, column: start.column })}:${address(end)}`,
        }
      : {}),
    ...(Object.keys(computed).length ? { computed } : {}),
  };
}
