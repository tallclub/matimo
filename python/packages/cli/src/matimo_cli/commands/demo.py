"""
``matimo demo`` — one-command, zero-credential tour of Matimo governance.

Mirrors: packages/cli/src/commands/demo.ts

Runs the real policy engine end to end against two local mock tools
(written to a temp directory, deleted afterwards):

1. ``demo_get_order``    — low-risk read, ``requires_approval: false``:
   runs immediately, nobody is asked.
2. ``demo_issue_refund`` — high-risk write, ``requires_approval: true``:
   a $1,850 refund is held for approval and denied, so the mock billing
   handler never runs; a corrected $42 refund is approved and executes.

The approver is scripted (approves refunds up to $500) and the tools are
local mocks — both are labelled as such in the output. In a real
deployment the approver is your ``on_approval`` callback (Slack, email,
an admin UI, …) and the tools call your real APIs. Nothing here needs an
API key, an account, or network access.

Usage::

    matimo demo           human-readable walkthrough
    matimo demo --json    machine-readable result (for scripts/CI)
"""

from __future__ import annotations

import asyncio
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

#: Refunds at or below this amount are approved by the scripted approver.
DEMO_APPROVAL_LIMIT_USD = 500

_GET_ORDER_YAML = """\
name: demo_get_order
version: '1.0.0'
description: Get an order from the local mock store (demo only)
risk: low
requires_approval: false
parameters:
  order_id:
    type: string
    required: true
    description: Order id
execution:
  type: function
  code: './demo_get_order.py'
"""

_GET_ORDER_PY = '''\
"""Local mock — stands in for a real orders API. No network, no credentials."""


def run(params, context=None):
    return {
        "order_id": params["order_id"],
        "total_usd": 42,
        "status": "delivered",
        "mock": True,
    }
'''

_ISSUE_REFUND_YAML = """\
name: demo_issue_refund
version: '1.0.0'
description: Issue a refund via the local mock billing API (demo only)
risk: high
requires_approval: true
parameters:
  order_id:
    type: string
    required: true
    description: Order id
  amount_usd:
    type: number
    required: true
    description: Refund amount in USD
execution:
  type: function
  code: './demo_issue_refund.py'
"""

_ISSUE_REFUND_PY = '''\
"""Local mock — stands in for a real billing API.

Appends every refund it actually issues to ../ledger.json so the demo can
prove a denied call never reached the handler.
"""
import json
from pathlib import Path

_LEDGER = Path(__file__).parent.parent.parent / "ledger.json"


def run(params, context=None):
    entry = {"refund_id": "rf_demo_1", "status": "issued", **params, "mock": True}
    ledger = json.loads(_LEDGER.read_text()) if _LEDGER.exists() else []
    ledger.append(entry)
    _LEDGER.write_text(json.dumps(ledger))
    return entry
'''


def _write_mock_tools(root: Path) -> Path:
    """Write the two mock tool definitions under ``root/tools/``."""
    tools_dir = root / "tools"
    files = [
        ("demo_get_order", "definition.yaml", _GET_ORDER_YAML),
        ("demo_get_order", "demo_get_order.py", _GET_ORDER_PY),
        ("demo_issue_refund", "definition.yaml", _ISSUE_REFUND_YAML),
        ("demo_issue_refund", "demo_issue_refund.py", _ISSUE_REFUND_PY),
    ]
    for tool, filename, content in files:
        directory = tools_dir / tool
        directory.mkdir(parents=True, exist_ok=True)
        (directory / filename).write_text(content, encoding="utf-8")
    return tools_dir


async def run_demo() -> dict[str, Any]:
    """Run the demo and return its structured result.

    The result dict has the same shape as the TypeScript demo's
    ``DemoResult`` so ``--json`` output is identical across SDKs.
    """
    from matimo import Matimo

    root = Path(tempfile.mkdtemp(prefix="matimo-demo-"))
    audit_events: list[dict[str, Any]] = []
    decisions: dict[str, bool] = {}

    # Scripted approver (labelled in the output): approves refunds up to
    # the limit, denies anything above it. A real deployment passes its
    # own on_approval that asks a human.
    async def scripted_approver(request: Any) -> bool:
        amount = float(request.params.get("amount_usd", 0))
        approved = amount <= DEMO_APPROVAL_LIMIT_USD
        decisions[f"{request.tool_name}:{amount:g}"] = approved
        return approved

    def on_event(event: Any) -> None:
        audit_events.append(
            {"type": event.get("type"), "toolName": event.get("tool_name")}
        )

    steps: list[dict[str, Any]] = []
    ledger: list[dict[str, Any]] = []
    try:
        tools_dir = _write_mock_tools(root)
        matimo = await Matimo.init(
            tool_paths=[str(tools_dir)],
            trusted_paths=[str(tools_dir)],
            approval_dir=str(root),
            log_level="silent",
            on_approval=scripted_approver,
            on_event=on_event,
        )
        try:
            calls: list[tuple[str, dict[str, Any]]] = [
                ("demo_get_order", {"order_id": "ord_42"}),
                ("demo_issue_refund", {"order_id": "ord_42", "amount_usd": 1850}),
                ("demo_issue_refund", {"order_id": "ord_42", "amount_usd": 42}),
            ]
            for tool, params in calls:
                key = f"{tool}:{float(params.get('amount_usd', 0)):g}"
                step: dict[str, Any] = {
                    "tool": tool,
                    "params": params,
                    "approvalAsked": key in decisions,
                    "approved": decisions.get(key),
                }
                try:
                    step["result"] = await matimo.execute(tool, params)
                    step["executed"] = True
                except Exception as exc:  # denial is an expected demo outcome
                    step["executed"] = False
                    step["error"] = str(exc)
                # The approver runs during execute(), so refresh the
                # decision fields now that the call has settled.
                step["approvalAsked"] = key in decisions
                step["approved"] = decisions.get(key)
                steps.append(step)
        finally:
            await matimo.close()
        ledger_path = root / "ledger.json"
        if ledger_path.exists():
            ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    finally:
        shutil.rmtree(root, ignore_errors=True)

    read, denied, approved = steps
    ok = (
        len(steps) == 3
        and read["executed"]
        and not read["approvalAsked"]
        and not denied["executed"]
        and denied["approvalAsked"]
        and denied["approved"] is False
        and approved["executed"]
        and approved["approvalAsked"]
        and approved["approved"] is True
        and len(ledger) == 1
        and ledger[0].get("amount_usd") == 42
    )
    return {
        "mock": True,
        "scriptedApprover": True,
        "approvalLimitUsd": DEMO_APPROVAL_LIMIT_USD,
        "steps": steps,
        "ledger": ledger,
        "auditEvents": audit_events,
        "ok": ok,
    }


def _print_demo(result: dict[str, Any]) -> None:
    print("\n🛡️  Matimo demo — governed tool calls, no API keys needed\n")
    print("   Local mock tools + a scripted approver (approves refunds")
    print(f"   up to ${result['approvalLimitUsd']}). The policy engine, approval")
    print("   gate and audit events below are the real thing.\n")

    read, denied, approved = result["steps"]
    print("1. Agent reads an order (low risk, requires_approval: false)")
    print(f"   demo_get_order {json.dumps(read['params'])}")
    print(f"   → ran immediately, nobody was asked: {json.dumps(read.get('result'))}\n")

    print("2. Agent tries a $1,850 refund (high risk, requires_approval: true)")
    print(f"   demo_issue_refund {json.dumps(denied['params'])}")
    print("   → held for approval; scripted approver DENIED it")
    print("   → the mock billing handler never ran (ledger still empty)\n")

    print("3. Agent retries with the corrected $42 refund")
    print(f"   demo_issue_refund {json.dumps(approved['params'])}")
    print("   → held for approval; scripted approver APPROVED it")
    print(f"   → executed: {json.dumps(approved.get('result'))}\n")

    print(f"   Mock ledger (refunds actually issued): {json.dumps(result['ledger'])}")
    events = " → ".join(f"{e['type']}({e['toolName']})" for e in result["auditEvents"])
    print(f"   Audit events: {events}")
    if result["ok"]:
        print(
            "\n✅ Demo passed: reads flow, risky writes wait for a human.\n"
            "   Next: wire your own on_approval and point a YAML tool at a real API.\n"
            "   Docs: https://github.com/tallclub/matimo#readme\n"
        )
    else:
        print(
            "\n❌ Demo failed: governance expectations did not hold. See --json output.\n"
        )


def demo_command(args: list[str] | None = None) -> None:
    """CLI entry point: ``matimo demo [--json]``."""
    # Windows consoles default to cp1252, which cannot encode the emoji
    # below; force UTF-8 (replacing anything unencodable) instead of crashing.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")
    args = args or []
    unknown = [a for a in args if a != "--json"]
    if unknown:
        print(f"❌ Unknown demo option: {unknown[0]}", file=sys.stderr)
        print("\nUsage: matimo demo [--json]")
        sys.exit(1)
    result = asyncio.run(run_demo())
    if "--json" in args:
        print(json.dumps(result, indent=2))
    else:
        _print_demo(result)
    if not result["ok"]:
        sys.exit(1)
