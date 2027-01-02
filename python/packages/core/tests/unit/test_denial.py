"""
Structured denial: conformance/policy/structured-denial.json is asserted by
typescript/packages/core/test/unit/policy/denial.test.ts identically.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo import Matimo, get_denial, is_denial
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.denial import (
    DenialInput,
    build_denial,
    denial_code_for_policy_reason,
    denial_details,
)

_FIXTURE_PATH = Path(__file__).resolve().parents[5] / "conformance" / "policy" / "structured-denial.json"
_FIXTURE: dict[str, Any] = json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", _FIXTURE["cases"], ids=[f"{c['code']}:{c['tool']}" for c in _FIXTURE["cases"]])
def test_denial_conformance(case: dict[str, Any]) -> None:
    denial = build_denial(
        DenialInput(
            code=case["code"],
            tool=case["tool"],
            reason=case["reason"],
            available_tools=case.get("availableTools"),
            params=case.get("params"),
        )
    ).to_dict()
    expected = case["expected"]
    assert denial["code"] == case["code"]
    assert denial["retryable"] == expected["retryable"]
    alternative = denial["safeAlternative"]
    assert alternative["kind"] == expected["safeAlternativeKind"]
    assert alternative.get("tool") == expected["safeAlternativeTool"]
    assert alternative.get("action") == expected["safeAlternativeAction"]
    assert alternative["description"]


@pytest.mark.parametrize("entry", _FIXTURE["policyReasons"], ids=[e["expectedCode"] for e in _FIXTURE["policyReasons"]])
def test_policy_reason_classification(entry: dict[str, Any]) -> None:
    assert denial_code_for_policy_reason(entry["reason"]) == entry["expectedCode"]


def test_redaction_and_details_and_parsing() -> None:
    denial = build_denial(
        DenialInput(
            code="invalid_parameters",
            tool="refund_create",
            reason="bad",
            params={"amount_usd": "lots", "api_token": "sk-secret"},
        )
    )
    assert denial.safe_alternative.params == {
        "amount_usd": "lots",
        "api_token": "[REDACTED]",
    }
    details = denial_details(DenialInput(code="approval_denied", tool="x", reason="no"))
    assert details["denialCode"] == "approval_denied"
    assert details["safeAlternative"] == details["denial"]["safeAlternative"]

    error = MatimoError("nope", ErrorCode.EXECUTION_FAILED, details)
    assert get_denial(error)["code"] == "approval_denied"  # type: ignore[index]
    assert is_denial(error)
    assert is_denial(error, "approval_denied")
    assert not is_denial(error, "policy_denied")
    assert get_denial({"details": details})["code"] == "approval_denied"  # type: ignore[index]
    assert get_denial(None) is None
    assert get_denial("nope") is None
    assert get_denial(ValueError("plain")) is None
    assert get_denial({"details": {"denial": {"code": "bogus"}}}) is None
    assert get_denial({"details": None}) is None


_TOOLS = {
    "refund_create/definition.yaml": """name: refund_create
version: '1.0.0'
description: Create a refund
requires_approval: true
risk: high
parameters:
  customer_id: { type: string, required: true, description: Customer id }
execution:
  type: http
  method: POST
  url: 'https://api.example.com/refunds'
""",
    "old_refund/definition.yaml": """name: old_refund
version: '1.0.0'
description: Old refund tool
deprecated: true
deprecation_message: 'Tool "old_refund" is deprecated, use refund_create'
execution:
  type: http
  method: POST
  url: 'https://api.example.com/old-refunds'
""",
}


async def _init(tmp_path: Path, **kwargs: Any) -> Matimo:  # noqa: ANN401
    tools_dir = tmp_path / "tools"
    for rel, content in _TOOLS.items():
        target = tools_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    return await Matimo.init(str(tools_dir), log_level="silent", approval_dir=str(tmp_path), **kwargs)


async def test_gate_refusals_carry_structured_denials(tmp_path: Path) -> None:
    async def decline(request: Any) -> bool:  # noqa: ANN401
        return False

    matimo = await _init(tmp_path, on_approval=decline)
    with pytest.raises(MatimoError) as caught:
        await matimo.execute("refund_create", {"customer_id": "cus_1"})
    assert is_denial(caught.value, "approval_denied")
    denial = get_denial(caught.value)
    assert denial is not None and denial["retryable"] is False
    assert denial["safeAlternative"]["action"] == "revise_and_request_approval"

    with pytest.raises(MatimoError) as caught:
        await matimo.execute("old_refund", {})
    assert is_denial(caught.value, "tool_deprecated")

    with pytest.raises(MatimoError) as caught:
        await matimo.execute("refund_creat", {})
    assert is_denial(caught.value, "tool_not_found")
    denial = get_denial(caught.value)
    assert denial is not None
    assert denial["safeAlternative"]["tool"] == "refund_create"
    # Existing detail keys are preserved for older callers.
    assert caught.value.details["tool_name"] == "refund_creat"
    assert caught.value.code == ErrorCode.TOOL_NOT_FOUND


async def test_approval_unavailable_is_retryable(tmp_path: Path) -> None:
    matimo = await _init(tmp_path)
    with pytest.raises(MatimoError) as caught:
        await matimo.execute("refund_create", {"customer_id": "cus_1"})
    assert is_denial(caught.value, "approval_unavailable")
    denial = get_denial(caught.value)
    assert denial is not None and denial["retryable"] is True
