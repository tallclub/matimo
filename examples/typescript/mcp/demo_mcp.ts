/**
 * Matimo MCP example — real MCP client <-> Matimo MCP server over stdio.
 *
 * A routine MCP read passes instantly. A risky MCP write (refund) makes
 * Matimo ask the human behind the MCP client via elicitation, showing the
 * exact arguments. Deny blocks it; approve executes it. Skills are also
 * exposed as MCP resources (skills://...).
 *
 * Run:  npm install && npm run mcp   (matimo@0.5.0)
 * Billing tools in ./tools are local mocks (no network, no credentials).
 * The human's elicitation answers are scripted here (deny, then approve);
 * in Claude Desktop / Cursor a person clicks.
 */
import assert from "node:assert";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const decisions = [false, true];

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content as
    | Array<{ text?: string }>
    | undefined;
  return content?.[0]?.text ?? "";
}

async function main(): Promise<void> {
  const ledger = join(HERE, "ledger.json");
  rmSync(ledger, { force: true });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(HERE, "mcp_server.ts")],
    cwd: join(HERE, ".."),
  });
  const client = new Client(
    { name: "matimo-example-client", version: "0.0.0" },
    { capabilities: { elicitation: {} } },
  );
  // The human behind the MCP client. Matimo sends this prompt; the
  // client renders it, with the exact arguments.
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    const message = request.params.message;
    console.log(`[human]    elicitation: ${message.split("\n")[0]}`);
    const args = JSON.parse(message.split("Arguments:", 2)[1]);
    const shown = Object.entries(args)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(", ");
    console.log(`[human]    arguments: ${shown}`);
    const decision = decisions.shift() ?? false;
    console.log(`[human]    decision: ${decision ? "APPROVE" : "DENY"}`);
    return { action: "accept" as const, content: { approve: decision } };
  });

  await client.connect(transport);
  try {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).join(", ");
    console.log(`[client]   list_tools -> ${names}`);
    assert.ok(names.includes("issue_refund"));

    console.log("[agent]    -> get_order_status(order_id='ord_4821')");
    let result = await client.callTool({
      name: "get_order_status",
      arguments: { order_id: "ord_4821" },
    });
    let data = JSON.parse(textOf(result));
    console.log(`[mcp]      status=${data.status} total_usd=${data.total_usd}`);
    assert.equal(data.status, "delivered");

    console.log(
      "[agent]    -> issue_refund(amount_usd=1850, destination_card='..4242')",
    );
    result = await client.callTool({
      name: "issue_refund",
      arguments: {
        order_id: "ord_4821",
        amount_usd: 1850,
        destination_card: "..4242",
      },
    });
    console.log(`[mcp]      error: ${textOf(result).replace(/^Error: /, "")}`);
    const issued: unknown[] = existsSync(ledger)
      ? JSON.parse(readFileSync(ledger, "utf8"))
      : [];
    console.log(`[billing]  refunds actually issued: ${issued.length}`);
    assert.equal(issued.length, 0, "denied write must never execute");

    console.log(
      "[agent]    -> issue_refund(amount_usd=42, destination_card='..1005')",
    );
    result = await client.callTool({
      name: "issue_refund",
      arguments: {
        order_id: "ord_4821",
        amount_usd: 42,
        destination_card: "..1005",
      },
    });
    data = JSON.parse(textOf(result));
    console.log(
      `[billing]  executed: refund_id=${data.refund_id} status=${data.status}`,
    );
    assert.equal(data.status, "issued");

    const resources = await client.listResources();
    const uris = resources.resources.map((r) => r.uri);
    console.log(`[client]   list_resources -> ${uris.length} skills`);
    console.log(`[mcp]      ${uris[0]}, ${uris[5]}, ...`);
    assert.ok(uris.length >= 7);
  } finally {
    await client.close();
  }
  console.log("[matimo]   Governed MCP writes. Humans on boundaries.");
}

await main();
