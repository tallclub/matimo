/**
 * Matimo + OpenAI Agents SDK template (TypeScript).
 *
 * Each Matimo tool is wrapped in an Agents SDK `tool()` that routes through
 * `matimo.execute`, so policy and approval apply to every call the agent
 * makes. There is no Matimo OpenAI integration package to install — the
 * wrapper below is the whole integration, and it works for any tool name.
 *
 * MOCK LLM (labelled): no model is invoked. The tool calls are scripted
 * through each tool's `invoke`, exactly as the Runner would invoke them.
 * To go live (needs OPENAI_API_KEY):
 *
 *   import { run } from '@openai/agents';
 *   const result = await run(agent, 'Refund customer cus_123 $42');
 *   console.log(result.finalOutput);
 *
 * Run: npm install && npm start
 */
import path from "path";
import { fileURLToPath } from "url";
import { Agent, tool } from "@openai/agents";
import { z } from "zod";
import { MatimoInstance, type ApprovalRequest } from "@matimo/core";

const toolsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "tools",
);

/**
 * Scripted approver (labelled): denies refunds over $100, approves the rest.
 * Replace with a real human channel (Slack, email, your review UI) in
 * production — see the Slack approval handler in the Matimo docs.
 */
async function approve(request: ApprovalRequest): Promise<boolean> {
  const amount = Number(request.params.amount_usd ?? 0);
  const approved = amount <= 100;
  console.log(
    `   approval: ${request.toolName} $${amount.toFixed(2)} -> ${approved ? "approved" : "DENIED"}`,
  );
  return approved;
}

async function buildMatimo(): Promise<MatimoInstance> {
  return MatimoInstance.init({
    toolPaths: [toolsDir],
    autoDiscover: true,
    logLevel: "silent",
    onApproval: approve,
  });
}

function governedTools(matimo: MatimoInstance) {
  const calculator = tool({
    name: "calculator",
    description: 'Perform arithmetic, e.g. operation="add", a=40, b=2.',
    parameters: z.object({
      operation: z.string(),
      a: z.number(),
      b: z.number(),
    }),
    execute: async (input) =>
      JSON.stringify(await matimo.execute("calculator", input)),
  });

  const issueRefund = tool({
    name: "issue_refund",
    description: "Issue a customer refund. A human must approve every call.",
    parameters: z.object({
      customer_id: z.string(),
      amount_usd: z.number(),
    }),
    execute: async (input) => {
      try {
        return JSON.stringify(await matimo.execute("issue_refund", input));
      } catch (error) {
        // Surface Matimo's denial reason to the model instead of throwing.
        return `Blocked by Matimo policy: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
  });

  return [calculator, issueRefund];
}

async function main(): Promise<void> {
  const matimo = await buildMatimo();
  const tools = governedTools(matimo);
  const agent = new Agent({
    name: "Support agent",
    instructions: "Resolve support tickets. Refunds need human approval.",
    tools,
  });
  console.log(
    `Agent '${agent.name}' tools: ${tools.map((t) => t.name).join(", ")}`,
  );
  const byName = new Map(tools.map((t) => [t.name, t]));

  console.log("Mock LLM call 1: calculator (low risk, runs unasked)");
  console.log(
    `   -> ${await byName.get("calculator")!.invoke(undefined as never, JSON.stringify({ operation: "add", a: 40, b: 2 }))}`,
  );

  console.log(
    "Mock LLM call 2: issue_refund $1,850 (high risk, needs approval)",
  );
  console.log(
    `   -> ${await byName.get("issue_refund")!.invoke(undefined as never, JSON.stringify({ customer_id: "cus_123", amount_usd: 1850 }))}`,
  );
}

await main();
