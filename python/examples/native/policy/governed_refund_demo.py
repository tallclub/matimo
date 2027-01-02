"""Governed refund — a read flows, a risky write waits for a human.

The same scenario as ``matimo demo``, written out as code you can adapt:
two local mock tools (no API keys, no network), a scripted approver that
approves refunds up to $500, and the real policy engine.

1. demo_get_order    (low risk) — runs immediately, nobody asked.
2. demo_issue_refund $1,850     — held for approval, DENIED, the mock
   billing handler never runs.
3. demo_issue_refund $42        — held for approval, APPROVED, runs.

In production, replace the scripted approver with a human (Slack, email,
admin UI) and the mock handlers with real API calls — or use a YAML HTTP
tool for your billing provider.

Run: python examples/native/policy/governed_refund_demo.py
"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
from pathlib import Path

from matimo import Matimo

ROOT = Path(tempfile.mkdtemp(prefix="matimo-governed-refund-"))
TOOLS = ROOT / "tools"


def write_tool(name: str, yaml: str, handler_file: str, handler: str) -> None:
    directory = TOOLS / name
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "definition.yaml").write_text(yaml, encoding="utf-8")
    (directory / handler_file).write_text(handler, encoding="utf-8")


write_tool(
    "demo_get_order",
    """\
name: demo_get_order
version: '1.0.0'
description: Get an order from the local mock store (example only)
risk: low
requires_approval: false
parameters:
  order_id: {type: string, required: true, description: Order id}
execution: {type: function, code: './demo_get_order.py'}
""",
    "demo_get_order.py",
    "def run(params, context=None):\n"
    '    return {"order_id": params["order_id"], "total_usd": 42, "mock": True}\n',
)

write_tool(
    "demo_issue_refund",
    """\
name: demo_issue_refund
version: '1.0.0'
description: Issue a refund via the local mock billing API (example only)
risk: high
requires_approval: true
parameters:
  order_id: {type: string, required: true, description: Order id}
  amount_usd: {type: number, required: true, description: Refund amount in USD}
execution: {type: function, code: './demo_issue_refund.py'}
""",
    "demo_issue_refund.py",
    "def run(params, context=None):\n"
    '    return {"refund_id": "rf_demo_1", "status": "issued", **params, "mock": True}\n',
)


async def main() -> None:
    async def scripted_approver(request) -> bool:
        # Scripted approver for the example — ask a human in real code.
        return float(request.params.get("amount_usd", 0)) <= 500

    matimo = await Matimo.init(
        tool_paths=[str(TOOLS)],
        trusted_paths=[str(TOOLS)],
        approval_dir=str(ROOT),
        log_level="silent",
        on_approval=scripted_approver,
        on_event=lambda event: print("  audit:", event.get("type")),
    )
    try:
        print("read:  ", await matimo.execute("demo_get_order", {"order_id": "ord_42"}))
        try:
            await matimo.execute(
                "demo_issue_refund", {"order_id": "ord_42", "amount_usd": 1850}
            )
            print("refund $1850: EXECUTED (unexpected!)")
        except Exception:
            print("refund $1850: denied before the handler ran")
        print(
            "refund $42:  ",
            await matimo.execute(
                "demo_issue_refund", {"order_id": "ord_42", "amount_usd": 42}
            ),
        )
    finally:
        await matimo.close()
        shutil.rmtree(ROOT, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
