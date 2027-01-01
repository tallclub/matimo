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


@pytest.mark.parametrize("scenario", _FIXTURE["scenarios"], ids=[s["name"] for s in _FIXTURE["scenarios"]])
def test_async_approval_conformance(scenario: dict[str, Any]) -> None:
    assert _run_scenario(scenario) == scenario["expected"]


def test_ttl_snapshot_and_redaction() -> None:
    store = AsyncApprovalStore(generate_token=lambda: "raw-token")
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
    restored = AsyncApprovalStore()
    assert restored.import_snapshot(snapshot) == 1
    assert restored.approve(ticket.approval_id, "raw-token", approver="ops").status == "approved"
    with pytest.raises(MatimoError, match="snapshot"):
        restored.import_snapshot({"version": 2, "records": []})
    with pytest.raises(MatimoError, match="record"):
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
    matimo = await _init(tmp_path)
    with pytest.raises(MatimoError, match="Policy denied"):
        matimo.request_async_approval("old_tool", {})
    with pytest.raises(MatimoError, match="not found"):
        matimo.request_async_approval("nope", {})
    ticket = matimo.request_async_approval("shell_echo", {})
    matimo.deny_async_approval(ticket.approval_id, ticket.token, approver="ops-lead", reason="not today")
    with pytest.raises(MatimoError, match="not approved"):
        await matimo.resume_async_approval(ticket.approval_id, ticket.token)
    snapshot = matimo.export_async_approvals()
    other = await _init(tmp_path)
    assert other.import_async_approvals(snapshot) == 1
    view = other.get_async_approval_status(ticket.approval_id)
    assert view is not None and view.status == "denied"
