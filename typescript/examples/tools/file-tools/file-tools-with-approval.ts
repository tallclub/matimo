/**
 * File and code tools with a person approving each call. Needs no API key.
 *
 *   pnpm file-tools:approval
 *
 * Without a terminal every call is refused, so nothing is written. To approve in advance, for
 * example in CI: MATIMO_APPROVED_PATTERNS="write,edit,find_files,notebook_edit,execute_*" pnpm file-tools:approval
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-file-tools-approval-'));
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
    const app = path.join(dir, 'app.js');
    await run('write', {
      filePath: app,
      content: "setInterval(() => console.log('tick'), 100);\n",
    });
    await run('edit', {
      filePath: app,
      operation: 'replace_text',
      oldText: 'tick',
      newText: 'tock',
    });
    await run('find_files', { pattern: '*.js', directory: dir });
    const notebook = path.join(dir, 'notes.ipynb');
    await run('write', {
      filePath: notebook,
      content: JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
    });
    await run('notebook_edit', {
      filePath: notebook,
      operation: 'insert',
      cellIndex: 0,
      cellType: 'code',
      source: 'print("hello")',
    });
    const started = await run('execute_start', {
      command: `"${process.execPath}"`,
      args: [app],
      cwd: dir,
    });
    if (started) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Reading output needs no approval; starting and stopping do.
      await run('execute_output', { processId: started.processId });
      await run('execute_stop', { processId: started.processId });
    }
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
