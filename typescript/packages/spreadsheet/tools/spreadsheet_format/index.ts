/**
 * Spreadsheet Format tool
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/tools/spreadsheet_format/executor.py
 */

import { format, type FormatRequest } from '../shared/format.js';
import {
  findSheet,
  loadWorkbook,
  oneAtATime,
  openParts,
  readWorkbook,
  resolveWorkbookPath,
  saveBytes,
} from '../shared/workbook.js';

interface Params extends FormatRequest {
  filePath: string;
  sheet?: string;
}

export default async function formatSheet(params: Params) {
  const resolved = resolveWorkbookPath(params.filePath);
  return oneAtATime(resolved, async () => {
    const data = readWorkbook(resolved);
    const workbook = await loadWorkbook(resolved, data);
    const { name } = findSheet(workbook, params.sheet);
    const file = await openParts(resolved, data);
    const applied = format(file, file.sheet(name), params);
    saveBytes(await file.bytes(), resolved, data);
    return { success: true, filePath: resolved, sheet: name, ...applied };
  });
}
