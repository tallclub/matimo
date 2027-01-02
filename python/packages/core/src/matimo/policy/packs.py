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

Money units: thresholds are in *major* currency units (e.g. dollars),
except the ``stripe_*`` rules, whose ``amount`` is in *minor* units (cents
for USD-style currencies) and whose thresholds are scaled accordingly — a
$150 Stripe refund is ``amount=15000`` and must not trip a "over 10000"
block. Params named ``*_cents`` / ``*_minor`` / ``*_paise`` are converted
from minor units before comparison. For zero-decimal currencies (e.g. JPY)
Stripe amounts are already major units; copy the pack and retune. Read
rules carry write-verb exclusions so a write named like a read
(``update_refund_status``) is never classified ``allow``.

Mirrors: typescript/packages/core/src/policy/packs.ts
"""

from __future__ import annotations

import fnmatch
import re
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
    # Optional exclusions: a tool name matching any of these never matches
    # the rule, however well it matches tool_patterns. Read rules use this
    # to keep writes named like reads (update_refund_status) out.
    exclude_tool_patterns: tuple[str, ...] = ()
    # When True, the rule only matches names is_read_only_tool_name
    # recognises as read-only (default-deny: unknown verbs fail closed).
    # Built-in read rules use this instead of enumerating write verbs.
    require_read_only_name: bool = False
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


# Minor-unit param names first: an explicit amount_cents wins over a bare
# amount, and is converted to major units before comparison.
_AMOUNT = (
    "amount_cents",
    "refund_amount_cents",
    "amount_minor",
    "amount_paise",
    "amount",
    "refund_amount",
    "value",
    "total",
)
_PAYMENT_AMOUNT = (
    "amount_cents",
    "payment_amount_cents",
    "amount_minor",
    "amount_paise",
    "amount",
    "payment_amount",
    "value",
    "total",
)
# Stripe amount is already minor units, so stripe rules read the raw
# params (no *_cents conversion) against minor-unit thresholds.
_STRIPE_AMOUNT = ("amount", "refund_amount", "value", "total")
_STRIPE_PAYMENT_AMOUNT = ("amount", "payment_amount", "value", "total")
_MINOR_UNIT_SUFFIXES = ("_cents", "_minor", "_paise")
# Read verbs: a name must contain one of these to be classified read-only.
_READ_VERBS = frozenset(
    (
        "get list search fetch view read check lookup find show describe inspect query count "
        "preview retrieve load poll exists has is can browse summarize summarise calculate "
        "compute estimate"
    ).split()
)
# Write verbs: any of these segments disqualifies a name as read-only.
# Defence-in-depth only — the default-deny rule below means a verb
# nobody listed (mark/reset/override yesterday, a novel verb tomorrow)
# is still not read-only, because it is not a known segment.
_WRITE_VERBS = frozenset(
    (
        "mark reset override update set create delete modify edit change close cancel send "
        "write approve reject process merge purge remove adjust void add insert upsert patch "
        "submit revoke capture release hold freeze unfreeze suspend resume activate "
        "deactivate enable disable archive restore reopen resolve escalate assign reassign "
        "notify reply respond upload import sync trigger execute run invoke grant deny accept "
        "decline confirm finalize retry rollback revert undo redo force publish unpublish "
        "lock unlock block unblock ban apply clear flush truncate drop destroy terminate kill "
        "start stop restart pause schedule book purchase sell buy dispatch ship deliver "
        "exchange replace swap move rename tag untag label flag unflag pin increment "
        "decrement increase decrease deduct credit debit deposit withdraw settle disburse "
        "remit collect waive post put export download dump"
    ).split()
)
# Domain nouns, adjectives and provider names that may appear in a
# read-only tool name. Anything outside _READ_VERBS + this set is an
# unknown segment and fails closed (not read-only).
_KNOWN_NAME_SEGMENTS = frozenset(
    (
        "a an the at on in of for by to from with refund refunds chargeback chargebacks "
        "ticket tickets customer customers balance balances transaction transactions invoice "
        "invoices report reports status statuses detail details info information history "
        "summary summaries record records order orders payment payments payout payouts "
        "transfer transfers account accounts user users case cases conversation conversations "
        "thread threads message messages email emails note notes comment comments attachment "
        "attachments ledger ledgers journal journals entry entries statement statements "
        "receipt receipts subscription subscriptions plan plans product products price prices "
        "amount amounts total totals currency date dates time created updated current latest "
        "recent pending open closed paid unpaid active inactive full complete id ids number "
        "numbers reference references code codes type types state states reason reasons "
        "method methods card cards bank tax fee fees discount discounts shipping address "
        "addresses name names phone profile profiles settings setting config configuration "
        "health metrics metric analytics overview dashboard activity event events log logs "
        "audit charge charges issue issues return returns "
        "resolved all stripe shopify zendesk salesforce hubspot slack github gmail notion "
        "twilio postgres mailchimp microsoft composio matimo paypal razorpay adyen intercom "
        "freshdesk helpscout quickbooks xero netsuite api http https rest graphql v1 v2 admin "
        "portal crm erp billing support finance ops operations service services system "
        "platform internal external public"
    ).split()
)


def _tool_name_segments(tool_name: str) -> list[str]:
    """Split a tool name into lower-case segments across snake_case,
    kebab-case, dotted and camelCase boundaries:
    ``markRefundStatusPaid`` -> [mark, refund, status, paid]."""
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", tool_name)
    spaced = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", spaced)
    return [s for s in re.split(r"[^a-z0-9]+", spaced.lower()) if s]


def is_read_only_tool_name(tool_name: str) -> bool:
    """Default-deny read classification for tool names.

    A name is read-only only when it contains a known read verb, contains
    no write verb, and every segment is a known read verb / domain noun /
    provider name (or a bare number). Unknown verbs therefore fail
    closed: ``mark_refund_status_paid``, ``reset_refund_status``,
    ``override_refund_status`` and equally a made-up
    ``frobnicate_refund_status`` or ``get_and_frobnicate_refund_status``
    are NOT read-only, while ``get_refund_status`` and
    ``stripe_get_refund_status`` are. A name with no verb at all
    (``refund_status``) is not read-only either — ambiguity goes to
    approval, never to allow. Mirrors isReadOnlyToolName in packs.ts.
    """
    segments = _tool_name_segments(tool_name)
    if not segments:
        return False
    if any(segment in _WRITE_VERBS for segment in segments):
        return False
    if not any(segment in _READ_VERBS for segment in segments):
        return False
    return all(segment in _READ_VERBS or segment in _KNOWN_NAME_SEGMENTS or segment.isdigit() for segment in segments)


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
            ["*refund*", "*chargeback*"],
            require_read_only_name=True,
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
            "refunds.block-stripe-over-10000",
            "Stripe refunds over 1000000 minor units (10000 major units, "
            "e.g. $10,000) are blocked outright. Stripe amounts are in "
            "cents, not dollars.",
            "block",
            ["stripe_*refund*", "stripe_*chargeback*"],
            amount_params=_STRIPE_AMOUNT,
            amount_op="gt",
            amount_threshold=1000000,
        ),
        _rule(
            "refunds.approve-stripe-over-500",
            "Stripe refunds over 50000 minor units (500 major units, "
            "e.g. $500) need human approval. Stripe amounts are in cents, "
            "not dollars.",
            "require_approval",
            ["stripe_*refund*", "stripe_*chargeback*"],
            amount_params=_STRIPE_AMOUNT,
            amount_op="gt",
            amount_threshold=50000,
        ),
        _rule(
            "refunds.approve-stripe-any",
            "Any other Stripe refund or chargeback needs approval.",
            "require_approval",
            ["stripe_*refund*", "stripe_*chargeback*"],
        ),
        _rule(
            "refunds.block-over-10000",
            "Refunds over 10000 major currency units (e.g. dollars) are "
            "blocked outright. *_cents/*_minor params are converted first.",
            "block",
            ["*refund*", "*chargeback*"],
            amount_params=_AMOUNT,
            amount_op="gt",
            amount_threshold=10000,
        ),
        _rule(
            "refunds.approve-over-500",
            "Refunds over 500 major currency units (e.g. dollars) need human "
            "approval. *_cents/*_minor params are converted first.",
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
            ["*ticket*", "*customer*"],
            require_read_only_name=True,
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
            "Closing, deleting or updating tickets/customers needs approval.",
            "require_approval",
            [
                "*delete*ticket*",
                "*close*ticket*",
                "*delete*customer*",
                "*merge*ticket*",
                "*update*ticket*",
                "*update*customer*",
                "*set*ticket*status*",
                "*set*customer*status*",
            ],
        ),
        _rule(
            "support.approve-any",
            "Any other ticket or customer action (including writes named "
            "like reads, e.g. mark_ticket_status_closed) needs approval.",
            "require_approval",
            ["*ticket*", "*customer*"],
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
            [
                "*balance*",
                "*transaction*",
                "*invoice*",
                "*report*",
                "*ledger*",
                "*journal*",
                "*payment*",
                "*payout*",
                "*transfer*",
            ],
            require_read_only_name=True,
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
            "finance.block-stripe-over-50000",
            "Stripe payments over 5000000 minor units (50000 major units, "
            "e.g. $50,000) are blocked outright. Stripe amounts are in "
            "cents, not dollars.",
            "block",
            ["stripe_*payment*", "stripe_*payout*", "stripe_*transfer*"],
            amount_params=_STRIPE_PAYMENT_AMOUNT,
            amount_op="gt",
            amount_threshold=5000000,
        ),
        _rule(
            "finance.approve-stripe-over-1000",
            "Stripe payments over 100000 minor units (1000 major units, "
            "e.g. $1,000) need human approval. Stripe amounts are in "
            "cents, not dollars.",
            "require_approval",
            ["stripe_*payment*", "stripe_*payout*", "stripe_*transfer*"],
            amount_params=_STRIPE_PAYMENT_AMOUNT,
            amount_op="gt",
            amount_threshold=100000,
        ),
        _rule(
            "finance.approve-stripe-any",
            "Any other Stripe payment, payout or transfer needs approval.",
            "require_approval",
            ["stripe_*payment*", "stripe_*payout*", "stripe_*transfer*"],
        ),
        _rule(
            "finance.block-over-50000",
            "Payments over 50000 major currency units (e.g. dollars) are "
            "blocked outright. *_cents/*_minor params are converted first.",
            "block",
            ["*payment*", "*payout*", "*transfer*"],
            amount_params=_PAYMENT_AMOUNT,
            amount_op="gt",
            amount_threshold=50000,
        ),
        _rule(
            "finance.approve-over-1000",
            "Payments over 1000 major currency units (e.g. dollars) need human "
            "approval. *_cents/*_minor params are converted first.",
            "require_approval",
            ["*payment*", "*payout*", "*transfer*"],
            amount_params=_PAYMENT_AMOUNT,
            amount_op="gt",
            amount_threshold=1000,
        ),
        _rule(
            "finance.approve-any",
            "Any other payment, payout, transfer, balance, invoice, "
            "transaction, report, ledger or journal action (including "
            "writes named like reads, e.g. override_report_view) needs "
            "approval.",
            "require_approval",
            [
                "*payment*",
                "*payout*",
                "*transfer*",
                "*balance*",
                "*invoice*",
                "*transaction*",
                "*report*",
                "*ledger*",
                "*journal*",
            ],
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
        if any(not p.strip() for p in rule.exclude_tool_patterns):
            raise ValueError(f"Rule {rule.id!r} exclude patterns must not be empty")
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
        raw = params.get(name)
        if isinstance(raw, bool):
            continue
        # Numeric strings count too: an amount sent as "20000" must not
        # slip past a threshold that the number 20000 would trip.
        value: float | None = None
        if isinstance(raw, (int, float)):
            value = float(raw)
        elif isinstance(raw, str) and raw.strip():
            try:
                value = float(raw)
            except ValueError:
                value = None
        if value is not None and value == value and abs(value) != float("inf"):
            # Minor-unit params (amount_cents, *_minor, *_paise) are
            # converted to major units so thresholds compare like with like.
            if name.endswith(_MINOR_UNIT_SUFFIXES):
                return value / 100
            return value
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
        if any(fnmatch.fnmatchcase(lowered, p.lower()) for p in rule.exclude_tool_patterns):
            continue
        if rule.require_read_only_name and not is_read_only_tool_name(tool_name):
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
    "is_read_only_tool_name",
    "list_policy_packs",
]
