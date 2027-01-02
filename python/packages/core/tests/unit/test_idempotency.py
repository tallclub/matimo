"""
Idempotency keys. Pure-function cases come from
conformance/policy/idempotency.json, asserted identically by
the TypeScript SDK's idempotency.test.ts.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from matimo import Matimo
from matimo.core.models import PolicyContext
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.idempotency import IdempotencyStore, idempotency_principal, params_fingerprint

SPEC = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "policy" / "idempotency.json").read_text()
)


@pytest.mark.parametrize("case", SPEC["paramsFingerprint"], ids=lambda c: c["name"])
def test_params_fingerprint(case: dict[str, Any]) -> None:
    assert (params_fingerprint(case["a"]) == params_fingerprint(case["b"])) is case["equal"]


def _principal(spec: dict[str, Any]) -> str:
    ctx = spec.get("context")
    context = (
        PolicyContext(
            agent_id=ctx.get("agentId"),
            roles=ctx.get("roles"),
            environment=ctx.get("environment"),
            metadata=ctx.get("metadata"),
        )
        if ctx
        else None
    )
    return idempotency_principal(context, spec.get("credentials"))


@pytest.mark.parametrize("case", SPEC["idempotencyPrincipal"], ids=lambda c: c["name"])
def test_idempotency_principal(case: dict[str, Any]) -> None:
    assert (_principal(case["a"]) == _principal(case["b"])) is case["equal"]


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
        "declined_charge",
        "medium",
        bump + "def run(params):\n" + "    return {'success': False, 'charge': bump()}\n",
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


async def test_idempotency_keys_scoped_per_caller(matimo: Any) -> None:  # noqa: ANN401
    alice_ctx = PolicyContext(agent_id="alice", roles=["reader"])
    bob_ctx = PolicyContext(agent_id="bob", roles=["reader"])
    alice = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="shared-key", context=alice_ctx)
    bob = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="shared-key", context=bob_ctx)
    # Bob executed on his own; he did not replay (or learn) Alice's result.
    assert bob["charge"] == 2
    assert _count(matimo) == 2
    alice_retry = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="shared-key", context=alice_ctx)
    assert alice_retry == alice
    assert _count(matimo) == 2
    with pytest.raises(MatimoError) as excinfo:
        await matimo.execute("charge_card", {"amount": 43}, idempotency_key="shared-key", context=bob_ctx)
    assert excinfo.value.code == ErrorCode.IDEMPOTENCY_CONFLICT
    host = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="shared-key")
    assert host["charge"] == 3


async def test_idempotency_store_scopes_by_principal() -> None:
    store = IdempotencyStore(ttl_seconds=60, max_entries=10)
    calls = {"n": 0}

    async def fn() -> int:
        calls["n"] += 1
        return calls["n"]

    assert await store.run("t", "k", {"a": 1}, fn, principal="principal-a") == (1, False)
    assert await store.run("t", "k", {"a": 1}, fn, principal="principal-b") == (2, False)
    assert await store.run("t", "k", {"a": 1}, fn, principal="principal-a") == (1, True)
    with pytest.raises(MatimoError) as excinfo:
        await store.run("t", "k", {"a": 2}, fn, principal="principal-a")
    assert excinfo.value.code == ErrorCode.IDEMPOTENCY_CONFLICT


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

async def test_execute_tracked_honours_idempotency_key(matimo: Any) -> None:  # noqa: ANN401
    first = await matimo.execute_tracked("charge_card", {"amount": 42}, idempotency_key="tracked-1")
    second = await matimo.execute_tracked("charge_card", {"amount": 42}, idempotency_key="tracked-1")
    assert _count(matimo) == 1
    assert second.result == first.result
    assert first.execution_id != ""
    assert second.execution_id == first.execution_id
    replays = [e for e in matimo.events if e["type"] == "tool:idempotent_replay"]
    assert len(replays) == 1


async def test_idempotency_composes_across_execute_and_tracked(matimo: Any) -> None:  # noqa: ANN401
    # execute first, then execute_tracked with the same key: replay,
    # with the original execution_id, never a second execution.
    plain = await matimo.execute("charge_card", {"amount": 42}, idempotency_key="cross-1")
    tracked = await matimo.execute_tracked("charge_card", {"amount": 42}, idempotency_key="cross-1")
    assert _count(matimo) == 1
    assert tracked.result == plain
    assert tracked.execution_id != ""

    # And the other direction: execute_tracked first, execute replays
    # the raw result (no wrapper leaks into the plain result).
    tracked_first = await matimo.execute_tracked("charge_card", {"amount": 7}, idempotency_key="cross-2")
    plain_second = await matimo.execute("charge_card", {"amount": 7}, idempotency_key="cross-2")
    assert _count(matimo) == 2
    assert plain_second == tracked_first.result
    assert "__matimo_result__" not in plain_second


async def test_execute_tracked_conflict(matimo: Any) -> None:  # noqa: ANN401
    await matimo.execute_tracked("charge_card", {"amount": 42}, idempotency_key="tracked-2")
    with pytest.raises(MatimoError) as excinfo:
        await matimo.execute_tracked("charge_card", {"amount": 43}, idempotency_key="tracked-2")
    assert excinfo.value.code == ErrorCode.IDEMPOTENCY_CONFLICT
    # Cross-entry-point conflict too.
    with pytest.raises(MatimoError) as excinfo:
        await matimo.execute("charge_card", {"amount": 43}, idempotency_key="tracked-2")
    assert excinfo.value.code == ErrorCode.IDEMPOTENCY_CONFLICT
    assert _count(matimo) == 1


async def test_execute_tracked_concurrent_duplicates_share(matimo: Any) -> None:  # noqa: ANN401
    a, b, plain = await asyncio.gather(
        matimo.execute_tracked("slow_charge", {}, idempotency_key="tracked-slow"),
        matimo.execute_tracked("slow_charge", {}, idempotency_key="tracked-slow"),
        matimo.execute("slow_charge", {}, idempotency_key="tracked-slow"),
    )
    assert _count(matimo) == 1
    assert b.result == a.result == plain
    assert b.execution_id == a.execution_id


async def test_execute_tracked_keys_scoped_per_caller(matimo: Any) -> None:  # noqa: ANN401
    alice = await matimo.execute_tracked(
        "charge_card", {"amount": 42}, idempotency_key="tracked-shared",
        context=PolicyContext(agent_id="alice", roles=["reader"]),
    )
    bob = await matimo.execute_tracked(
        "charge_card", {"amount": 42}, idempotency_key="tracked-shared",
        context=PolicyContext(agent_id="bob", roles=["reader"]),
    )
    # Bob executed on his own; no replay of Alice's result or receipt.
    assert _count(matimo) == 2
    assert bob.execution_id != alice.execution_id
    with pytest.raises(MatimoError, match="non-empty"):
        await matimo.execute_tracked("charge_card", {"amount": 42}, idempotency_key="")
    assert _count(matimo) == 2


async def test_failed_execute_tracked_frees_key(matimo: Any) -> None:  # noqa: ANN401
    with pytest.raises(Exception, match="gateway down"):
        await matimo.execute_tracked("flaky_charge", {}, idempotency_key="tracked-flaky")
    retry = await matimo.execute_tracked("flaky_charge", {}, idempotency_key="tracked-flaky")
    assert retry.result["charge"] == 2
    assert _count(matimo) == 2


async def test_success_false_execute_tracked_frees_key(matimo: Any) -> None:  # noqa: ANN401
    first = await matimo.execute_tracked("declined_charge", {}, idempotency_key="tracked-declined")
    assert first.result == {"success": False, "charge": 1}
    # A reported failure frees the key: the retry really executes.
    second = await matimo.execute_tracked("declined_charge", {}, idempotency_key="tracked-declined")
    assert second.result == {"success": False, "charge": 2}
    assert _count(matimo) == 2


