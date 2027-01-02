#!/usr/bin/env python3
"""
============================================================================
DELEGATION + IDEMPOTENCY — narrower sub-agents, retry-safe writes
============================================================================

`matimo.delegate(...)` hands a sub-agent strictly narrower permissions:
fewer tools, a risk ceiling, subset roles, expiry, a call budget.
`child.delegate(...)` can only narrow further — widening is refused.
Delegated calls still pass policy and approval gates, under the
delegated identity.

`idempotency_key=...` makes a retry safe: same key + same params replays
the first result instead of executing again; same key + different params
is a conflict. Only successes are cached.

No API keys needed. Mirrors delegation-idempotency-demo.ts.

USAGE:
  uv run python native/policy/delegation_idempotency_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
from pathlib import Path
from typing import Any

from matimo import Matimo
from matimo.core.models import PolicyContext


def write_tool(root: Path, name: str, risk: str, body: str) -> None:
    tool_dir = root / name
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(
        f"name: {name}\nversion: '1.0.0'\nrisk: {risk}\ndescription: d\n"
        f"execution:\n  type: function\n  code: './{name}.py'\n"
    )
    (tool_dir / f"{name}.py").write_text(body)


async def _approve(request: object) -> bool:
    return True


async def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="matimo-delegation-"))
    try:
        counter = root / "count.txt"
        counter.write_text("0")
        write_tool(
            root,
            "search_web",
            "low",
            "def run(params, context=None):\n"
            "    agent = context.policy_context.agent_id\n"
            "    return {'success': True, 'q': params.get('query'), 'agent': agent}\n",
        )
        write_tool(
            root,
            "charge_card",
            "medium",
            f"F = {str(counter)!r}\n"
            "def run(params):\n"
            "    n = int(open(F).read()) + 1\n"
            "    open(F, 'w').write(str(n))\n"
            "    return {'success': True, 'charge': n, 'amount': params['amount']}\n",
        )
        # Medium-risk writes ask a human in secure mode; the host approver says yes.
        matimo = await Matimo.init(str(root), log_level="silent", on_approval=_approve)

        researcher = matimo.delegate(
            agent_id="researcher-1",
            tools=["search_*"],
            max_risk="low",
            roles=["reader"],
            max_calls=2,
        )
        print("researcher tools:", researcher.list_tools())
        result: Any = await researcher.execute("search_web", {"query": "matimo"})
        print("search as:", result["agent"])

        try:
            await researcher.execute("charge_card", {"amount": 42})
        except Exception as exc:  # noqa: BLE001 - demo shows the refusal
            print("charge refused:", exc)

        try:
            researcher.delegate(agent_id="greedy", tools=["*"], max_risk="critical")
        except Exception as exc:  # noqa: BLE001 - demo shows the refusal
            print("widening refused:", exc)

        # A capped grant caps its whole subtree: this 2-call grant makes
        # at most 2 calls across all children combined, never 2 per child.
        team = matimo.delegate(agent_id="team", tools=["search_*"], max_risk="low")
        capped = team.delegate(agent_id="capped", max_calls=2)
        succeeded = 0
        refused = 0
        for i in range(5):
            child = capped.delegate(agent_id=f"worker-{i}")
            for _ in range(2):
                try:
                    await child.execute("search_web", {"query": "x"})
                    succeeded += 1
                except Exception:  # noqa: BLE001 - budget exhausted
                    refused += 1
        print("2-call grant, descendant calls succeeded:", succeeded, "refused:", refused)

        first = await matimo.execute(
            "charge_card", {"amount": 42}, idempotency_key="order-7"
        )
        retry = await matimo.execute(
            "charge_card", {"amount": 42}, idempotency_key="order-7"
        )
        print("first:", first, "retry:", retry, "executions:", counter.read_text())

        try:
            await matimo.execute(
                "charge_card", {"amount": 43}, idempotency_key="order-7"
            )
        except Exception as exc:  # noqa: BLE001 - demo shows the refusal
            print("conflict refused:", exc)

        # Keys are scoped per caller: another agent with the same key
        # executes on its own instead of replaying the first result.
        other = await matimo.execute(
            "charge_card",
            {"amount": 42},
            idempotency_key="order-7",
            context=PolicyContext(agent_id="other-agent"),
        )
        print("other caller, same key:", other)
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
