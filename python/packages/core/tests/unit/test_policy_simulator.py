"""Unit tests for the policy simulator. Mirrors simulator.test.ts."""

from __future__ import annotations

import json
import os
from typing import Any

import pytest

from matimo import (
    DefaultPolicyEngine,
    RecordedCall,
    format_simulation_report,
    parse_recorded_calls,
    parse_tool_definitions,
    simulate_policy,
)
from matimo.core.models import PolicyContext, ToolDefinition
from matimo.policy.types import PolicyConfig

GET_POST = ToolDefinition.model_validate(
    {
        "name": "get_post",
        "version": "1.0.0",
        "description": "read",
        "execution": {
            "type": "http",
            "method": "GET",
            "url": "https://api.example.com/posts/1",
        },
    }
)
REFUND = ToolDefinition.model_validate(
    {
        "name": "create_refund",
        "version": "1.0.0",
        "description": "refund",
        "requires_approval": True,
        "risk": "high",
        "execution": {
            "type": "http",
            "method": "POST",
            "url": "https://api.example.com/refunds",
        },
    }
)


def test_allows_a_read_without_recorded_decision() -> None:
    report = simulate_policy([RecordedCall(tool=GET_POST)])
    result = report.results[0]
    assert result.outcome == "would_allow"
    assert result.gate == "none"
    assert result.reason == "Allowed by the candidate policy; no approval required"
    assert result.risk_level is not None and result.risk_level.value == "low"
    assert result.recorded_decision is None
    assert result.changed is None
    assert report.summary.to_dict() == {
        "total": 1,
        "would_allow": 1,
        "would_require_approval": 0,
        "would_block": 0,
        "changed": 0,
        "unchanged": 0,
        "without_recorded_decision": 1,
    }


def test_never_executes_and_ignores_pre_approval_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MATIMO_AUTO_APPROVE", "true")
    dangerous = ToolDefinition.model_validate(
        {
            "name": "boom",
            "version": "1.0.0",
            "description": "would raise if run",
            "requires_approval": True,
            "execution": {"type": "function", "code": "raise RuntimeError('executed')"},
        }
    )
    report = simulate_policy([RecordedCall(tool=dangerous, recorded_decision="would_allow")])
    assert report.results[0].outcome == "would_require_approval"
    assert report.results[0].changed is True
    assert os.environ["MATIMO_AUTO_APPROVE"] == "true"  # set but not consulted


def test_accepts_dict_calls_and_resolves_tools_by_name() -> None:
    calls: list[dict[str, Any]] = [
        {"toolName": "create_refund"},
        {"tool_name": "get_post"},
    ]
    for tools in ([GET_POST, REFUND], {"get_post": GET_POST, "create_refund": REFUND}):
        report = simulate_policy(calls, tools=tools)
        assert [r.outcome for r in report.results] == [
            "would_require_approval",
            "would_allow",
        ]


def test_duplicate_tools_rejected() -> None:
    with pytest.raises(ValueError, match='Duplicate tool definition for "get_post"'):
        simulate_policy([], tools=[GET_POST, GET_POST])


def test_unknown_tool_blocked_with_no_risk() -> None:
    result = simulate_policy([RecordedCall(tool_name="ghost")]).results[0]
    assert result.outcome == "would_block"
    assert result.gate == "unknown_tool"
    assert result.risk_level is None
    assert result.reason == 'Tool "ghost" not found in the supplied tool definitions'


def test_custom_engine_and_governance_override() -> None:
    delete_user = ToolDefinition.model_validate(
        {
            "name": "delete_user",
            "version": "1.0.0",
            "description": "delete",
            "execution": {
                "type": "http",
                "method": "DELETE",
                "url": "https://api.example.com/users/1",
            },
        }
    )
    engine = DefaultPolicyEngine(config=PolicyConfig(governance_mode="legacy"))
    call = RecordedCall(tool=delete_user)
    assert simulate_policy([call], engine=engine).results[0].outcome == "would_allow"
    assert (
        simulate_policy([call], engine=engine, governance_mode="secure").results[0].outcome == "would_require_approval"
    )
    # Candidate policy as a camelCase dict, as in policy.yaml.
    assert simulate_policy([call], policy={"governanceMode": "legacy"}).results[0].outcome == "would_allow"


def test_keyword_scanning() -> None:
    shell = ToolDefinition.model_validate(
        {
            "name": "run_report",
            "version": "1.0.0",
            "description": "command",
            "requires_approval": False,
            "execution": {"type": "command", "command": "ls"},
        }
    )
    assert (
        simulate_policy([RecordedCall(tool=shell, params={"command": "DROP TABLE x"})]).results[0].outcome
        == "would_require_approval"
    )
    assert simulate_policy([RecordedCall(tool=shell, params={"command": "ls"})]).results[0].outcome == "would_allow"
    assert simulate_policy([RecordedCall(tool=shell, params={"command": 42})]).results[0].outcome == "would_allow"


def test_scan_all_params_opt_in() -> None:
    call = RecordedCall(tool=GET_POST, params={"note": "please DELETE this"})
    assert simulate_policy([call]).results[0].outcome == "would_allow"
    result = simulate_policy([call], scan_all_params=True).results[0]
    assert result.outcome == "would_require_approval"
    assert result.reason == "Scanned content contains a destructive keyword"
    no_strings = RecordedCall(tool=GET_POST, params={"id": 1})
    assert simulate_policy([no_strings], scan_all_params=True).results[0].outcome == "would_allow"


def test_to_dict_and_format() -> None:
    report = simulate_policy(
        [
            RecordedCall(tool=REFUND, recorded_decision="would_allow"),
            RecordedCall(tool=GET_POST),
        ]
    )
    assert report.to_dict()["summary"] == {
        "total": 2,
        "would_allow": 1,
        "would_require_approval": 1,
        "would_block": 0,
        "changed": 1,
        "unchanged": 0,
        "without_recorded_decision": 1,
    }
    assert report.to_dict()["results"][0]["risk_level"] == "high"
    assert format_simulation_report(report) == "\n".join(
        [
            "Policy simulation: 2 call(s) — would_allow 1, "
            "would_require_approval 1, would_block 0; changed 1, "
            "unchanged 0, no recorded decision 1",
            "#1 create_refund: would_require_approval (recorded would_allow, "
            "changed, gate approval) — Tool definition requires approval "
            "(requires_approval or secure-mode default)",
            "#2 get_post: would_allow (no recorded decision, gate none) — "
            "Allowed by the candidate policy; no approval required",
        ]
    )


def test_parse_shapes() -> None:
    assert parse_recorded_calls("  ") == []
    assert parse_recorded_calls('[{"toolName":"a"}]')[0].tool_name == "a"
    assert parse_recorded_calls('{"calls":[{"tool_name":"a"}]}')[0].tool_name == "a"
    assert parse_recorded_calls('{"toolName":"a"}')[0].tool_name == "a"
    calls = parse_recorded_calls('{"toolName":"a"}\n\n{"toolName":"b"}\n')
    assert [c.tool_name for c in calls] == ["a", "b"]


def test_parse_full_call_and_aliases() -> None:
    call = parse_recorded_calls(
        json.dumps(
            [
                {
                    "tool": GET_POST.model_dump(),
                    "toolName": "get_post",
                    "params": {"id": 1},
                    "context": {
                        "agentId": "agent-1",
                        "environment": "production",
                        "roles": ["admin"],
                        "metadata": {"team": "ops"},
                    },
                    "recorded_decision": "denied",
                    "timestamp": "2027-01-01T00:00:00.000Z",
                }
            ]
        )
    )[0]
    assert call.tool is not None and call.tool.name == "get_post"
    assert call.params == {"id": 1}
    assert call.context == PolicyContext(
        agent_id="agent-1",
        environment="production",
        roles=["admin"],
        metadata={"team": "ops"},
    )
    assert call.recorded_decision == "would_block"
    assert call.timestamp == "2027-01-01T00:00:00.000Z"
    for alias, outcome in [
        ("allowed", "would_allow"),
        ("pending_approval", "would_require_approval"),
        ("approval_required", "would_require_approval"),
        ("blocked", "would_block"),
    ]:
        parsed = parse_recorded_calls(json.dumps([{"toolName": "a", "recordedDecision": alias}]))[0]
        assert parsed.recorded_decision == outcome
    assert parse_recorded_calls('[{"toolName":"a","recordedDecision":null}]')[0].recorded_decision is None


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("42", "recorded calls must be a JSON array, object, or JSONL"),
        ('{"toolName":"a"}\nnot json', "Invalid JSON on line 2 of recorded calls"),
        ("[42]", "Recorded call 1 must be an object"),
        ("[{}]", 'Recorded call 1 needs a "tool" definition or a "toolName"'),
        ('[{"tool":{"name":"x"}}]', "Recorded call 1 tool is not a valid tool definition"),
        ('[{"toolName":"a","params":[1]}]', '"params" must be an object'),
        ('[{"toolName":"a","context":"prod"}]', '"context" must be an object'),
        (
            '[{"toolName":"a","context":{"environment":3}}]',
            "context.environment must be a string",
        ),
        (
            '[{"toolName":"a","context":{"roles":"admin"}}]',
            "context.roles must be an array of strings",
        ),
        (
            '[{"toolName":"a","context":{"metadata":[1]}}]',
            "context.metadata must be an object",
        ),
        (
            '[{"toolName":"a","recordedDecision":"maybe"}]',
            "recordedDecision must be would_allow",
        ),
    ],
)
def test_parse_rejects_malformed(text: str, message: str) -> None:
    with pytest.raises(ValueError, match=message.replace('"', '\\"')):
        parse_recorded_calls(text)


def test_parse_tool_name_mismatch() -> None:
    text = json.dumps([{"tool": GET_POST.model_dump(), "toolName": "other"}])
    with pytest.raises(ValueError, match='does not match toolName "other"'):
        parse_recorded_calls(text)


def test_audit_event_conversion() -> None:
    entries = [
        {
            "type": "tool:quarantined",
            "toolName": "create_post",
            "environment": "production",
        },
        {"type": "tool:quarantine_approved", "toolName": "create_post"},
        {"type": "tool:executed", "toolName": "create_post", "agentId": "agent-1"},
        {"type": "tool:execution_failed", "tool_name": "get_post"},
        {"type": "tool:approval_granted", "toolName": "create_refund"},
        {"type": "tool:approval_denied", "toolName": "create_refund"},
        {"type": "tool:revoked", "toolName": "create_post"},
        {"type": "tool:executed"},
        {
            "seq": 9,
            "prevHash": "x",
            "hash": "y",
            "event": {"type": "skills:reloaded", "loaded": 1},
        },
    ]
    calls = parse_recorded_calls("\n".join(json.dumps(e) for e in entries))
    assert [(c.tool_name, c.recorded_decision) for c in calls] == [
        ("create_post", "would_require_approval"),
        ("get_post", "would_allow"),
        ("create_refund", "would_require_approval"),
    ]
    assert calls[0].context == PolicyContext(agent_id="agent-1", environment="production")


def test_parse_tool_definitions() -> None:
    assert parse_tool_definitions("") == []
    assert parse_tool_definitions(json.dumps([GET_POST.model_dump()]))[0].name == "get_post"
    assert parse_tool_definitions(json.dumps({"get_post": GET_POST.model_dump()}))[0].name == "get_post"
    with pytest.raises(ValueError, match="Invalid JSON in tool definitions"):
        parse_tool_definitions("not json")
    with pytest.raises(ValueError, match="must be a JSON array or an object"):
        parse_tool_definitions("42")
    with pytest.raises(ValueError, match="Tool definition 1 is not a valid"):
        parse_tool_definitions('[{"name":"x"}]')
    with pytest.raises(ValueError, match='Duplicate tool definition for "get_post"'):
        parse_tool_definitions(json.dumps([GET_POST.model_dump(), GET_POST.model_dump()]))
