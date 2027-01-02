# Matimo - Policy-Governed Tool Execution for AI Agents

Matimo is AI agent governance from ROAIQ: an agent's tool calls are checked against policy, and risky ones can be held for human approval before they run. Matimo OSS lives at [matimo.dev](https://matimo.dev) and the hosted platform at [matimo.ai](https://matimo.ai). Matimo is not Matomo (web analytics) or marimo (Python notebooks).

<p align="center">
  <img src="./docs/assets/logo.png" alt="Matimo Logo" width="300" />
</p>
<p align="center">
    <strong>A policy gate for agent tools. Meta-tools run under approval, not as an IQ boost.</strong>
</p>

<p align="center">
  <a href="https://github.com/tallclub/matimo/actions/workflows/ci.yml?branch=main"><img src="https://img.shields.io/github/actions/workflow/status/tallclub/matimo/ci.yml?branch=main&style=for-the-badge" alt="CI status"></a>
  <a href="https://www.npmjs.com/package/matimo"><img src="https://img.shields.io/npm/v/matimo.svg?style=for-the-badge" alt="npm version"></a>
  <a href="https://pypi.org/project/matimo/"><img src="https://img.shields.io/pypi/v/matimo.svg?style=for-the-badge" alt="PyPI version"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge" alt="MIT License"></a>
  <a href="https://www.python.org/"><img src="https://img.shields.io/badge/Python-3.11+-blue?style=for-the-badge" alt="Python"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19+-green?style=for-the-badge" alt="Node.js"></a>
  <a href="https://discord.gg/3JPt4mxWDV"><img src="https://img.shields.io/badge/Discord-Join%20Chat-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord"></a>
</p>

<p align="center">
  <a href="https://matimo.dev">Docs</a> ·
  <a href="#quick-start-no-api-keys-needed">Quick Start</a> ·
  <a href="./typescript/examples">Examples (TS)</a> ·
  <a href="./python/examples">Examples (Python)</a> ·
  <a href="https://discord.gg/3JPt4mxWDV">Community</a> ·
  <a href="https://colab.research.google.com/github/tallclub/matimo/blob/main/docs/notebooks/00_index.ipynb">Colab</a>
</p>

Matimo is a governance layer for the tools AI agents call. Define a tool once in YAML; run it from Python, TypeScript, LangChain, CrewAI or MCP. A policy engine sits between the agent and every tool: it classifies the call by risk (low, medium, high, critical), applies deterministic security rules, asks a human when the risk calls for it, and emits an audit event. That holds for built-in tools, third-party providers and tools an agent writes for itself.

<p align="center">
  <img src="./docs/assets/matimo-demo.svg" alt="Matimo holds a $1,850 agent refund for human approval, denies it, then approves a corrected $42 refund; a routine read passes unasked and the audit log verifies" width="900">
</p>

<p align="center"><em>Real run of Matimo OSS 0.5.0. Billing tools are local mocks and approver decisions are scripted; in production the approval callback is your Slack, dashboard or CLI prompt.</em></p>

## Who this is for

- **Agents that call external systems** (APIs, databases, email, shell) and need risk gates, human approval and an audit trail.
- **Teams on more than one framework**: one YAML tool definition runs from Python, TypeScript, LangChain, CrewAI and MCP, with the same policy everywhere.
- **Agents that grow their own tools at runtime**, without silently running untrusted code.

## Quick Start (no API keys needed)

**About 30 seconds · no API keys**

See governance work end to end first, one command, local mock tools and a
scripted approver (both labelled in the output), the real policy engine:

```bash
npx matimo demo        # TypeScript / Node
# or, with Python:  pip install matimo && matimo demo
```

A low-risk read runs immediately; a $1,850 refund is held for approval and
denied before the handler runs; the corrected $42 refund is approved and
executes. Add `--json` for machine-readable output.

`calculator` is built in and needs no credentials, so you can see a governed tool call working right away.

**Python** (3.11+)

```bash
pip install matimo
```

```python
import asyncio
from matimo import Matimo

async def main():
    matimo = await Matimo.init(auto_discover=True)
    print(await matimo.execute('calculator', {'operation': 'add', 'a': 5, 'b': 3}))
    print(await matimo.execute('calculator', {'expression': 'sqrt(16) + 2^3'}))

asyncio.run(main())
# {'result': 8.0, 'operation': 'add', ...}
# {'result': 12.0, 'operation': 'expression', ...}
```

**TypeScript** (Node 22.19+, ES modules)

```bash
npm install matimo
```

```typescript
import { MatimoInstance } from 'matimo';

const matimo = await MatimoInstance.init({ autoDiscover: true });
console.log(await matimo.execute('calculator', { operation: 'add', a: 5, b: 3 }));
console.log(await matimo.execute('calculator', { expression: 'sqrt(16) + 2^3' }));
```

> On first run you will see a `No MATIMO_APPROVAL_SECRET set` warning. It is harmless for local experiments; set a long random value before you rely on approvals (required when `NODE_ENV` or `MATIMO_ENV` is `production`).

### Next: your own tool, still no key

Most tools are one YAML file describing an HTTP call. This one calls the public JSONPlaceholder test API.

`tools/get_user/definition.yaml`

```yaml
name: get_user
description: Look up a user by id on the JSONPlaceholder test API
version: '1.0.0'
parameters:
  id: { type: number, required: true, description: 'User id (1-10)' }
execution:
  type: http
  method: GET
  url: 'https://jsonplaceholder.typicode.com/users/{id}'
```

```python
matimo = await Matimo.init('./tools')
user = await matimo.execute('get_user', {'id': 1})
print(user['name'], '-', user['email'])   # Leanne Graham - Sincere@april.biz
```

The policy engine rated that call (a plain `GET` is low risk) and let it through. The same definition works from TypeScript with `MatimoInstance.init('./tools')`; there the response body is in `result.data`.

### Then: real providers (these need API keys)

Provider packages wrap real services and need their own credentials in your environment (for example `SLACK_BOT_TOKEN`). Anything that writes is at least medium risk, so give the instance a reviewer for calls that must ask first.

```bash
pip install matimo-slack          # Python
npm install matimo @matimo/slack  # TypeScript
```

```python
async def on_approval(request) -> bool:
    return await confirm_with_user(request.tool_name, request.params)

matimo = await Matimo.init(auto_discover=True, on_approval=on_approval)
await matimo.execute('slack_send_channel_message', {'channel': '#general', 'text': 'Hello from Matimo!'})
```

Calls that need approval and have no reviewer are refused, not run. See the [Approval System](./docs/api-reference/APPROVAL-SYSTEM.md).

## How a call is governed

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./website/src/assets/diagrams/policy-gate-dark.svg">
    <img src="./website/src/assets/diagrams/policy-gate-light.svg" alt="The agent calls matimo.execute; the policy gate checks it (approval handler, content validator, risk classifier, integrity tracker, HMAC approval manifest) and only an allowed call reaches the tool executor." width="740">
  </picture>
</p>

| Risk | Typical shape | Behaviour |
|---|---|---|
| low | HTTP `GET` | runs |
| medium | HTTP `POST`, `PUT`, `PATCH` | asks a human before every call (secure mode; opt out per tool with `requires_approval: false`) |
| high | HTTP `DELETE`, shell commands, `requires_approval: true` | asks a human before every call |
| critical | arbitrary code, such as `execute` | blocked for agent-created tools; developer-authored `function` tools use their declared `risk:` |

Add an audit sink and every event goes to a hash-chained log in which an edit or deletion is detectable. Full reference: [Policy & Lifecycle](./docs/api-reference/POLICY_AND_LIFECYCLE.md).

## Meta-tools: agents that extend themselves, under control

Matimo ships 15 meta-tools (`matimo_validate_tool`, `matimo_create_tool`, `matimo_approve_tool`, `matimo_reload_tools`, `matimo_get_tool_status`, `matimo_create_skill`, and more). They are **not** a way to make a model smarter. They are a governed loop that lets an agent propose a new capability while a human and the policy engine stay in charge:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./website/src/assets/diagrams/agent-tool-lifecycle-dark.svg">
    <img src="./website/src/assets/diagrams/agent-tool-lifecycle-light.svg" alt="Agent tool lifecycle: validate, create a draft that asks a human, reload, approve with a human, then reload and use, where each call still asks a human." width="560">
  </picture>
</p>

<p align="center">
  <img src="./docs/assets/matimo-meta-tools.svg" alt="An agent creates a new tool with Matimo meta-tools: validated, created as a draft that cannot run, creator self-approval refused, a different human admin approves, then the tool executes against the real GitHub API still approval-gated per call" width="900">
</p>

<p align="center"><em>Real run of Matimo OSS 0.5.0; human approvals are scripted for repeatability. The created tool calls the real public GitHub API (read-only).</em></p>

<details>
<summary>Show the full create, approve and reload flow</summary>

```python
matimo = await Matimo.init(
    './agent-tools',
    auto_discover=True,
    untrusted_paths=['./agent-tools'],  # agent-written tools must pass the content rules
    on_approval=ask_reviewer,           # a human answers every call that needs approval
)

# 1. The agent writes a tool definition. It is saved as a draft.
await matimo.execute('matimo_create_tool', {
    'name': 'stripe_create_payment', 'yaml_content': yaml_content, 'target_dir': './agent-tools',
})
# 2. A human reviews the draft and approves it.
await matimo.execute('matimo_approve_tool',
    {'name': 'stripe_create_payment', 'tool_dir': './agent-tools'},
    context=PolicyContext(agent_id='reviewer', roles=['admin']))
# 3. Reload, then use it. Every call still asks the reviewer.
await matimo.execute('matimo_reload_tools', {})
```

</details>

**Governance in practice.** With `untrusted_paths` set, a tool the agent submits that tries to run code is rejected before it is saved:

```text
[critical] no-function-execution: Function execution tools are not permitted for untrusted sources
```

An agent-written HTTP tool, by contrast, is accepted as a `draft` in state `pending` and does nothing until a human approves it. Developer-authored tools in trusted paths, such as `calculator` above, run normally. The nine content rules are listed in [Policy & Lifecycle](./docs/api-reference/POLICY_AND_LIFECYCLE.md).

## Works with your stack

| You use | How | Docs |
|---|---|---|
| Python or TypeScript directly | `matimo.execute(name, params)` (factory) or the `@tool` decorator | [SDK patterns](./docs/user-guide/SDK_PATTERNS.md) |
| LangChain | `convert_tools_to_langchain` / `convertToolsToLangChain` | [LangChain](./docs/framework-integrations/LANGCHAIN.md) |
| CrewAI, Agno (Python) | `pip install "matimo[crewai]"`, `"matimo[agno]"` | [Python SDK](./python/README.md) |
| MCP clients (Claude Desktop, Cursor, Windsurf) | `npx matimo mcp`, stdio or Streamable HTTP | [MCP](./docs/MCP.md) |

Every integration goes through the same policy engine, so a rule you set once applies everywhere.

<p align="center">
  <img src="./docs/assets/matimo-mcp.svg" alt="Matimo governing MCP tool calls: a risky refund write is held for human approval via MCP elicitation showing exact arguments, denied, then a corrected call approved and executed; skills listed as MCP resources" width="900">
</p>

<p align="center"><em>Real MCP client talking to the Matimo MCP server over stdio. Billing tools are local mocks and elicitation answers are scripted; in Claude Desktop or Cursor a person clicks.</em></p>

## What's included

- **Policy engine**: risk classification, 9 content rules, per-call approval, HITL quarantine, HMAC-signed approvals, hash-chained audit log, policy hot-reload.
- **Core tools**: [files and code](./docs/api-reference/FILE_AND_CODE_TOOLS.md) (read, write, edit, search, find files, edit notebooks, run commands in the foreground or background), web fetch and scrape, file conversion and a calculator. The file and command tools ask for approval, reads included; only `execute_output` does not.
- **14 provider packages, 153 tools in total**: Slack, Gmail, GitHub, Notion, HubSpot, Postgres, Twilio, Mailchimp, Microsoft Graph, Bruno, plus governed-write-only Stripe, Shopify, Zendesk and Salesforce (every write risk-classified and approval-gated). Needs each provider's credentials.
- **Governed Composio catalog** (TypeScript only): 449 more tools routed through [Composio](https://composio.dev) with Matimo's policy and HITL on top. See [why](./typescript/packages/composio/README.md#-credit-where-its-due).
- **Skills**: `SKILL.md` knowledge files ([Agent Skills spec](https://agentskills.io)) with TF-IDF search and section loading. See [Skills](./docs/skills/SKILLS.md).
- **CLI** (`npm install -g @matimo/cli`): `matimo list`, `matimo search`, `matimo install`, `matimo mcp setup`.

The two SDKs aim for parity; the Composio catalog and a few instance methods are TypeScript-only (see [SDK.md](./docs/api-reference/SDK.md)).

<p align="center">
  <img src="./docs/assets/matimo-skills.svg" alt="Matimo skills: 7 bundled SKILL.md playbooks, semantic search finds the meta-tools lifecycle skill, creating a new refund-playbook skill is approval-gated, after reload the next agent finds and loads it" width="900">
</p>

<p align="center"><em>Real run of Matimo OSS 0.5.0: a new SKILL.md is created under approval, reloaded, and found by the next agent.</em></p>

**0.6.0** (one version for both SDKs): medium-risk writes now ask for approval by default, plus shadow mode, a policy simulator, async approvals and governed Stripe, Shopify, Zendesk and Salesforce writes. This changes behaviour, so read the [CHANGELOG](./CHANGELOG.md) before upgrading.

## Contributing

Contributions are welcome, and the easiest way in is a new provider or a new tool on an existing one.

- Start with [CONTRIBUTING.md](./CONTRIBUTING.md), which has a "Good First Contributions" section. Larger changes: open a [Discussion](https://github.com/tallclub/matimo/discussions) first.
- **Add a provider**: follow [Adding Tools](./docs/tool-development/ADDING_TOOLS.md). A provider is a package of YAML definitions plus one `SKILL.md`, so most need no code. We list community providers in the docs with you as maintainer.
- **Security issues**: please report privately, see [SECURITY.md](./SECURITY.md).
- Bugs and ideas: [Issues](https://github.com/tallclub/matimo/issues) · Chat: [Discord](https://discord.gg/3JPt4mxWDV).

From source:

```bash
git clone https://github.com/tallclub/matimo
cd matimo/typescript && pnpm install && pnpm build && pnpm test   # TypeScript
cd ../python && make install && make test                          # Python
```

## Documentation

[Getting Started](./docs/getting-started/) · [Python SDK](./python/README.md) · [API Reference](./docs/api-reference/SDK.md) · [Policy & Lifecycle](./docs/api-reference/POLICY_AND_LIFECYCLE.md) · [Skills](./docs/skills/SKILLS.md) · [Tool Development](./docs/tool-development/ADDING_TOOLS.md) · [Architecture](./docs/architecture/OVERVIEW.md) · [Roadmap](./docs/ROADMAP.md)

Want a hosted runtime with a visual builder on top of this governance layer? See [Matimo Workbench](https://matimo.ai).

## Acknowledgments

Broad integration coverage (Asana, Jira, Linear, Google Workspace, Microsoft 365 and more, 449 tools in all) is made possible today by [Composio](https://composio.dev), whose catalog `@matimo/composio` wraps with Matimo's policy engine, risk classification and HITL approval. We use it as a deliberate, temporary bridge while we grow native `@matimo/<provider>` packages for the highest-usage toolkits. See [the composio package README](./typescript/packages/composio/README.md#-credit-where-its-due) for the rationale.

## License

MIT © 2026 ROAIQ TECHNOLOGIES PRIVATE LIMITED

---

## Contributors

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->

<div align="left">
  <a href="https://github.com/tallclub"><img src="https://avatars.githubusercontent.com/u/112923179?v=4&s=60" width="60" height="60" style="border-radius:50%;margin:0 10px;" alt="tallclub" title="tallclub - Code 💻 Documentation 📖 Design 🎨 Review 👀 Ideas 🤔 Maintenance 🚧"/></a>
  <a href="https://github.com/Genmin"><img src="https://avatars.githubusercontent.com/u/90125084?v=4&s=60" width="60" height="60" style="border-radius:50%;margin:0 10px;" alt="Genmin" title="Genmin - Code 💻 Security 🛡️"/></a>
  <a href="https://github.com/marketcalls"><img src="https://avatars.githubusercontent.com/u/8728989?v=4&s=60" width="60" height="60" style="border-radius:50%;margin:0 10px;" alt="marketcalls" title="marketcalls - Code 💻 Documentation 📖"/></a>
  <a href="https://github.com/Nitjsefnie"><img src="https://avatars.githubusercontent.com/u/75166987?v=4&s=60" width="60" height="60" style="border-radius:50%;margin:0 10px;" alt="Peter Z" title="Peter Z (Nitjsefnie) - Code 💻 Tests ⚠️"/></a>
</div>

<!-- markdownlint-enable -->
<!-- prettier-ignore-end -->

<!-- ALL-CONTRIBUTORS-LIST:END -->

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=tallclub/matimo&type=Date)](https://star-history.com/#tallclub/matimo&Date)
