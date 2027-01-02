"""
Approver routing with SLA + escalation (feature 8).
Mirrors typescript/packages/core/src/approval/routing.ts.

A request is matched to the first route whose tool glob / risk /
numeric-param threshold fits; that tier's approvers are asked in parallel
until ``quorum`` approve (or enough deny that quorum is impossible); if the
tier does not decide within its SLA the request escalates to the next tier.
Exhausting every tier denies — silence is never consent. The requester can
never approve their own request (two-person rule).
"""

from __future__ import annotations

import asyncio
import fnmatch
import math
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from matimo.approval.handler import ApprovalCallback, ApprovalDecision, ApprovalRequest
from matimo.policy.types import RiskLevel

_RISK_RANK: dict[str, int] = {"low": 0, "medium": 1, "high": 2, "critical": 3}

# (request, context) -> approved?  context: approver_id/tier/route_name/deadline_ms
ApproverFn = Callable[[ApprovalRequest, dict[str, Any]], Awaitable[bool]]

RoutingEventType = Literal[
    "routed", "tier_approved", "tier_denied", "tier_timed_out", "escalated",
    "approved", "denied", "no_route",
]


@dataclass
class ApproverTier:
    """Approver ids asked in parallel at this tier."""

    approvers: list[str]
    quorum: int = 1
    sla_seconds: float | None = None


@dataclass
class ApprovalRoute:
    name: str
    tiers: list[ApproverTier]
    tool_pattern: str = "*"
    risk_levels: list[RiskLevel] | None = None
    min_risk_level: RiskLevel | None = None
    amount_param: str | None = None
    min_amount: float = 0.0
    sla_seconds: float = 3600.0


@dataclass
class RoutingEvent:
    type: str
    tool_name: str
    at_ms: float
    route_name: str | None = None
    tier: int | None = None
    approver_ids: list[str] | None = None
    detail: str | None = None


@dataclass
class RoutedApprovalOptions:
    routes: list[ApprovalRoute]
    approvers: dict[str, ApproverFn]
    fallback: ApprovalCallback | None = None
    on_event: Callable[[RoutingEvent], None] | None = None
    now: Callable[[], float] = field(default=lambda: time.time() * 1000)


def resolve_route(request: ApprovalRequest, routes: list[ApprovalRoute]) -> ApprovalRoute | None:
    """First route matching this request, or None. Pure; exported for tests/hosts."""
    risk = RiskLevel(request.risk_level) if request.risk_level else RiskLevel.MEDIUM
    for route in routes:
        if not fnmatch.fnmatchcase(request.tool_name.lower(), route.tool_pattern.lower()):
            continue
        if route.risk_levels is not None and risk not in route.risk_levels:
            continue
        if route.min_risk_level is not None and _RISK_RANK[risk] < _RISK_RANK[route.min_risk_level]:
            continue
        if route.amount_param is not None:
            amount = (request.params or {}).get(route.amount_param)
            # NaN/Infinity must not match: NaN comparisons are false, which
            # would otherwise let a non-finite amount into any amount route.
            if not isinstance(amount, (int, float)) or isinstance(amount, bool):
                continue
            if not math.isfinite(amount) or amount < route.min_amount:
                continue
        return route
    return None


def _validate(options: RoutedApprovalOptions) -> None:
    for route in options.routes:
        if not route.tiers:
            raise ValueError(f"Approval route '{route.name}' has no tiers")
        if not math.isfinite(route.sla_seconds) or route.sla_seconds <= 0:
            raise ValueError(f"Approval route '{route.name}' sla_seconds must be a finite number > 0")
        if not math.isfinite(route.min_amount):
            raise ValueError(f"Approval route '{route.name}' min_amount must be a finite number")
        for i, tier in enumerate(route.tiers):
            if not tier.approvers:
                raise ValueError(f"Approval route '{route.name}' tier {i} has no approvers")
            if len(set(tier.approvers)) != len(tier.approvers):
                raise ValueError(f"Approval route '{route.name}' tier {i} lists an approver twice")
            if not 1 <= tier.quorum <= len(tier.approvers):
                raise ValueError(f"Approval route '{route.name}' tier {i} quorum must be 1..{len(tier.approvers)}")
            if tier.sla_seconds is not None and (
                not math.isfinite(tier.sla_seconds) or tier.sla_seconds <= 0
            ):
                raise ValueError(
                    f"Approval route '{route.name}' tier {i} sla_seconds must be a finite number > 0"
                )
            for approver_id in tier.approvers:
                if approver_id not in options.approvers:
                    raise ValueError(f"Approval route '{route.name}' names unknown approver '{approver_id}'")


async def _ask_tier(
    ids: list[str],
    quorum: int,
    sla_seconds: float,
    ask: Callable[[str], Awaitable[bool]],
) -> str:
    """Ask a tier in parallel; return 'approved' | 'denied' | 'timed_out'."""
    tasks = {asyncio.ensure_future(ask(i)) for i in ids}
    approvals = 0
    denials = 0
    loop = asyncio.get_running_loop()
    deadline = loop.time() + sla_seconds
    try:
        pending = set(tasks)
        while pending:
            remaining = deadline - loop.time()
            if remaining <= 0:
                return "timed_out"
            done, pending = await asyncio.wait(pending, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
            if not done:
                return "timed_out"
            for task in done:
                if task.exception() is None and task.result():
                    approvals += 1
                else:
                    denials += 1
            if approvals >= quorum:
                return "approved"
            if len(ids) - denials < quorum:
                return "denied"
        return "denied"
    finally:
        for task in tasks:
            task.cancel()


def create_routed_approval_callback(options: RoutedApprovalOptions) -> ApprovalCallback:
    """Build an approval callback that routes, enforces SLA, and escalates."""
    _validate(options)

    def emit(type_: str, request: ApprovalRequest, **kw: Any) -> None:  # noqa: ANN401
        if options.on_event is not None:
            options.on_event(RoutingEvent(type=type_, tool_name=request.tool_name, at_ms=options.now(), **kw))

    async def callback(request: ApprovalRequest) -> bool | ApprovalDecision | dict[str, Any]:
        route = resolve_route(request, options.routes)
        if route is None:
            emit("no_route", request)
            if options.fallback is not None:
                return await options.fallback(request)
            emit("denied", request, detail="no matching route")
            return False
        emit("routed", request, route_name=route.name)

        for tier_index, tier in enumerate(route.tiers):
            ids = [i for i in tier.approvers if i != request.requester_id]
            if len(ids) < tier.quorum:
                emit(
                    "tier_denied",
                    request,
                    route_name=route.name,
                    tier=tier_index,
                    approver_ids=ids,
                    detail="quorum unreachable after requester exclusion",
                )
                continue
            sla = tier.sla_seconds if tier.sla_seconds is not None else route.sla_seconds
            deadline_ms = options.now() + sla * 1000

            async def ask(approver_id: str, _tier: int = tier_index, _dl: float = deadline_ms) -> bool:
                return await options.approvers[approver_id](
                    request,
                    {
                        "approver_id": approver_id,
                        "tier": _tier,
                        "route_name": route.name,
                        "deadline_ms": _dl,
                    },
                )

            outcome = await _ask_tier(ids, tier.quorum, sla, ask)
            if outcome == "approved":
                emit("tier_approved", request, route_name=route.name, tier=tier_index, approver_ids=ids)
                emit("approved", request, route_name=route.name, tier=tier_index)
                return True
            if outcome == "denied":
                emit("tier_denied", request, route_name=route.name, tier=tier_index, approver_ids=ids)
                emit("denied", request, route_name=route.name, tier=tier_index)
                return False
            emit("tier_timed_out", request, route_name=route.name, tier=tier_index, approver_ids=ids)
            if tier_index + 1 < len(route.tiers):
                emit("escalated", request, route_name=route.name, tier=tier_index + 1)
        emit("denied", request, route_name=route.name, detail="all tiers timed out (SLA exhausted)")
        return False

    return callback
