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
  openParts,
  parseRange,
  readWorkbook,
  resolveWorkbookPath,
  usedExtent,
  type CellValue,
  type Range,
} from '../shared/workbook.js';
import { calculatorOf, shown } from '../shared/calculate.js';
import { fromFileFormula } from '../shared/formula-parse.js';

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
  const data = readWorkbook(resolved);
  const workbook = await loadWorkbook(resolved, data);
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
  const formulas: { row: number; column: number }[] = [];
  for (let r = start.row; r < start.row + count; r++) {
    const row: CellValue[] = [];
    // findCell does not create cells that are not there, unlike getCell.
    for (let c = start.column; c <= end.column; c++) {
      const cell = sheet.findCell(r, c);
      row.push(cell ? cellValue(cell) : null);
      if (cell?.formula) formulas.push({ row: r, column: c });
    }
    rows.push(row);
  }

  // A formula comes back as text above; its value is calculated here and given beside it.
  const computed: Record<string, CellValue> = {};
  const notCalculated: Record<string, string> = {};
  if (formulas.length) {
    const file = await openParts(resolved, data);
    const calculator = calculatorOf(file);
    const parts = file.sheet(sheet.name);
    for (const { row, column } of formulas) {
      const formula = parts.formula(row, column);
      if (!formula) continue;
      rows[row - start.row][column - start.column] = `=${fromFileFormula(formula.text)}`;
      const result = calculator.evaluate(sheet.name, row, column);
      const where = address({ row, column });
      if ('unsupported' in result) {
        notCalculated[where] = result.unsupported;
        const stored = parts.value(row, column);
        if (stored !== null) computed[where] = shown(file, sheet.name, row, column, stored);
      } else {
        computed[where] = shown(file, sheet.name, row, column, result.value);
      }
    }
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
    ...(Object.keys(notCalculated).length ? { notCalculated } : {}),
  };
}
