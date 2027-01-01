"""Budgets, spend caps, rate limits, and kill switch demo.

Run from the repo root:
    PYTHONPATH=python/packages/core/src python python/examples/native/policy/budgets_demo.py
"""

from matimo.policy.budgets import BudgetGuard


def main() -> None:
    guard = BudgetGuard(
        spend_cap=1000,
        per_tool_spend_caps={"stripe_create_refund": 800},
        rate_limit_calls=3,
        rate_limit_window_seconds=3600,
    )
    for tool, amount in [
        ("stripe_create_refund", 750),
        ("stripe_create_refund", 100),
        ("send_email", 0),
        ("send_email", 0),
        ("send_email", 0),
    ]:
        d = guard.check_and_record(tool, amount, now=1000)
        print(
            f"{tool} amount={amount} -> allowed={d.allowed} code={d.code} spent={d.spent}"
        )
    guard.engage_kill_switch("incident: pausing all agent spend")
    d = guard.check("send_email", 0, now=1001)
    print(f"kill switch -> allowed={d.allowed} code={d.code} reason={d.reason}")
    guard.release_kill_switch()
    print("snapshot:", guard.snapshot(now=1002))


if __name__ == "__main__":
    main()
