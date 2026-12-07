/**
 * File and code tools through the @tool decorator. Needs no API key.
 *
 *   pnpm file-tools:decorator
 *
 * @tool sends arguments in the order the tool definition lists its parameters, so an unused
 * parameter in the middle is passed as undefined.
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

/* eslint-disable @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance, setGlobalMatimoInstance, tool } from '@matimo/core';

class Workspace {
  @tool('write')
  async write(filePath: string, content: string): Promise<any> {}

  // filePath, operation, content, startLine, endLine, backup, oldText, newText, replaceAll
  @tool('edit')
  async edit(
    filePath: string,
    operation: string,
    content: undefined,
    startLine: undefined,
    endLine: undefined,
    backup: boolean,
    oldText: string,
    newText: string
  ): Promise<any> {}

  @tool('find_files')
  async findFiles(pattern: string, directory: string): Promise<any> {}

  @tool('notebook_edit')
  async notebookEdit(
    filePath: string,
    operation: string,
    cellIndex: number,
    cellType: string,
    source: string
  ): Promise<any> {}

  @tool('execute_start')
  async start(command: string, args: string[], cwd: string): Promise<any> {}

  @tool('execute_output')
  async output(processId: string, since: number): Promise<any> {}

  @tool('execute_stop')
  async stop(processId: string): Promise<any> {}
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-file-decorator-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  setGlobalMatimoInstance(matimo);
  const workspace = new Workspace();

  try {
    const app = path.join(dir, 'app.js');
    await workspace.write(
      app,
      "const name = 'world';\nsetInterval(() => console.log('hello ' + name), 100);\n"
    );
    console.info('write: created app.js');

    const edited = await workspace.edit(
      app,
      'replace_text',
      undefined,
      undefined,
      undefined,
      false,
      "'world'",
      "'Matimo'"
    );
    console.info(`edit replace_text: ${edited.replacements} replacement`);

    console.info(`find_files: ${(await workspace.findFiles('*.js', dir)).files.join(', ')}`);

    const notebook = path.join(dir, 'notes.ipynb');
    await workspace.write(
      notebook,
      JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 })
    );
    const cells = await workspace.notebookEdit(notebook, 'insert', 0, 'markdown', '# Notes');
    console.info(`notebook_edit: ${cells.cellCount} cell`);

    const { processId } = await workspace.start(`"${process.execPath}"`, [app], dir);
    let output = '';
    while (!output) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      output = (await workspace.output(processId, 0)).stdout;
    }
    console.info(`execute_output: ${output.split('\n')[0]}`);
    console.info(`execute_stop: stopped=${(await workspace.stop(processId)).stopped}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
