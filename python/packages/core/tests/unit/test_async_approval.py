"""
Async approval: conformance/approval/async-approval.json is asserted by
typescript/packages/core/test/unit/approval/async-approval.test.ts with
identical statuses, error codes and hashes.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo import Matimo
from matimo.approval.async_approval import (
    AsyncApprovalStore,
    hash_approval_params,
    hash_approval_token,
    sign_approval_snapshot,
)
from matimo.core.models import PolicyContext
from matimo.errors import MatimoError

_FIXTURE_PATH = Path(__file__).resolve().parents[5] / "conformance" / "approval" / "async-approval.json"
_FIXTURE: dict[str, Any] = json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))


def _run_scenario(scenario: dict[str, Any]) -> list[str]:
    clock = {"now": 1_700_000_000_000.0}
    store = AsyncApprovalStore(
        now=lambda: clock["now"],
        generate_id=lambda: "approval-1",
        generate_token=lambda: "secret-token",
    )
    outcomes: list[str] = []
    approval_id, token = "approval-1", "secret-token"
    params = {"customer_id": "cus_1", "amount_usd": 42}

    for step in scenario["steps"]:
        try:
            if step == "create":
                ticket = store.create("refund_create", params, ttl_seconds=60)
                approval_id, token = ticket.approval_id, ticket.token
                outcomes.append(ticket.status)
            elif step == "create_as_agent":
                ticket = store.create(
                    "refund_create",
                    params,
                    ttl_seconds=60,
                    context=PolicyContext(agent_id="agent-7"),
                )
                approval_id, token = ticket.approval_id, ticket.token
                outcomes.append(ticket.status)
            elif step == "create_named_approver":
                ticket = store.create(
                    "refund_create",
                    params,
                    ttl_seconds=60,
                    context=PolicyContext(agent_id="agent-7"),
                    approver="ops-lead",
                )
                approval_id, token = ticket.approval_id, ticket.token
                outcomes.append(ticket.status)
            elif step == "approve_as_other":
                outcomes.append(store.approve(approval_id, token, approver="mallory").status)
            elif step == "deny_as_other":
                outcomes.append(store.deny(approval_id, token, approver="mallory").status)
            elif step == "approve":
                outcomes.append(store.approve(approval_id, token, approver="ops-lead").status)
            elif step == "deny":
                outcomes.append(store.deny(approval_id, token, approver="ops-lead").status)
            elif step == "approve_wrong_token":
                outcomes.append(store.approve(approval_id, "wrong", approver="ops-lead").status)
            elif step == "approve_as_agent":
                outcomes.append(store.approve(approval_id, token, approver="agent-7").status)
            elif step == "approve_unknown":
                outcomes.append(store.approve("nope", token, approver="ops-lead").status)
            elif step == "consume":
                outcomes.append(store.consume(approval_id, token).status)
            elif step == "consume_other_params":
                outcomes.append(store.consume(approval_id, token, {"customer_id": "cus_1", "amount_usd": 9999}).status)
            elif step == "advance_past_ttl":
                clock["now"] += 61_000
            elif step == "status":
                view = store.status(approval_id)
                outcomes.append(view.status if view else "null")
            else:  # pragma: no cover - fixture guard
                raise AssertionError(f"unknown step {step}")
        except MatimoError as error:
            outcomes.append(str(error.details["approvalErrorCode"]))
    return outcomes


def test_hashes_match_typescript() -> None:
    hashes = _FIXTURE["hashes"]
    assert hash_approval_params(hashes["tool"], hashes["params"]) == hashes["paramsHash"]
    assert hash_approval_token(hashes["token"]) == hashes["tokenHash"]
    assert sign_approval_snapshot(hashes["snapshotSecret"], hashes["snapshotRecords"]) == hashes["snapshotSignature"]


@pytest.mark.parametrize("scenario", _FIXTURE["scenarios"], ids=[s["name"] for s in _FIXTURE["scenarios"]])
def test_async_approval_conformance(scenario: dict[str, Any]) -> None:
    assert _run_scenario(scenario) == scenario["expected"]


def test_ttl_snapshot_and_redaction() -> None:
    store = AsyncApprovalStore(generate_token=lambda: "raw-token", snapshot_secret="test-secret")
    with pytest.raises(MatimoError, match="ttlSeconds"):
        store.create("x", {}, ttl_seconds=0)
    with pytest.raises(MatimoError, match="ttlSeconds"):
        store.create("x", {}, ttl_seconds=99_999_999)
    ticket = store.create("refund_create", {"api_token": "sk-secret", "amount_usd": 1})
    view = store.status(ticket.approval_id)
    assert view is not None and view.params["api_token"] == "[REDACTED]"
    assert store.status("unknown") is None
    snapshot = store.export_snapshot()
    assert "raw-token" not in json.dumps(snapshot)
    restored = AsyncApprovalStore(snapshot_secret="test-secret")
    assert restored.import_snapshot(snapshot) == 1
    assert restored.approve(ticket.approval_id, "raw-token", approver="ops").status == "approved"
    with pytest.raises(MatimoError, match="snapshot"):
        restored.import_snapshot({"version": 2, "records": []})
    with pytest.raises(MatimoError, match="snapshot"):
        restored.import_snapshot({"version": 1, "records": [{"approvalId": 1}]})


_TOOLS = {
    "shell_echo/definition.yaml": """name: shell_echo
version: '1.0.0'
description: Print a greeting
execution:
  type: command
  command: echo
  args: ['hello from async approval']
""",
    "execute/definition.yaml": """name: execute
version: '1.0.0'
description: Run a command (mandatory-human when a shell is named)
requires_approval: true
parameters:
  command:
    type: string
    description: Command to run
    required: true
  shell:
    type: string
    description: Shell to run through
    required: false
execution:
  type: command
  command: echo
  args: ['mandatory-ran']
""",
    "refund_q/definition.yaml": """name: refund_q
version: '1.0.0'
risk: medium
requires_approval: true
description: Quarantined refund
parameters:
  amount:
    type: number
    description: Amount
    required: true
execution:
  type: function
  code: './refund_q.py'
""",
    "refund_q/refund_q.py": "def run(params):\n    return {'success': True, 'amount': params['amount']}\n",
    "old_tool/definition.yaml": """name: old_tool
version: '1.0.0'
description: Deprecated tool
deprecated: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/old'
""",
}


async def _init(tmp_path: Path, **kwargs: Any) -> Matimo:  # noqa: ANN401
    tools_dir = tmp_path / "tools"
    for rel, content in _TOOLS.items():
        target = tools_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    return await Matimo.init(str(tools_dir), log_level="silent", approval_dir=str(tmp_path), **kwargs)


async def test_request_approve_resume_executes_exactly_once(tmp_path: Path) -> None:
    events: list[str] = []
    matimo = await _init(tmp_path, on_event=lambda event: events.append(event["type"]))
    ticket = matimo.request_async_approval(
        "shell_echo",
        {},
        context=PolicyContext(agent_id="agent-7"),
        approver="ops-lead",
        ttl_seconds=600,
    )
    assert ticket.status == "pending"
    view = matimo.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.requested_by == "agent-7"
    with pytest.raises(MatimoError, match="not approved"):
        await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    matimo.approve_async_approval(ticket.approval_id, ticket.token, approver="ops-lead")
    result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    assert "hello from async approval" in json.dumps(result, default=str)
    view = matimo.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.status == "consumed"
    with pytest.raises(MatimoError, match="already used"):
        await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    assert "tool:async_approval_requested" in events
    assert "tool:approval_granted" in events


async def test_policy_denied_unknown_and_denial_final(tmp_path: Path) -> None:
    matimo = await _init(tmp_path, approval_secret="instance-secret")
    with pytest.raises(MatimoError, match="Policy denied"):
        matimo.request_async_approval("old_tool", {})
    with pytest.raises(MatimoError, match="not found"):
        matimo.request_async_approval("nope", {})
    ticket = matimo.request_async_approval("shell_echo", {})
    matimo.deny_async_approval(ticket.approval_id, ticket.token, approver="ops-lead", reason="not today")
    with pytest.raises(MatimoError, match="not approved"):
        await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    snapshot = matimo.export_async_approvals()
    other = await _init(tmp_path, approval_secret="instance-secret")
    assert other.import_async_approvals(snapshot) == 1
    view = other.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.status == "denied"
    stranger = await _init(tmp_path, approval_secret="other-secret")
    with pytest.raises(MatimoError, match="signature"):
        stranger.import_async_approvals(snapshot)


_SECRET = "adversarial-secret"


def _make_store(**kwargs: Any) -> AsyncApprovalStore:  # noqa: ANN401
    return AsyncApprovalStore(snapshot_secret=_SECRET, generate_token=lambda: "tok", **kwargs)


def test_named_approver_enforced_for_approve_and_deny() -> None:
    store = _make_store()
    ticket = store.create("refund", {"amount": 10}, context=PolicyContext(agent_id="agent-1"), approver="ops-lead")
    with pytest.raises(MatimoError, match="must be decided by 'ops-lead'"):
        store.approve(ticket.approval_id, "tok", approver="mallory")
    with pytest.raises(MatimoError, match="must be decided by 'ops-lead'"):
        store.deny(ticket.approval_id, "tok", approver="mallory")
    view = store.status(ticket.approval_id)
    assert view is not None and view.status == "pending"
    assert store.approve(ticket.approval_id, "tok", approver="ops-lead").status == "approved"


def test_reimport_never_revives_consumed_approval() -> None:
    store = _make_store()
    ticket = store.create("refund", {"amount": 10}, approver="ops-lead")
    store.approve(ticket.approval_id, "tok", approver="ops-lead")
    approved_snapshot = json.loads(json.dumps(store.export_snapshot()))
    assert store.consume(ticket.approval_id, "tok").params["amount"] == 10
    assert store.import_snapshot(approved_snapshot) == 0
    view = store.status(ticket.approval_id)
    assert view is not None and view.status == "consumed"
    with pytest.raises(MatimoError, match="already used"):
        store.consume(ticket.approval_id, "tok")
    consumed_snapshot = store.export_snapshot()
    restored = _make_store()
    assert restored.import_snapshot(approved_snapshot) == 1
    assert restored.import_snapshot(consumed_snapshot) == 1
    assert restored.import_snapshot(approved_snapshot) == 0
    view = restored.status(ticket.approval_id)
    assert view is not None and view.status == "consumed"


def test_edited_unsigned_legacy_and_forged_snapshots_rejected() -> None:
    store = _make_store()
    ticket = store.create("refund", {"amount": 10}, approver="ops-lead")
    store.approve(ticket.approval_id, "tok", approver="ops-lead")
    snapshot = json.loads(json.dumps(store.export_snapshot()))

    edited = json.loads(json.dumps(snapshot))
    edited["records"][0]["params"]["amount"] = 99999
    with pytest.raises(MatimoError, match="signature"):
        _make_store().import_snapshot(edited)

    with pytest.raises(MatimoError, match="signed version 2"):
        _make_store().import_snapshot({"version": 2, "records": snapshot["records"]})
    with pytest.raises(MatimoError, match="signed version 2"):
        _make_store().import_snapshot({"version": 1, "records": snapshot["records"]})

    resigned = json.loads(json.dumps(snapshot))
    resigned["records"][0]["params"]["amount"] = 99999
    resigned["signature"] = sign_approval_snapshot(_SECRET, resigned["records"])
    with pytest.raises(MatimoError, match="edited params"):
        _make_store().import_snapshot(resigned)

    wrong_decider = json.loads(json.dumps(snapshot))
    wrong_decider["records"][0]["decidedBy"] = "mallory"
    wrong_decider["signature"] = sign_approval_snapshot(_SECRET, wrong_decider["records"])
    with pytest.raises(MatimoError, match="named approver"):
        _make_store().import_snapshot(wrong_decider)

    stranger = AsyncApprovalStore(snapshot_secret="wrong")
    with pytest.raises(MatimoError, match="signature"):
        stranger.import_snapshot(snapshot)


def test_expired_stays_expired_across_import() -> None:
    clock = {"now": 1_700_000_000_000.0}
    store = _make_store(now=lambda: clock["now"])
    ticket = store.create("refund", {"amount": 10}, ttl_seconds=60)
    pending_snapshot = store.export_snapshot()
    clock["now"] += 61_000
    view = store.status(ticket.approval_id)
    assert view is not None and view.status == "expired"
    assert store.import_snapshot(pending_snapshot) == 0
    view = store.status(ticket.approval_id)
    assert view is not None and view.status == "expired"
    restored = _make_store(now=lambda: clock["now"])
    restored.import_snapshot(pending_snapshot)
    view = restored.status(ticket.approval_id)
    assert view is not None and view.status == "expired"
    with pytest.raises(MatimoError, match="expired"):
        restored.approve(ticket.approval_id, "tok", approver="ops")


def test_conflicting_record_rejects_whole_import() -> None:
    store = _make_store()
    ticket = store.create("refund", {"amount": 10}, approver="ops-lead")
    snapshot = json.loads(json.dumps(store.export_snapshot()))
    snapshot["records"][0]["approver"] = "mallory"
    snapshot["signature"] = sign_approval_snapshot(_SECRET, snapshot["records"])
    with pytest.raises(MatimoError, match="Conflicting record"):
        store.import_snapshot(snapshot)
    view = store.status(ticket.approval_id)
    assert view is not None and view.approver == "ops-lead"


def test_signed_but_malformed_records_rejected_field_by_field() -> None:
    store = _make_store()
    ticket = store.create("refund", {"amount": 10}, approver="ops-lead")
    store.approve(ticket.approval_id, "tok", approver="ops-lead")
    base = json.loads(json.dumps(store.export_snapshot()))

    def set_field(key: str, value: Any) -> Any:  # noqa: ANN401
        def mutate(record: dict[str, Any]) -> None:
            record[key] = value

        return mutate

    def consumed_without_at(record: dict[str, Any]) -> None:
        record["status"] = "consumed"
        record["consumedAt"] = None

    mutations = [
        ("approvalId", set_field("approvalId", "")),
        ("tokenHash", set_field("tokenHash", "not-hex")),
        ("tool", set_field("tool", "")),
        ("params", set_field("params", [])),
        ("paramsHash", set_field("paramsHash", 42)),
        ("status", set_field("status", "whatever")),
        ("context", set_field("context", None)),
        ("createdAt/expiresAt", set_field("expiresAt", "not-a-date")),
        ("expiry beyond max TTL", set_field("expiresAt", "2999-01-01T00:00:00.000Z")),
        ("approver", set_field("approver", 42)),
        ("decidedBy", set_field("decidedBy", None)),
        ("consumedAt", consumed_without_at),
    ]
    for why, mutate in mutations:
        snapshot = json.loads(json.dumps(base))
        mutate(snapshot["records"][0])
        if why == "createdAt/expiresAt":
            pass
        snapshot["signature"] = sign_approval_snapshot(_SECRET, snapshot["records"])
        with pytest.raises(MatimoError, match=why.replace("/", r"\/")):
            _make_store().import_snapshot(snapshot)
    not_object = {"version": 2, "records": ["nope"], "signature": ""}
    not_object["signature"] = sign_approval_snapshot(_SECRET, not_object["records"])  # type: ignore[arg-type]
    with pytest.raises(MatimoError, match="not an object"):
        _make_store().import_snapshot(not_object)
    with pytest.raises(MatimoError, match="non-empty"):
        store.create("refund", {}, approver="")
    pending = store.create("refund", {"amount": 1})
    with pytest.raises(MatimoError, match="must name its approver"):
        store.approve(pending.approval_id, "tok", approver="")


# --- Async approval x waiver strict mode (merged #268 + #270) ---


async def test_resume_runs_in_secure_mode_though_public_waiver_ignored(
    tmp_path: Path,
) -> None:
    calls: list[Any] = []

    async def rejecting_host(request: Any) -> bool:  # noqa: ANN401
        calls.append(request)
        return False

    matimo = await _init(tmp_path, on_approval=rejecting_host)
    # Public waiver: ignored in secure mode, rejecting host decides.
    with pytest.raises(MatimoError, match="rejected"):
        await matimo.execute("shell_echo", {}, approved=True)
    assert len(calls) == 1
    calls.clear()
    # Async decision: presented over the internal trusted channel, so
    # resume runs without re-asking (or being blocked by) the host.
    ticket = matimo.request_async_approval(
        "shell_echo",
        {},
        context=PolicyContext(agent_id="agent-7"),
        approver="ops-lead",
    )
    matimo.approve_async_approval(ticket.approval_id, ticket.token, approver="ops-lead")
    result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    assert "hello from async approval" in json.dumps(result, default=str)
    assert calls == []
    view = matimo.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.status == "consumed"


async def test_forged_trusted_channel_via_public_options_refused(
    tmp_path: Path,
) -> None:
    matimo = await _init(tmp_path)

    class Duck:
        approved = True
        on_approval = None

    forged: list[dict[str, Any]] = [
        {"approved": True},
        {"_trusted_approval": {"approved": True}},
        {"_trusted_approval": Duck()},
        {"_trusted_approval": "approved"},
    ]
    for kwargs in forged:
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute("shell_echo", {}, **kwargs)  # type: ignore[arg-type]


async def test_mandatory_human_resume_asks_host_and_refusal_keeps_approval(
    tmp_path: Path,
) -> None:
    import sys

    matimo = await _init(tmp_path)
    ticket = matimo.request_async_approval(
        "execute",
        {
            "command": "echo mandatory-ran",
            "shell": "cmd" if sys.platform == "win32" else "/bin/sh",
        },
        context=PolicyContext(agent_id="agent-7"),
        approver="ops-lead",
    )
    matimo.approve_async_approval(ticket.approval_id, ticket.token, approver="ops-lead")
    # Async decision alone does not waive a mandatory-human call, and
    # the refusal must not burn the single-use approval.
    with pytest.raises(MatimoError, match="mandatory-human"):
        await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    view = matimo.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.status == "approved"

    calls: list[Any] = []

    async def host(request: Any) -> dict[str, Any]:  # noqa: ANN401
        calls.append(request)
        return {"approved": True, "approver_id": "host-human"}

    matimo.set_approval_callback(host)
    result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    assert "mandatory-ran" in json.dumps(result, default=str)
    assert len(calls) == 1
    view = matimo.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.status == "consumed"


async def test_param_bound_resume_does_not_unquarantine_other_params(
    tmp_path: Path,
) -> None:
    from matimo.policy.types import PolicyConfig, RiskLevel

    async def approve(request: Any) -> bool:  # noqa: ANN401
        return True

    matimo = await _init(
        tmp_path,
        policy_config=PolicyConfig(enable_hitl=True, hitl_min_risk_level=RiskLevel.MEDIUM),
        # Per-call approver always approves, so quarantine is the only
        # gate that can refuse the direct executions below.
        on_approval=approve,
    )
    # Quarantined: direct execution is refused (no HITL callback).
    with pytest.raises(MatimoError, match="quarantine|Human approval denied"):
        await matimo.execute("refund_q", {"amount": 42})
    assert matimo.preflight("refund_q", {"amount": 42}).code == "quarantine_approval_required"

    ticket = matimo.request_async_approval(
        "refund_q",
        {"amount": 42},
        context=PolicyContext(agent_id="agent-7"),
        approver="ops-lead",
    )
    matimo.approve_async_approval(ticket.approval_id, ticket.token, approver="ops-lead")
    result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    assert result["amount"] == 42

    # The approval was bound to amount=42. It must not have written a
    # permanent manifest approval: other params (and the same params
    # without a fresh approval) stay quarantined, and preflight agrees.
    with pytest.raises(MatimoError, match="quarantine|Human approval denied"):
        await matimo.execute("refund_q", {"amount": 9999})
    with pytest.raises(MatimoError, match="quarantine|Human approval denied"):
        await matimo.execute("refund_q", {"amount": 42})
    assert matimo.preflight("refund_q", {"amount": 9999}).code == "quarantine_approval_required"


def test_limit_approver_identity_is_caller_supplied_name() -> None:
    # Anyone holding approval_id+token who supplies the named approver
    # string can decide. The host must authenticate the approver and
    # keep approve/deny away from the requesting agent (see
    # docs/api-reference/ASYNC_APPROVAL.md, Limits).
    store = AsyncApprovalStore(snapshot_secret="limit-secret", generate_token=lambda: "tok")
    ticket = store.create("refund", {"amount": 10}, approver="ops-lead")
    assert store.approve(ticket.approval_id, "tok", approver="ops-lead").status == "approved"


def test_limit_fresh_instance_importing_pre_resume_snapshot_replays() -> None:
    # Monotonic merge only protects an instance that already knows the
    # consumed state. Restoring an older approved snapshot into a
    # fresh instance replays the call if consumed state was never
    # persisted. Hosts must persist after every resume, single-writer.
    def make() -> AsyncApprovalStore:
        return AsyncApprovalStore(
            snapshot_secret="limit-secret", generate_token=lambda: "tok"
        )

    first = make()
    ticket = first.create("refund", {"amount": 10}, approver="ops-lead")
    first.approve(ticket.approval_id, "tok", approver="ops-lead")
    pre_resume = json.loads(json.dumps(first.export_snapshot()))
    assert first.consume(ticket.approval_id, "tok").status == "consumed"
    restarted = make()
    assert restarted.import_snapshot(pre_resume) == 1
    assert restarted.consume(ticket.approval_id, "tok").status == "consumed"
