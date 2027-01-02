"""Budgets/kill switch — mirrors test/unit/budgets.test.ts.

Step sequences are the shared conformance fixture both suites assert.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from matimo.policy.budgets import BudgetGuard, KillSwitch

FIXTURE = json.loads((Path(__file__).resolve().parents[5] / "conformance" / "policy" / "budgets.json").read_text())


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
def test_conformance(case: dict) -> None:
    guard = BudgetGuard(**case["config"])
    for step in case["steps"]:
        if step["op"] == "engage":
            guard.engage_kill_switch(step.get("reason", "Kill switch engaged"))
            continue
        if step["op"] == "release":
            guard.release_kill_switch()
            continue
        fn = guard.record if step["op"] == "record" else guard.check
        decision = fn(step["tool"], step["amount"], now=step["now"])
        for key, value in step["expected"].items():
            assert getattr(decision, key) == value, (case["name"], step, key)


def test_snapshot_and_reset() -> None:
    guard = BudgetGuard(spend_cap=500, window_seconds=60)
    guard.record("refund", 125, now=10)
    snap = guard.snapshot(now=11)
    assert snap["spent"] == 125
    assert snap["remaining"] == 375
    assert snap["calls"] == 1
    assert snap["per_tool_spent"] == {"refund": 125}
    assert snap["kill_switch_engaged"] is False
    assert snap["window_start"] == 10
    guard.engage_kill_switch("incident")
    guard.reset()
    snap = guard.snapshot(now=12)
    assert snap["spent"] == 0
    assert snap["kill_switch_engaged"] is True  # reset leaves kill switch alone
    assert snap["kill_switch_reason"] == "incident"


def test_shared_kill_switch_and_env(monkeypatch: pytest.MonkeyPatch) -> None:
    switch = KillSwitch()
    a = BudgetGuard(kill_switch=switch)
    b = BudgetGuard(kill_switch=switch)
    switch.engage()
    assert a.check("x", now=0).code == "kill_switch"
    assert b.check("x", now=0).reason == "Kill switch engaged"
    switch.release()
    assert a.check("x", now=0).allowed is True

    monkeypatch.setenv("MATIMO_KILL_SWITCH", "1")
    env_guard = BudgetGuard()
    assert env_guard.kill_switch.engaged is True
    assert env_guard.check("x", now=0).reason == "MATIMO_KILL_SWITCH is set"
    monkeypatch.setenv("MATIMO_KILL_SWITCH", "0")
    assert BudgetGuard().kill_switch.engaged is False


def test_clock_injection_and_alias() -> None:
    ticks = iter([100.0, 101.0])
    guard = BudgetGuard(rate_limit_calls=1, rate_limit_window_seconds=60, clock=lambda: next(ticks))
    assert guard.check_and_record("a").allowed is True
    assert guard.check_and_record("a").code == "rate_limit"


def test_no_cap_remaining_is_none() -> None:
    decision = BudgetGuard().record("x", 10, now=0)
    assert decision.remaining is None
    assert BudgetGuard().snapshot(now=0)["spend_cap"] is None


def test_validation() -> None:
    with pytest.raises(ValueError, match="spend_cap must be a finite"):
        BudgetGuard(spend_cap=0)
    with pytest.raises(ValueError, match="per-tool spend cap"):
        BudgetGuard(per_tool_spend_caps={"x": 0})
    with pytest.raises(ValueError, match="rate_limit_calls must be a finite integer"):
        BudgetGuard(rate_limit_calls=0, rate_limit_window_seconds=60)
    with pytest.raises(ValueError, match="rate_limit_window_seconds"):
        BudgetGuard(rate_limit_calls=5)
    with pytest.raises(ValueError, match="per-tool rate limit"):
        BudgetGuard(per_tool_rate_limits={"x": 0}, rate_limit_window_seconds=60)
    with pytest.raises(ValueError, match="per_tool_rate_limits"):
        BudgetGuard(per_tool_rate_limits={"x": 1})
    with pytest.raises(ValueError, match="window_seconds must be a finite"):
        BudgetGuard(window_seconds=0)
    with pytest.raises(ValueError, match="amount must be a finite"):
        BudgetGuard().check("x", -1, now=0)


def test_non_finite_amounts_and_caps_raise_instead_of_disabling_cap() -> None:
    guard = BudgetGuard(spend_cap=100)
    for bad in (math.nan, math.inf, -math.inf, -1, "50", None, True, object()):
        with pytest.raises(ValueError, match="amount must be a finite, non-negative number"):
            guard.check_and_record("pay", bad, now=0)  # type: ignore[arg-type]
    # The cap is untouched by the rejected attempts and still enforced.
    assert guard.snapshot(now=0)["spent"] == 0
    assert guard.check_and_record("pay", 1_000_000, now=1).allowed is False
    assert guard.check_and_record("pay", 60, now=2).allowed is True
    assert guard.check_and_record("pay", 60, now=3).code == "spend_cap"

    for bad_cap in (math.nan, math.inf, "100"):
        with pytest.raises(ValueError, match="spend_cap must be a finite"):
            BudgetGuard(spend_cap=bad_cap)  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="per-tool spend cap"):
            BudgetGuard(per_tool_spend_caps={"pay": bad_cap})  # type: ignore[dict-item]
        with pytest.raises(ValueError, match="window_seconds"):
            BudgetGuard(window_seconds=bad_cap)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="rate_limit_calls"):
        BudgetGuard(rate_limit_calls=math.nan, rate_limit_window_seconds=60)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="rate_limit_calls"):
        BudgetGuard(rate_limit_calls=1.5, rate_limit_window_seconds=60)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="now must be a finite"):
        guard.check("pay", 1, now=math.nan)
