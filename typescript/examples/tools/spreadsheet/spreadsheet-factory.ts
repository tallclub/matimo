/**
 * Spreadsheet tools, called directly. Needs no API key.
 *
 *   pnpm spreadsheet:factory
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-sheet-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  const run = async (tool: string, params: Record<string, unknown>) =>
    (await matimo.execute(tool, params)) as Record<string, any>;

  try {
    const filePath = path.join(dir, 'sales.xlsx');
    const written = await run('spreadsheet_write_range', {
      filePath,
      sheet: 'Sales',
      values: [
        ['Item', 'Qty', 'Price'],
        ['Pen', '12', '1.5'],
        ['Ink', '3', '4'],
      ],
    });
    console.info(`spreadsheet_write_range: wrote ${written.range}`);

    const added = await run('spreadsheet_append_rows', {
      filePath,
      sheet: 'Sales',
      rows: [['Pad', '2.25', '7']],
      columns: ['Item', 'Price', 'Qty'], // each value goes under its heading
    });
    console.info(`spreadsheet_append_rows: wrote ${added.range}`);

    const sheets = await run('spreadsheet_list_sheets', { filePath });
    console.info(`spreadsheet_list_sheets: ${JSON.stringify(sheets.sheets)}`);

    const read = await run('spreadsheet_read_range', { filePath, sheet: 'Sales', range: 'A1:C4' });
    console.info(`spreadsheet_read_range: ${JSON.stringify(read.rows)}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
