# Matimo Python SDK - Examples

A standalone project demonstrating how to use the [Matimo Python SDK](https://github.com/tallclub/matimo/tree/main/python) with every supported integration pattern and provider.

> These examples mirror the TypeScript examples in [`typescript/examples/tools/`](../../typescript/examples/tools/) at full parity - plus Python-native advanced demos for policy, skills, meta-tools, and logging.

---

## Quick Start

```bash
# 1. Copy credentials template
cp .env.example .env
# Fill in your API keys in .env

# 2. Install dependencies
make install
# (requires uv - https://docs.astral.sh/uv/getting-started/installation/)

# 3. Run your first example
make slack-factory

# 4. Try Bruno API testing (no API key needed)
make bruno-complete

# 5. Run an advanced native demo (needs OPENAI_API_KEY)
make policy
make skills
make meta-flow

# 6. Governance and skills demos (no API key needed)
make approval-modes
make waiver-strict
make audit-log
make audit-anchor
make doctor
make response-size
make shadow-mode
make skills-registry
make logger-example
```

---

## Patterns

Examples are organized into three framework groups plus a set of advanced native demos:

| Group | Pattern | When to use |
|-------|---------|-------------|
| **native/** | Factory & Decorator | Simple scripts, CLIs, class-based agents - no LLM required |
| **native/policy/**, **native/skills/**, **native/meta_flow/** | Advanced LangChain ReAct demos | Full-featured policy, skills, and meta-tool lifecycle walkthroughs |
| **native/policy/\*_demo.py**, **native/skills/skills_registry_demo.py** | Plain SDK scripts, no LLM | Approval modes, audit log, response-size guardrail, skills registry |
| **langchain/** | LangChain ReAct | LLM-driven agents - model decides which tools to call |
| **crewai/** | CrewAI | Multi-agent workflows with role-based crews |
| **bruno/** | Bruno CLI testing | API collection lifecycle - create, run, inspect, import (no LLM needed for complete workflow) |

---

## Directory Structure

```
examples/
├── pyproject.toml              ← standalone project (declares matimo as a dep)
├── Makefile                    ← run any example with `make <target>`
├── .env.example                ← credential template - copy to .env
│
├── bruno/                      ← Bruno CLI API testing (no LLM needed for complete workflow)
│   ├── complete_workflow.py        ← 7 tools × 6 workflows: create, add, inspect, run, list, import ✅
│   └── crewai_agent.py             ← CrewAI agent autonomously driving Bruno tools ✅
│
├── native/                     ← Factory, Decorator, and advanced agent demos
│   │
│   ├── logger_example.py       ← Structured logging (no API key needed) ✅
│   │
│   ├── agents/
│   │   ├── factory_pattern_agent.py     ← LLM agent - factory pattern
│   │   └── decorator_pattern_agent.py   ← LLM agent - decorator pattern
│   │
│   ├── credentials/
│   │   └── credentials_example.py       ← Per-call credential overrides
│   │
│   ├── policy/
│   │   ├── policy_demo.py      ← 11-mission policy + HITL lifecycle demo ✅
│   │   ├── approval_modes_demo.py  ← who approves, secure vs legacy, HITL (no API key)
│   │   ├── audit_log_demo.py       ← hash-chained JSONL audit log (no API key)
│   │   └── response_size_demo.py   ← response-size guardrail (no API key)
│   │       # Covers: PolicyEngine, risk classification, draft/deprecated/blocked
│   │       # tools, content validator, approval workflows, hot-reload atomicity,
│   │       # programmatic policy checks, access control
│   │
│   ├── skills/
│   │   ├── skills_demo.py      ← 6-mission skills lifecycle demo ✅
│   │   └── skills_registry_demo.py ← register, mount, sections, prompt context (no API key)
│   │       # Covers: create SKILL.md via agent, list/read skills, apply guidelines,
│   │       # validate skills, get_skills_metadata(), semantic_search_skills(),
│   │       # build_relevant_skill_prompt() - progressive disclosure L1/L2
│   │
│   ├── meta_flow/
│   │   └── meta_tools_integration.py   ← 5-mission meta-tools lifecycle demo ✅
│   │       # Covers: matimo_create_tool, matimo_validate_tool, matimo_approve_tool,
│   │       # matimo_reload_tools, matimo_list_user_tools, matimo_get_tool_status,
│   │       # policy-blocked tools (shell/file-reader), full tool lifecycle end-to-end
│   │
│   ├── execute/
│   │   ├── execute_factory.py           ← Execute tools - factory pattern
│   │   └── execute_decorator.py         ← Execute tools - decorator pattern
│   │
│   ├── read/
│   │   ├── read_factory.py              ← File read tool
│   │   └── read_decorator.py
│   │
│   ├── edit/
│   │   ├── edit_factory.py              ← File edit tool
│   │   └── edit_decorator.py
│   │
│   ├── search/
│   │   ├── search_factory.py            ← Search tool
│   │   └── search_decorator.py
│   ├── file_tools/
│   │   ├── file_tools_factory.py        ← File and code tools
│   │   └── file_tools_decorator.py
│   │
│   ├── web/
│   │   ├── web_factory.py               ← Web fetch tool
│   │   └── web_decorator.py
│   │
│   ├── slack/
│   │   ├── slack_factory.py
│   │   └── slack_decorator.py
│   │
│   ├── github/
│   │   ├── github_factory.py
│   │   └── github_decorator.py
│   │
│   ├── gmail/
│   │   ├── gmail_factory.py
│   │   └── gmail_decorator.py
│   │
│   ├── notion/
│   │   ├── notion_factory.py
│   │   └── notion_decorator.py
│   │
│   ├── hubspot/
│   │   ├── hubspot_factory.py
│   │   └── hubspot_decorator.py
│   │
│   ├── mailchimp/
│   │   ├── mailchimp_factory.py
│   │   └── mailchimp_decorator.py
│   │
│   ├── postgres/
│   │   ├── postgres_factory.py
│   │   └── postgres_decorator.py
│   │
│   └── twilio/
│       ├── twilio_factory.py
│       └── twilio_decorator.py
│
├── langchain/              ← LangChain ReAct agent examples
│   ├── agents/
│   │   ├── langchain_agent.py             ← Generic multi-provider ReAct agent
│   │   └── langchain_skills_policy_agent.py  ← L1+L2 skills + policy-aware creation
│   ├── slack/
│   │   └── slack_langchain.py
│   ├── github/
│   │   ├── github_langchain.py
│   │   └── github_with_approval.py        ← HITL before mutations
│   ├── gmail/
│   │   └── gmail_langchain.py
│   ├── postgres/
│   │   ├── postgres_langchain.py
│   │   └── postgres_with_approval.py      ← LLM writes SQL, human approves
│   ├── notion/
│   │   └── notion_langchain.py
│   ├── hubspot/
│   │   └── hubspot_langchain.py
│   ├── mailchimp/
│   │   └── mailchimp_langchain.py
│   ├── twilio/
│   │   └── twilio_langchain.py
│   ├── read/
│   │   └── read_langchain.py
│   ├── search/
│   │   └── search_langchain.py
│   ├── execute/
│   │   └── execute_langchain.py
│   ├── edit/
│   │   └── edit_langchain.py
│   ├── file_tools/
│   │   └── file_tools_langchain_agent.py
│   └── web/
│       └── web_langchain.py
│
└── crewai/                 ← CrewAI multi-agent examples
    ├── file_tools/
    │   └── file_tools_crewai.py
    ├── agents/
    │   ├── crewai_agent.py           ← Single-agent CrewAI with Matimo tools
    │   └── multi_agent_crew.py       ← Multi-agent crew orchestration
    ├── slack/
    │   └── slack_crewai.py
    ├── github/
    │   └── github_crewai.py
    ├── gmail/
    │   └── gmail_crewai.py
    ├── notion/
    │   └── notion_crewai.py
    ├── hubspot/
    │   └── hubspot_crewai.py
    ├── mailchimp/
    │   └── mailchimp_crewai.py
    ├── postgres/
    │   └── postgres_crewai.py
    └── twilio/
        └── twilio_crewai.py
```

---

## Bruno CLI API Testing

The `bruno/` folder contains two standalone examples for the **`@matimo/bruno`** provider (7 tools):

### `bruno/complete_workflow.py` - All 7 Tools (no API key needed)

6 workflows covering the full Bruno collection lifecycle:

| Workflow | What it shows |
|----------|---------------|
| 1 | `bruno_create_collection` - creates directory + `bruno.json` |
| 2 | `bruno_add_request` × 4 - adds GET / POST / PUT / DELETE requests |
| 3 | `bruno_get_collection_info` - reads collection structure and request list |
| 4 | `bruno_run_collection` - executes all requests via `bru run` |
| 5 | `bruno_run_request` - runs a single named request |
| 6 | `bruno_import_openapi` + `bruno_list_collections` - OpenAPI import + discovery |

```bash
make bruno-complete
# or directly:
uv run python bruno/complete_workflow.py
```

### `bruno/crewai_agent.py` - CrewAI Agent (needs OPENAI_API_KEY)

A CrewAI researcher-then-executor crew that autonomously:
1. Creates a Bruno collection
2. Adds 4 HTTP requests (GET/POST/PUT/DELETE)
3. Inspects the collection
4. Runs all tests
5. Debugs a single request
6. Imports from a public OpenAPI spec

```bash
make bruno-crewai
# or directly:
uv run python bruno/crewai_agent.py
```

---

## Advanced Native Demos

These three demos (plus the logger) are full-featured walkthroughs designed to be studied end-to-end. They use real LangChain ReAct loops - not mocks - and verify each step programmatically.

### `native/policy/policy_demo.py` - Policy Engine & HITL Lifecycle

11 missions covering the complete policy lifecycle:

| Mission | What it shows |
|---------|--------------|
| 1 | Auto-approve safe HTTP tool - `weather_fetch` created and reloaded |
| 2 | Domain restriction - tool blocked by `allowed_domains` policy config |
| 3 | Content validation - SSRF-blocked URL pattern caught by `content-validator` |
| 4 | Default policy - deprecated tool always blocked |
| 5 | Risk classification - `classify_risk()` returns `high` for shell + network tools |
| 6 | Full lifecycle with calculator - create → approve → reload → execute |
| 7 | Draft tool allowed outside production environment |
| 8 | Draft tool blocked in `environment="prod"` |
| 9 | Policy tier query - `get_tier_for_tool()` returns `approval-required` |
| 10 | Hot-reload atomicity - malformed YAML triggers rollback; good tools survive |
| 11 | Approval state tracking - `tool_status` reports `approved` vs `pending` |

Phase 3 closes with programmatic checks (no agent): `DefaultPolicyEngine`, `classify_risk()`, `validate_tool_content()`, approval manifest inspection.

### `native/skills/skills_demo.py` - Skills Lifecycle

6 missions + Phase 4 progressive disclosure:

| Mission | What it shows |
|---------|--------------|
| 1 | Agent creates `code-review` SKILL.md via `matimo_create_skill` |
| 2 | Agent lists available skills via `matimo_list_skills` |
| 3 | Agent reads skill + applies code-review guidelines to a Python snippet |
| 4 | Agent creates `security-checklist` skill |
| 5 | Agent validates both skills via `matimo_validate_skill` |
| 6 | Agent applies all available skills to a combined review |

Phase 4 (no agent): `Matimo.init(skill_paths=[...])` → `get_skills_metadata()` (Level 1) → `semantic_search_skills()` (TF-IDF ranked) → `build_relevant_skill_prompt()` (Level 2, ready-to-inject string).

### `native/meta_flow/meta_tools_integration.py` - Meta-Tools Lifecycle

5 missions covering the full tool creation lifecycle:

| Mission | What it shows |
|---------|--------------|
| 1 | `weather_fetch` - safe HTTP GET: validate → create → reload → you approve → reload |
| 2 | `shell_exec` - command type blocked by policy (expect WARN) |
| 3 | `file_reader` - `cat` command blocked by policy (expect WARN) |
| 4 | `user_lookup` + `github_stars` - two safe tools, full lifecycle |
| 5 | List all created tools, execute one |

Phase 3 closes with disk verification (`definition.yaml` exists per tool) and a mission results table.

### Governance demos (no API key needed)

Plain SDK scripts that write throwaway tools to a temp directory, so they run anywhere. Each mirrors a TypeScript example in `typescript/examples/tools/policy/` or `skills/`.

| Script | What it shows |
|--------|---------------|
| `native/policy/approval_modes_demo.py` | Which tools ask on every call (`definition_requires_approval`, secure vs legacy); no callback fails closed; instance vs per-call `on_approval`; `requires_approval: false`; `governance_mode="legacy"`; HITL quarantine with `hitl_min_risk_level`; a function tool reading `context.policy_context` |
| `native/policy/audit_log_demo.py` | `on_event` + `audit_sink=JsonlFileSink(...)`; `tool:executed`, `tool:execution_failed`, `tool:approval_granted`/`_denied`; `verify_audit_log()` before and after an edit; a reopened sink continuing the chain; `redact_secrets()` |
| `native/policy/response_size_demo.py` | `default_max_response_size` vs `output_schema.max_response_size`; how a list result is cut down with a truncation marker |
| `native/policy/shadow_mode_demo.py` | `enforcement="shadow"`: allowed calls execute for real, approval-required and policy-denied calls are withheld and returned as shadow decisions, no approver is asked, every decision lands in the audit log with redacted params |
| `native/policy/diff_preview_undo_demo.py` | `preview:`/`undo:` declarations, the diff in the approval request, `preview()`, `execute_tracked()`, gated once-only `undo()` |
| `native/policy/delegation_idempotency_demo.py` | Attenuated `delegate()` grants, widening refusal, idempotency-key replay and conflict |
| `native/skills/skills_registry_demo.py` | `register_skill()`, `add_skill_path()` + `reload_skills()`, `get_skill_sections()`, `get_skill_content(SkillContentOptions(sections=...))`, `build_skill_prompt_context()`, `default_skill_write_dir` and the `skill:created` event |

The policy demos call the public JSONPlaceholder test API, which only pretends to delete.

### `native/logger_example.py` - Structured Logging

No API key needed. 6 sections:

```
1. Simple text format  → setup_logger(level='debug', log_format='simple')
2. JSON format         → setup_logger(level='info', log_format='json')
3. Global singleton    → get_global_matimo_logger() / set_global_matimo_logger()
4. SDK logger          → Matimo.init(log_level='debug') → matimo._logger
5. Level filtering     → setup_logger(level='warn')  [debug/info suppressed]
6. Silent mode         → setup_logger(level='silent') [for tests]
```

---

## All Make Targets

```bash
make help              # Show all available targets

# ── Bruno CLI API Testing ──────────────────────────────────────────
make bruno-complete    # 7 tools × 6 workflows (no API key needed)
make bruno-crewai      # CrewAI agent driving Bruno tools (needs OPENAI_API_KEY)

# ── Advanced Native Demos (requires OPENAI_API_KEY) ──
make policy           # Policy + HITL lifecycle (11 missions)
make skills           # Skills lifecycle + progressive disclosure (6 missions)
make meta-flow        # Meta-tools lifecycle (5 missions)

# ── Governance and skills demos (no API key needed) ──
make approval-modes   # Who approves, secure vs legacy mode, HITL, policy context
make audit-log        # Hash-chained JSONL audit log, verify_audit_log, redact_secrets
make shadow-mode      # enforcement="shadow": observe decisions, withhold risky calls
make response-size    # Response-size guardrail and truncation marker
make skills-registry  # register_skill, add_skill_path, sections, prompt context
make logger-example   # Structured logging

# ── Generic Framework Agents ──
make agent-langchain   # Multi-provider LangChain ReAct agent
make agent-crewai      # Multi-provider CrewAI crew

# ── Slack ──
make slack-factory
make slack-decorator
make slack-langchain
make slack-crewai

# GitHub
make github-factory
make github-decorator
make github-langchain
make github-approval   # Human-in-the-loop (LangChain)
make github-crewai

# Gmail
make gmail-factory
make gmail-decorator
make gmail-langchain
make gmail-crewai

# PostgreSQL
make postgres-factory
make postgres-decorator
make postgres-langchain
make postgres-approval  # Human-in-the-loop (LangChain)
make postgres-crewai

# Notion
make notion-factory
make notion-decorator
make notion-langchain
make notion-crewai

# HubSpot
make hubspot-factory
make hubspot-decorator
make hubspot-langchain
make hubspot-crewai

# Mailchimp
make mailchimp-factory
make mailchimp-decorator
make mailchimp-langchain
make mailchimp-crewai

# Twilio
make twilio-factory
make twilio-decorator
make twilio-langchain
make twilio-crewai
```

---

## Local Development Setup

To test the examples against the latest local SDK code, use the uv workspace:

```bash
# From the repo root python/ directory
cd /path/to/matimo/python

# Install entire workspace (SDK + all packages + examples)
uv sync --all-extras --dev

# Run any example directly via the workspace context
cd examples/native
uv run -w ../.. python policy/policy_demo.py
uv run -w ../.. python skills/skills_demo.py
uv run -w ../.. python meta_flow/meta_tools_integration.py
uv run -w ../.. python logger_example.py

# Or use the Makefile targets from python/
make policy-demo
make skills-demo
make meta-flow
make logger-example
```

**Important**: Always run examples via `uv run -w ../..` (pointing to `python/`) so the workspace resolver picks up all local packages. Do **not** run with the system Python directly.

---

## Requirements

| Requirement | Version |
|-------------|---------|
| Python | 3.11+ |
| uv | latest (https://docs.astral.sh/uv/) |
| OPENAI_API_KEY | Required for all LangChain/agent demos |
| Provider credentials | See `.env.example` for per-provider vars |

The `pyproject.toml` in `examples/` declares matimo as a workspace dependency. When run via `uv run -w ../..`, it resolves against the local source automatically - no manual editable installs needed.
