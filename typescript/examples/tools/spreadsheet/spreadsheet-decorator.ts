/**
 * Spreadsheet tools through the @tool decorator. Needs no API key.
 *
 *   pnpm spreadsheet:decorator
 *
 * @tool sends arguments in the order the tool definition lists its parameters.
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

/* eslint-disable @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance, setGlobalMatimoInstance, tool } from '@matimo/core';

class Workbook {
  // filePath, sheet, startCell, values
  @tool('spreadsheet_write_range')
  async write(
    filePath: string,
    sheet: string,
    startCell: string,
    values: string[][]
  ): Promise<any> {}

  @tool('spreadsheet_append_rows')
  async append(
    filePath: string,
    sheet: string,
    rows: string[][],
    columns: string[]
  ): Promise<any> {}

  @tool('spreadsheet_list_sheets')
  async sheets(filePath: string): Promise<any> {}

  @tool('spreadsheet_read_range')
  async read(filePath: string, sheet: string): Promise<any> {}
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-sheet-decorator-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  setGlobalMatimoInstance(matimo);
  const workbook = new Workbook();

  try {
    const filePath = path.join(dir, 'tasks.xlsx');
    await workbook.write(filePath, 'Tasks', 'A1', [
      ['Task', 'Done'],
      ['Draft', 'true'],
    ]);
    await workbook.append(filePath, 'Tasks', [['Review', 'false']], ['Task', 'Done']);
    console.info(`sheets: ${JSON.stringify((await workbook.sheets(filePath)).sheets)}`);
    console.info(`rows: ${JSON.stringify((await workbook.read(filePath, 'Tasks')).rows)}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
