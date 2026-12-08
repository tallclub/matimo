/**
 * Spreadsheet tools with a person approving each call. Needs no API key.
 *
 *   pnpm spreadsheet:approval
 *
 * Without a terminal every call is refused, so nothing is written. To approve in advance, for
 * example in CI: MATIMO_APPROVED_PATTERNS="spreadsheet_*" pnpm spreadsheet:approval
 *
 * Everything happens in a temporary folder.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import fs from 'fs';
import os from 'os';
import path from 'path';
import * as readline from 'readline/promises';
import { MatimoInstance, type ApprovalRequest } from '@matimo/core';

async function approve(request: ApprovalRequest): Promise<boolean> {
  console.info(`\nApproval required: ${request.toolName} ${JSON.stringify(request.params)}`);
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('Approve? [y/N] ');
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-spreadsheet-approval-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: approve });

  /** The result, or undefined when the call was refused or failed. */
  const run = async (tool: string, params: Record<string, unknown>): Promise<any> => {
    try {
      const result = (await matimo.execute(tool, params)) as any;
      if (result.success === false) throw new Error(result.error);
      console.info(`${tool}: done ${JSON.stringify(result).slice(0, 160)}`);
      return result;
    } catch (error) {
      console.info(`${tool}: not done. ${(error as Error).message}`);
      return undefined;
    }
  };

  try {
    const filePath = path.join(dir, 'sales.xlsx');
    await run('spreadsheet_write_range', {
      filePath,
      sheet: 'Sales',
      values: [
        ['Item', 'Qty'],
        ['Pen', 12],
      ],
    });
    await run('spreadsheet_append_rows', {
      filePath,
      sheet: 'Sales',
      rows: [['Ink', 3]],
      columns: ['Item', 'Qty'],
    });
    await run('spreadsheet_list_sheets', { filePath });
    await run('spreadsheet_read_range', { filePath, sheet: 'Sales' });
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
