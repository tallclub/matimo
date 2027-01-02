#!/usr/bin/env python3
"""
============================================================================
SHADOW MODE — observe governance before you enforce it
============================================================================

``enforcement="shadow"`` evaluates every gate a call would face — policy,
HITL quarantine, per-call approval — but never asks a real approver:

  1. Allowed call            → executes for real (shadow is NOT a dry run)
  2. Approval-required call  → withheld, returns a shadow decision
  3. Policy-denied call      → withheld, returns a shadow decision

Every decision is emitted as a ``tool:shadow_decision`` audit event with
secret-named params redacted, so the hash-chained audit log becomes the
record of what enforcement *would* have done. Run it against real traffic,
read the decisions, then flip to the default ``enforcement="enforce"``.

This is the open-source SDK behaviour only — not the hosted Matimo
platform's Shadow Mode.

No API keys, no network. The approver below raises if it is ever called.
Mirrors shadow-mode-demo.ts, with identical output.

USAGE:
  make shadow-mode
============================================================================
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path
from typing import Any

from matimo import JsonlFileSink, Matimo, verify_audit_log


def write_tool(tools_dir: Path, name: str, extra: str) -> None:
    tool_dir = tools_dir / name
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(
        f"name: {name}\nversion: '1.0.0'\ndescription: {name}\n{extra}"
        "execution:\n  type: command\n  command: echo\n  args: ['hi']\n"
    )


async def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-shadow-"))
    tools_dir = work_dir / "tools"
    write_tool(tools_dir, "get_status", "requires_approval: false\n")
    write_tool(tools_dir, "refund_create", "requires_approval: true\n")
    write_tool(
        tools_dir, "legacy_report", "requires_approval: false\nstatus: deprecated\n"
    )
    log_file = work_dir / "audit.jsonl"
    events: list[dict[str, Any]] = []
    approver_calls = 0

    async def approver(request: Any) -> bool:  # noqa: ANN401
        nonlocal approver_calls
        approver_calls += 1
        raise RuntimeError("shadow mode must never ask a real approver")

    try:
        matimo = await Matimo.init(
            str(tools_dir),
            log_level="silent",
            approval_dir=str(work_dir),
            enforcement="shadow",
            audit_sink=JsonlFileSink(log_file),
            on_event=events.append,
            on_approval=approver,
        )
        assert matimo.get_enforcement() == "shadow"

        print("1. Allowed call executes for real")
        allowed = await matimo.execute("get_status", {})
        assert allowed["stdout"] == "hi"
        print(f"   get_status → executed, stdout={json.dumps(allowed['stdout'])}")

        print("\n2. Approval-required call is withheld, approver never asked")
        guarded = await matimo.execute(
            "refund_create", {"amount_usd": 1850, "apiKey": "sk-live-not-a-real-key"}
        )
        assert guarded["decision"] == "would_require_approval"
        assert guarded["gate"] == "approval"
        assert guarded["executed"] is False
        assert guarded["success"] is False
        assert guarded["redactedParams"] == {"amount_usd": 1850, "apiKey": "[REDACTED]"}
        print(
            f"   refund_create → {guarded['decision']} (gate: {guarded['gate']}), "
            f"executed={str(guarded['executed']).lower()}, "
            f"redactedParams={json.dumps(guarded['redactedParams'], separators=(',', ':'))}"
        )

        print("\n3. Policy-denied call would block instead of erroring")
        denied = await matimo.execute("legacy_report", {})
        assert denied["decision"] == "would_block"
        assert denied["gate"] == "policy"
        assert denied["executed"] is False
        print(
            f"   legacy_report → {denied['decision']} (gate: {denied['gate']}), "
            f"executed={str(denied['executed']).lower()}"
        )

        print("\n4. Every decision is in the audit log, secrets redacted")
        assert approver_calls == 0
        shadow_events = [e for e in events if e["type"] == "tool:shadow_decision"]
        assert len(shadow_events) == 3
        verification = verify_audit_log(log_file)
        assert verification.valid is True
        assert "sk-live-not-a-real-key" not in log_file.read_text()
        print(
            f"   {len(shadow_events)} tool:shadow_decision events, "
            f"audit log valid={str(verification.valid).lower()} "
            f"entries={verification.entries}, approver calls={approver_calls}"
        )
        print(
            "\nShadow mode observed all three calls. Nothing was approved by a human.\n"
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
