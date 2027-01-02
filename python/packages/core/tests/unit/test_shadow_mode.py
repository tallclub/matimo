"""
enforcement="shadow" — every gate is evaluated, no real approver is asked,
allowed calls execute for real, and calls that would require approval or
would be blocked are withheld and returned as a structured shadow decision.
Mirrors typescript/packages/core/test/unit/shadow-mode.test.ts; the
classifier cases are the shared conformance fixture both suites assert.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest

from matimo import Matimo, classify_shadow_decision
from matimo.approval.handler import get_global_approval_handler
from matimo.errors import MatimoError
from matimo.policy.policy_loader import load_policy_from_file
from matimo.policy.types import PolicyAllowed, PolicyConfig

FIXTURE = json.loads((Path(__file__).resolve().parents[5] / "conformance" / "policy" / "shadow-mode.json").read_text())

# Fixture input keys are the TypeScript names; map them to Python kwargs.
_INPUT_KEYS = {
    "toolName": "tool_name",
    "riskLevel": "risk_level",
    "params": "params",
    "policyDecision": "policy_decision",
    "policyReason": "policy_reason",
    "quarantinePreApproved": "quarantine_pre_approved",
    "requiresApproval": "requires_approval",
    "approvalBypassed": "approval_bypassed",
}


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
def test_shadow_decision_conformance(case: dict[str, Any]) -> None:
    kwargs = {_INPUT_KEYS[key]: value for key, value in case["input"].items()}
    decision = classify_shadow_decision(timestamp=FIXTURE["timestamp"], **kwargs)
    assert decision == {**case["expected"], "timestamp": FIXTURE["timestamp"]}


def test_classifier_stamps_the_current_time_when_no_timestamp_is_given() -> None:
    before = datetime.now(UTC)
    decision = classify_shadow_decision(tool_name="get_post", risk_level="low", params={}, policy_decision="allowed")
    stamped = datetime.fromisoformat(decision["timestamp"])
    assert before <= stamped <= datetime.now(UTC)


def _write_tool(tool_dir: Path, name: str, extra: str) -> None:
    tool_path = tool_dir / name
    tool_path.mkdir(parents=True)
    (tool_path / "definition.yaml").write_text(
        f"name: {name}\nversion: '1.0.0'\ndescription: {name}\n{extra}"
        "execution:\n  type: command\n  command: echo\n  args: ['hi']\n"
    )


@pytest.fixture
def tool_dir(tmp_path: Path) -> Path:
    tools = tmp_path / "tools"
    # Explicit requires_approval: false — allowed even though command tools
    # ask by default in secure governance mode.
    _write_tool(tools, "echo_allowed", "requires_approval: false\n")
    _write_tool(tools, "echo_guarded", "requires_approval: true\n")
    _write_tool(tools, "echo_deprecated", "requires_approval: false\nstatus: deprecated\n")
    get_global_approval_handler().set_approval_callback(None)
    return tools


@pytest.fixture
def events() -> list[dict[str, Any]]:
    return []


async def _init(
    tool_dir: Path,
    events: list[dict[str, Any]],
    **kwargs: Any,  # noqa: ANN401
) -> Matimo:
    kwargs.setdefault("on_event", events.append)
    return await Matimo.init(str(tool_dir), log_level="silent", approval_dir=str(tool_dir.parent), **kwargs)


def _shadow_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [e for e in events if e["type"] == "tool:shadow_decision"]


@pytest.mark.asyncio
async def test_defaults_to_enforce(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    """Approval-required calls ask, denials raise, no shadow events."""
    on_approval = AsyncMock(return_value=True)
    matimo = await _init(tool_dir, events, on_approval=on_approval)
    assert matimo.get_enforcement() == "enforce"

    result = await matimo.execute("echo_guarded", {})
    assert result["success"] is True
    assert result["stdout"] == "hi"
    on_approval.assert_awaited_once()
    with pytest.raises(MatimoError, match="Policy denied"):
        await matimo.execute("echo_deprecated", {})
    assert _shadow_events(events) == []


@pytest.mark.asyncio
async def test_allowed_calls_execute_for_real_and_are_recorded(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    matimo = await _init(tool_dir, events, enforcement="shadow")
    assert matimo.get_enforcement() == "shadow"

    result = await matimo.execute("echo_allowed", {"note": "hello"})
    assert result["success"] is True
    assert result["stdout"] == "hi"

    shadow = _shadow_events(events)
    assert len(shadow) == 1
    assert shadow[0]["tool_name"] == "echo_allowed"
    assert shadow[0]["decision"] == "allowed"
    assert shadow[0]["gate"] == "none"
    assert shadow[0]["executed"] is True
    assert shadow[0]["redacted_params"] == {"note": "hello"}
    # The run itself still ends in the usual outcome event.
    assert [e["type"] for e in events] == ["tool:shadow_decision", "tool:executed"]


@pytest.mark.asyncio
async def test_approval_required_calls_are_withheld_without_asking(
    tool_dir: Path, events: list[dict[str, Any]]
) -> None:
    on_approval = AsyncMock(return_value=True)
    matimo = await _init(tool_dir, events, enforcement="shadow", on_approval=on_approval)

    result = await matimo.execute("echo_guarded", {"amount": 1850, "apiKey": "sk-live-not-a-real-key"})

    on_approval.assert_not_awaited()
    assert result["shadow"] is True
    assert result["success"] is False
    assert result["executed"] is False
    assert result["decision"] == "would_require_approval"
    assert result["gate"] == "approval"
    assert result["toolName"] == "echo_guarded"
    assert result["reason"] == "Tool 'echo_guarded' requires approval before execution"
    assert result["redactedParams"] == {"amount": 1850, "apiKey": "[REDACTED]"}
    assert isinstance(result["timestamp"], str)
    # No approval or execution events: the shadow decision is the record.
    assert [e["type"] for e in events] == ["tool:shadow_decision"]
    assert "sk-live-not-a-real-key" not in json.dumps(events)


@pytest.mark.asyncio
async def test_policy_denied_calls_would_block_instead_of_raising(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    matimo = await _init(tool_dir, events, enforcement="shadow")

    result = await matimo.execute("echo_deprecated", {})

    assert result["shadow"] is True
    assert result["success"] is False
    assert result["executed"] is False
    assert result["decision"] == "would_block"
    assert result["gate"] == "policy"
    assert result["toolName"] == "echo_deprecated"
    assert "deprecated" in result["reason"]
    assert [e["type"] for e in events] == ["tool:shadow_decision"]


@pytest.mark.asyncio
async def test_quarantined_calls_are_withheld_without_asking_hitl(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    on_hitl = AsyncMock(return_value=True)
    matimo = await _init(
        tool_dir,
        events,
        enforcement="shadow",
        policy_config=PolicyConfig(enable_hitl=True, hitl_min_risk_level="medium"),  # type: ignore[arg-type]
        on_hitl=on_hitl,
    )

    result = await matimo.execute("echo_allowed", {})

    on_hitl.assert_not_awaited()
    assert result["executed"] is False
    assert result["decision"] == "would_require_approval"
    assert result["gate"] == "quarantine"


@pytest.mark.asyncio
async def test_caller_approved_waiver_is_ignored_in_secure_shadow(
    tool_dir: Path, events: list[dict[str, Any]]
) -> None:
    """Waiver strict mode composes with shadow: approved=True is ignored in
    secure governance, so the call is withheld, never executed on a waiver
    enforcement would have ignored."""
    on_approval = AsyncMock(return_value=True)
    matimo = await _init(tool_dir, events, enforcement="shadow", on_approval=on_approval)

    result = await matimo.execute("echo_guarded", {}, approved=True)

    assert result["success"] is False
    assert result["executed"] is False
    assert result["decision"] == "would_require_approval"
    on_approval.assert_not_awaited()
    shadow = _shadow_events(events)
    assert len(shadow) == 1
    assert shadow[0]["decision"] == "would_require_approval"
    assert shadow[0]["executed"] is False


@pytest.mark.asyncio
async def test_caller_approved_calls_execute_in_legacy_shadow(
    tool_dir: Path, events: list[dict[str, Any]]
) -> None:
    on_approval = AsyncMock(return_value=True)
    matimo = await _init(
        tool_dir, events, enforcement="shadow", governance_mode="legacy", on_approval=on_approval
    )

    result = await matimo.execute("echo_guarded", {}, approved=True)

    assert result["success"] is True
    assert result["stdout"] == "hi"
    on_approval.assert_not_awaited()
    shadow = _shadow_events(events)
    assert len(shadow) == 1
    assert shadow[0]["decision"] == "allowed"
    assert shadow[0]["executed"] is True


@pytest.mark.asyncio
async def test_pre_approved_pattern_calls_execute(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    handler = get_global_approval_handler()
    handler.add_approved_pattern("echo_guarded")
    try:
        matimo = await _init(tool_dir, events, enforcement="shadow")
        result = await matimo.execute("echo_guarded", {})
        assert result["success"] is True
        assert result["stdout"] == "hi"
        shadow = _shadow_events(events)
        assert len(shadow) == 1
        assert shadow[0]["decision"] == "allowed"
        assert shadow[0]["executed"] is True
    finally:
        # The handler is process-wide and has no remove API; clear the
        # pattern so later cases in this file see the unapproved default.
        handler.approved_patterns.discard("echo_guarded")


@pytest.mark.asyncio
async def test_unknown_tool_still_raises(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    matimo = await _init(tool_dir, events, enforcement="shadow")
    with pytest.raises(MatimoError, match="not found"):
        await matimo.execute("no_such_tool", {})
    assert _shadow_events(events) == []


@pytest.mark.asyncio
async def test_reads_the_mode_from_policy_config_and_file(
    tool_dir: Path, events: list[dict[str, Any]], tmp_path: Path
) -> None:
    from_config = await _init(tool_dir, events, policy_config=PolicyConfig(enforcement="shadow"))
    assert from_config.get_enforcement() == "shadow"

    policy_file = tmp_path / "policy.yaml"
    policy_file.write_text("enforcement: shadow\n")
    engine = load_policy_from_file(str(policy_file))
    assert engine.config.enforcement == "shadow"
    from_file = await _init(tool_dir, events, policy_file=str(policy_file))
    assert from_file.get_enforcement() == "shadow"


def test_rejects_an_unknown_mode_in_a_policy_file(tmp_path: Path) -> None:
    policy_file = tmp_path / "policy.yaml"
    policy_file.write_text("enforcement: observe\n")
    with pytest.raises(Exception, match="enforcement"):
        load_policy_from_file(str(policy_file))


@pytest.mark.asyncio
async def test_init_option_overrides_the_policy_config(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    matimo = await _init(
        tool_dir,
        events,
        enforcement="enforce",
        policy_config=PolicyConfig(enforcement="shadow"),
    )
    assert matimo.get_enforcement() == "enforce"


@pytest.mark.asyncio
async def test_custom_policy_engine_defaults_to_enforce(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    class AllowAll:
        def can_execute(self, context: Any, tool: Any) -> PolicyAllowed:  # noqa: ANN401
            return PolicyAllowed()

        def can_create(self, context: Any, tool: Any) -> PolicyAllowed:  # noqa: ANN401
            return PolicyAllowed()

        def filter_for_agent(self, context: Any, tools: list[Any]) -> list[Any]:  # noqa: ANN401
            return tools

    matimo = await _init(tool_dir, events, policy=AllowAll())
    assert matimo.get_enforcement() == "enforce"

    shadow = await _init(tool_dir, events, policy=AllowAll(), enforcement="shadow")
    assert shadow.get_enforcement() == "shadow"
    result = await shadow.execute("echo_guarded", {})
    assert result["decision"] == "would_require_approval"
    assert result["executed"] is False


@pytest.mark.asyncio
async def test_invalid_enforcement_value_is_rejected(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    with pytest.raises(MatimoError, match="Invalid enforcement mode"):
        await _init(tool_dir, events, enforcement="observe")
    with pytest.raises(Exception, match="enforcement"):
        PolicyConfig(enforcement="observe")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_agent_id_is_recorded_on_the_shadow_event(tool_dir: Path, events: list[dict[str, Any]]) -> None:
    from matimo.core.models import PolicyContext

    matimo = await _init(tool_dir, events, enforcement="shadow")
    await matimo.execute("echo_guarded", {}, context=PolicyContext(agent_id="agent-1"))
    shadow = _shadow_events(events)
    assert len(shadow) == 1
    assert shadow[0]["agent_id"] == "agent-1"
