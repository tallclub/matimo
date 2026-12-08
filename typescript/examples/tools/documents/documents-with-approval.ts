/**
 * Document, presentation and chart tools with a person approving each call. Needs no API key.
 *
 *   pnpm documents:approval
 *
 * Without a terminal every call is refused, so nothing is written. To approve in advance, for
 * example in CI: MATIMO_APPROVED_PATTERNS="*_create,document_replace_text,presentation_extract" pnpm documents:approval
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-documents-approval-'));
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
    await run('chart_create', {
      filePath: path.join(dir, 'sales.png'),
      chartType: 'bar',
      labels: ['Pen', 'Ink'],
      series: [[12, 3]],
    });
    const report = path.join(dir, 'report.docx');
    await run('document_create', { filePath: report, markdown: '# Sales\n\nDue next week.' });
    await run('document_replace_text', {
      filePath: report,
      oldText: 'next week',
      newText: 'on Friday',
    });
    const deck = path.join(dir, 'review.pptx');
    await run('presentation_create', {
      filePath: deck,
      slides: [{ title: 'Sales', bullets: ['Pens: 12', 'Ink: 3'] }],
    });
    await run('presentation_extract', { filePath: deck });
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
