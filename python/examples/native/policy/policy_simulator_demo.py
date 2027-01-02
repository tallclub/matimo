#!/usr/bin/env python3
"""
============================================================================
POLICY SIMULATOR — replay recorded calls against a candidate policy
============================================================================

Before tightening a policy, replay what already happened through it.
`simulate_policy` takes recorded calls (or an audit log) plus a candidate
policy and reports per call: would_allow, would_require_approval, or
would_block — and where that differs from the recorded decision.
It never executes a tool and never asks a human.

This example:
  1. Replays three recorded calls under the default policy
  2. Replays them under a stricter candidate (HITL quarantine at medium)
  3. Replays an audit log (events resolved against supplied tool definitions)

No API keys, no network. Mirrors policy-simulator-demo.ts.

USAGE:
  uv run python native/policy/policy_simulator_demo.py
============================================================================
"""

from __future__ import annotations

import json

from matimo import (
    PolicyConfig,
    format_simulation_report,
    parse_recorded_calls,
    parse_tool_definitions,
    simulate_policy,
)

RECORDED_CALLS = [
    {
        "tool": {
            "name": "get_post",
            "version": "1.0.0",
            "description": "Fetch one post",
            "execution": {
                "type": "http",
                "method": "GET",
                "url": "https://api.example.com/posts/1",
            },
        },
        "recordedDecision": "would_allow",
    },
    {
        "tool": {
            "name": "create_post",
            "version": "1.0.0",
            "description": "Create a post",
            "execution": {
                "type": "http",
                "method": "POST",
                "url": "https://api.example.com/posts",
            },
        },
        "recordedDecision": "would_allow",
    },
    {
        "tool": {
            "name": "create_refund",
            "version": "1.0.0",
            "description": "Refund a customer",
            "requires_approval": True,
            "risk": "high",
            "execution": {
                "type": "http",
                "method": "POST",
                "url": "https://api.example.com/refunds",
            },
        },
        "recordedDecision": "would_require_approval",
    },
]

AUDIT_LOG = "\n".join(
    json.dumps(entry)
    for entry in [
        {
            "seq": 1,
            "prevHash": "genesis",
            "hash": "h1",
            "event": {"type": "tool:approval_granted", "toolName": "create_refund"},
        },
        {
            "seq": 2,
            "prevHash": "h1",
            "hash": "h2",
            "event": {"type": "tool:executed", "toolName": "create_refund"},
        },
        {
            "seq": 3,
            "prevHash": "h2",
            "hash": "h3",
            "event": {"type": "tool:executed", "toolName": "get_post"},
        },
    ]
)


def main() -> None:
    calls = parse_recorded_calls(json.dumps(RECORDED_CALLS))

    print("\n1. Recorded calls under the default policy\n")
    default = simulate_policy(calls)
    print(format_simulation_report(default))
    # Secure-mode default: the medium write now asks a human too, so one
    # recorded allow would change under today's policy.
    assert default.summary.would_allow == 1
    assert default.summary.would_require_approval == 2
    assert default.summary.changed == 1

    print("\n2. Same calls under a stricter candidate: HITL quarantine at medium\n")
    stricter = simulate_policy(
        calls,
        policy=PolicyConfig(enable_hitl=True, quarantine_risk_levels=["medium"]),
    )
    print(format_simulation_report(stricter))
    # The medium-risk write now needs a human; the read still flows.
    assert stricter.summary.would_require_approval == 2
    assert stricter.summary.changed == 1

    print("\n3. Audit log replay (tools supplied separately)\n")
    tools = parse_tool_definitions(
        json.dumps([call["tool"] for call in RECORDED_CALLS])
    )
    audit = simulate_policy(parse_recorded_calls(AUDIT_LOG), tools=tools)
    print(format_simulation_report(audit))
    assert audit.summary.total == 2
    assert audit.summary.changed == 0
    print("\n✅ Simulation only — no tool was executed.\n")


if __name__ == "__main__":
    main()
