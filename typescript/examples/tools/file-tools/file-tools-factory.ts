/**
 * File and code tools, called directly. Needs no API key.
 *
 *   pnpm file-tools:factory
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-file-tools-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  const run = async (tool: string, params: Record<string, unknown>) =>
    (await matimo.execute(tool, params)) as Record<string, any>;

  try {
    const app = path.join(dir, 'src', 'app.js');
    await run('write', {
      filePath: app,
      content: "const retries = 1;\nsetInterval(() => console.log('tick'), 100);\n",
    });
    console.info('write: created src/app.js');

    const edited = await run('edit', {
      filePath: app,
      operation: 'replace_text',
      oldText: 'const retries = 1;',
      newText: 'const retries = 3;',
    });
    console.info(`edit replace_text: ${edited.replacements} replacement`);

    const found = await run('find_files', { pattern: '*.js', directory: dir });
    console.info(`find_files: ${found.files.join(', ')}`);

    const notebook = path.join(dir, 'notes.ipynb');
    await run('write', {
      filePath: notebook,
      content: JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
    });
    const cells = await run('notebook_edit', {
      filePath: notebook,
      operation: 'insert',
      cellIndex: 0,
      cellType: 'code',
      source: 'print("hello")',
    });
    console.info(`notebook_edit: ${cells.cellCount} cell`);

    const started = await run('execute_start', {
      command: `"${process.execPath}"`,
      args: [app],
      cwd: dir,
    });
    let output = '';
    while (!output) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      output = (await run('execute_output', { processId: started.processId })).stdout;
    }
    console.info(`execute_output: ${output.split('\n')[0]}`);
    const stopped = await run('execute_stop', { processId: started.processId });
    console.info(`execute_stop: stopped=${stopped.stopped}`);
  } finally {
    // Stops anything still running before the folder is removed.
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
