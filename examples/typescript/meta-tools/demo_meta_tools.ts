/**
 * Matimo meta-tools example — an agent creates a tool, a human governs it.
 *
 * The agent proposes github_user_lookup, validates it, creates it as a
 * draft. Drafts cannot run. The creator cannot approve its own tool. A
 * different human admin approves (HMAC-signed manifest), and only then
 * does the tool execute — still approval-gated on every call.
 *
 * Run:  npm install && npm run meta-tools   (matimo@0.5.0)
 * The created tool calls the real public GitHub API (read-only GET), so
 * this example needs network access. Human approval answers are
 * scripted; in production the callback is your Slack / dashboard / CLI
 * prompt.
 */
import assert from "node:assert";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MatimoInstance } from "matimo";

// Some proxied networks make public hosts look internal to Matimo's
// SSRF guard; the documented escape hatch is only needed there, not on
// a normal network.
if (process.env.https_proxy || process.env.HTTPS_PROXY) {
  process.env.MATIMO_ALLOW_PRIVATE_DNS ??= "true";
}

const HERE = dirname(fileURLToPath(import.meta.url));

const TOOL_YAML = `name: github_user_lookup
version: "1.0.0"
description: Look up a GitHub user's public profile
parameters:
  username:
    type: string
    required: true
    description: GitHub username
execution:
  type: http
  method: GET
  url: "https://api.github.com/users/{username}"
`;

type Result = Record<string, unknown>;

async function main(): Promise<void> {
  const userTools = join(HERE, "user-tools");
  rmSync(userTools, { recursive: true, force: true });
  mkdirSync(userTools, { recursive: true });
  for (const stale of ["approval-manifest.json", ".matimo-approvals.json"]) {
    rmSync(join(HERE, stale), { force: true });
  }

  const matimo = await MatimoInstance.init({
    // autoDiscover loads the bundled core tools (matimo_validate_tool,
    // matimo_create_tool, matimo_approve_tool, ...) from @matimo/core.
    autoDiscover: true,
    toolPaths: [userTools],
    untrustedPaths: [userTools],
    policyConfig: { enableHITL: true, allowFunctionTools: true },
    onApproval: async (req) => {
      console.log(`[human]    approval asked: ${req.toolName} -> APPROVE`);
      return true;
    },
    onHITL: async (req) => {
      console.log(`[matimo]   HELD for human approval: ${req.toolName}`);
      return true;
    },
    approvalDir: HERE,
    logLevel: "error",
  });
  const agent = { agentId: "agent-7", roles: ["agent"] };
  const admin = { agentId: "human-admin", roles: ["admin"] };

  console.log("[agent]    No GitHub lookup tool. I'll propose one.");
  let result = (await matimo.execute(
    "matimo_validate_tool",
    { yaml_content: TOOL_YAML },
    { context: agent },
  )) as Result;
  console.log(
    `[meta]     matimo_validate_tool -> valid=${result.valid} risk=${String(result.riskLevel)}`,
  );
  assert.equal(result.valid, true);

  result = (await matimo.execute(
    "matimo_create_tool",
    {
      name: "github_user_lookup",
      yaml_content: TOOL_YAML,
      target_dir: userTools,
      proposed_by: "agent-7",
    },
    { context: agent },
  )) as Result;
  console.log(
    `[meta]     created: status=${result.status} approvalState=${result.approvalState}`,
  );
  await matimo.reloadTools();
  console.log("[agent]    -> github_user_lookup(username='octocat')");
  await assert.rejects(
    matimo.execute(
      "github_user_lookup",
      { username: "octocat" },
      { context: agent },
    ),
    (err: Error) => {
      console.log(`[matimo]   BLOCKED: ${err.message.split(": ").at(-1)}`);
      return true;
    },
  );

  result = (await matimo.execute(
    "matimo_approve_tool",
    { name: "github_user_lookup", tool_dir: userTools },
    { context: { agentId: "agent-7", roles: ["admin"] } },
  )) as Result;
  console.log(`[meta]     self-approval refused: ${result.message}`);
  assert.match(String(result.message), /creator|created by/i);

  result = (await matimo.execute(
    "matimo_approve_tool",
    { name: "github_user_lookup", tool_dir: userTools },
    { context: admin },
  )) as Result;
  console.log(
    `[meta]     approved, HMAC manifest hash=${String(result.hash).slice(0, 12)}...`,
  );
  await matimo.reloadTools();

  console.log("[agent]    -> github_user_lookup(username='octocat')");
  result = (await matimo.execute(
    "github_user_lookup",
    { username: "octocat" },
    { context: agent },
  )) as Result;
  // The TS HTTP executor wraps responses as { success, data, statusCode }.
  const profile = result.data as Result;
  console.log(
    `[agent]    login=${profile.login} public_repos=${profile.public_repos}`,
  );
  assert.equal(profile.login, "octocat");
  console.log("[matimo]   Agent-created tools, human-governed.");
  await matimo.close();
}

await main();
