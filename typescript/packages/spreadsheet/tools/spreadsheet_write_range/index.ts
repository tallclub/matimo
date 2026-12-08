/**
 * Spreadsheet Write Range tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_write_range/executor.py
 */

import fs from 'fs';
import {
  blankWorkbook,
  checkSheetName,
  commitRows,
  loadWorkbook,
  oneAtATime,
  parseCell,
  prepareRows,
  readWorkbook,
  resolveWorkbookPath,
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
  return oneAtATime(resolved, () => apply(params, resolved));
}

async function apply(params: Params, resolved: string) {
  // Check every value before touching the file.
  const rows = prepareRows(params.values, 'values', {
    allowFormulas: params.allowFormulas === true,
    parseValues: params.parseValues !== false,
  });
  const start = parseCell(params.startCell || 'A1');
  const created = !fs.existsSync(resolved);
  const wanted = params.sheet ? String(params.sheet) : '';

  let data = created ? undefined : readWorkbook(resolved);
  const workbook = data ? await loadWorkbook(resolved, data) : undefined;
  const existing = wanted
    ? workbook?.worksheets.find((s) => s.name.toLowerCase() === wanted.toLowerCase())
    : workbook?.worksheets[0];
  const sheetCreated = !existing;
  const sheet = existing?.name ?? (wanted || 'Sheet1');
  if (sheetCreated) checkSheetName(sheet);
  data ??= await blankWorkbook(sheet);

  const written = await commitRows({
    resolved,
    data,
    workbook,
    sheet,
    start,
    rows,
    isNew: created,
  });
  return { success: true, filePath: resolved, sheet, ...written, created, sheetCreated };
}
