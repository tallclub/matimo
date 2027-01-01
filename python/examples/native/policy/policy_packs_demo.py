"""Policy packs demo: refunds / support / finance / exports.

Run from the repo root:
    PYTHONPATH=python/packages/core/src python python/examples/native/policy/policy_packs_demo.py
"""

from matimo.policy.packs import evaluate_policy_packs, list_policy_packs

CALLS = [
    ("get_refund_status", {}),
    ("stripe_create_refund", {"amount": 42}),
    ("stripe_create_refund", {"amount": 750}),
    ("stripe_create_refund", {"amount": 20000}),
    ("zendesk_reply_ticket", {}),
    ("send_email", {"recipient_count": 500}),
    ("create_payment", {"amount": 2000}),
    ("delete_ledger_entry", {}),
    ("export_customers", {"row_count": 200000}),
    ("export_data", {"include_secrets": True}),
]


def main() -> None:
    print("packs:", ", ".join(p.name for p in list_policy_packs()))
    for tool_name, params in CALLS:
        result = evaluate_policy_packs(
            ["refunds", "support", "finance", "exports"], tool_name, params
        )
        print(f"{tool_name} {params} -> {result.decision} ({result.rule_id})")


if __name__ == "__main__":
    main()
