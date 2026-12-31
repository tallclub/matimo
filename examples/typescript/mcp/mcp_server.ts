/**
 * Matimo MCP server (stdio) exposing the mock billing tools.
 *
 * Run via demo_mcp.ts, or point any MCP client (Claude Desktop, Cursor)
 * at:  npx tsx mcp_server.ts
 * Approval for requires_approval tools is asked of the human behind the
 * MCP client via MCP elicitation — the model cannot approve its own call.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MCPServer } from "matimo";

const HERE = dirname(fileURLToPath(import.meta.url));

const server = new MCPServer({
  transport: "stdio",
  toolPaths: [join(HERE, "tools")],
  autoDiscover: false,
  // NOTE: enableHITL stays false here. With HITL quarantine on and no
  // onHITL callback, high-risk calls are denied before the MCP
  // elicitation approval is ever asked (verified on 0.5.0).
  policyConfig: { enableHITL: false, allowFunctionTools: true },
});
await server.start();
