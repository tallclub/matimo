/**
 * Matimo MCP template client.
 *
 * Spawns server.ts over stdio, lists its tools, then makes two scripted
 * calls (MOCK LLM, labelled: no model is invoked — the calls are what a
 * model behind an MCP client would emit).
 *
 *   1. calculator   — low risk, runs unasked
 *   2. issue_refund — requires approval; this client registers no
 *                     elicitation handler, so Matimo fails closed and the
 *                     refund never runs
 *
 * To approve for real, register an elicitation handler that asks your user,
 * or connect a client that supports elicitation (e.g. Claude Desktop).
 *
 * Run: npm install && npm start
 */
import path from "path";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const transport = new StdioClientTransport({
  command: "npx",
  args: ["tsx", path.join(here, "server.ts")],
});
const client = new Client({ name: "matimo-template-client", version: "0.1.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(
  `MCP tools: ${tools
    .map((t) => t.name)
    .sort()
    .join(", ")}`,
);

console.log("Mock LLM call 1: calculator (low risk, runs unasked)");
const calc = await client.callTool({
  name: "calculator",
  arguments: { operation: "add", a: 40, b: 2 },
});
console.log(`   -> ${JSON.stringify(calc.content)}`);

console.log(
  "Mock LLM call 2: issue_refund $1,850 (needs approval, no elicitation handler)",
);
const refund = await client.callTool({
  name: "issue_refund",
  arguments: { customer_id: "cus_123", amount_usd: 1850 },
});
console.log(
  `   -> isError=${refund.isError} ${JSON.stringify(refund.content)}`,
);

await client.close();
