"""
Budgets, spend caps, rate limits, and a kill switch for agent tool calls.

``BudgetGuard`` is an in-memory, single-process guard you consult before a
call runs::

    guard = BudgetGuard(spend_cap=1000, rate_limit_calls=100,
                        rate_limit_window_seconds=3600)
    decision = guard.check_and_record("stripe_create_refund", amount=750)
    if not decision.allowed:
        raise RuntimeError(decision.reason)
    # ... run the tool ...

Amounts and caps must be finite, non-negative numbers: NaN, Infinity,
negative or non-numeric values raise instead of silently disabling a cap
(every comparison against NaN is false, so a NaN amount would otherwise
be allowed and poison the spent total forever).

``check`` never mutates; ``record``/``check_and_record`` only count calls
that were allowed. Caps apply over a fixed window that starts at the first
recorded call and resets after ``window_seconds`` (no window = lifetime of
the guard). The kill switch blocks everything until released, and can be
shared between guards or tripped at startup with ``MATIMO_KILL_SWITCH=1``.

This is deliberately not a distributed limiter: multi-process deployments
need their own shared store in front of the same decision shape.

Mirrors: typescript/packages/core/src/policy/budgets.ts
"""

from __future__ import annotations

import math
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

BudgetCode = Literal["ok", "kill_switch", "spend_cap", "tool_spend_cap", "rate_limit", "tool_rate_limit"]


def _is_number(value: Any) -> bool:  # noqa: ANN401
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _require_finite_positive(value: Any, name: str) -> None:  # noqa: ANN401
    if not _is_number(value) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a finite, positive number")


def _require_finite_count(value: Any, name: str) -> None:  # noqa: ANN401
    if not _is_number(value) or not float(value).is_integer() or value < 1:
        raise ValueError(f"{name} must be a finite integer of at least 1")


def _require_valid_amount(amount: Any) -> None:  # noqa: ANN401
    """Reject anything that could poison the counters or slip past a cap."""
    if not _is_number(amount) or not math.isfinite(amount) or amount < 0:
        raise ValueError("amount must be a finite, non-negative number")


class KillSwitch:
    """A shareable on/off switch that blocks every guarded call.

    Mirrors KillSwitch in budgets.ts.
    """

    def __init__(self, engaged: bool = False, reason: str | None = None) -> None:
        self._engaged = engaged
        self._reason = reason if engaged else None

    @property
    def engaged(self) -> bool:
        return self._engaged

    @property
    def reason(self) -> str | None:
        return self._reason

    def engage(self, reason: str = "Kill switch engaged") -> None:
        self._engaged = True
        self._reason = reason

    def release(self) -> None:
        self._engaged = False
        self._reason = None


@dataclass(frozen=True)
class BudgetDecision:
    """Result of a budget check. Mirrors BudgetDecision in budgets.ts."""

    allowed: bool
    code: BudgetCode
    reason: str
    tool_name: str
    amount: float
    spent: float
    remaining: float | None
    calls: int


class BudgetGuard:
    """Spend caps + rate limits + kill switch. Mirrors budgets.ts."""

    def __init__(
        self,
        *,
        spend_cap: float | None = None,
        per_tool_spend_caps: dict[str, float] | None = None,
        rate_limit_calls: int | None = None,
        rate_limit_window_seconds: float | None = None,
        per_tool_rate_limits: dict[str, int] | None = None,
        window_seconds: float | None = None,
        kill_switch: KillSwitch | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if spend_cap is not None:
            _require_finite_positive(spend_cap, "spend_cap")
        for tool, cap in (per_tool_spend_caps or {}).items():
            _require_finite_positive(cap, f"per-tool spend cap for {tool!r}")
        if rate_limit_calls is not None:
            _require_finite_count(rate_limit_calls, "rate_limit_calls")
            _require_finite_positive(
                rate_limit_window_seconds,
                "rate_limit_window_seconds (required with rate_limit_calls)",
            )
        for tool, limit in (per_tool_rate_limits or {}).items():
            _require_finite_count(limit, f"per-tool rate limit for {tool!r}")
        if per_tool_rate_limits:
            _require_finite_positive(
                rate_limit_window_seconds,
                "rate_limit_window_seconds (required with per_tool_rate_limits)",
            )
        if window_seconds is not None:
            _require_finite_positive(window_seconds, "window_seconds")

        self.spend_cap = spend_cap
        self.per_tool_spend_caps = dict(per_tool_spend_caps or {})
        self.rate_limit_calls = rate_limit_calls
        self.rate_limit_window_seconds = rate_limit_window_seconds
        self.per_tool_rate_limits = dict(per_tool_rate_limits or {})
        self.window_seconds = window_seconds
        self.kill_switch = kill_switch or KillSwitch(
            engaged=os.environ.get("MATIMO_KILL_SWITCH", "").lower() in ("1", "true"),
            reason="MATIMO_KILL_SWITCH is set",
        )
        self._clock = clock or time.time
        self._spent = 0.0
        self._calls = 0
        self._tool_spent: dict[str, float] = {}
        self._tool_calls: dict[str, list[float]] = {}
        self._call_times: list[float] = []
        self._window_start: float | None = None

    # -- kill switch convenience -------------------------------------------
    def engage_kill_switch(self, reason: str = "Kill switch engaged") -> None:
        self.kill_switch.engage(reason)

    def release_kill_switch(self) -> None:
        self.kill_switch.release()

    # -- internals ----------------------------------------------------------
    def _now(self, now: float | None) -> float:
        moment = self._clock() if now is None else now
        if not _is_number(moment) or not math.isfinite(moment):
            raise ValueError("now must be a finite number (seconds since epoch)")
        return float(moment)

    def _maybe_reset_window(self, now: float) -> None:
        if self.window_seconds is None:
            return
        if self._window_start is None:
            self._window_start = now
            return
        if now >= self._window_start + self.window_seconds:
            self._spent = 0.0
            self._calls = 0
            self._tool_spent = {}
            self._window_start = now

    def _recent(self, times: list[float], now: float) -> list[float]:
        window = self.rate_limit_window_seconds or 0.0
        return [t for t in times if t > now - window]

    def _decision(self, allowed: bool, code: BudgetCode, reason: str, tool_name: str, amount: float) -> BudgetDecision:
        remaining = None if self.spend_cap is None else max(self.spend_cap - self._spent, 0.0)
        return BudgetDecision(
            allowed=allowed,
            code=code,
            reason=reason,
            tool_name=tool_name,
            amount=amount,
            spent=self._spent,
            remaining=remaining,
            calls=self._calls,
        )

    # -- public API ---------------------------------------------------------
    def check(self, tool_name: str, amount: float = 0.0, now: float | None = None) -> BudgetDecision:
        """Would this call be allowed? Never mutates counters."""
        _require_valid_amount(amount)
        moment = self._now(now)
        self._maybe_reset_window(moment)
        if self.kill_switch.engaged:
            return self._decision(
                False,
                "kill_switch",
                self.kill_switch.reason or "Kill switch engaged",
                tool_name,
                amount,
            )
        if self.spend_cap is not None and self._spent + amount > self.spend_cap:
            return self._decision(
                False,
                "spend_cap",
                f"Spend cap {self.spend_cap} would be exceeded (spent {self._spent}, requested {amount})",
                tool_name,
                amount,
            )
        tool_cap = self.per_tool_spend_caps.get(tool_name)
        if tool_cap is not None and self._tool_spent.get(tool_name, 0.0) + amount > tool_cap:
            return self._decision(
                False,
                "tool_spend_cap",
                f"Spend cap {tool_cap} for {tool_name} would be exceeded",
                tool_name,
                amount,
            )
        if self.rate_limit_calls is not None:
            recent = self._recent(self._call_times, moment)
            if len(recent) >= self.rate_limit_calls:
                return self._decision(
                    False,
                    "rate_limit",
                    f"Rate limit {self.rate_limit_calls} calls per {self.rate_limit_window_seconds}s reached",
                    tool_name,
                    amount,
                )
        tool_limit = self.per_tool_rate_limits.get(tool_name)
        if tool_limit is not None:
            recent_tool = self._recent(self._tool_calls.get(tool_name, []), moment)
            if len(recent_tool) >= tool_limit:
                return self._decision(
                    False,
                    "tool_rate_limit",
                    f"Rate limit {tool_limit} calls per {self.rate_limit_window_seconds}s reached for {tool_name}",
                    tool_name,
                    amount,
                )
        return self._decision(True, "ok", "Within budget", tool_name, amount)

    def record(self, tool_name: str, amount: float = 0.0, now: float | None = None) -> BudgetDecision:
        """Check, and count the call only when allowed. Returns the decision.

        The returned ``spent``/``calls`` reflect the state after recording.
        """
        moment = self._now(now)
        decision = self.check(tool_name, amount, moment)
        if not decision.allowed:
            return decision
        self._spent += amount
        self._calls += 1
        self._tool_spent[tool_name] = self._tool_spent.get(tool_name, 0.0) + amount
        self._call_times = [*self._recent(self._call_times, moment), moment]
        self._tool_calls[tool_name] = [
            *self._recent(self._tool_calls.get(tool_name, []), moment),
            moment,
        ]
        return self._decision(True, "ok", "Within budget", tool_name, amount)

    # Alias that reads better at call sites.
    check_and_record = record

    def snapshot(self, now: float | None = None) -> dict[str, Any]:
        """Current counters, for dashboards and audit logs."""
        moment = self._now(now)
        self._maybe_reset_window(moment)
        return {
            "spent": self._spent,
            "spend_cap": self.spend_cap,
            "remaining": (None if self.spend_cap is None else max(self.spend_cap - self._spent, 0.0)),
            "calls": self._calls,
            "per_tool_spent": dict(self._tool_spent),
            "kill_switch_engaged": self.kill_switch.engaged,
            "kill_switch_reason": self.kill_switch.reason,
            "window_start": self._window_start,
        }

    def reset(self) -> None:
        """Clear counters (kill switch state is left untouched)."""
        self._spent = 0.0
        self._calls = 0
        self._tool_spent = {}
        self._tool_calls = {}
        self._call_times = []
        self._window_start = None


__all__ = ["BudgetCode", "BudgetDecision", "BudgetGuard", "KillSwitch"]
