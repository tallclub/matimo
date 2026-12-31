# Matimo examples

Runnable examples for the Matimo OSS SDKs, in Python and TypeScript.
Each pair shows the same governed-write story in both languages:

| Example | What it shows |
| --- | --- |
| `approval/` | A risky write (`issue_refund`, `requires_approval: true`) is held for a human who sees the exact arguments. Denied = never executes. Approved = executes exactly as shown. A routine read passes with no approval. Every decision lands in a hash-chained audit log, verified at the end. |
| `mcp/` | The same tools exposed by a Matimo MCP server over stdio. A real MCP client connects; approval for the risky write is asked of the human behind the client via MCP elicitation, so the model cannot approve its own call. Skills are listed as MCP resources (`skills://...`). |
| `meta-tools/` | An agent proposes a new tool (`github_user_lookup`). It is validated, created as a draft that cannot run, the creator cannot approve its own tool, a different human admin approves it (HMAC-signed manifest), and only then does it execute — still approval-gated on every call. |
| `skills/` | The 7 bundled `SKILL.md` playbooks, semantic search over them, approval-gated creation of a new skill, reload, and the next agent finding and loading it by search. |

## Run them

### Python (3.10+)

```bash
cd examples/python
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt   # matimo[mcp]==0.5.0

python approval/demo.py
python mcp/demo_mcp.py
python meta-tools/demo_meta_tools.py
python skills/demo_skills.py
```

### TypeScript (Node 22.19+)

```bash
cd examples/typescript
npm install                       # matimo@0.5.0, tsx, typescript

npm run approval
npm run mcp
npm run meta-tools
npm run skills
npm run typecheck
```

Each script prints what the agent, Matimo, the human approver, and the
(mock) billing system do, asserts the expected outcome, and exits
non-zero if reality disagrees.

## Honesty notes — what is real, what is mocked

- **Matimo itself is real.** These scripts run the published
  `matimo==0.5.0` (PyPI) / `matimo@0.5.0` (npm) packages. They were
  verified against 0.5.0; when 0.5.1 is published, bump the pins in
  `python/requirements.txt` and `typescript/package.json`.
- **Billing tools are local mocks.** `get_order_status` and
  `issue_refund` are function tools in each example's `tools/`
  directory. No network, no credentials, no real refund. The mock
  ledger (`ledger.json`, written next to the script) is how you can
  see a denied write truly never executed.
- **Human decisions are scripted** (deny, then approve) so the
  examples are repeatable. In production the approval callback is
  your Slack / dashboard / CLI prompt, and in the MCP example a
  person clicks in their MCP client (Claude Desktop, Cursor, ...).
  The callback/elicitation receives the exact call arguments either
  way.
- **The meta-tools example calls the real public GitHub API**
  (read-only `GET https://api.github.com/users/octocat`), so it
  needs network access and is subject to unauthenticated rate
  limits. It writes the created tool, approval manifest, and (in
  `skills/`) a real `SKILL.md` to disk next to the script; those
  generated files are git-ignored and recreated on each run.
- **No platform-only features are shown.** Shadow Mode /
  observe-only, the Slack approval channel, and the dashboard are
  Matimo.ai platform features, not OSS, and do not appear here.
  There is also no OSS MCP *client* for governing third-party MCP
  servers: in `mcp/`, Matimo is the server and your agent/client
  connects to it.
- **MCP approval uses elicitation, with HITL quarantine off.** The
  MCP servers are configured with `enable_hitl=False` /
  `enableHITL: false`: with HITL quarantine on and no `on_hitl` /
  `onHITL` callback, high-risk MCP calls are denied before the
  elicitation approval is ever asked (verified on 0.5.0).
- **Known 0.5.0 caveat (meta-tools):** editing an approved
  agent-created tool's YAML on disk is not rejected on reload in
  0.5.0; it executes toward the new URL after a generic per-call
  approval that does not show the change. Treat approval as
  governing creation, not as tamper-proofing the file afterwards,
  until that is fixed.
