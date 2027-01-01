"""
Agent Preflight API — "can I do this?" without doing it.

``evaluate_preflight`` is the pure decision core behind
``Matimo.preflight()`` / ``can_i()``. It mirrors the gate order of
``execute()`` (tool lookup → policy → parameter sanity → quarantine /
approval) but never executes the tool and never asks an approver, so an
agent can check a call, show a human the diff, or pick the safe
alternative before committing to anything.

``PreflightResult.to_dict()`` emits exactly the same JSON keys as the
TypeScript SDK's ``PreflightResult`` — one wire format for agents in both
languages. Secret-named parameter values are redacted in ``diff`` and
``safeAlternative.params``.

Mirrors: typescript/packages/core/src/policy/preflight.ts
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from matimo.policy.audit_sink import REDACTED, is_secret_key, redact_secrets
from matimo.policy.types import (
    PolicyDecision,
    PolicyDenied,
    PolicyPendingApproval,
    RiskLevel,
)

if TYPE_CHECKING:
    from matimo.core.models import PolicyContext, ToolDefinition

PreflightDecision = Literal["allow", "require_approval", "deny"]

# Stable machine-readable outcome codes. Denial codes are shared with the
# structured-denial vocabulary (matimo/policy/denial.py); agents should
# branch on ``code``, never on the human-readable ``reason``.
PreflightCode = Literal[
    "allowed",
    "approval_required",
    "quarantine_approval_required",
    "limit_exceeded_requires_approval",
    "tool_not_found",
    "invalid_parameters",
    "tool_deprecated",
    "draft_tool_not_available",
    "insufficient_role",
    "policy_denied",
]


@dataclass
class PreflightDiffEntry:
    field: str
    # Current value (from ``current``, or None when not supplied / absent).
    from_value: Any = None  # noqa: ANN401
    # Proposed value, redacted when the field names a secret.
    to_value: Any = None  # noqa: ANN401

    def to_dict(self) -> dict[str, Any]:
        return {"field": self.field, "from": self.from_value, "to": self.to_value}


@dataclass
class PreflightSafeAlternative:
    kind: Literal["call", "approval", "action"]
    description: str
    tool: str | None = None
    params: dict[str, Any] | None = None
    requires_approval: bool | None = None
    action: str | None = None

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"kind": self.kind, "description": self.description}
        if self.tool is not None:
            result["tool"] = self.tool
        if self.params is not None:
            result["params"] = self.params
        if self.requires_approval is not None:
            result["requiresApproval"] = self.requires_approval
        if self.action is not None:
            result["action"] = self.action
        return result


@dataclass
class PreflightParameterError:
    field: str
    code: Literal["missing_required", "invalid_type", "invalid_enum"]
    message: str
    expected_type: str | None = None
    received_type: str | None = None

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "field": self.field,
            "code": self.code,
            "message": self.message,
        }
        if self.expected_type is not None:
            result["expectedType"] = self.expected_type
        if self.received_type is not None:
            result["receivedType"] = self.received_type
        return result


@dataclass
class PreflightLimitExceeded:
    field: str
    proposed: float
    limit: float

    def to_dict(self) -> dict[str, Any]:
        return {"field": self.field, "proposed": self.proposed, "limit": self.limit}


@dataclass
class PreflightResult:
    tool: str
    decision: PreflightDecision
    code: PreflightCode
    reason: str
    risk_level: RiskLevel
    approver: str | None
    requires_approval: bool
    diff: list[PreflightDiffEntry] = field(default_factory=list)
    safe_alternative: PreflightSafeAlternative | None = None
    parameter_errors: list[PreflightParameterError] = field(default_factory=list)
    limits_exceeded: list[PreflightLimitExceeded] = field(default_factory=list)
    # Always False: preflight never executes.
    executed: bool = False

    def to_dict(self) -> dict[str, Any]:
        """The wire format — identical keys to the TypeScript PreflightResult."""
        return {
            "tool": self.tool,
            "decision": self.decision,
            "code": self.code,
            "reason": self.reason,
            "riskLevel": self.risk_level.value,
            "approver": self.approver,
            "requiresApproval": self.requires_approval,
            "executed": self.executed,
            "diff": [entry.to_dict() for entry in self.diff],
            "safeAlternative": (self.safe_alternative.to_dict() if self.safe_alternative else None),
            "parameterErrors": [error.to_dict() for error in self.parameter_errors],
            "limitsExceeded": [entry.to_dict() for entry in self.limits_exceeded],
        }


@dataclass
class PreflightOptions:
    """Options for Matimo.preflight(). Mirrors PreflightOptions in TS."""

    context: PolicyContext | None = None
    # Human-readable label for whoever would approve (e.g. "ops-lead").
    # Defaults to "onApproval callback" / "onHITL callback" by gate.
    approver: str | None = None
    # Host-supplied maximums for numeric parameters (e.g. {"amount_usd": 100}).
    limits: dict[str, float] | None = None
    # Current state the proposed params would change; diff is computed
    # against this. Without it, every proposed field diffs from None.
    current: dict[str, Any] | None = None


@dataclass
class PreflightInput:
    """Facts the instance gathers from its live gates; the decision is pure."""

    tool_name: str
    tool: ToolDefinition | None
    available_tools: list[str]
    params: dict[str, Any]
    policy_decision: PolicyDecision | None
    risk_level: RiskLevel
    requires_approval: bool
    approval_bypassed: bool = False
    quarantine_pre_approved: bool = False
    approver: str | None = None
    limits: dict[str, float] | None = None
    current: dict[str, Any] | None = None


def _type_name(value: Any) -> str:  # noqa: ANN401
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "string"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, list):
        return "array"
    return "object"


def _matches_type(expected: str, value: Any) -> bool:  # noqa: ANN401
    if expected == "string":
        return isinstance(value, str)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "array":
        return isinstance(value, list)
    if expected == "object":
        return isinstance(value, dict)
    return True


def check_preflight_parameters(tool: ToolDefinition, params: dict[str, Any]) -> list[PreflightParameterError]:
    """
    Top-level parameter sanity: required presence, primitive type, enum.
    A preflight check, not a replacement for execute-time validation;
    nested object/array contents are not inspected.
    """
    errors: list[PreflightParameterError] = []
    for field_name, spec in tool.parameters.items():
        value = params.get(field_name)
        if value is None:
            if spec.required is True and spec.default is None:
                errors.append(
                    PreflightParameterError(
                        field=field_name,
                        code="missing_required",
                        message=f"{field_name}: missing required parameter",
                        expected_type=spec.type.value,
                    )
                )
            continue
        if not _matches_type(spec.type.value, value):
            errors.append(
                PreflightParameterError(
                    field=field_name,
                    code="invalid_type",
                    message=(f"{field_name}: expected {spec.type.value}, received {_type_name(value)}"),
                    expected_type=spec.type.value,
                    received_type=_type_name(value),
                )
            )
            continue
        if spec.enum is not None and not any(
            allowed == value and type(allowed) is type(value) for allowed in spec.enum
        ):
            errors.append(
                PreflightParameterError(
                    field=field_name,
                    code="invalid_enum",
                    message=f"{field_name}: value is not one of the allowed values",
                    expected_type=spec.type.value,
                    received_type=_type_name(value),
                )
            )
    return sorted(errors, key=lambda error: error.field)


def _build_diff(params: dict[str, Any], current: dict[str, Any] | None) -> list[PreflightDiffEntry]:
    diff: list[PreflightDiffEntry] = []
    for field_name in sorted(params):
        from_value = (current or {}).get(field_name)
        to_value = params.get(field_name)
        if json.dumps(from_value, sort_keys=True, default=str) == json.dumps(to_value, sort_keys=True, default=str):
            continue
        secret = is_secret_key(field_name)
        diff.append(
            PreflightDiffEntry(
                field=field_name,
                from_value=(REDACTED if secret and from_value is not None else redact_secrets(from_value)),
                to_value=(REDACTED if secret and to_value is not None else redact_secrets(to_value)),
            )
        )
    return diff


def _edit_distance(a: str, b: str) -> int:
    rows = [[i] + [0] * len(b) for i in range(len(a) + 1)]
    for j in range(1, len(b) + 1):
        rows[0][j] = j
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            rows[i][j] = min(
                rows[i - 1][j] + 1,
                rows[i][j - 1] + 1,
                rows[i - 1][j - 1] + (0 if a[i - 1] == b[j - 1] else 1),
            )
    return rows[len(a)][len(b)]


def closest_tool_name(tool_name: str, available_tools: list[str]) -> str | None:
    """Closest registered tool name, when one is plausibly what was meant."""
    best: str | None = None
    best_distance = math.inf
    for candidate in sorted(available_tools):
        distance = _edit_distance(tool_name.lower(), candidate.lower())
        if distance < best_distance:
            best = candidate
            best_distance = distance
    if best is None:
        return None
    threshold = max(2, len(tool_name) // 3)
    return best if best_distance <= threshold else None


def classify_policy_denial(tool_name: str, reason: str) -> tuple[PreflightCode, PreflightSafeAlternative]:
    """Map a policy denial reason to a stable code + safe alternative."""
    lower = reason.lower()
    if "deprecated" in lower:
        return "tool_deprecated", PreflightSafeAlternative(
            kind="action",
            action="choose_another_tool",
            description=f"Tool '{tool_name}' is deprecated; choose a supported tool instead.",
        )
    if "draft" in lower and "production" in lower:
        return "draft_tool_not_available", PreflightSafeAlternative(
            kind="action",
            action="use_non_production_environment",
            description=(f"Tool '{tool_name}' is a draft; run it outside production or get it approved first."),
        )
    if "requires admin" in lower or "lacks admin" in lower:
        return "insufficient_role", PreflightSafeAlternative(
            kind="action",
            action="request_role",
            description=(f"Ask a human with the required role to run '{tool_name}', or request that role."),
        )
    return "policy_denied", PreflightSafeAlternative(
        kind="action",
        action="contact_policy_owner",
        description=f"Policy blocks '{tool_name}'; ask the policy owner before retrying.",
    )


def evaluate_preflight(preflight_input: PreflightInput) -> PreflightResult:
    inp = preflight_input
    diff = _build_diff(inp.params, inp.current)

    def result(
        decision: PreflightDecision,
        code: PreflightCode,
        reason: str,
        **kwargs: Any,  # noqa: ANN401
    ) -> PreflightResult:
        return PreflightResult(
            tool=inp.tool_name,
            decision=decision,
            code=code,
            reason=reason,
            risk_level=kwargs.pop("risk_level", inp.risk_level),
            approver=kwargs.pop("approver", None),
            requires_approval=kwargs.pop("requires_approval", inp.requires_approval),
            diff=diff,
            **kwargs,
        )

    if inp.tool is None:
        closest = closest_tool_name(inp.tool_name, inp.available_tools)
        alternative = (
            PreflightSafeAlternative(
                kind="call",
                tool=closest,
                params={},
                description=(f"Did you mean '{closest}'? Preflight that tool before calling it."),
            )
            if closest is not None
            else PreflightSafeAlternative(
                kind="action",
                action="list_tools",
                description="List the available tools and choose one that exists.",
            )
        )
        return result(
            "deny",
            "tool_not_found",
            f"Tool '{inp.tool_name}' not found in registry",
            safe_alternative=alternative,
        )

    policy = inp.policy_decision
    if isinstance(policy, PolicyDenied):
        code: PreflightCode
        code, alternative = classify_policy_denial(inp.tool_name, policy.reason)
        return result(
            "deny",
            code,
            policy.reason,
            risk_level=policy.risk_level or inp.risk_level,
            safe_alternative=alternative,
        )

    parameter_errors = check_preflight_parameters(inp.tool, inp.params)
    if parameter_errors:
        bad_fields = {error.field for error in parameter_errors}
        corrected = {name: value for name, value in inp.params.items() if name not in bad_fields}
        for name, spec in inp.tool.parameters.items():
            if name not in corrected and spec.default is not None:
                corrected[name] = spec.default
        return result(
            "deny",
            "invalid_parameters",
            f"Invalid parameters for tool '{inp.tool_name}': " + "; ".join(error.message for error in parameter_errors),
            parameter_errors=parameter_errors,
            safe_alternative=PreflightSafeAlternative(
                kind="call",
                tool=inp.tool_name,
                params=redact_secrets(corrected),
                requires_approval=inp.requires_approval and not inp.approval_bypassed,
                description="Fix the listed fields, then preflight again before calling.",
            ),
        )

    limits_exceeded: list[PreflightLimitExceeded] = []
    for field_name, limit in (inp.limits or {}).items():
        proposed = inp.params.get(field_name)
        if isinstance(proposed, (int, float)) and not isinstance(proposed, bool) and proposed > limit:
            limits_exceeded.append(PreflightLimitExceeded(field=field_name, proposed=proposed, limit=limit))
    limits_exceeded.sort(key=lambda entry: entry.field)

    quarantined = isinstance(policy, PolicyPendingApproval) and not inp.quarantine_pre_approved
    approval_needed = inp.requires_approval and not inp.approval_bypassed

    if quarantined or approval_needed or limits_exceeded:
        capped = dict(inp.params)
        for exceeded in limits_exceeded:
            capped[exceeded.field] = exceeded.limit
        if quarantined:
            code = "quarantine_approval_required"
            reason = policy.reason  # type: ignore[union-attr]
        elif limits_exceeded and not approval_needed:
            code = "limit_exceeded_requires_approval"
            reason = "; ".join(
                f"{e.field}={_format_number(e.proposed)} exceeds the limit of {_format_number(e.limit)}"
                for e in limits_exceeded
            )
        else:
            code = "approval_required"
            reason = (
                "; ".join(
                    f"{e.field}={_format_number(e.proposed)} exceeds the limit of {_format_number(e.limit)}"
                    for e in limits_exceeded
                )
                if limits_exceeded
                else f"Tool '{inp.tool_name}' requires human approval before it runs"
            )
        alternative = (
            PreflightSafeAlternative(
                kind="call",
                tool=inp.tool_name,
                params=redact_secrets(capped),
                requires_approval=approval_needed or quarantined,
                description=(
                    "Call with the capped value(s) to stay within the limit, or submit the original call for approval."
                ),
            )
            if limits_exceeded
            else PreflightSafeAlternative(
                kind="approval",
                action="request_approval",
                description=("Submit this exact call for human approval instead of executing it directly."),
            )
        )
        return result(
            "require_approval",
            code,
            reason,
            approver=inp.approver or ("onHITL callback" if quarantined else "onApproval callback"),
            requires_approval=True,
            limits_exceeded=limits_exceeded,
            safe_alternative=alternative,
        )

    return result(
        "allow",
        "allowed",
        f"Tool '{inp.tool_name}' may run; approval is pre-approved for this call"
        if inp.approval_bypassed
        else f"Tool '{inp.tool_name}' may run without approval",
        requires_approval=False,
    )


def _format_number(value: float) -> str:
    """Format like JS String(number): 1850 not 1850.0."""
    if isinstance(value, int) or float(value).is_integer():
        return str(int(value))
    return repr(float(value))
