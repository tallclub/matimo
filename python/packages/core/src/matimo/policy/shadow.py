"""
Shadow (observe) enforcement.
Mirrors: packages/core/src/policy/shadow.ts

With ``enforcement="shadow"`` the SDK still evaluates every gate a call
would face under normal enforcement — policy, HITL quarantine and per-call
approval — but it never asks a real approver. A call that is allowed runs
for real and returns its normal result. A call that would require approval
or would be blocked is withheld (not executed) and ``execute()`` returns the
structured shadow decision instead of raising, so a host can audit what
governance *would* have done before turning enforcement on.

This is the open-source SDK behaviour only. It is not the hosted Matimo
platform's Shadow Mode, and it is not a dry run: allowed calls have real
side effects.

The decision dict has exactly the TypeScript SDK's keys (camelCase), so an
agent or audit consumer sees one wire shape from either SDK; both test
suites assert ``conformance/policy/shadow-mode.json``.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.audit_sink import redact_secrets
from matimo.policy.types import EnforcementMode, RiskLevel

ShadowDecisionKind = Literal["allowed", "would_require_approval", "would_block"]
"""What normal enforcement would have done with a call, observed in shadow mode."""

ShadowGate = Literal["none", "policy", "quarantine", "approval"]
"""The gate that decided a shadow outcome ("none" when the call was allowed)."""


def assert_enforcement_mode(value: Any) -> EnforcementMode:  # noqa: ANN401
    """Return ``value`` if it is a known enforcement mode, else raise. Never guesses."""
    if value in ("enforce", "shadow"):
        return value  # type: ignore[no-any-return]
    raise MatimoError(
        f"Invalid enforcement mode: {value!r} (expected 'enforce' or 'shadow')",
        ErrorCode.INVALID_SCHEMA,
        {"enforcement": value},
    )


def classify_shadow_decision(
    *,
    tool_name: str,
    risk_level: RiskLevel | str,
    params: dict[str, Any],
    policy_decision: Literal["allowed", "denied", "pending_approval"],
    policy_reason: str | None = None,
    quarantine_pre_approved: bool = False,
    requires_approval: bool = False,
    approval_bypassed: bool = False,
    timestamp: str | None = None,
) -> dict[str, Any]:
    """
    Classify one call's gate outcomes into a shadow decision. Pure: it asks
    no approver, writes no manifest and executes nothing. Gate precedence
    matches enforcement order — policy denial first, then quarantine, then
    per-call approval — so the reported gate is the first one that would
    have stopped the call.

    ``executed`` means "not withheld": an allowed call is then run, and the
    usual ``tool:executed`` / ``tool:execution_failed`` event reports how it
    ended. ``redactedParams`` is the call's params with secret-named values
    replaced by ``[REDACTED]`` (see ``redact_secrets``); the original params
    are never recorded. A quarantined tool whose current definition already
    has a signed approval in the manifest passes quarantine without a human
    being asked, in shadow mode exactly as under enforcement, and an
    approval that would be bypassed (pre-approved pattern / auto-approve,
    or the caller's ``approved`` flag — never for a mandatory-human call)
    does not withhold the call.
    """
    base: dict[str, Any] = {
        "shadow": True,
        "toolName": tool_name,
        "riskLevel": str(risk_level),
        "redactedParams": redact_secrets(params),
        "timestamp": timestamp or datetime.now(UTC).isoformat(),
    }

    if policy_decision == "denied":
        return {
            **base,
            "executed": False,
            "decision": "would_block",
            "gate": "policy",
            "reason": policy_reason or f"Policy denied execution of '{tool_name}'",
        }

    if policy_decision == "pending_approval" and not quarantine_pre_approved:
        return {
            **base,
            "executed": False,
            "decision": "would_require_approval",
            "gate": "quarantine",
            "reason": policy_reason or f"Tool '{tool_name}' is quarantined and requires human approval",
        }

    if requires_approval and not approval_bypassed:
        return {
            **base,
            "executed": False,
            "decision": "would_require_approval",
            "gate": "approval",
            "reason": f"Tool '{tool_name}' requires approval before execution",
        }

    return {
        **base,
        "executed": True,
        "decision": "allowed",
        "gate": "none",
        "reason": "Allowed under current policy",
    }
