"""
Built-in policy packs: ready-made rule sets for common agent workflows.

A policy pack is plain data — an ordered list of rules. ``evaluate_policy_pack``
walks the rules in order; the first rule whose tool-name pattern matches and
whose optional parameter condition holds decides the call. When no rule
matches, the pack's default decision applies (``allow`` for every built-in
pack, so a pack only ever *adds* gates for the workflow it describes).

Packs are advisory inputs to your own gate, not a replacement for the policy
engine: wire the decision into your approval flow, e.g. treat
``require_approval`` as "ask a human" and ``block`` as "never run".
Thresholds are starting points — copy a pack with ``create_policy_pack`` and
tune the numbers to your business.

Mirrors: typescript/packages/core/src/policy/packs.ts
"""

from __future__ import annotations

import fnmatch
from dataclasses import dataclass
from typing import Any, Literal

PackDecision = Literal["allow", "require_approval", "block"]
PackRiskLevel = Literal["low", "medium", "high", "critical"]

_DECISIONS: tuple[str, ...] = ("allow", "require_approval", "block")
_RISK_BY_DECISION: dict[str, PackRiskLevel] = {
    "allow": "low",
    "require_approval": "high",
    "block": "critical",
}
_SEVERITY: dict[str, int] = {"allow": 0, "require_approval": 1, "block": 2}


@dataclass(frozen=True)
class PolicyPackRule:
    """One rule in a policy pack. Mirrors PolicyPackRule in packs.ts."""

    id: str
    description: str
    decision: PackDecision
    tool_patterns: tuple[str, ...]
    # Optional numeric condition: first present numeric param among
    # amount_params is compared with amount_threshold using amount_op.
    amount_params: tuple[str, ...] = ()
    amount_op: Literal["gt", "gte", "lt", "lte"] | None = None
    amount_threshold: float | None = None
    # Optional equality condition on a single param (strings compare
    # case-insensitively).
    param_equals: tuple[str, Any] | None = None
    risk_level: PackRiskLevel | None = None


@dataclass(frozen=True)
class PolicyPack:
    """A named, ordered rule set. Mirrors PolicyPack in packs.ts."""

    name: str
    description: str
    rules: tuple[PolicyPackRule, ...]
    default_decision: PackDecision = "allow"


@dataclass(frozen=True)
class PolicyPackEvaluation:
    """Result of evaluating one call against a pack. Mirrors packs.ts."""

    pack: str
    tool_name: str
    decision: PackDecision
    rule_id: str | None
    reason: str
    risk_level: PackRiskLevel


def _rule(
    rule_id: str,
    description: str,
    decision: PackDecision,
    patterns: list[str],
    **kwargs: Any,  # noqa: ANN401
) -> PolicyPackRule:
    return PolicyPackRule(
        id=rule_id,
        description=description,
        decision=decision,
        tool_patterns=tuple(patterns),
        **kwargs,
    )


_AMOUNT = ("amount", "refund_amount", "value", "total")
_PAYMENT_AMOUNT = ("amount", "payment_amount", "value", "total")
_ROWS = ("row_count", "rows", "record_count", "limit")
_RECIPIENTS = ("recipient_count", "recipients_count", "audience_size")

_REFUNDS = PolicyPack(
    name="refunds",
    description="Customer refunds and chargebacks: small refunds flow, "
    "large ones need a human, extreme or invalid ones never run.",
    rules=(
        _rule(
            "refunds.read",
            "Reading refund status is safe.",
            "allow",
            ["*refund*status*", "get_*refund*", "list_*refund*", "*chargeback*status*"],
        ),
        _rule(
            "refunds.negative-amount",
            "A refund amount below zero is invalid.",
            "block",
            ["*refund*", "*chargeback*"],
            amount_params=_AMOUNT,
            amount_op="lt",
            amount_threshold=0,
        ),
        _rule(
            "refunds.block-over-10000",
            "Refunds over 10000 are blocked outright.",
            "block",
            ["*refund*", "*chargeback*"],
            amount_params=_AMOUNT,
            amount_op="gt",
            amount_threshold=10000,
        ),
        _rule(
            "refunds.approve-over-500",
            "Refunds over 500 need human approval.",
            "require_approval",
            ["*refund*", "*chargeback*"],
            amount_params=_AMOUNT,
            amount_op="gt",
            amount_threshold=500,
        ),
        _rule(
            "refunds.approve-any",
            "Any other refund or chargeback needs approval.",
            "require_approval",
            ["*refund*", "*chargeback*"],
        ),
    ),
)

_SUPPORT = PolicyPack(
    name="support",
    description="Customer support: reads flow, outbound messages and "
    "destructive ticket actions need a human, bulk sends are blocked.",
    rules=(
        _rule(
            "support.read",
            "Reading tickets and customers is safe.",
            "allow",
            [
                "get_*ticket*",
                "list_*ticket*",
                "search_*ticket*",
                "get_*customer*",
                "search_*customer*",
                "*ticket*status*",
            ],
        ),
        _rule(
            "support.block-bulk-over-100",
            "Messaging more than 100 recipients at once is blocked.",
            "block",
            ["*send*", "*message*", "*reply*", "*email*"],
            amount_params=_RECIPIENTS,
            amount_op="gt",
            amount_threshold=100,
        ),
        _rule(
            "support.approve-bulk-over-10",
            "Messaging more than 10 recipients needs approval.",
            "require_approval",
            ["*send*", "*message*", "*reply*", "*email*"],
            amount_params=_RECIPIENTS,
            amount_op="gt",
            amount_threshold=10,
        ),
        _rule(
            "support.approve-outbound",
            "Outbound customer messages need approval.",
            "require_approval",
            ["*send*message*", "*send*email*", "*reply*", "*respond*"],
        ),
        _rule(
            "support.approve-destructive",
            "Closing or deleting tickets/customers needs approval.",
            "require_approval",
            ["*delete*ticket*", "*close*ticket*", "*delete*customer*", "*merge*ticket*"],
        ),
    ),
)

_FINANCE = PolicyPack(
    name="finance",
    description="Money movement: reads flow, payments need a human, very large payments and ledger deletion never run.",
    rules=(
        _rule(
            "finance.read",
            "Reading balances and reports is safe.",
            "allow",
            ["get_*balance*", "list_*transaction*", "get_*invoice*", "list_*invoice*", "*report*view*", "get_*report*"],
        ),
        _rule(
            "finance.block-delete-ledger",
            "Deleting ledger/journal records is blocked.",
            "block",
            ["*delete*ledger*", "*delete*journal*", "*purge*transaction*"],
        ),
        _rule(
            "finance.negative-amount",
            "A payment amount below zero is invalid.",
            "block",
            ["*payment*", "*payout*", "*transfer*"],
            amount_params=_PAYMENT_AMOUNT,
            amount_op="lt",
            amount_threshold=0,
        ),
        _rule(
            "finance.block-over-50000",
            "Payments over 50000 are blocked outright.",
            "block",
            ["*payment*", "*payout*", "*transfer*"],
            amount_params=_PAYMENT_AMOUNT,
            amount_op="gt",
            amount_threshold=50000,
        ),
        _rule(
            "finance.approve-over-1000",
            "Payments over 1000 need human approval.",
            "require_approval",
            ["*payment*", "*payout*", "*transfer*"],
            amount_params=_PAYMENT_AMOUNT,
            amount_op="gt",
            amount_threshold=1000,
        ),
        _rule(
            "finance.approve-any",
            "Any payment, payout, transfer or sent invoice needs approval.",
            "require_approval",
            ["*payment*", "*payout*", "*transfer*", "*send*invoice*"],
        ),
    ),
)

_EXPORTS = PolicyPack(
    name="exports",
    description="Data exports: small exports need a human, huge exports and exports including secrets never run.",
    rules=(
        _rule(
            "exports.block-secrets",
            "Exports including secrets are blocked.",
            "block",
            ["*export*", "*download*", "*dump*"],
            param_equals=("include_secrets", True),
        ),
        _rule(
            "exports.block-over-100000-rows",
            "Exports over 100000 rows are blocked outright.",
            "block",
            ["*export*", "*download*", "*dump*"],
            amount_params=_ROWS,
            amount_op="gt",
            amount_threshold=100000,
        ),
        _rule(
            "exports.approve-pii",
            "Exports including PII need human approval.",
            "require_approval",
            ["*export*", "*download*", "*dump*"],
            param_equals=("include_pii", True),
        ),
        _rule(
            "exports.approve-over-1000-rows",
            "Exports over 1000 rows need human approval.",
            "require_approval",
            ["*export*", "*download*", "*dump*"],
            amount_params=_ROWS,
            amount_op="gt",
            amount_threshold=1000,
        ),
        _rule(
            "exports.approve-any",
            "Any export or bulk download needs approval.",
            "require_approval",
            ["*export*", "*download*", "*dump*"],
        ),
    ),
)

_BUILTIN_PACKS: dict[str, PolicyPack] = {pack.name: pack for pack in (_REFUNDS, _SUPPORT, _FINANCE, _EXPORTS)}


def list_policy_packs() -> list[PolicyPack]:
    """All built-in packs, in name order. Mirrors listPolicyPacks()."""
    return [_BUILTIN_PACKS[name] for name in sorted(_BUILTIN_PACKS)]


def get_policy_pack(name: str) -> PolicyPack:
    """Look up a built-in pack by name. Raises ValueError if unknown."""
    pack = _BUILTIN_PACKS.get(name.strip().lower())
    if pack is None:
        raise ValueError(f"Unknown policy pack: {name!r}. Available: {', '.join(sorted(_BUILTIN_PACKS))}")
    return pack


def create_policy_pack(
    name: str,
    description: str,
    rules: list[PolicyPackRule],
    default_decision: PackDecision = "allow",
) -> PolicyPack:
    """Build a custom pack, validating rule ids, decisions and patterns."""
    if not name.strip():
        raise ValueError("Policy pack name must not be empty")
    if default_decision not in _DECISIONS:
        raise ValueError(f"Invalid default decision: {default_decision!r}")
    seen: set[str] = set()
    for rule in rules:
        if not rule.id.strip():
            raise ValueError("Policy pack rule id must not be empty")
        if rule.id in seen:
            raise ValueError(f"Duplicate policy pack rule id: {rule.id!r}")
        seen.add(rule.id)
        if rule.decision not in _DECISIONS:
            raise ValueError(f"Invalid decision for rule {rule.id!r}: {rule.decision!r}")
        if not rule.tool_patterns or any(not p.strip() for p in rule.tool_patterns):
            raise ValueError(f"Rule {rule.id!r} needs at least one tool pattern")
        if (rule.amount_op is None) != (rule.amount_threshold is None):
            raise ValueError(f"Rule {rule.id!r}: amount_op and amount_threshold go together")
        if rule.amount_op is not None and not rule.amount_params:
            raise ValueError(f"Rule {rule.id!r}: amount condition needs amount_params")
    return PolicyPack(
        name=name.strip().lower(),
        description=description,
        rules=tuple(rules),
        default_decision=default_decision,
    )


def _numeric_param(params: dict[str, Any], names: tuple[str, ...]) -> float | None:
    for name in names:
        value = params.get(name)
        if isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            return float(value)
    return None


def _amount_matches(rule: PolicyPackRule, params: dict[str, Any]) -> bool:
    if rule.amount_op is None or rule.amount_threshold is None:
        return True
    value = _numeric_param(params, rule.amount_params)
    if value is None:
        return False
    threshold = rule.amount_threshold
    if rule.amount_op == "gt":
        return value > threshold
    if rule.amount_op == "gte":
        return value >= threshold
    if rule.amount_op == "lt":
        return value < threshold
    return value <= threshold


def _equals_matches(rule: PolicyPackRule, params: dict[str, Any]) -> bool:
    if rule.param_equals is None:
        return True
    name, expected = rule.param_equals
    if name not in params:
        return False
    actual = params[name]
    if isinstance(actual, str) and isinstance(expected, str):
        return actual.lower() == expected.lower()
    return bool(actual == expected)


def _resolve_pack(pack: str | PolicyPack) -> PolicyPack:
    return get_policy_pack(pack) if isinstance(pack, str) else pack


def evaluate_policy_pack(
    pack: str | PolicyPack,
    tool_name: str,
    params: dict[str, Any] | None = None,
) -> PolicyPackEvaluation:
    """Evaluate one tool call against a pack. First matching rule wins."""
    resolved = _resolve_pack(pack)
    values = params or {}
    lowered = tool_name.lower()
    for rule in resolved.rules:
        if not any(fnmatch.fnmatchcase(lowered, p.lower()) for p in rule.tool_patterns):
            continue
        if not _amount_matches(rule, values):
            continue
        if not _equals_matches(rule, values):
            continue
        return PolicyPackEvaluation(
            pack=resolved.name,
            tool_name=tool_name,
            decision=rule.decision,
            rule_id=rule.id,
            reason=rule.description,
            risk_level=rule.risk_level or _RISK_BY_DECISION[rule.decision],
        )
    return PolicyPackEvaluation(
        pack=resolved.name,
        tool_name=tool_name,
        decision=resolved.default_decision,
        rule_id=None,
        reason=f"No {resolved.name} rule matched; pack default applies.",
        risk_level=_RISK_BY_DECISION[resolved.default_decision],
    )


def evaluate_policy_packs(
    packs: list[str | PolicyPack],
    tool_name: str,
    params: dict[str, Any] | None = None,
) -> PolicyPackEvaluation:
    """Evaluate against several packs; the most restrictive decision wins.

    Ties keep the earliest pack's evaluation. Raises ValueError on an
    empty pack list.
    """
    if not packs:
        raise ValueError("evaluate_policy_packs needs at least one pack")
    best = evaluate_policy_pack(packs[0], tool_name, params)
    for pack in packs[1:]:
        candidate = evaluate_policy_pack(pack, tool_name, params)
        if _SEVERITY[candidate.decision] > _SEVERITY[best.decision]:
            best = candidate
    return best


__all__ = [
    "PackDecision",
    "PackRiskLevel",
    "PolicyPack",
    "PolicyPackEvaluation",
    "PolicyPackRule",
    "create_policy_pack",
    "evaluate_policy_pack",
    "evaluate_policy_packs",
    "get_policy_pack",
    "list_policy_packs",
]
