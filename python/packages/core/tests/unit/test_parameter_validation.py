"""Argument validation (B3): params are checked against the tool's
declared parameters before policy, approval (incl. MCP elicitation)
or execution.

Cross-SDK conformance cases come from
conformance/validation/parameter-validation.json, asserted identically by
typescript/packages/core/test/unit/parameter-validation.test.ts.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from matimo.approval.handler import ApprovalHandler
from matimo.core.models import (
    HttpExecution,
    Parameter,
    ParameterType,
    ToolDefinition,
)
from matimo.core.parameter_validation import (
    assert_valid_tool_parameters,
    validate_tool_parameters,
)
from matimo.core.registry import ToolRegistry
from matimo.errors import ErrorCode, MatimoError
from matimo.instance import Matimo
from matimo.policy.default_policy import DefaultPolicyEngine
from matimo.policy.types import PolicyConfig

_FIXTURE = Path(__file__).resolve().parents[5] / "conformance" / "validation" / "parameter-validation.json"


def _fixture_tool() -> ToolDefinition:
    fixture = json.loads(_FIXTURE.read_text())
    return ToolDefinition(
        name=fixture["tool"]["name"],
        description="conformance fixture",
        parameters={name: Parameter.model_validate(schema) for name, schema in fixture["tool"]["parameters"].items()},
        execution=HttpExecution(type="http", method="POST", url="https://api.example.com/refunds"),
    )


def _cases() -> list[Any]:
    fixture = json.loads(_FIXTURE.read_text())
    return [pytest.param(case["params"], case["expected_errors"], id=case["name"]) for case in fixture["cases"]]


class TestConformance:
    @pytest.mark.parametrize(("params", "expected_errors"), _cases())
    def test_cases(self, params: Any, expected_errors: list[dict[str, Any]]) -> None:  # noqa: ANN401
        assert validate_tool_parameters(_fixture_tool(), params) == expected_errors


def _refund_tool() -> ToolDefinition:
    return ToolDefinition(
        name="refund_create",
        description="Issue a refund",
        requires_approval=True,
        parameters={
            "customer_id": Parameter(type=ParameterType.STRING, description="Customer", required=True),
            "amount_usd": Parameter(type=ParameterType.NUMBER, description="Amount", required=True),
            "level": Parameter(type=ParameterType.NUMBER, description="Level", enum=[1, 2]),
            "flag": Parameter(type=ParameterType.BOOLEAN, description="Flag", enum=[True]),
        },
        execution=HttpExecution(type="http", method="POST", url="https://api.example.com/refunds"),
    )


class TestEdgeCases:
    def test_rejects_nan_and_infinity_as_numbers(self) -> None:
        tool = _refund_tool()
        for amount in (math.nan, math.inf, -math.inf):
            errors = validate_tool_parameters(tool, {"customer_id": "cus_1", "amount_usd": amount})
            assert errors == [
                {
                    "field": "amount_usd",
                    "code": "invalid_type",
                    "message": "expected number, received number",
                    "expectedType": "number",
                    "receivedType": "number",
                }
            ]

    def test_bool_is_not_a_number_and_int_is_not_a_bool(self) -> None:
        errors = validate_tool_parameters(_refund_tool(), {"customer_id": "cus_1", "amount_usd": True, "flag": 1})
        assert [e["code"] for e in errors] == ["invalid_type", "invalid_type"]

    def test_numeric_and_boolean_enums_use_strict_equality(self) -> None:
        tool = _refund_tool()
        base = {"customer_id": "cus_1", "amount_usd": 1}
        assert validate_tool_parameters(tool, {**base, "level": 3})[0]["code"] == ("invalid_enum")
        assert validate_tool_parameters(tool, {**base, "level": 2}) == []
        # 1.0 is the same number as 1, as in JS
        assert validate_tool_parameters(tool, {**base, "level": 1.0}) == []
        assert validate_tool_parameters(tool, {**base, "flag": True}) == []

    def test_non_json_value_reports_its_type_name(self) -> None:
        errors = validate_tool_parameters(_refund_tool(), {"customer_id": {"cus_1"}, "amount_usd": 1})
        assert errors[0]["receivedType"] == "set"

    def test_fractional_bounds_format_like_js(self) -> None:
        tool = ToolDefinition(
            name="dose",
            description="Dose",
            parameters={"ml": Parameter(type=ParameterType.NUMBER, description="ml", required=True, min=0.5)},
            execution=HttpExecution(type="http", method="GET", url="https://api.example.com/x"),
        )
        errors = validate_tool_parameters(tool, {"ml": 0.25})
        assert errors[0]["message"] == "expected number >= 0.5, received 0.25"

    def test_no_declared_parameters_accepts_any_object(self) -> None:
        tool = ToolDefinition(
            name="echo",
            description="Echo",
            execution=HttpExecution(type="http", method="GET", url="https://api.example.com/x"),
        )
        assert validate_tool_parameters(tool, {"anything": "goes"}) == []
        assert validate_tool_parameters(tool, {}) == []

    def test_null_array_items_unless_items_required(self) -> None:
        tool = ToolDefinition(
            name="tagger",
            description="Tag",
            parameters={
                "tags": Parameter(
                    type=ParameterType.ARRAY,
                    description="Tags",
                    items=Parameter(type=ParameterType.STRING),
                ),
                "ids": Parameter(
                    type=ParameterType.ARRAY,
                    description="Ids",
                    items=Parameter(type=ParameterType.STRING, required=True),
                ),
            },
            execution=HttpExecution(type="http", method="GET", url="https://api.example.com/x"),
        )
        assert validate_tool_parameters(tool, {"tags": [None]}) == []
        assert validate_tool_parameters(tool, {"ids": [None]}) == [
            {
                "field": "ids[0]",
                "code": "missing_required",
                "message": "missing required parameter",
                "expectedType": "string",
            }
        ]
        # Python-only leniency: a tuple is accepted as an array.
        assert validate_tool_parameters(tool, {"tags": ("a", "b")}) == []


class TestAssertValidToolParameters:
    def test_raises_validation_failed_listing_every_violation(self) -> None:
        with pytest.raises(MatimoError) as exc:
            assert_valid_tool_parameters(_refund_tool(), {"amount_usd": "lots", "secret_note": "hunter2"})
        assert exc.value.code == ErrorCode.VALIDATION_FAILED
        assert str(exc.value) == (
            "Invalid parameters for tool 'refund_create': "
            "customer_id: missing required parameter; "
            "amount_usd: expected number, received string"
        )
        assert exc.value.details["tool_name"] == "refund_create"
        # Received values are never echoed (they may be secrets).
        assert "hunter2" not in json.dumps(exc.value.details)
        assert "lots" not in json.dumps(exc.value.details)

    def test_valid_params_do_not_raise(self) -> None:
        assert_valid_tool_parameters(_refund_tool(), {"customer_id": "cus_1", "amount_usd": 42})


def _matimo(on_approval: Any) -> Matimo:  # noqa: ANN401
    reg = ToolRegistry()
    reg.register(_refund_tool())
    with patch.dict("os.environ", {"MATIMO_AUTO_APPROVE": "", "MATIMO_APPROVED_PATTERNS": ""}):
        handler = ApprovalHandler()
    matimo = Matimo(
        registry=reg,
        policy_engine=DefaultPolicyEngine(PolicyConfig()),
        loader=MagicMock(),
        tool_paths=[],
        on_event=None,
        on_hitl=None,
        matimo_logger=MagicMock(),
        approval_handler=handler,
        on_approval=on_approval,
    )
    matimo._dispatch = AsyncMock(return_value={"ok": True})  # type: ignore[method-assign]
    return matimo


class TestExecuteOrdering:
    """Validation runs before approval (MCP elicitation rides the same
    on_approval callback) and before execution."""

    pytestmark = pytest.mark.asyncio

    async def test_amount_as_word_rejected_before_approval(self) -> None:
        on_approval = AsyncMock(return_value=True)
        matimo = _matimo(on_approval)
        with pytest.raises(MatimoError) as exc:
            await matimo.execute("refund_create", {"customer_id": "cus_1", "amount_usd": "lots"})
        assert exc.value.code == ErrorCode.VALIDATION_FAILED
        on_approval.assert_not_awaited()
        matimo._dispatch.assert_not_awaited()  # type: ignore[attr-defined]

    async def test_missing_required_rejected_before_approval(self) -> None:
        on_approval = AsyncMock(return_value=True)
        matimo = _matimo(on_approval)
        with pytest.raises(MatimoError, match="missing required parameter"):
            await matimo.execute("refund_create", {})
        on_approval.assert_not_awaited()
        matimo._dispatch.assert_not_awaited()  # type: ignore[attr-defined]

    async def test_valid_call_still_asks_approval_and_runs(self) -> None:
        on_approval = AsyncMock(return_value=True)
        matimo = _matimo(on_approval)
        result = await matimo.execute("refund_create", {"customer_id": "cus_1", "amount_usd": 42})
        assert result == {"ok": True}
        on_approval.assert_awaited_once()
        matimo._dispatch.assert_awaited_once()  # type: ignore[attr-defined]


def test_require_any_of_rejects_a_call_with_none_of_the_fields() -> None:
    tool = ToolDefinition.model_validate(
        {
            "name": "update_thing",
            "description": "d",
            "version": "1.0.0",
            "parameters": {"a": {"type": "string"}, "b": {"type": "boolean"}},
            "require_any_of": ["a", "b"],
            "execution": {"type": "http", "method": "PUT", "url": "https://example.com"},
        }
    )
    assert validate_tool_parameters(tool, {"a": None}) == [
        {"field": "a|b", "code": "missing_required", "message": "at least one of a, b is required"}
    ]
    assert validate_tool_parameters(tool, {"b": False}) == []
    assert validate_tool_parameters(tool, {"a": ""}) == []
