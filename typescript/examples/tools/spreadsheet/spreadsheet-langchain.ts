/**
 * A LangChain agent that works on a spreadsheet with Matimo's spreadsheet tools.
 *
 *   OPENAI_API_KEY=sk-... pnpm spreadsheet:langchain
 *
 * The agent is confined to a temporary folder, and you approve each call, reads included.
 * Without a terminal, every call is refused.
 */

import 'dotenv/config';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as readline from 'readline/promises';
import { createAgent } from 'langchain';
import { ChatOpenAI } from '@langchain/openai';
import {
  MatimoInstance,
  convertToolsToLangChain,
  type ApprovalRequest,
  type ToolDefinition,
} from '@matimo/core';

const TOOLS = [
  'spreadsheet_list_sheets',
  'spreadsheet_read_range',
  'spreadsheet_write_range',
  'spreadsheet_append_rows',
  'spreadsheet_format',
];

async function approve(request: ApprovalRequest): Promise<boolean> {
  console.info(`\nApproval required: ${request.toolName} ${JSON.stringify(request.params)}`);
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('Approve? [y/N] ');
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.error('Set OPENAI_API_KEY in .env');
    process.exitCode = 1;
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-spreadsheet-agent-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const previous = process.cwd();
  // Make the starting workbook, then hand every later call to a person.
  const setup = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  await setup.execute('spreadsheet_write_range', {
    filePath: path.join(dir, 'sales.xlsx'),
    sheet: 'Sales',
    values: [
      ['Item', 'Units'],
      ['Pen', '12'],
      ['Ink', '3'],
      ['Pad', '7'],
    ],
  });
  await setup.close();
  const task = [
    `The workbook is ${path.join(dir, 'sales.xlsx')}.`,
    '1. Find which item sold the most units.',
    "2. Add one row for a new item, 'Clip', with 5 units.",
    "3. In the row below the data, write 'Total' and a formula that adds up the units.",
    '4. Give the heading row a colour, keep it in view and fit the column widths.',
    'Report what you found and changed, with the total the tool calculated.',
  ].join('\n');

  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: approve });
  const tools = matimo.listTools().filter((tool: ToolDefinition) => TOOLS.includes(tool.name));
  // Models often send a bare file name, so work inside the allowed folder. This comes after
  // init, which looks for tool packages from the current folder.
  process.chdir(dir);
  const agent = createAgent({
    model: new ChatOpenAI({ model: 'gpt-4o-mini' }),
    tools: (await convertToolsToLangChain(tools, matimo)) as never,
  });

  try {
    const result = await agent.invoke({ messages: [{ role: 'user', content: task }] });
    console.info(`\n${String(result.messages[result.messages.length - 1]?.content)}`);
  } finally {
    await matimo.close();
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
    console.info(
      '\nFiles in the folder:',
      files.filter((f) => f.isFile()).map((f) => f.name)
    );
    process.chdir(previous); // Windows cannot remove the current folder
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
