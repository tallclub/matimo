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

    // Formulas are calculated at once, so the result can be checked without Excel.
    const totals = await run('spreadsheet_write_range', {
      filePath,
      sheet: 'Sales',
      startCell: 'D1',
      values: [['Total'], ['=B2*C2'], ['=B3*C3'], ['=B4*C4'], ['=SUM(D2:D4)']],
      allowFormulas: true,
    });
    console.info(`formulas calculated: ${JSON.stringify(totals.computed)}`);

    // A change that breaks a formula is reported.
    const broken = await run('spreadsheet_write_range', {
      filePath,
      sheet: 'Sales',
      startCell: 'E1',
      values: [['Share of first'], ['=D5/(B4-B4)']],
      allowFormulas: true,
    });
    console.info(`formulaErrors: ${JSON.stringify(broken.formulaErrors)}`);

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
