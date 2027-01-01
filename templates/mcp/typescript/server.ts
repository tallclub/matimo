/**
 * Matimo MCP server (stdio) for the MCP template.
 *
 * Exposes the template tools (calculator, issue_refund, plus Matimo
 * meta-tools) to any MCP client. Approval-required tools ask the human
 * behind the client via MCP elicitation; a client with no elicitation
 * handler gets a fail-closed denial — there is no one to ask, so the call
 * does not run.
 *
 * Run standalone: npx tsx server.ts  (speaks MCP on stdio; no terminal UI)
 */
import path from "path";
import { fileURLToPath } from "url";
import { MCPServer } from "@matimo/core";

const toolsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "tools",
);

const server = new MCPServer({
  transport: "stdio",
  toolPaths: [toolsDir],
  autoDiscover: true,
});
await server.start();
