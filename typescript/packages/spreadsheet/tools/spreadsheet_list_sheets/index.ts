/**
 * Spreadsheet List Sheets tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_list_sheets/executor.py
 */

import { loadWorkbook, resolveWorkbookPath, usedExtent } from '../shared/workbook.js';

export default async function listSheets(params: { filePath: string }) {
  const resolved = resolveWorkbookPath(params.filePath);
  const workbook = await loadWorkbook(resolved);
  const sheets = workbook.worksheets.map((sheet) => {
    const extent = usedExtent(sheet);
    return { name: sheet.name, rows: extent.row, columns: extent.column };
  });
  return { success: true, filePath: resolved, sheets };
}
