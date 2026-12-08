/**
 * A LangChain agent that writes a chart, a report and a short deck with Matimo's document tools.
 *
 *   OPENAI_API_KEY=sk-... pnpm documents:langchain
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
  'document_create',
  'document_replace_text',
  'chart_create',
  'presentation_create',
  'presentation_extract',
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-documents-agent-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const previous = process.cwd();
  const task = [
    `Work in the folder ${dir}. Units sold: Pen 12, Ink 3, Pad 7.`,
    '1. Create a bar chart of them as sales.png.',
    '2. Create report.docx with a short summary, the chart and a table of the numbers.',
    '3. Create review.pptx with a title slide and one slide showing the chart.',
    '4. Read review.pptx back and check its slide titles.',
    'Report which files you made.',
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
