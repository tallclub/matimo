#!/usr/bin/env python3
"""
============================================================================
IDEMPOTENCY KEYS, retry-safe writes
============================================================================

`idempotency_key=...` makes a retry safe: same key + same params replays
the first result instead of executing again; same key + different params
is a conflict. Only successes are cached. Keys are scoped to the calling
principal, so another caller with the same key executes on its own.

No API keys needed. Mirrors idempotency-demo.ts.

USAGE:
  uv run python native/policy/idempotency_demo.py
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
    root = Path(tempfile.mkdtemp(prefix="matimo-idempotency-"))
    try:
        counter = root / "count.txt"
        counter.write_text("0")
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
