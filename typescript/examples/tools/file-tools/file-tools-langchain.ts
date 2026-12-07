/**
 * A LangChain agent that works on files with Matimo's file and code tools.
 *
 *   OPENAI_API_KEY=sk-... pnpm file-tools:langchain
 *
 * The agent is confined to a temporary folder, and you approve each call that changes or runs
 * something. Without a terminal, every such call is refused.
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

const TOOLS = ['find_files', 'search', 'read', 'write', 'edit', 'execute'];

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
  fs.writeFileSync(path.join(dir, 'config.js'), 'export const retries = 1;\n');

  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: approve });
  const tools = matimo.listTools().filter((tool: ToolDefinition) => TOOLS.includes(tool.name));
  const agent = createAgent({
    model: new ChatOpenAI({ model: 'gpt-4o-mini' }),
    tools: (await convertToolsToLangChain(tools, matimo)) as never,
  });

  try {
    const result = await agent.invoke({
      messages: [
        {
          role: 'user',
          content: `In ${dir}, find the file that sets retries, change it to 3, and tell me what you changed.`,
        },
      ],
    });
    console.info(`\n${String(result.messages[result.messages.length - 1]?.content)}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
