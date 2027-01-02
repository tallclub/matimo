#!/usr/bin/env python3
"""
============================================================================
ASYNC APPROVAL — submit now, human decides later, resume once
============================================================================

request_async_approval() returns a token bound to the exact params with
an expiry. The agent parks instead of blocking on on_approval; a human
approves/denies out-of-band; resume_async_approval() executes exactly
once. Self-approval is refused, tokens are stored hashed, and snapshots
survive restarts. No API keys, no network. Mirrors async-approval-demo.ts.

LIMITS: the approver name is caller-supplied and NOT authenticated by
Matimo — a real host must verify the approver's identity itself and
keep approve/deny away from the requesting agent (who holds the
token). Restoring a pre-resume snapshot into a fresh instance can
replay a used approval if consumed state was never persisted;
persist after every decision and resume, single-writer. See
docs/api-reference/ASYNC_APPROVAL.md.

USAGE:
  uv run python native/policy/async_approval_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path

from matimo import Matimo, PolicyContext

TOOLS: dict[str, str] = {
    "shell_echo/definition.yaml": """name: shell_echo
version: '1.0.0'
description: Print a greeting with the echo command
execution:
  type: command
  command: echo
  args: ['hello from async approval']
""",
}


async def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-async-approval-"))
    tools_dir = work_dir / "tools"
    for rel, content in TOOLS.items():
        target = tools_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    try:
        matimo = await Matimo.init(
            str(tools_dir),
            log_level="silent",
            approval_dir=str(work_dir),
            # Stable secret: snapshots are HMAC-signed, restore after restart.
            approval_secret="demo-secret-change-me",
        )

        print("\n1. Agent submits the call and parks (no blocking callback)")
        ticket = matimo.request_async_approval(
            "shell_echo",
            {},
            context=PolicyContext(agent_id="agent-7"),
            approver="ops-lead",
            ttl_seconds=600,
            reason="deploy greeting",
        )
        print(
            f"   approval {ticket.approval_id[:8]}… status={ticket.status} "
            f"expires={ticket.expires_at}"
        )

        print("\n2. The requester cannot approve their own call")
        try:
            matimo.approve_async_approval(
                ticket.approval_id, ticket.token, approver="agent-7"
            )
        except Exception as error:  # noqa: BLE001
            print(f"   ⛔ {error}")

        print("\n3. Only the named approver may decide")
        try:
            matimo.approve_async_approval(
                ticket.approval_id, ticket.token, approver="mallory"
            )
        except Exception as error:  # noqa: BLE001
            print(f"   ⛔ {error}")
        matimo.approve_async_approval(
            ticket.approval_id, ticket.token, approver="ops-lead"
        )
        approved_snapshot = matimo.export_async_approvals()
        view = matimo.get_async_approval_status(ticket.approval_id)
        print(
            f"   status={view.status if view else None} decided_by={view.decided_by if view else None}"
        )

        print("\n4. Resume executes exactly once")
        result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)
        print(f"   result: {json.dumps(result, default=str)[:120]}")
        try:
            await matimo.resume_async_approval(ticket.approval_id, ticket.token)
        except Exception as error:  # noqa: BLE001
            print(f"   ⛔ replay refused: {error}")
        print("\n5. Re-importing the pre-resume snapshot cannot revive it")
        applied = matimo.import_async_approvals(approved_snapshot)
        view = matimo.get_async_approval_status(ticket.approval_id)
        print(
            f"   applied={applied} (0 = no revival) status={view.status if view else None}"
        )
        print("\n✅ Async approval complete.\n")
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
