"""
Agent Preflight: conformance/policy/preflight.json is asserted by
typescript/packages/core/test/unit/policy/preflight.test.ts with identical
expectations, so both SDKs answer "can I?" the same way.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo import Matimo, PreflightOptions
from matimo.core.models import ToolDefinition
from matimo.policy.preflight import (
    PreflightInput,
    check_preflight_parameters,
    classify_policy_denial,
    closest_tool_name,
    evaluate_preflight,
)
from matimo.policy.types import (
    PolicyAllowed,
    PolicyDenied,
    PolicyPendingApproval,
    RiskLevel,
)

_FIXTURE_PATH = Path(__file__).resolve().parents[5] / "conformance" / "policy" / "preflight.json"
_FIXTURE: dict[str, Any] = json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))


def _decision(data: dict[str, Any] | None) -> Any:  # noqa: ANN401
    if data is None:
        return None
    if data["allowed"] is True:
        return PolicyAllowed()
    if data["allowed"] == "pending_approval":
        return PolicyPendingApproval(reason=data["reason"], risk_level=RiskLevel(data["riskLevel"]))
    return PolicyDenied(
        reason=data["reason"],
        risk_level=RiskLevel(data["riskLevel"]) if data.get("riskLevel") else None,
    )


@pytest.mark.parametrize("case", _FIXTURE["cases"], ids=[c["name"] for c in _FIXTURE["cases"]])
def test_preflight_conformance(case: dict[str, Any]) -> None:
    tool = ToolDefinition.model_validate(_FIXTURE["tools"][case["tool"]]) if case["tool"] else None
    result = evaluate_preflight(
        PreflightInput(
            tool_name=case.get("toolName") or case["tool"],
            tool=tool,
            available_tools=list(_FIXTURE["tools"]),
            params=case["params"],
            policy_decision=_decision(case["policyDecision"]),
            risk_level=RiskLevel(case["riskLevel"]),
            requires_approval=case["requiresApproval"],
            approval_bypassed=case.get("approvalBypassed", False),
            quarantine_pre_approved=case.get("quarantinePreApproved", False),
            approver=case.get("approver"),
            limits=case.get("limits"),
            current=case.get("current"),
        )
    )
    wire = result.to_dict()
    expected = case["expected"]
    assert wire["decision"] == expected["decision"]
    assert wire["code"] == expected["code"]
    if "approver" in expected:
        assert wire["approver"] == expected["approver"]
    if "requiresApproval" in expected:
        assert wire["requiresApproval"] == expected["requiresApproval"]
    if "executed" in expected:
        assert wire["executed"] == expected["executed"]
    if "riskLevel" in expected:
        assert wire["riskLevel"] == expected["riskLevel"]
    if "diff" in expected:
        assert wire["diff"] == expected["diff"]
    if "limitsExceeded" in expected:
        assert wire["limitsExceeded"] == expected["limitsExceeded"]
    if "parameterErrorCodes" in expected:
        assert [e["code"] for e in wire["parameterErrors"]] == expected["parameterErrorCodes"]
    alternative = wire["safeAlternative"]
    if "safeAlternative" in expected:
        assert alternative == expected["safeAlternative"]
    if "safeAlternativeKind" in expected:
        assert alternative["kind"] == expected["safeAlternativeKind"]
    if "safeAlternativeAction" in expected:
        assert alternative["action"] == expected["safeAlternativeAction"]
    if "safeAlternativeTool" in expected:
        assert alternative["tool"] == expected["safeAlternativeTool"]
    if "safeAlternativeParams" in expected:
        assert alternative["params"] == expected["safeAlternativeParams"]
    if "safeAlternativeRequiresApproval" in expected:
        assert alternative["requiresApproval"] == expected["safeAlternativeRequiresApproval"]


def test_preflight_helpers() -> None:
    tool = ToolDefinition.model_validate(
        {
            "name": "t",
            "description": "t",
            "parameters": {
                "mode": {"type": "string", "required": True, "enum": ["fast", "slow"]},
                "count": {"type": "number", "required": True},
                "flag": {"type": "boolean", "required": False},
                "items": {"type": "array", "required": False},
                "meta": {"type": "object", "required": False},
            },
            "execution": {"type": "http", "method": "GET", "url": "https://api.example.com/x"},
        }
    )
    errors = check_preflight_parameters(tool, {"mode": "warp", "count": True})
    assert [e.code for e in errors] == ["invalid_type", "invalid_enum"]
    assert check_preflight_parameters(tool, {"mode": "fast", "count": 1, "flag": True, "items": [], "meta": {}}) == []
    odd = check_preflight_parameters(tool, {"mode": ["fast"], "count": {"x": 1}})
    typed = check_preflight_parameters(tool, {"mode": True, "count": "lots"})
    assert sorted(e.received_type or "" for e in typed) == ["boolean", "string"]
    # Non-integer limit formatting matches JS String(number).
    over = evaluate_preflight(
        PreflightInput(
            tool_name="t",
            tool=tool,
            available_tools=["t"],
            params={"mode": "fast", "count": 2.5},
            policy_decision=PolicyAllowed(),
            risk_level=RiskLevel.LOW,
            requires_approval=False,
            limits={"count": 1.5},
        )
    )
    assert "count=2.5 exceeds the limit of 1.5" in over.reason
    assert [e.received_type for e in odd] == ["array", "object"] or [e.received_type for e in odd] == [
        "object",
        "array",
    ]
    assert closest_tool_name("anything", []) is None
    assert closest_tool_name("refund_create", ["refund_create"]) == "refund_create"
    code, _ = classify_policy_denial("x", 'Draft tool "x" requires admin role')
    assert code == "insufficient_role"


_TOOLS = {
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


async def test_instance_preflight_never_executes_or_asks(tmp_path: Path) -> None:
    tools_dir = tmp_path / "tools"
    for rel, content in _TOOLS.items():
        target = tools_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    asked: list[str] = []

    async def on_approval(request: Any) -> bool:  # noqa: ANN401
        asked.append(request.tool_name)
        return True

    matimo = await Matimo.init(str(tools_dir), log_level="silent", approval_dir=str(tmp_path), on_approval=on_approval)
    result = matimo.can_i(
        "refund_create",
        {"customer_id": "cus_1", "amount_usd": 1850},
        PreflightOptions(approver="ops-lead", limits={"amount_usd": 100}),
    )
    assert result.decision == "require_approval"
    assert result.approver == "ops-lead"
    assert result.safe_alternative is not None
    assert result.safe_alternative.params == {"customer_id": "cus_1", "amount_usd": 100}
    assert result.executed is False
    assert asked == []

    assert matimo.preflight("get_customer", {"customer_id": "cus_1"}).decision == "allow"
    assert matimo.preflight("nope", {}).code == "tool_not_found"
    small = matimo.preflight("refund_create", {"customer_id": "cus_1", "amount_usd": 1})
    assert small.approver == "onApproval callback"
