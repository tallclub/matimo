#!/usr/bin/env python3
"""
============================================================================
ARGUMENT VALIDATION — malformed calls never reach an approver or execution
============================================================================

Every execute() call is checked against the tool's declared `parameters`
before policy, human approval (including MCP elicitation) or execution:
required fields must be present, types must match exactly (no coercion —
"lots" and even "42" are not numbers), enum and min/max are enforced, and
array items / nested object properties are validated recursively.

A violation raises MatimoError with code VALIDATION_FAILED, listing every
problem at once. The approver is never asked about a call that could not
run anyway.

No API keys needed; the refund tool below is an `echo` stand-in.
Mirrors argument-validation-demo.ts.

USAGE:
  uv run python native/policy/argument_validation_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path
from typing import Any

from matimo import Matimo, MatimoError

REFUND_YAML = """name: refund_create
version: '1.0.0'
description: Issue a refund (echo stand-in)
requires_approval: true
risk: high
parameters:
  customer_id:
    type: string
    description: Customer to refund
    required: true
  amount_usd:
    type: number
    description: Refund amount
    required: true
    min: 0
    max: 10000
  reason:
    type: string
    description: Reason code
    required: false
    enum: [duplicate, fraud, goodwill]
execution:
  type: command
  command: echo
  args: ['refunded', '{customer_id}', '{amount_usd}']
"""


async def main() -> None:
    tools_dir = Path(tempfile.mkdtemp(prefix="matimo-arg-validation-"))
    tool_dir = tools_dir / "refund_create"
    tool_dir.mkdir()
    (tool_dir / "definition.yaml").write_text(REFUND_YAML)

    approval_requests = 0

    async def on_approval(request: Any) -> bool:  # noqa: ANN401
        nonlocal approval_requests
        approval_requests += 1
        print("  [approver] asked to approve this call")
        return True

    try:
        matimo = await Matimo.init(
            tool_paths=[str(tools_dir)],
            on_approval=on_approval,
            log_level="silent",
        )

        attempts: list[tuple[str, dict[str, Any]]] = [
            ("amount as a word", {"customer_id": "cus_1", "amount_usd": "lots"}),
            ("missing required fields", {}),
            (
                "enum violation",
                {"customer_id": "cus_1", "amount_usd": 42, "reason": "changed-my-mind"},
            ),
            ("over the max bound", {"customer_id": "cus_1", "amount_usd": 10001}),
            (
                "valid refund",
                {"customer_id": "cus_1", "amount_usd": 42, "reason": "duplicate"},
            ),
        ]

        for label, params in attempts:
            print(f"\n{label}: {json.dumps(params)}")
            try:
                result = await matimo.execute("refund_create", params)
                print(f"  executed -> {json.dumps(result, default=str)}")
            except MatimoError as error:
                print(f"  rejected -> {error}")

        print(
            f"\nApprover was asked {approval_requests} time(s)"
            " — only for the valid call."
        )
    finally:
        shutil.rmtree(tools_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
