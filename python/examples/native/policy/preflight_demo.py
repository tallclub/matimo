#!/usr/bin/env python3
"""
============================================================================
AGENT PREFLIGHT — "can I do this?" without doing it
============================================================================

`matimo.preflight(tool, params)` (alias `can_i`) evaluates every gate
execute() would apply — tool lookup, policy, parameter sanity, quarantine,
per-call approval, host limits — WITHOUT executing the tool and WITHOUT
asking an approver. It returns a machine-readable decision
(allow / require_approval / deny), a stable code, who would approve, a
redacted diff of the proposed change, and a safe alternative.

No API keys, no network: preflight never runs the tool. Mirrors
preflight-demo.ts.

USAGE:
  uv run python native/policy/preflight_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path

from matimo import Matimo, PreflightOptions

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
    "get_customer/definition.yaml": """name: get_customer
version: '1.0.0'
description: Fetch a customer
risk: low
parameters:
  customer_id: { type: string, required: true, description: Customer id }
execution:
  type: http
  method: GET
  url: 'https://api.example.com/customers'
""",
}


async def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-preflight-"))
    tools_dir = work_dir / "tools"
    for rel, content in TOOLS.items():
        target = tools_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    asked: list[str] = []

    async def on_approval(request: object) -> bool:
        asked.append(str(getattr(request, "tool_name", "?")))
        return True

    try:
        matimo = await Matimo.init(
            str(tools_dir),
            log_level="silent",
            approval_dir=str(work_dir),
            on_approval=on_approval,
        )

        print("\n1. A read the agent may just run")
        result = matimo.can_i("get_customer", {"customer_id": "cus_1"})
        print(f"   {result.decision} ({result.code}): {result.reason}")

        print(
            "\n2. A refund above the host limit: who decides, what changes, safer call"
        )
        result = matimo.preflight(
            "refund_create",
            {"customer_id": "cus_1", "amount_usd": 1850},
            PreflightOptions(
                approver="ops-lead",
                limits={"amount_usd": 100},
                current={"customer_id": "cus_1", "amount_usd": 0},
            ),
        )
        print(json.dumps(result.to_dict(), indent=2))
        assert result.decision == "require_approval"
        assert result.safe_alternative is not None
        assert result.safe_alternative.params == {
            "customer_id": "cus_1",
            "amount_usd": 100,
        }

        print("\n3. Denials are data, not exceptions")
        bad = matimo.preflight("refund_create", {"amount_usd": "lots"})
        print(f"   {bad.decision} ({bad.code}): {bad.reason}")
        typo = matimo.preflight("refund_creat", {})
        print(
            f"   {typo.decision} ({typo.code}): {typo.safe_alternative.description if typo.safe_alternative else ''}"
        )

        assert asked == [], "preflight must never ask an approver"
        print("\n✅ Nothing executed, approver never asked.\n")
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
