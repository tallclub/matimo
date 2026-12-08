/**
 * A LangChain agent that works on files with Matimo's file and code tools.
 *
 *   OPENAI_API_KEY=sk-... pnpm file-tools:langchain
 *
 * The agent is confined to a temporary folder, and you approve each call, reads included
 * (only execute_output needs no approval). Without a terminal, every such call is refused.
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
  'find_files',
  'search',
  'read',
  'write',
  'edit',
  'notebook_edit',
  'execute_start',
  'execute_output',
  'execute_stop',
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-file-agent-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const previous = process.cwd();
  fs.writeFileSync(path.join(dir, 'config.js'), 'export const retries = 1;\n');
  fs.writeFileSync(
    path.join(dir, 'server.js'),
    "console.log('ready');\nsetInterval(() => {}, 1000);\n"
  );
  fs.writeFileSync(
    path.join(dir, 'notes.ipynb'),
    JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 })
  );
  const task = [
    `Work in the folder ${dir}.`,
    '1. Search the file contents for "retries" and change that setting to 3.',
    '2. Add a markdown cell to notes.ipynb saying what you changed.',
    `3. Start server.js in the background with the command "${process.execPath}", check that it prints ready, then stop it.`,
    'Report what you did.',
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
