# Matimo CLI

Matimo is AI agent governance from ROAIQ: an agent's tool calls are checked against policy, and risky ones can be held for human approval before they run. Matimo OSS lives at [matimo.dev](https://matimo.dev) and the hosted platform at [matimo.ai](https://matimo.ai). Matimo is not Matomo (web analytics) or marimo (Python notebooks).

Command-line tool for managing Matimo tool packages and discovering available tools.

## Installation

```bash
npm install -g @matimo/cli
```

Or use directly with npx:

```bash
npx @matimo/cli@latest list
npx @matimo/cli@latest search
```

## Commands

### `matimo list`

List all installed Matimo tool packages.

```bash
matimo list
```

Output:
```
📦 Installed Matimo Packages:

  📍 @matimo/slack
     Slack workspace tools
     Tools: slack-send-message, slack-list-channels, slack_send_channel_message, ...

  📍 @matimo/github
     GitHub repository and issue management tools
     Tools: github-create-issue, github-list-repositories, github-get-issue, ...

  📍 @matimo/gmail
     Gmail email tools
     Tools: gmail-send-email, gmail-list-messages, gmail-create-draft, ...

Total: 3 packages installed
```

**Use when:** You want to see all installed tool packages and a preview of available tools.

### `matimo install [package...]`

Install one or more tool packages from npm.

```bash
# Install a single package
matimo install slack

# Install multiple packages
matimo install github notion hubspot

# Install specific version
matimo install slack@0.5.0
```

The CLI automatically resolves `{package}` to `@matimo/{package}` and installs from npm.

**Examples:**

```bash
# Install Slack tools
matimo install slack
# → Installs @matimo/slack

# Install GitHub and Notion
matimo install github notion
# → Installs @matimo/github and @matimo/notion

# See what's available
matimo search email
```

**Next Steps:**

After installation, you can use auto-discovery in your code:

```typescript
import { MatimoInstance } from 'matimo';

const matimo = await MatimoInstance.init({ autoDiscover: true });

// New tools are automatically available!
const result = await matimo.execute('slack-send-message', {
  channel: '#general',
  text: 'Hello from Matimo!'
});
```

### `matimo search [query]`

Search the provider packages by name and description. Inside the Matimo repository it searches the workspace packages; elsewhere it searches the `@matimo/*` packages installed in `node_modules`, so install a package before searching its tools.

```bash
# Search for email tools
matimo search email

# Search for a specific package
matimo search github

# Search for Slack tools
matimo search slack
```

Output:
```
Results for "email":

  📍 @matimo/gmail
     Gmail email tools
     Tools: gmail-send-email, gmail-list-messages, gmail-create-draft, ...

  📍 @matimo/mailchimp
     Mailchimp email marketing tools
     Tools: mailchimp-send-campaign, mailchimp-add-list-member, ...
```

**Use when:** You want to find which installed package has a tool for a service. To see every package that exists, browse [npm](https://www.npmjs.com/org/matimo).

### `matimo mcp`

Start an MCP (Model Context Protocol) server exposing installed Matimo tools.

```bash
matimo mcp
matimo mcp --transport http --port 3000
```

### `matimo mcp setup`

Generate MCP client config for Claude Desktop / Cursor.

```bash
matimo mcp setup
```

### `matimo doctor`

Diagnose a Matimo project, not just the runtime:

- **config** — `policy.yaml` discovery, unknown keys, and policy gaps (legacy
  governance, wildcard domains/credentials, `DELETE` allowed, HITL threshold
  above medium, command/function tools allowed, missing `matimo_` namespace)
- **tools** — every project tool definition (`tools/`, `matimo-tools/`, or
  `--tools <dir>`): schema, duplicate names, missing `risk`, missing credential
  env vars, and medium+ writes that would run unasked
- **reviewer** — whether a human reviewer is wired (`onApproval`/`onHITL` in
  source), `MATIMO_AUTO_APPROVE` / `MATIMO_APPROVED_PATTERNS` bypasses, and
  `MATIMO_APPROVAL_SECRET`
- **audit** — audit log chain verification and chain-head anchor presence (an
  unanchored log can be tail-truncated undetectably)
- **runtime** — Node version and installed `@matimo/*` packages

```bash
matimo doctor                              # inspect the current directory
matimo doctor --root ./app --strict --json # CI gate: exit 1 on warnings too
matimo doctor --policy ./policy.yaml --tools ./tools --audit-log ./logs/matimo-audit.jsonl
```

Exit code is 1 when any check errors (or warns, with `--strict`). `--json`
emits the structured report with stable check ids (`tools.approval-gap`,
`reviewer.on-hitl-missing`, `audit.unanchored`, …).

### `matimo demo`

Zero-credential governance demo: local mock tools and a scripted approver
(both labelled in the output) run through the real policy engine — a
low-risk read flows, a $1,850 refund is held for approval and denied
before the handler runs, and the corrected $42 refund is approved and
executes. No API keys, no network.

```bash
npx matimo demo          # human-readable walkthrough
npx matimo demo --json   # machine-readable result
```

### `matimo simulate`

Replay recorded tool calls (JSON/JSONL) or an audit log against a candidate
`policy.yaml` and see what it would have done per call —
`would_allow` / `would_require_approval` / `would_block` — and where that
differs from the recorded decision. Nothing is executed. Audit logs need
`--tools <tools.json>` (events carry no tool definitions).

```bash
matimo simulate --calls calls.jsonl --policy policy.yaml
matimo simulate --calls audit.jsonl --tools tools.json --json
matimo simulate --calls calls.jsonl --policy policy.yaml --fail-on-change  # exit 2 if any decision changes
```

### `matimo review`

Review agent-created tools awaiting human approval.

```bash
matimo review list
matimo review approve my_tool
matimo review reject my_tool
```

`review` works on one directory that holds both the agent-created tools (`<dir>/<tool>/definition.yaml`) and the approval manifest (`<dir>/.matimo-approvals.json`): the current directory, or `MATIMO_TOOL_DIR`. For your app to see a CLI approval:

- set `approvalDir` (`approval_dir`) in the app to that same directory, and
- use the same `MATIMO_APPROVAL_SECRET` in the CLI and the app (`approve` refuses to run without it).

`approve` sets `status: approved` in the YAML and signs it; reload the app's tools afterwards. `list` shows the tools the manifest records as approved, and those held as pending by HITL quarantine on reload. Inside a running agent, `matimo_approve_tool` does the same job with the app's own manifest.

## Auto-Discovery

After installing packages with the CLI, use auto-discovery to automatically load them:

```typescript
import { MatimoInstance } from 'matimo';

// Discovers all installed @matimo/* packages
const matimo = await MatimoInstance.init({ autoDiscover: true });

// List all available tools
const tools = matimo.listTools();

// Execute any tool
const result = await matimo.execute('github-create-issue', {
  owner: 'tallclub',
  repo: 'matimo',
  title: 'My issue'
});
```

**How it works:**

1. CLI installs packages to `node_modules/@matimo/{provider}`
2. `MatimoInstance.init({ autoDiscover: true })` scans that directory
3. All tool definitions are loaded and registered automatically
4. Tools are ready to use via `matimo.execute()`

## Package Ecosystem

Matimo packages are published to npm with the `@matimo` scope:

- `@matimo/slack` - Slack workspace tools
- `@matimo/github` - GitHub repository tools
- `@matimo/gmail` - Gmail email tools
- `@matimo/hubspot` - HubSpot CRM tools
- `@matimo/mailchimp` - Mailchimp email marketing tools
- `@matimo/microsoft` - Microsoft Graph tools (mail, files, Teams, calendar, SharePoint)
- `@matimo/notion` - Notion workspace tools
- `@matimo/postgres` - PostgreSQL query tools
- `@matimo/twilio` - Twilio SMS/voice tools
- `@matimo/bruno` - Bruno API test collection tools
- `@matimo/composio` - Governed access to Composio's tool catalog

[Browse all Matimo packages](https://www.npmjs.com/search?q=%40matimo)

## Creating Tool Packages

Want to create your own tools? See the [Adding Tools to Matimo](https://github.com/tallclub/matimo/blob/main/docs/tool-development/ADDING_TOOLS.md) guide.

**Summary:** Create a package with YAML tool definitions and publish it to npm as `@matimo/{provider}`.

## Development

Build and test the CLI:

```bash
# Install deps
pnpm install

# Build
pnpm build

# Test
pnpm test

# Link locally for testing
pnpm link --global packages/cli
matimo list  # Test the command
```

## Help

Get help for any command:

```bash
matimo --help
matimo list --help
matimo search --help
```

## Examples

### Install and Use Slack Tools

```bash
# 1. Install
matimo install slack

# 2. Use in code
const { MatimoInstance } = require('matimo');

const matimo = await MatimoInstance.init({ autoDiscover: true });

const result = await matimo.execute('slack-send-message', {
  channel: '#general',
  text: 'Hello Slack!'
});
```

### Search and Install GitHub Tools

```bash
# 1. Search for GitHub tools
matimo search github

# 2. Install
matimo install github

# 3. Use
const matimo = await MatimoInstance.init({ autoDiscover: true });

const issue = await matimo.execute('github-create-issue', {
  owner: 'tallclub',
  repo: 'matimo',
  title: 'New feature'
});
```

### Install Multiple Packages

```bash
matimo install slack github gmail

# All three are now installed and auto-discoverable
const matimo = await MatimoInstance.init({ autoDiscover: true });

// Use any tool from any package
await matimo.execute('slack-send-message', {...});
await matimo.execute('github-create-issue', {...});
await matimo.execute('gmail-send-email', {...});
```

## Troubleshooting

### "Package not found" error

```bash
# Verify the package name (should be valid npm package)
npm search @matimo/slack

# Try installing with full name
npm install @matimo/slack
```

### Tools not showing in list

```bash
# Reinstall packages in current project
npm install @matimo/slack

# Verify they're installed
npm ls @matimo/slack

# Use auto-discovery in code
const matimo = await MatimoInstance.init({ autoDiscover: true });
```

### Need specific version?

```bash
matimo install slack@0.5.0
npm install @matimo/slack@1.2.0
```

## Support

- 📖 [Matimo Documentation](https://github.com/tallclub/matimo/blob/main/docs/index.md)
- 🛠️ [Tool Development Guide](https://github.com/tallclub/matimo/blob/main/docs/tool-development/ADDING_TOOLS.md)
- 💬 [GitHub Issues](https://github.com/tallclub/matimo/issues)
