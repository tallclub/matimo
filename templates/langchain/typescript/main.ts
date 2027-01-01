/**
 * Matimo + LangChain template (TypeScript).
 *
 * Matimo tools are converted to LangChain tools; every call still passes
 * Matimo policy (risk, approval) before it runs.
 *
 * MOCK LLM (labelled): no model is invoked. The two tool calls below are
 * scripted exactly as a model would emit them, so the template runs with no
 * API key. To go live, hand `tools` to your LangChain agent instead:
 *
 *   import { createAgent } from 'langchain';
 *   const agent = createAgent({ model: 'openai:gpt-4o-mini', tools });
 *   await agent.invoke({ messages: [{ role: 'user', content: '...' }] });
 *
 * Run: npm install && npm start
 */
import path from "path";
import { fileURLToPath } from "url";
import {
  MatimoInstance,
  convertToolsToLangChain,
  type ApprovalRequest,
} from "@matimo/core";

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

async function main(): Promise<void> {
  const matimo = await buildMatimo();
  const converted = await convertToolsToLangChain(matimo.listTools(), matimo);
  const tools = new Map(converted.map((t) => [t.name, t]));
  console.log(`LangChain tools: ${[...tools.keys()].sort().join(", ")}`);

  console.log("Mock LLM call 1: calculator (low risk, runs unasked)");
  console.log(
    `   -> ${JSON.stringify(await tools.get("calculator")!.invoke({ operation: "add", a: 40, b: 2 }))}`,
  );

  console.log(
    "Mock LLM call 2: issue_refund $1,850 (high risk, needs approval)",
  );
  try {
    const result = await tools
      .get("issue_refund")!
      .invoke({ customer_id: "cus_123", amount_usd: 1850 });
    console.log(`   -> ${JSON.stringify(result)}`);
  } catch (error) {
    // Approval denied surfaces as an error to the agent.
    console.log(
      `   -> blocked: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

await main();
