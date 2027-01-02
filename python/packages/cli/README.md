# matimo-cli

> Command-line interface for [Matimo](https://matimo.dev) - tool package manager & MCP server launcher.

[![PyPI](https://img.shields.io/pypi/v/matimo-cli)](https://pypi.org/project/matimo-cli/)
[![Docs](https://img.shields.io/badge/docs-matimo.dev-blue)](https://matimo.dev/docs/)

---

## Installation

```bash
pip install matimo-cli
# or with uv
uv add matimo-cli
```

---

## Commands

### `matimo install` - Install provider packages

```bash
matimo install slack github gmail         # install specific providers
```

### `matimo list` - List available tools

```bash
matimo list                               # all loaded tools
```

### `matimo search` - Search for tools

```bash
matimo search email                       # text search over tool names + descriptions
matimo search "send message"
```

### `matimo mcp` - Start MCP server

Serve all loaded tools over the [Model Context Protocol](https://matimo.dev/docs/mcp-server/) so Claude Desktop, Cursor, or any MCP client can access them.

```bash
matimo mcp                                # start on stdio (default)
matimo mcp --transport http --port 3000   # start as HTTP server
```

**Claude Desktop `claude_desktop_config.json`:**
```json
{
  "mcpServers": {
    "matimo": {
      "command": "matimo",
      "args": ["mcp"]
    }
  }
}
```

### `matimo doctor` - Diagnose your setup

Diagnose a Matimo project, not just the runtime:

- **config** — `policy.yaml` discovery, unknown keys, and policy gaps (legacy
  governance, wildcard domains/credentials, `DELETE` allowed, HITL threshold
  above medium, command/function tools allowed, missing `matimo_` namespace)
- **tools** — every project tool definition (`tools/`, `matimo-tools/`, or
  `--tools <dir>`): schema, duplicate names, missing `risk`, missing credential
  env vars, and medium+ writes that would run unasked
- **reviewer** — whether a human reviewer is wired (`on_approval`/`on_hitl` in
  source), `MATIMO_AUTO_APPROVE` / `MATIMO_APPROVED_PATTERNS` bypasses, and
  `MATIMO_APPROVAL_SECRET`
- **audit** — audit log chain verification and chain-head anchor presence (an
  unanchored log can be tail-truncated undetectably)
- **runtime** — Python version and installed `matimo-*` packages

```bash
matimo doctor                              # inspect the current directory
matimo doctor --root ./app --strict --json # CI gate: exit 1 on warnings too
matimo doctor --policy ./policy.yaml --tools ./tools --audit-log ./logs/matimo-audit.jsonl
```

Exit code is 1 when any check errors (or warns, with `--strict`). `--json`
emits the structured report with stable check ids (`tools.approval-gap`,
`reviewer.on-hitl-missing`, `audit.unanchored`, …).

### `matimo demo` - Zero-credential governance demo

Local mock tools and a scripted approver (both labelled in the output)
run through the real policy engine — a low-risk read flows, a $1,850
refund is held for approval and denied before the handler runs, and the
corrected $42 refund is approved and executes. No API keys, no network.

```bash
matimo demo              # human-readable walkthrough
matimo demo --json       # machine-readable result
```

### `matimo simulate` - Replay recorded calls against a candidate policy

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

### `matimo review` - Review agent-created tool definitions

Operates on the current directory (or `$MATIMO_TOOL_DIR`), not an arbitrary path argument:

```bash
matimo review list                        # list approved tools and HITL-pending ones
matimo review approve my_tool             # approve a pending tool
matimo review reject my_tool              # reject/revoke a tool
```

`review` works on one directory that holds both the agent-created tools (`<dir>/<tool>/definition.yaml`) and the approval manifest (`<dir>/.matimo-approvals.json`): the current directory, or `MATIMO_TOOL_DIR`. For your app to see a CLI approval:

- set `approvalDir` (`approval_dir`) in the app to that same directory, and
- use the same `MATIMO_APPROVAL_SECRET` in the CLI and the app (`approve` refuses to run without it).

`approve` sets `status: approved` in the YAML and signs it; reload the app's tools afterwards. `list` shows the tools the manifest records as approved, and those held as pending by HITL quarantine on reload. Inside a running agent, `matimo_approve_tool` does the same job with the app's own manifest.

---

## Configuration

The CLI reads configuration entirely from environment variables - there is no
`.matimo.yaml` config file:

```bash
export MATIMO_LOG_LEVEL=info        # silent | error | warn | info | debug
export MATIMO_LOG_FORMAT=json       # json | simple
export MATIMO_APPROVED_PATTERNS="get_*,list_*"  # tools that never ask for approval
```

---

## Documentation

- [CLI Guide](https://github.com/tallclub/matimo/blob/main/python/packages/cli/README.md)
- [MCP Guide](https://matimo.dev/docs/mcp-server/)
- [Getting Started](https://matimo.dev/docs/getting-started/quick-start/)

---

## Links

- **PyPI:** https://pypi.org/project/matimo-cli/
- **Docs:** https://matimo.dev/docs/
- **GitHub:** https://github.com/tallclub/matimo

