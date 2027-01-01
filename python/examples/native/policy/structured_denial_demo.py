#!/usr/bin/env python3
"""
============================================================================
STRUCTURED DENIAL — branch on codes, not prose
============================================================================

When a gate refuses a call, the raised MatimoError carries
error.details["denial"]: a stable code, retryable flag, and a
safeAlternative the agent can act on. get_denial()/is_denial() extract it.
No API keys, no network (every call below is refused before execution).
Mirrors structured-denial-demo.ts.

USAGE:
  uv run python native/policy/structured_denial_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path
from typing import Any

from matimo import Matimo, get_denial

TOOLS: dict[str, str] = {
    "refund_create/definition.yaml": """name: refund_create
version: '1.0.0'
description: Create a refund
requires_approval: true
risk: high
parameters:
  customer_id: { type: string, required: true, description: Customer id }
  amount_usd: { type: number, required: true, description: Amount in USD }
execution:
  type: http
  method: POST
  url: 'https://api.example.com/refunds'
""",
}


async def attempt(matimo: Matimo, tool: str, params: dict[str, Any]) -> None:
    try:
        await matimo.execute(tool, params)
        print(f"   ✅ {tool} ran")
    except Exception as error:  # noqa: BLE001
        denial = get_denial(error)
        assert denial is not None, f"expected structured denial, got {error!r}"
        print(f"   ⛔ {tool}: code={denial['code']} retryable={denial['retryable']}")
        print(f"      safe alternative: {json.dumps(denial['safeAlternative'])}")


async def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-denial-"))
    tools_dir = work_dir / "tools"
    for rel, content in TOOLS.items():
        target = tools_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    async def decline(request: Any) -> bool:  # noqa: ANN401
        return False

    try:
        print("\n1. A human declines the exact call")
        matimo = await Matimo.init(
            str(tools_dir),
            log_level="silent",
            approval_dir=str(work_dir),
            on_approval=decline,
        )
        await attempt(
            matimo, "refund_create", {"customer_id": "cus_1", "amount_usd": 1850}
        )

        print("\n2. No approver configured (retryable once one is wired)")
        unwired = await Matimo.init(
            str(tools_dir), log_level="silent", approval_dir=str(work_dir)
        )
        await attempt(
            unwired, "refund_create", {"customer_id": "cus_1", "amount_usd": 42}
        )

        print("\n3. A typo'd tool name suggests the real one")
        await attempt(matimo, "refund_creat", {})
        print("\n✅ Every refusal was machine-readable.\n")
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
