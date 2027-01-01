"""
Machine-readable denial + safe alternative.

When a gate refuses a call, the raised ``MatimoError`` keeps its existing
``code`` and detail keys (back-compatible) and gains a structured denial::

    error.details["denial"] == {
        "code": "approval_denied",   # stable, branch on this
        "reason": "...",             # human-readable
        "tool": "refund_create",
        "retryable": False,
        "safeAlternative": {"kind": "approval", "action": "...", ...},
    }

Agents must branch on ``denial["code"]``, never parse ``reason``. The
shape is identical on the wire in the TypeScript SDK
(``policy/denial.ts``), and the codes are shared with the Agent
Preflight API.

Mirrors: typescript/packages/core/src/policy/denial.ts
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Literal

from matimo.policy.audit_sink import redact_secrets

DenialCode = Literal[
    "tool_not_found",
    "invalid_parameters",
    "tool_deprecated",
    "draft_tool_not_available",
    "insufficient_role",
    "policy_denied",
    "quarantine_denied",
    "approval_denied",
    "approval_unavailable",
]

DENIAL_CODES: tuple[str, ...] = (
    "tool_not_found",
    "invalid_parameters",
    "tool_deprecated",
    "draft_tool_not_available",
    "insufficient_role",
    "policy_denied",
    "quarantine_denied",
    "approval_denied",
    "approval_unavailable",
)

_RETRYABLE: dict[str, bool] = {
    "tool_not_found": False,
    "invalid_parameters": False,
    "tool_deprecated": False,
    "draft_tool_not_available": False,
    "insufficient_role": False,
    "policy_denied": False,
    "quarantine_denied": False,
    "approval_denied": False,
    # No approver was reachable; wiring one (or waiting for one) can succeed.
    "approval_unavailable": True,
}


@dataclass
class SafeAlternative:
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
class StructuredDenial:
    code: DenialCode
    reason: str
    tool: str
    # True when retrying the same call could succeed without changing it.
    retryable: bool
    safe_alternative: SafeAlternative

    def to_dict(self) -> dict[str, Any]:
        """The wire format — identical keys to the TypeScript StructuredDenial."""
        return {
            "code": self.code,
            "reason": self.reason,
            "tool": self.tool,
            "retryable": self.retryable,
            "safeAlternative": self.safe_alternative.to_dict(),
        }


@dataclass
class DenialInput:
    code: DenialCode
    tool: str
    reason: str
    available_tools: list[str] | None = None
    params: dict[str, Any] | None = None
    safe_alternative: SafeAlternative | None = None
    retryable: bool | None = None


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


def denial_code_for_policy_reason(reason: str) -> DenialCode:
    """Map a policy denial reason to a stable denial code."""
    lower = reason.lower()
    if "deprecated" in lower:
        return "tool_deprecated"
    if "draft" in lower and "production" in lower:
        return "draft_tool_not_available"
    if "requires admin" in lower or "lacks admin" in lower:
        return "insufficient_role"
    return "policy_denied"


def default_safe_alternative(denial_input: DenialInput) -> SafeAlternative:
    code, tool = denial_input.code, denial_input.tool
    if code == "tool_not_found":
        closest = closest_tool_name(tool, denial_input.available_tools or [])
        if closest is not None:
            return SafeAlternative(
                kind="call",
                tool=closest,
                params={},
                description=(f"Did you mean '{closest}'? Preflight that tool before calling it."),
            )
        return SafeAlternative(
            kind="action",
            action="list_tools",
            description="List the available tools and choose one that exists.",
        )
    if code == "invalid_parameters":
        return SafeAlternative(
            kind="call",
            tool=tool,
            params=redact_secrets(denial_input.params or {}),
            description="Fix the listed fields, then preflight again before calling.",
        )
    if code == "tool_deprecated":
        return SafeAlternative(
            kind="action",
            action="choose_another_tool",
            description=f"Tool '{tool}' is deprecated; choose a supported tool instead.",
        )
    if code == "draft_tool_not_available":
        return SafeAlternative(
            kind="action",
            action="use_non_production_environment",
            description=(f"Tool '{tool}' is a draft; run it outside production or get it approved first."),
        )
    if code == "insufficient_role":
        return SafeAlternative(
            kind="action",
            action="request_role",
            description=(f"Ask a human with the required role to run '{tool}', or request that role."),
        )
    if code == "quarantine_denied":
        return SafeAlternative(
            kind="approval",
            action="request_approval",
            description=(
                f"Tool '{tool}' is quarantined; submit it for human approval instead of executing it directly."
            ),
        )
    if code == "approval_denied":
        return SafeAlternative(
            kind="approval",
            action="revise_and_request_approval",
            description=(
                "A human declined this exact call. Revise it (smaller scope "
                "or amount) and submit the revised call for approval; do "
                "not retry it unchanged."
            ),
        )
    if code == "approval_unavailable":
        return SafeAlternative(
            kind="action",
            action="configure_approver",
            description=(
                "No approval callback is configured. Wire an approval "
                "callback (onApproval / on_approval), or submit the call "
                "through the async approval flow, so a human can decide."
            ),
        )
    return SafeAlternative(
        kind="action",
        action="contact_policy_owner",
        description=f"Policy blocks '{tool}'; ask the policy owner before retrying.",
    )


def build_denial(denial_input: DenialInput) -> StructuredDenial:
    return StructuredDenial(
        code=denial_input.code,
        reason=denial_input.reason,
        tool=denial_input.tool,
        retryable=(denial_input.retryable if denial_input.retryable is not None else _RETRYABLE[denial_input.code]),
        safe_alternative=denial_input.safe_alternative or default_safe_alternative(denial_input),
    )


def denial_details(denial_input: DenialInput) -> dict[str, Any]:
    """
    Detail keys to merge into a MatimoError's ``details`` alongside the
    existing keys, so older callers keep working and agents get the
    structured denial.
    """
    denial = build_denial(denial_input).to_dict()
    return {
        "denial": denial,
        "denialCode": denial["code"],
        "safeAlternative": denial["safeAlternative"],
    }


def get_denial(error: Any) -> dict[str, Any] | None:  # noqa: ANN401
    """
    Extract a structured denial from a raised error (or a plain dict that
    crossed a JSON boundary, e.g. MCP). Returns None when there is none.
    The returned dict is the wire format, identical to TypeScript's.
    """
    details = error.get("details") if isinstance(error, dict) else getattr(error, "details", None)
    if not isinstance(details, dict):
        return None
    denial = details.get("denial")
    if not isinstance(denial, dict):
        return None
    if (
        denial.get("code") not in DENIAL_CODES
        or not isinstance(denial.get("reason"), str)
        or not isinstance(denial.get("tool"), str)
        or not isinstance(denial.get("retryable"), bool)
        or not isinstance(denial.get("safeAlternative"), dict)
    ):
        return None
    return denial


def is_denial(error: Any, code: DenialCode | None = None) -> bool:  # noqa: ANN401
    """True when ``error`` carries a structured denial (optionally of ``code``)."""
    denial = get_denial(error)
    return denial is not None and (code is None or denial["code"] == code)
