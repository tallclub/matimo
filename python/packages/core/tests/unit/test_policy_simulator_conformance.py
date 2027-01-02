"""
Cross-SDK conformance: the same fixture is asserted by
typescript/packages/core/test/unit/policy/policy-simulator-conformance.test.ts,
so both SDKs must replay recorded calls and audit logs identically.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from matimo import parse_recorded_calls, parse_tool_definitions, simulate_policy
from matimo.policy.simulator import SimulationReport

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "policy" / "policy-simulator.json").read_text()
)


def assert_report(
    report: SimulationReport,
    expected: list[dict[str, Any]],
    summary: dict[str, int],
) -> None:
    assert [
        {
            "toolName": r.tool_name,
            "outcome": r.outcome,
            "gate": r.gate,
            "recordedDecision": r.recorded_decision,
            "changed": r.changed,
        }
        for r in report.results
    ] == expected
    assert report.summary.to_dict() == summary


def test_scenarios() -> None:
    for scenario in FIXTURE["scenarios"]:
        calls = parse_recorded_calls(json.dumps(scenario["calls"]))
        report = simulate_policy(calls, policy=scenario["policy"])
        assert_report(report, scenario["expected"], scenario["summary"])


def test_audit_log_replay() -> None:
    audit = FIXTURE["auditScenario"]
    calls = parse_recorded_calls("\n".join(json.dumps(entry) for entry in audit["entries"]))
    tools = parse_tool_definitions(json.dumps(audit["tools"]))
    report = simulate_policy(calls, policy=audit["policy"], tools=tools)
    assert_report(report, audit["expected"], audit["summary"])
