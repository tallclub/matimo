/**
 * OpenAI's built-in web search next to Matimo tools.
 *
 *   OPENAI_API_KEY=sk-... pnpm web-search:openai
 *
 * The search runs on OpenAI's side: it does NOT go through Matimo, so there is no approval,
 * policy check or Matimo log for it. The file the agent writes does go through Matimo, and you
 * approve it. Without a terminal, it is refused. OpenAI bills web searches separately.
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-web-search-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: approve });
  const tools = matimo.listTools().filter((tool: ToolDefinition) => tool.name === 'write');

  const agent = createAgent({
    model: new ChatOpenAI({ model: 'gpt-4o-mini', useResponsesApi: true }),
    // The second entry is the provider's own tool; the rest are Matimo's.
    tools: [...(await convertToolsToLangChain(tools, matimo)), { type: 'web_search' }] as never,
  });

  const task =
    'Search the web for the latest Node.js LTS release line. ' +
    `Save a two-line note with the source link to ${path.join(dir, 'note.md')}.`;

  try {
    const result = await agent.invoke({ messages: [{ role: 'user', content: task }] });
    // OpenAI asks that sources are shown to users as clickable links.
    const sources = new Set<string>();
    for (const message of result.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content as { annotations?: { url?: string }[] }[]) {
        for (const note of block.annotations ?? []) if (note.url) sources.add(note.url);
      }
    }
    console.info(`\n${result.messages[result.messages.length - 1]?.text}`);
    if (sources.size) console.info(`\nSources:\n${[...sources].join('\n')}`);
    const note = path.join(dir, 'note.md');
    if (fs.existsSync(note)) console.info(`\nnote.md:\n${fs.readFileSync(note, 'utf8')}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
