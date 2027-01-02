"""
Attenuated delegation: a parent agent hands a sub-agent strictly
narrower permissions — fewer tools, lower max risk, subset of roles,
no later expiry, no larger call budget. Widening is refused at
delegation time, and every delegated call is re-checked at execute
time (revocation, expiry, budget, tool pattern, risk).

    child = matimo.delegate(
        agent_id="researcher-1",
        tools=["search_*", "calculator"],
        max_risk="low",
        roles=["reader"],
        expires_in_seconds=600,
        max_calls=50,
    )
    await child.execute("search_web", {"query": "matimo"})
    grandchild = child.delegate(agent_id="researcher-1a", max_calls=5)
    child.revoke()  # also revokes grandchildren

The host creates root delegations and is the authority for them; only
child delegations are attenuation-checked against their parent. The
delegated identity (agent_id/roles/environment) always wins over any
context passed to a delegated execute() — a sub-agent cannot escalate
by supplying its own context. Caller-supplied ``approved`` /
``on_approval`` options are stripped for the same reason: a sub-agent
cannot approve its own call.

A ``max_calls`` budget caps the whole subtree under that grant,
wherever in the chain it was set: every admitted call reserves one
unit from every finite ancestor budget (and its own) under the chain
lock, before any await, so descendants and concurrent calls cannot
collectively exceed any grant in the chain.

Pure attenuation logic lives here; the instance supplies execution.
Mirrors policy/delegation.ts; both assert
conformance/policy/delegation-idempotency.json.
"""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from typing import Any

from matimo.core.models import PolicyContext
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.types import RiskLevel

_RISK_RANK: dict[str, int] = {"low": 0, "medium": 1, "high": 2, "critical": 3}


def risk_rank(risk: RiskLevel) -> int:
    return _RISK_RANK[risk.value if isinstance(risk, RiskLevel) else risk]


@dataclass
class DelegationGrant:
    """A resolved grant: every limit concrete. Mirrors TS DelegationGrant."""

    id: str
    agent_id: str
    tools: list[str]
    max_risk: RiskLevel
    roles: list[str]
    parent_agent_id: str | None = None
    environment: str | None = None
    expires_at: float | None = None  # epoch seconds; None = no expiry (root only)
    max_calls: int | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": self.id,
            "agent_id": self.agent_id,
            "tools": list(self.tools),
            "max_risk": self.max_risk.value,
            "roles": list(self.roles),
        }
        if self.parent_agent_id is not None:
            out["parent_agent_id"] = self.parent_agent_id
        if self.environment is not None:
            out["environment"] = self.environment
        if self.expires_at is not None:
            out["expires_at"] = self.expires_at
        if self.max_calls is not None:
            out["max_calls"] = self.max_calls
        return out


def tool_pattern_matches(pattern: str, tool_name: str) -> bool:
    """True when a tool name matches a delegation pattern."""
    if pattern == "*":
        return True
    if pattern.endswith("*"):
        return tool_name.startswith(pattern[:-1])
    return pattern == tool_name


def tool_pattern_is_subset(child: str, parent: str) -> bool:
    """
    True when every tool the child pattern allows is also allowed by the
    parent pattern. Patterns are exact names, ``prefix*``, or ``*``.
    Mirrors toolPatternIsSubset() in delegation.ts.
    """
    if parent == "*":
        return True
    if child == "*":
        return False
    child_is_prefix = child.endswith("*")
    parent_is_prefix = parent.endswith("*")
    if parent_is_prefix:
        parent_prefix = parent[:-1]
        if child_is_prefix:
            return child[:-1].startswith(parent_prefix)
        return child.startswith(parent_prefix)
    return not child_is_prefix and child == parent


def attenuation_problems(
    parent: DelegationGrant,
    child: DelegationGrant,
    parent_remaining_calls: int | None,
) -> list[str]:
    """Every way ``child`` widens ``parent``; empty means attenuated."""
    problems: list[str] = []
    for pattern in child.tools:
        if not any(tool_pattern_is_subset(pattern, p) for p in parent.tools):
            problems.append(f"tool pattern '{pattern}' is outside the parent grant")
    if risk_rank(child.max_risk) > risk_rank(parent.max_risk):
        problems.append(f"maxRisk '{child.max_risk.value}' exceeds parent '{parent.max_risk.value}'")
    for role in child.roles:
        if role not in parent.roles:
            problems.append(f"role '{role}' is not held by the parent")
    if parent.environment is not None and child.environment is not None and child.environment != parent.environment:
        problems.append(f"environment '{child.environment}' differs from parent '{parent.environment}'")
    if parent.expires_at is not None and child.expires_at is not None and child.expires_at > parent.expires_at:
        problems.append("expiry is later than the parent grant")
    if parent_remaining_calls is not None and child.max_calls is not None and child.max_calls > parent_remaining_calls:
        problems.append(f"maxCalls {child.max_calls} exceeds parent remaining budget {parent_remaining_calls}")
    return problems


def resolve_delegation(
    parent: DelegationGrant | None,
    *,
    agent_id: str,
    tools: list[str] | None = None,
    max_risk: RiskLevel | str | None = None,
    roles: list[str] | None = None,
    environment: str | None = None,
    expires_in_seconds: float | None = None,
    max_calls: int | None = None,
    parent_remaining_calls: int | None = None,
    now: float | None = None,
) -> DelegationGrant:
    """
    Resolve a delegation request against its parent grant (None for a root
    grant, where the host is the authority). Raises DELEGATION_DENIED
    naming every widening attempt. Mirrors resolveDelegation() in TS.
    """
    if not agent_id:
        raise MatimoError("delegation needs an agentId", ErrorCode.INVALID_PARAMETER, {})
    if max_calls is not None and max_calls < 0:
        raise MatimoError(
            "maxCalls must be a non-negative integer",
            ErrorCode.INVALID_PARAMETER,
            {"max_calls": max_calls},
        )
    if expires_in_seconds is not None and expires_in_seconds <= 0:
        raise MatimoError(
            "expiresInSeconds must be positive",
            ErrorCode.INVALID_PARAMETER,
            {"expires_in_seconds": expires_in_seconds},
        )
    current = time.time() if now is None else now
    grant = DelegationGrant(
        id=str(uuid.uuid4()),
        agent_id=agent_id,
        parent_agent_id=parent.agent_id if parent else None,
        tools=list(tools) if tools is not None else list(parent.tools) if parent else ["*"],
        max_risk=RiskLevel(max_risk) if max_risk is not None else parent.max_risk if parent else RiskLevel.CRITICAL,
        roles=list(roles) if roles is not None else list(parent.roles) if parent else [],
        environment=environment if environment is not None else parent.environment if parent else None,
        expires_at=current + expires_in_seconds
        if expires_in_seconds is not None
        else parent.expires_at
        if parent
        else None,
        max_calls=max_calls if max_calls is not None else parent_remaining_calls,
    )
    if parent is not None:
        problems = attenuation_problems(parent, grant, parent_remaining_calls)
        if problems:
            raise MatimoError(
                f"Delegation to '{agent_id}' would widen permissions: " + "; ".join(problems),
                ErrorCode.DELEGATION_DENIED,
                {
                    "agent_id": agent_id,
                    "parent_agent_id": parent.agent_id,
                    "problems": problems,
                },
            )
        if parent.expires_at is not None:
            grant.expires_at = min(grant.expires_at or parent.expires_at, parent.expires_at)
    return grant


@dataclass
class DelegationChainState:
    """
    Shared mutable state along a delegation chain. Budgets live on each
    agent node (a grant caps its whole subtree); ``budget`` is retained
    as an additional chain-wide cap for direct construction. ``lock``
    makes budget reservation atomic across threads/tasks.
    """

    budget: dict[str, int] | None = None  # {"remaining": n}; None = no extra cap
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)


@dataclass
class DelegatedExecutor:
    """Callbacks the instance supplies; mirrors TS DelegatedExecutor."""

    execute: Callable[..., Awaitable[Any]]
    tool_risk: Callable[[str], RiskLevel | None]
    list_tool_names: Callable[[], list[str]]
    on_created: Callable[[DelegationGrant], None]
    on_revoked: Callable[[DelegationGrant], None]
    on_denied: Callable[[DelegationGrant, str, str], None]


@dataclass
class DelegatedAgent:
    """
    A sub-agent handle with attenuated permissions. Created by
    ``matimo.delegate(...)`` or ``parent.delegate(...)``.
    """

    grant: DelegationGrant
    _executor: DelegatedExecutor = field(repr=False)
    _chain: DelegationChainState = field(repr=False)
    _parent: DelegatedAgent | None = field(default=None, repr=False)
    _calls_used: int = field(default=0, repr=False)
    _revoked: bool = field(default=False, repr=False)
    # Snapshot actually enforced; mutating the exposed ``grant`` object
    # must not widen it. ``_subtree_remaining`` is the budget left under
    # this grant for this agent AND all descendants.
    _snapshot: DelegationGrant = field(default=None, repr=False)  # type: ignore[assignment]
    _subtree_remaining: int | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        self._snapshot = replace(self.grant, tools=list(self.grant.tools), roles=list(self.grant.roles))
        self.grant = replace(self.grant, tools=list(self.grant.tools), roles=list(self.grant.roles))
        self._subtree_remaining = self._snapshot.max_calls

    @property
    def agent_id(self) -> str:
        return self._snapshot.agent_id

    @property
    def calls_used(self) -> int:
        """Calls this agent itself has made (admitted, success or failure)."""
        return self._calls_used

    @property
    def remaining_calls(self) -> int | None:
        """
        Budget left for this agent's subtree: the tightest finite budget
        on the path to the root (each grant caps all its descendants),
        or None when no grant in the chain is capped.
        """
        with self._chain.lock:
            remaining: int | None = self._chain.budget["remaining"] if self._chain.budget is not None else None
            node: DelegatedAgent | None = self
            while node is not None:
                if node._subtree_remaining is not None:
                    remaining = (
                        node._subtree_remaining if remaining is None else min(remaining, node._subtree_remaining)
                    )
                node = node._parent
            return remaining

    @property
    def _expired(self) -> bool:
        """True when this grant or any ancestor grant has expired."""
        now = time.time()
        node: DelegatedAgent | None = self
        while node is not None:
            if node._snapshot.expires_at is not None and now >= node._snapshot.expires_at:
                return True
            node = node._parent
        return False

    def _reserve_call(self) -> bool:
        """
        Atomically reserve one call against every finite budget in the
        chain, under the chain lock and before any await. Returns False
        (reserving nothing) when any budget is exhausted.
        """
        with self._chain.lock:
            if self._chain.budget is not None and self._chain.budget["remaining"] <= 0:
                return False
            node: DelegatedAgent | None = self
            while node is not None:
                if node._subtree_remaining is not None and node._subtree_remaining <= 0:
                    return False
                node = node._parent
            if self._chain.budget is not None:
                self._chain.budget["remaining"] -= 1
            node = self
            while node is not None:
                if node._subtree_remaining is not None:
                    node._subtree_remaining -= 1
                node = node._parent
            self._calls_used += 1
            return True

    @property
    def revoked(self) -> bool:
        """True when this grant or any ancestor grant was revoked."""
        return self._revoked or (self._parent.revoked if self._parent else False)

    @property
    def context(self) -> PolicyContext:
        """The policy context this agent's calls carry. Identity wins."""
        metadata: dict[str, Any] = {"delegation_id": self._snapshot.id}
        if self._snapshot.parent_agent_id is not None:
            metadata["parent_agent_id"] = self._snapshot.parent_agent_id
        return PolicyContext(
            agent_id=self._snapshot.agent_id,
            roles=list(self._snapshot.roles),
            environment=self._snapshot.environment,
            metadata=metadata,
        )

    def list_tools(self) -> list[str]:
        """Tools this agent may call, by pattern and risk ceiling."""
        names = [
            name
            for name in self._executor.list_tool_names()
            if any(tool_pattern_matches(p, name) for p in self._snapshot.tools)
        ]
        return [
            name
            for name in names
            if (risk := self._executor.tool_risk(name)) is not None
            and risk_rank(risk) <= risk_rank(self._snapshot.max_risk)
        ]

    def delegate(self, **request: Any) -> DelegatedAgent:  # noqa: ANN401
        """Delegate further — narrower only. Widening raises DELEGATION_DENIED."""
        grant = resolve_delegation(
            self._snapshot,
            parent_remaining_calls=self.remaining_calls,
            **request,
        )
        child = DelegatedAgent(grant, self._executor, self._chain, _parent=self)
        self._executor.on_created(grant)
        return child

    def revoke(self) -> None:
        """Revoke this agent; descendants are revoked through the chain."""
        if self._revoked:
            return
        self._revoked = True
        self._executor.on_revoked(self._snapshot)

    async def execute(
        self,
        tool_name: str,
        params: dict[str, Any],
        **options: Any,  # noqa: ANN401
    ) -> Any:  # noqa: ANN401
        """
        Execute a tool under this grant. Delegation checks run before the
        instance's policy/approval gates. An admitted call consumes budget
        whether the tool then succeeds or fails. Any ``context`` option is
        replaced by the delegated identity.
        """

        def deny(reason: str) -> MatimoError:
            self._executor.on_denied(self._snapshot, tool_name, reason)
            return MatimoError(
                f"Delegation denied '{tool_name}' for agent '{self._snapshot.agent_id}': {reason}",
                ErrorCode.DELEGATION_DENIED,
                {"agent_id": self._snapshot.agent_id, "tool_name": tool_name, "reason": reason},
            )

        if self.revoked:
            raise deny("grant revoked")
        if self._expired:
            raise deny("grant expired")
        if not any(tool_pattern_matches(p, tool_name) for p in self._snapshot.tools):
            raise deny("tool is outside the delegated tool patterns")
        risk = self._executor.tool_risk(tool_name)
        if risk is not None and risk_rank(risk) > risk_rank(self._snapshot.max_risk):
            raise deny(f"tool risk '{risk.value}' exceeds delegated maxRisk '{self._snapshot.max_risk.value}'")
        # Reserve before executing (and before any await): an admitted
        # call consumes budget from every capped ancestor whether it
        # then succeeds, fails, or is refused by a later gate.
        if not self._reserve_call():
            raise deny("call budget exhausted")
        # Strip self-approval: ``approved`` / ``on_approval`` supplied by
        # the sub-agent must never skip or decide the human gate.
        options.pop("approved", None)
        options.pop("on_approval", None)
        # The internal trusted-approval channel (async resume) is host-only;
        # a sub-agent must not smuggle it through delegated options.
        options.pop("_trusted_approval", None)
        options["context"] = self.context
        return await self._executor.execute(tool_name, params, **options)
