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


def write_tool(root: Path, name: str, risk: str, body: str) -> None:
    tool_dir = root / name
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(
        f"name: {name}\nversion: '1.0.0'\nrisk: {risk}\ndescription: d\n"
        f"execution:\n  type: function\n  code: './{name}.py'\n"
    )
    (tool_dir / f"{name}.py").write_text(body)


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
        matimo = await Matimo.init(str(root), log_level="silent")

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
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
