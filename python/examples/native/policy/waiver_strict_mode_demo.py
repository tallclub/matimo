#!/usr/bin/env python3
"""Waiver strict mode (B4): a per-call waiver cannot approve its own call.

In the default "secure" governance mode — and in production under any
mode — ``execute(..., approved=True)`` and a per-call ``on_approval`` are
ignored. Only the host-configured approver (instance ``on_approval``)
decides. The explicit escape is ``governance_mode="legacy"`` outside
production. Approval requests carry the requester identity, and an
approver who names themselves as the requester is refused.

No API keys, no network: one local echo tool that requires approval.
Mirrors waiver-strict-mode-demo.ts.

USAGE:
  uv run python native/policy/waiver_strict_mode_demo.py
"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from matimo import ApprovalDecision, ApprovalRequest, Matimo, PolicyContext


async def attempt(label: str, run: Callable[[], Awaitable[Any]]) -> None:  # noqa: ANN401
    try:
        await run()
        print(f"{label}: ran")
    except Exception as error:  # noqa: BLE001 — demo prints the refusal
        print(f"{label}: refused ({error})")


async def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-waiver-"))
    tool_dir = work_dir / "guarded_echo"
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(
        "\n".join(
            [
                "name: guarded_echo",
                "version: '1.0.0'",
                "description: Echo that always needs approval",
                "requires_approval: true",
                "parameters:",
                "  text: { type: string, description: Text to echo, required: true }",
                "execution:",
                "  type: command",
                "  command: echo",
                "  args: ['{text}']",
                "",
            ]
        ),
        encoding="utf-8",
    )
    base: dict[str, Any] = {
        "log_level": "silent",
        "approval_dir": str(work_dir),
    }

    try:
        # 1. Secure default: the host approver says no; waivers cannot override.
        async def host_denies(request: ApprovalRequest) -> ApprovalDecision:
            print(
                f"   host approver asked: {request.tool_name} "
                f"requested by {request.requester_id}"
            )
            return ApprovalDecision(approved=False, approver_id="alice")

        secure = await Matimo.init(str(work_dir), **base, on_approval=host_denies)
        await attempt(
            "secure + approved=True",
            lambda: secure.execute(
                "guarded_echo",
                {"text": "hi"},
                approved=True,
                context=PolicyContext(agent_id="agent-1"),
            ),
        )

        async def approve_itself(_request: ApprovalRequest) -> bool:
            return True

        await attempt(
            "secure + per-call on_approval that approves itself",
            lambda: secure.execute(
                "guarded_echo",
                {"text": "hi"},
                on_approval=approve_itself,
                context=PolicyContext(agent_id="agent-1"),
            ),
        )

        # 2. A named approver who is the requester is refused as self-approval.
        async def self_approve(request: ApprovalRequest) -> ApprovalDecision:
            return ApprovalDecision(approved=True, approver_id=request.requester_id)

        self_approving = await Matimo.init(
            str(work_dir), **base, on_approval=self_approve
        )
        await attempt(
            "secure + approver == requester",
            lambda: self_approving.execute(
                "guarded_echo",
                {"text": "hi"},
                context=PolicyContext(agent_id="agent-1"),
            ),
        )

        # 3. A different named approver approves.
        async def alice_approves(_request: ApprovalRequest) -> ApprovalDecision:
            return ApprovalDecision(approved=True, approver_id="alice")

        approved = await Matimo.init(str(work_dir), **base, on_approval=alice_approves)
        await attempt(
            "secure + approver alice, requester agent-1",
            lambda: approved.execute(
                "guarded_echo",
                {"text": "hi"},
                context=PolicyContext(agent_id="agent-1"),
            ),
        )

        # 4. Legacy outside production is the explicit escape: waivers work.
        legacy = await Matimo.init(str(work_dir), **base, governance_mode="legacy")
        await attempt(
            "legacy + approved=True",
            lambda: legacy.execute("guarded_echo", {"text": "hi"}, approved=True),
        )

        # 5. Legacy in production is strict again.
        await attempt(
            "legacy + production context + approved=True",
            lambda: legacy.execute(
                "guarded_echo",
                {"text": "hi"},
                approved=True,
                context=PolicyContext(
                    agent_id="agent-1", environment="production", roles=["admin"]
                ),
            ),
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
