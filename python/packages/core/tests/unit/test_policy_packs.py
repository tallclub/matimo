"""Policy packs — mirrors typescript/packages/core/test/unit/policy-packs.test.ts.

The decision cases are the shared conformance fixture both suites assert.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from matimo.policy.packs import (
    PolicyPackRule,
    create_policy_pack,
    evaluate_policy_pack,
    evaluate_policy_packs,
    get_policy_pack,
    is_read_only_tool_name,
    list_policy_packs,
)

FIXTURE = json.loads((Path(__file__).resolve().parents[5] / "conformance" / "policy" / "policy-packs.json").read_text())


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
def test_conformance(case: dict) -> None:
    result = evaluate_policy_pack(case["input"]["pack"], case["input"]["tool_name"], case["input"]["params"])
    expected = case["expected"]
    assert result.pack == expected["pack"]
    assert result.tool_name == expected["tool_name"]
    assert result.decision == expected["decision"]
    assert result.rule_id == expected["rule_id"]
    assert result.risk_level == expected["risk_level"]
    assert result.reason


def test_list_and_get() -> None:
    assert [p.name for p in list_policy_packs()] == [
        "exports",
        "finance",
        "refunds",
        "support",
    ]
    assert get_policy_pack(" Refunds ").name == "refunds"
    with pytest.raises(ValueError, match="Unknown policy pack"):
        get_policy_pack("nope")


def test_evaluate_multiple_most_restrictive_wins() -> None:
    result = evaluate_policy_packs(["support", "exports"], "export_customers", {"row_count": 200000})
    assert result.decision == "block"
    assert result.pack == "exports"
    tie = evaluate_policy_packs(["refunds", "finance"], "calculator_add", {})
    assert tie.pack == "refunds"
    with pytest.raises(ValueError, match="at least one pack"):
        evaluate_policy_packs([], "x", {})


def test_custom_pack_gte_lte_and_string_equals() -> None:
    pack = create_policy_pack(
        "Custom",
        "demo",
        [
            PolicyPackRule(
                id="c.gte",
                description="gte",
                decision="require_approval",
                tool_patterns=["pay_*"],
                amount_params=("amount",),
                amount_op="gte",
                amount_threshold=100,
                risk_level="medium",
            ),
            PolicyPackRule(
                id="c.lte",
                description="lte",
                decision="allow",
                tool_patterns=["pay_*"],
                amount_params=("amount",),
                amount_op="lte",
                amount_threshold=10,
            ),
            PolicyPackRule(
                id="c.env",
                description="prod",
                decision="block",
                tool_patterns=["deploy_*"],
                param_equals=("environment", "Production"),
            ),
        ],
        default_decision="require_approval",
    )
    assert pack.name == "custom"
    hit = evaluate_policy_pack(pack, "pay_vendor", {"amount": 100})
    assert (hit.decision, hit.risk_level) == ("require_approval", "medium")
    assert evaluate_policy_pack(pack, "pay_vendor", {"amount": 10}).decision == "allow"
    assert evaluate_policy_pack(pack, "pay_vendor", {"amount": 50}).rule_id is None
    assert evaluate_policy_pack(pack, "deploy_app", {"environment": "production"}).decision == "block"
    assert evaluate_policy_pack(pack, "deploy_app", {"environment": "staging"}).decision == "require_approval"
    assert evaluate_policy_pack(pack, "deploy_app", {}).decision == "require_approval"


def test_create_pack_validation() -> None:
    rule = PolicyPackRule(id="a", description="d", decision="allow", tool_patterns=["x_*"])
    with pytest.raises(ValueError, match="name must not be empty"):
        create_policy_pack(" ", "d", [rule])
    with pytest.raises(ValueError, match="Invalid default decision"):
        create_policy_pack("p", "d", [rule], default_decision="maybe")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="rule id must not be empty"):
        create_policy_pack("p", "d", [PolicyPackRule(id=" ", description="d", decision="allow", tool_patterns=["x"])])
    with pytest.raises(ValueError, match="Duplicate"):
        create_policy_pack("p", "d", [rule, rule])
    with pytest.raises(ValueError, match="Invalid decision"):
        create_policy_pack(
            "p",
            "d",
            [
                PolicyPackRule(
                    id="b",
                    description="d",
                    decision="maybe",  # type: ignore[arg-type]
                    tool_patterns=["x"],
                )
            ],
        )
    with pytest.raises(ValueError, match="at least one tool pattern"):
        create_policy_pack(
            "p",
            "d",
            [PolicyPackRule(id="b", description="d", decision="allow", tool_patterns=())],
        )
    with pytest.raises(ValueError, match="go together"):
        create_policy_pack(
            "p",
            "d",
            [PolicyPackRule(id="b", description="d", decision="allow", tool_patterns=["x"], amount_op="gt")],
        )
    with pytest.raises(ValueError, match="needs amount_params"):
        create_policy_pack(
            "p",
            "d",
            [
                PolicyPackRule(
                    id="b", description="d", decision="allow", tool_patterns=["x"], amount_op="gt", amount_threshold=1
                )
            ],
        )
    with pytest.raises(ValueError, match="exclude patterns must not be empty"):
        create_policy_pack(
            "p",
            "d",
            [
                PolicyPackRule(
                    id="b",
                    description="d",
                    decision="allow",
                    tool_patterns=["x"],
                    exclude_tool_patterns=(" ",),
                )
            ],
        )


def test_is_read_only_tool_name_recognises_reads() -> None:
    for name in [
        "get_refund_status",
        "list_tickets",
        "search_customer",
        "fetch_refund_status",
        "stripe_get_refund_status",
        "getRefundStatus",
        "get-refund-status",
        "get.refund.status",
        "refund_status_get",
        "get_closed_ticket_status",
        "get_refund_status_2",
        "HTTPGetRefundStatus",
    ]:
        assert is_read_only_tool_name(name), name


def test_is_read_only_tool_name_fails_closed() -> None:
    for name in [
        "mark_refund_status_paid",
        "reset_refund_status",
        "override_refund_status",
        "update_refund_status",
        # Novel verbs nobody listed must not become reads by omission.
        "frobnicate_refund_status",
        "zap_ticket_status",
        "yeet_balance",
        "transmogrify_report_view",
        # A read verb composed with an unknown/write verb is still a write.
        "get_and_frobnicate_refund_status",
        "get_and_mark_refund_status",
        "fetch_then_override_ticket_status",
        "markRefundStatusPaid",
        "refund_status_paid",
        "refund_status",
        "get_customer_export",
        "",
        "   ",
        "___",
    ]:
        assert not is_read_only_tool_name(name), name


def test_custom_pack_can_require_read_only_name() -> None:
    pack = create_policy_pack(
        "reads",
        "demo",
        [
            PolicyPackRule(
                id="r.read",
                description="read",
                decision="allow",
                tool_patterns=("*widget*",),
                require_read_only_name=True,
            ),
            PolicyPackRule(
                id="r.any",
                description="any",
                decision="require_approval",
                tool_patterns=("*widget*",),
            ),
        ],
    )
    # 'widget' is not a known segment, so even get_widget fails closed:
    # default-deny means unrecognised names go to approval, not allow.
    assert evaluate_policy_pack(pack, "get_widget").decision == "require_approval"
    assert evaluate_policy_pack(pack, "mark_widget_done").decision == "require_approval"
