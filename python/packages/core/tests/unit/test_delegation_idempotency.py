"""
Attenuated delegation + idempotency keys. Pure-function cases come from
conformance/policy/delegation-idempotency.json, asserted identically by
the TypeScript SDK's delegation-idempotency.test.ts.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from matimo import Matimo
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.delegation import (
    DelegationGrant,
    attenuation_problems,
    resolve_delegation,
    risk_rank,
    tool_pattern_is_subset,
    tool_pattern_matches,
)
from matimo.policy.idempotency import IdempotencyStore, params_fingerprint
from matimo.policy.types import RiskLevel

SPEC = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "policy" / "delegation-idempotency.json").read_text()
)


@pytest.mark.parametrize("case", SPEC["toolPatternIsSubset"], ids=lambda c: f"{c['child']}<={c['parent']}")
def test_tool_pattern_is_subset(case: dict[str, Any]) -> None:
    assert tool_pattern_is_subset(case["child"], case["parent"]) is case["expected"]


@pytest.mark.parametrize("case", SPEC["toolPatternMatches"], ids=lambda c: f"{c['pattern']}~{c['tool']}")
def test_tool_pattern_matches(case: dict[str, Any]) -> None:
    assert tool_pattern_matches(case["pattern"], case["tool"]) is case["expected"]


def _grant(agent_id: str, spec: dict[str, Any]) -> DelegationGrant:
    return DelegationGrant(
        id=agent_id,
        agent_id=agent_id,
        tools=spec["tools"],
        max_risk=RiskLevel(spec["maxRisk"]),
        roles=spec["roles"],
        environment=spec.get("environment"),
        expires_at=spec.get("expiresAt"),
        max_calls=spec.get("maxCalls"),
    )


@pytest.mark.parametrize("case", SPEC["attenuationProblems"], ids=lambda c: c["name"])
def test_attenuation_problems(case: dict[str, Any]) -> None:
    parent = _grant("parent", case["parent"])
    child = _grant("child", case["child"])
    assert attenuation_problems(parent, child, case["parent"].get("remainingCalls")) == case["expected"]


@pytest.mark.parametrize("case", SPEC["paramsFingerprint"], ids=lambda c: c["name"])
def test_params_fingerprint(case: dict[str, Any]) -> None:
    assert (params_fingerprint(case["a"]) == params_fingerprint(case["b"])) is case["equal"]


def _write_tool(root: Path, name: str, risk: str, body: str, extra: str = "") -> None:
    tool_dir = root / name
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(
        f"name: {name}\nversion: '1.0.0'\nrisk: {risk}\ndescription: d\n{extra}"
        f"execution:\n  type: function\n  code: './{name}.py'\n"
    )
    (tool_dir / f"{name}.py").write_text(body)


@pytest.fixture()
async def matimo(tmp_path: Path) -> Any:  # noqa: ANN401
    counter = tmp_path / "count.txt"
    counter.write_text("0")
    bump = (
        f"F = {str(counter)!r}\n"
        "def bump():\n"
        "    n = int(open(F).read()) + 1\n"
        "    open(F, 'w').write(str(n))\n"
        "    return n\n"
    )
    _write_tool(
        tmp_path,
        "search_web",
        "low",
        "def run(params, context=None):\n"
        "    agent = context.policy_context.agent_id if context and "
        "context.policy_context else None\n"
        "    return {'success': True, 'q': params.get('query'), 'agent': agent}\n",
    )
    _write_tool(
        tmp_path,
        "delete_record",
        "high",
        "def run(params):\n    return {'success': True, 'deleted': True}\n",
        extra="requires_approval: true\n",
    )
    _write_tool(
        tmp_path,
        "charge_card",
        "medium",
        bump + "def run(params):\n" + "    return {'success': True, 'charge': bump(), 'amount': params['amount']}\n",
    )
    _write_tool(
        tmp_path,
        "flaky_charge",
        "medium",
        bump
        + "def run(params):\n"
        + "    n = bump()\n"
        + "    if n % 2 == 1:\n"
        + "        raise RuntimeError('gateway down')\n"
        + "    return {'success': True, 'charge': n}\n",
    )
    _write_tool(
        tmp_path,
        "slow_charge",
        "medium",
        bump
        + "import asyncio\n"
        + "async def run(params):\n"
        + "    n = bump()\n"
        + "    await asyncio.sleep(0.06)\n"
        + "    return {'success': True, 'charge': n}\n",
    )

    events: list[dict[str, Any]] = []

    async def approve(request: Any) -> bool:  # noqa: ANN401
        return True

    instance = await Matimo.init(str(tmp_path), log_level="silent", on_event=events.append, on_approval=approve)
    instance.events = events  # type: ignore[attr-defined]
    instance.counter = counter  # type: ignore[attr-defined]
    return instance


def _count(matimo: Any) -> int:  # noqa: ANN401
    return int(matimo.counter.read_text())


async def test_delegated_agent_identity_wins(matimo: Any) -> None:  # noqa: ANN401
    from matimo.core.models import PolicyContext

    child = matimo.delegate(
        agent_id="researcher-1",
        tools=["search_*"],
        max_risk="low",
        roles=["reader"],
        max_calls=5,
    )
    result = await child.execute(
        "search_web",
        {"query": "matimo"},
        context=PolicyContext(agent_id="admin", roles=["admin"]),
    )
    assert result["agent"] == "researcher-1"
    assert child.list_tools() == ["search_web"]
    assert "delegation:created" in [e["type"] for e in matimo.events]


async def test_tool_outside_patterns_and_risk_ceiling_denied(matimo: Any) -> None:  # noqa: ANN401
    child = matimo.delegate(agent_id="researcher-2", tools=["search_*", "delete_record"], max_risk="low")
    with pytest.raises(MatimoError) as excinfo:
        await child.execute("charge_card", {"amount": 1})
    assert excinfo.value.code == ErrorCode.DELEGATION_DENIED
    with pytest.raises(MatimoError, match="exceeds delegated maxRisk"):
        await child.execute("delete_record", {})
    denied = [e for e in matimo.events if e["type"] == "tool:delegation_denied"]
    assert len(denied) == 2


async def test_widening_child_delegation_refused(matimo: Any) -> None:  # noqa: ANN401
    parent = matimo.delegate(
        agent_id="parent",
        tools=["search_*"],
        max_risk="low",
        roles=["reader"],
        max_calls=3,
        expires_in_seconds=600,
    )
    for request in (
        {"agent_id": "c1", "tools": ["*"]},
        {"agent_id": "c2", "max_risk": "high"},
        {"agent_id": "c3", "roles": ["admin"]},
        {"agent_id": "c4", "max_calls": 99},
        {"agent_id": "c5", "expires_in_seconds": 99999},
    ):
        with pytest.raises(MatimoError, match="would widen"):
            parent.delegate(**request)
    ok = parent.delegate(agent_id="c6", tools=["search_web"], max_calls=2)
    assert ok.agent_id == "c6"


async def test_budget_shared_across_chain(matimo: Any) -> None:  # noqa: ANN401
    parent = matimo.delegate(agent_id="budget-parent", tools=["search_*"], max_risk="low", max_calls=2)
    child = parent.delegate(agent_id="budget-child")
    await parent.execute("search_web", {"query": "a"})
    await child.execute("search_web", {"query": "b"})
    with pytest.raises(MatimoError, match="budget exhausted"):
        await child.execute("search_web", {"query": "c"})
    assert parent.remaining_calls == 0


async def test_revoke_parent_revokes_descendants_not_siblings(matimo: Any) -> None:  # noqa: ANN401
    parent = matimo.delegate(agent_id="rev-parent", tools=["search_*"])
    child = parent.delegate(agent_id="rev-child")
    sibling = matimo.delegate(agent_id="rev-sibling", tools=["search_*"])
    parent.revoke()
    with pytest.raises(MatimoError, match="revoked"):
        await child.execute("search_web", {"query": "x"})
    result = await sibling.execute("search_web", {"query": "x"})
    assert result["success"] is True
    assert "delegation:revoked" in [e["type"] for e in matimo.events]


async def test_expired_grant_denied(matimo: Any) -> None:  # noqa: ANN401
    child = matimo.delegate(agent_id="short-lived", tools=["search_*"], expires_in_seconds=0.05)
    await asyncio.sleep(0.07)
    with pytest.raises(MatimoError, match="expired"):
        await child.execute("search_web", {"query": "x"})


async def test_idempotency_replay(matimo: Any) -> None:  # noqa: ANN401
    first = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="order-7")
    second = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="order-7")
    assert second == first
    assert _count(matimo) == 1
    replays = [e for e in matimo.events if e["type"] == "tool:idempotent_replay"]
    assert len(replays) == 1

    other = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="order-8")
    assert other["charge"] == 2


async def test_idempotency_conflict(matimo: Any) -> None:  # noqa: ANN401
    await matimo.execute("charge_card", {"amount": 42}, idempotency_key="order-9")
    with pytest.raises(MatimoError) as excinfo:
        await matimo.execute("charge_card", {"amount": 43}, idempotency_key="order-9")
    assert excinfo.value.code == ErrorCode.IDEMPOTENCY_CONFLICT
    assert _count(matimo) == 1


async def test_concurrent_duplicates_share_in_flight(matimo: Any) -> None:  # noqa: ANN401
    a, b = await asyncio.gather(
        matimo.execute("slow_charge", {}, idempotency_key="slow-1"),
        matimo.execute("slow_charge", {}, idempotency_key="slow-1"),
    )
    assert a == b
    assert _count(matimo) == 1


async def test_failed_call_frees_key(matimo: Any) -> None:  # noqa: ANN401
    with pytest.raises(Exception, match="gateway down"):
        await matimo.execute("flaky_charge", {}, idempotency_key="flaky-1")
    retry = await matimo.execute("flaky_charge", {}, idempotency_key="flaky-1")
    assert retry["charge"] == 2


async def test_delegated_execution_composes_with_idempotency(matimo: Any) -> None:  # noqa: ANN401
    child = matimo.delegate(agent_id="billing-child", tools=["charge_card"], max_risk="medium", max_calls=5)
    await child.execute("charge_card", {"amount": 10}, idempotency_key="bill-1")
    await child.execute("charge_card", {"amount": 10}, idempotency_key="bill-1")
    assert _count(matimo) == 1
    # Both admitted delegated calls consumed budget, replay included.
    assert child.calls_used == 2


def test_invalid_delegation_requests() -> None:
    with pytest.raises(MatimoError, match="agentId"):
        resolve_delegation(None, agent_id="")
    with pytest.raises(MatimoError, match="maxCalls"):
        resolve_delegation(None, agent_id="x", max_calls=-1)
    with pytest.raises(MatimoError, match="expiresInSeconds"):
        resolve_delegation(None, agent_id="x", expires_in_seconds=0)
    assert risk_rank(RiskLevel.CRITICAL) > risk_rank(RiskLevel.LOW)
    grant = resolve_delegation(None, agent_id="x", tools=["search_*"], environment="prod", max_calls=3)
    data = grant.to_dict()
    assert data["tools"] == ["search_*"]
    assert data["environment"] == "prod"
    assert data["max_calls"] == 3


async def test_idempotency_store_ttl_and_eviction() -> None:
    store = IdempotencyStore(ttl_seconds=0.05, max_entries=10)
    calls = {"n": 0}

    async def fn() -> int:
        calls["n"] += 1
        return calls["n"]

    assert await store.run("t", "k", {}, fn) == (1, False)
    assert await store.run("t", "k", {}, fn) == (1, True)
    await asyncio.sleep(0.07)
    assert await store.run("t", "k", {}, fn) == (2, False)

    capped = IdempotencyStore(ttl_seconds=60, max_entries=2)
    for key in ("a", "b", "c"):
        await capped.run("t", key, {}, fn)
    assert capped.size <= 2

    with pytest.raises(MatimoError, match="non-empty"):
        await store.run("t", "", {}, fn)
