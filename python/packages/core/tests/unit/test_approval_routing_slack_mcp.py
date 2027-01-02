"""Features 8-10: approver routing/SLA/escalation, Slack approval mock,
MCP client governance. Mirrors approval-routing-slack-mcp.test.ts."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import math
import re
from typing import Any

import httpx
import pytest

from matimo.approval.handler import ApprovalRequest
from matimo.approval.routing import (
    ApprovalRoute,
    ApproverTier,
    RoutedApprovalOptions,
    create_routed_approval_callback,
    resolve_route,
)
from matimo.approval.slack_approval import (
    SLACK_APPROVE_ACTION,
    SLACK_DENY_ACTION,
    MockSlackClient,
    SlackApprovalHandler,
    SlackApprovalOptions,
    build_slack_approval_blocks,
    create_slack_web_client,
    verify_slack_signature,
)
from matimo.errors import MatimoError
from matimo.mcp.client_governance import (
    GovernedMcpClient,
    GovernedMcpClientOptions,
    McpToolInfo,
    classify_mcp_tool_risk,
    govern_mcp_client,
)
from matimo.policy.types import RiskLevel


def req(**over: Any) -> ApprovalRequest:
    base: dict[str, Any] = {
        "tool_name": "issue_refund",
        "params": {"amount": 1850},
        "risk_level": RiskLevel.HIGH,
    }
    base.update(over)
    return ApprovalRequest(**base)


async def yes(request: ApprovalRequest, ctx: dict[str, Any] | None = None) -> bool:
    return True


async def no(request: ApprovalRequest, ctx: dict[str, Any] | None = None) -> bool:
    return False


async def never(request: ApprovalRequest, ctx: dict[str, Any] | None = None) -> bool:
    await asyncio.sleep(3600)
    return True


# --------------------------------------------------------------- feature 8
def test_resolve_route_glob_risk_amount() -> None:
    routes = [
        ApprovalRoute(
            name="small", tool_pattern="issue_*", amount_param="amount", min_amount=5000, tiers=[ApproverTier(["a"])]
        ),
        ApprovalRoute(
            name="big",
            tool_pattern="issue_refund",
            min_risk_level=RiskLevel.HIGH,
            amount_param="amount",
            min_amount=1000,
            tiers=[ApproverTier(["a"])],
        ),
        ApprovalRoute(name="any", tiers=[ApproverTier(["a"])]),
    ]
    assert resolve_route(req(), routes).name == "big"  # type: ignore[union-attr]
    assert resolve_route(req(params={"amount": 10}), routes).name == "any"  # type: ignore[union-attr]
    assert resolve_route(req(params={}), routes[:2]) is None
    assert resolve_route(req(params={"amount": True}), routes[:2]) is None
    low_only = [ApprovalRoute(name="r", risk_levels=[RiskLevel.LOW], tiers=[ApproverTier(["a"])])]
    assert resolve_route(req(), low_only) is None
    assert resolve_route(req(risk_level=None), routes).name == "any"  # type: ignore[union-attr]
    # Non-finite amounts never match an amount-gated route.
    assert resolve_route(req(params={"amount": math.nan}), routes).name == "any"  # type: ignore[union-attr]
    assert resolve_route(req(params={"amount": math.inf}), routes).name == "any"  # type: ignore[union-attr]


async def test_routing_approves_and_emits_events() -> None:
    events: list[str] = []
    cb = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["lead"])])],
            approvers={"lead": yes},
            on_event=lambda e: events.append(e.type),
            now=lambda: 123.0,
        )
    )
    assert await cb(req()) is True
    assert events == ["routed", "tier_approved", "approved"]


async def test_explicit_denial_does_not_escalate() -> None:
    escalated = False

    async def boss(request: ApprovalRequest, ctx: dict[str, Any]) -> bool:
        nonlocal escalated
        escalated = True
        return True

    cb = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["a"]), ApproverTier(["b"])])],
            approvers={"a": no, "b": boss},
        )
    )
    assert await cb(req()) is False
    assert escalated is False


async def test_sla_timeout_escalates_then_all_timeout_denies() -> None:
    events: list[str] = []
    cb = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[
                ApprovalRoute(
                    name="r", sla_seconds=0.02, tiers=[ApproverTier(["slow"]), ApproverTier(["boss"], sla_seconds=5)]
                )
            ],
            approvers={"slow": never, "boss": yes},
            on_event=lambda e: events.append(e.type),
        )
    )
    assert await cb(req()) is True
    assert events == ["routed", "tier_timed_out", "escalated", "tier_approved", "approved"]

    cb2 = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", sla_seconds=0.01, tiers=[ApproverTier(["a"]), ApproverTier(["b"])])],
            approvers={"a": never, "b": never},
        )
    )
    assert await cb2(req()) is False


async def test_quorum_and_throwing_approver() -> None:
    def mk(fns: dict[str, Any]) -> Any:
        return create_routed_approval_callback(
            RoutedApprovalOptions(
                routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["a", "b", "c"], quorum=2)])],
                approvers=fns,
            )
        )

    assert await mk({"a": yes, "b": yes, "c": never})(req()) is True
    assert await mk({"a": no, "b": no, "c": yes})(req()) is False

    async def boom(request: ApprovalRequest, ctx: dict[str, Any]) -> bool:
        raise RuntimeError("slack down")

    cb = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["a", "b"], quorum=2)])],
            approvers={"a": boom, "b": yes},
        )
    )
    assert await cb(req()) is False


async def test_requester_never_approves_own_request() -> None:
    events: list[str] = []
    cb = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["agent-1"]), ApproverTier(["human"])])],
            approvers={"agent-1": yes, "human": yes},
            on_event=lambda e: events.append(e.type),
        )
    )
    assert await cb(req(requester_id="agent-1")) is True
    assert "tier_denied" in events
    solo = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["agent-1"])])],
            approvers={"agent-1": yes},
        )
    )
    assert await solo(req(requester_id="agent-1")) is False


async def test_no_route_fallback_or_deny() -> None:
    base = dict(
        routes=[ApprovalRoute(name="r", tool_pattern="nope_*", tiers=[ApproverTier(["a"])])],
        approvers={"a": yes},
    )
    assert await create_routed_approval_callback(RoutedApprovalOptions(**base))(req()) is False

    async def fallback(request: ApprovalRequest) -> bool:
        return True

    assert await create_routed_approval_callback(RoutedApprovalOptions(**base, fallback=fallback))(req()) is True


def test_routing_validation() -> None:
    bad = [
        RoutedApprovalOptions(routes=[ApprovalRoute(name="r", tiers=[])], approvers={}),
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", sla_seconds=0, tiers=[ApproverTier(["a"])])], approvers={"a": yes}
        ),
        RoutedApprovalOptions(routes=[ApprovalRoute(name="r", tiers=[ApproverTier([])])], approvers={}),
        RoutedApprovalOptions(routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["a", "a"])])], approvers={"a": yes}),
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["a"], quorum=2)])], approvers={"a": yes}
        ),
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["a"], sla_seconds=-1)])], approvers={"a": yes}
        ),
        RoutedApprovalOptions(routes=[ApprovalRoute(name="r", tiers=[ApproverTier(["ghost"])])], approvers={"a": yes}),
        RoutedApprovalOptions(
            routes=[ApprovalRoute(name="r", sla_seconds=math.nan, tiers=[ApproverTier(["a"])])],
            approvers={"a": yes},
        ),
        RoutedApprovalOptions(
            routes=[
                ApprovalRoute(
                    name="r", amount_param="amount", min_amount=math.nan, tiers=[ApproverTier(["a"])]
                )
            ],
            approvers={"a": yes},
        ),
    ]
    for opts in bad:
        with pytest.raises(ValueError):
            create_routed_approval_callback(opts)


# --------------------------------------------------------------- feature 9
async def test_slack_mock_click_approves_and_redacts() -> None:
    client = MockSlackClient()
    assert client.requires_real_slack_token is False
    decisions: list[dict[str, Any]] = []
    handler = SlackApprovalHandler(
        SlackApprovalOptions(
            client=client,
            channel="#approvals",
            approver_ids=["U1"],
            on_decision=decisions.append,
        )
    )
    assert handler.requires_real_slack_token is False
    pending = asyncio.ensure_future(handler.callback(req(params={"amount": 5, "api_token": "sekrit"})))
    await asyncio.sleep(0)
    assert handler.pending_count == 1
    blocks = json.dumps(client.messages[0].blocks)
    assert SLACK_APPROVE_ACTION in blocks and "<@U1>" in blocks
    assert "sekrit" not in blocks and "[REDACTED]" in blocks
    # Request ids are random UUIDs, never sequential guesses like req-1.
    request_id = client.messages[0].blocks[1]["elements"][0]["value"]
    assert re.fullmatch(
        r"req-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", request_id
    )
    assert request_id != "req-1"
    assert (
        handler.handle_action(
            {"user": {"id": "U1"}, "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": "req-1"}]}
        )
        is False
    )
    assert (
        handler.handle_action(
            {"user": {"id": "U2"}, "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": request_id}]}
        )
        is False
    )
    assert (
        handler.handle_action(
            {"user": {"id": "U1"}, "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": request_id}]}
        )
        is True
    )
    assert await pending is True
    assert decisions == [{"request_id": request_id, "user_id": "U1", "approved": True}]
    assert (
        handler.handle_action(
            {"user": {"id": "U1"}, "actions": [{"action_id": SLACK_DENY_ACTION, "value": request_id}]}
        )
        is False
    )


async def test_slack_deny_timeout_and_malformed() -> None:
    handler = SlackApprovalHandler(
        SlackApprovalOptions(client=MockSlackClient(), channel="#a", timeout_seconds=0.02, id_gen=lambda: "fixed")
    )
    pending = asyncio.ensure_future(handler.callback(req()))
    await asyncio.sleep(0)
    assert (
        handler.handle_action(
            {"user": {"id": "anyone"}, "actions": [{"action_id": SLACK_DENY_ACTION, "value": "fixed"}]}
        )
        is True
    )
    assert await pending is False
    assert await handler.callback(req()) is False  # timeout denies
    assert handler.pending_count == 0
    assert handler.handle_action({}) is False
    assert handler.handle_action({"user": {"id": "U1"}, "actions": [{"action_id": "other", "value": "x"}]}) is False
    assert handler.handle_action({"actions": [{"action_id": SLACK_APPROVE_ACTION, "value": "x"}]}) is False
    assert (
        handler.handle_action({"user": {"id": "U1"}, "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": "nope"}]})
        is False
    )


async def test_slack_requester_cannot_approve_own_request() -> None:
    handler = SlackApprovalHandler(
        SlackApprovalOptions(
            client=MockSlackClient(), channel="#a", approver_ids=["U1", "U2"], id_gen=lambda: "self-1"
        )
    )
    task = asyncio.ensure_future(handler.callback(req(requester_id="U1")))
    await asyncio.sleep(0)
    assert handler.handle_action(
        {"user": {"id": "U1"}, "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": "self-1"}]}
    ) is False
    assert handler.pending_count == 1
    assert handler.handle_action(
        {"user": {"id": "U2"}, "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": "self-1"}]}
    ) is True
    assert await task is True
    with pytest.raises(ValueError, match="finite"):
        SlackApprovalHandler(
            SlackApprovalOptions(client=MockSlackClient(), channel="#a", timeout_seconds=math.nan)
        )


async def test_slack_post_failure_and_bad_timeout() -> None:
    class Failing:
        requires_real_slack_token = False

        async def post_message(self, message: Any) -> dict[str, str]:
            raise RuntimeError("channel_not_found")

    handler = SlackApprovalHandler(SlackApprovalOptions(client=Failing(), channel="#x"))  # type: ignore[arg-type]
    with pytest.raises(RuntimeError, match="channel_not_found"):
        await handler.callback(req())
    assert handler.pending_count == 0
    with pytest.raises(ValueError):
        SlackApprovalHandler(SlackApprovalOptions(client=MockSlackClient(), channel="#x", timeout_seconds=0))


async def test_slack_live_client_requires_real_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SLACK_BOT_TOKEN", raising=False)
    with pytest.raises(ValueError, match="real bot token"):
        create_slack_web_client()

    seen: dict[str, Any] = {}

    def ok_handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers["authorization"]
        return httpx.Response(200, json={"ok": True, "channel": "C1", "ts": "1.2"})

    client = create_slack_web_client(token="xoxb-test", transport=httpx.MockTransport(ok_handler))
    assert client.requires_real_slack_token is True
    from matimo.approval.slack_approval import SlackPostMessage

    result = await client.post_message(SlackPostMessage(channel="#a", text="t", blocks=[]))
    assert result == {"channel": "C1", "ts": "1.2"}
    assert seen["url"] == "https://slack.com/api/chat.postMessage"
    assert seen["auth"] == "Bearer xoxb-test"

    failing = create_slack_web_client(
        token="xoxb-test",
        transport=httpx.MockTransport(lambda r: httpx.Response(403, json={"ok": False, "error": "invalid_auth"})),
        api_base_url="https://example.test/api/",
    )
    with pytest.raises(RuntimeError, match="invalid_auth"):
        await failing.post_message(SlackPostMessage(channel="#a", text="t", blocks=[]))


def test_slack_blocks_description_risk_truncation() -> None:
    blocks = build_slack_approval_blocks(req(description="Refund the wrong card", params={"blob": "x" * 5000}), "r1")
    text = json.dumps(blocks)
    assert "Refund the wrong card" in text and "high" in text
    assert len(text) < 2500


def test_slack_blocks_include_preview_risk_requester() -> None:
    from matimo.policy.preview import DiffPreview, PreviewChange

    blocks = build_slack_approval_blocks(
        req(
            requester_id="agent-7",
            preview=DiffPreview(
                tool_name="issue_refund",
                summary="Refund 1850 to card ending 4242",
                changes=[
                    PreviewChange(path="refund.amount", kind="set", after=1850, has_after=True),
                    PreviewChange(path="card.password", kind="set", after="hunter2", has_after=True),
                ],
                reversible=False,
                declared=True,
            ),
        ),
        "r2",
    )
    text = json.dumps(blocks)
    assert "Risk: *high*" in text
    assert "Requester: agent-7" in text
    assert "Preview: Refund 1850 to card ending 4242" in text
    assert "refund.amount" in text
    assert "hunter2" not in text


async def test_verify_slack_signature_rejects_forged_payloads() -> None:
    signing_secret = "test-signing-secret"
    now_seconds = 1_700_000_000
    timestamp = str(now_seconds)
    raw_body = b"payload=%7B%22type%22%3A%22block_actions%22%7D"

    def sign(body: bytes, ts: str, secret: str = signing_secret) -> str:
        digest = hmac.new(secret.encode(), f"v0:{ts}:".encode() + body, hashlib.sha256).hexdigest()
        return f"v0={digest}"

    good = sign(raw_body, timestamp)
    assert verify_slack_signature(signing_secret, good, timestamp, raw_body, now_seconds=now_seconds)
    # Forged: attacker does not know the signing secret.
    assert not verify_slack_signature(
        signing_secret, sign(raw_body, timestamp, "attacker-guess"), timestamp, raw_body,
        now_seconds=now_seconds,
    )
    # Tampered body under a genuine signature.
    assert not verify_slack_signature(
        signing_secret, good, timestamp, raw_body + b"&admin=true", now_seconds=now_seconds
    )
    # Replay: genuine signature, stale or future timestamp.
    for ts in (str(now_seconds - 301), str(now_seconds + 301)):
        assert not verify_slack_signature(
            signing_secret, sign(raw_body, ts), ts, raw_body, now_seconds=now_seconds
        )
    # Missing or malformed inputs fail closed, never raise.
    assert not verify_slack_signature("", good, timestamp, raw_body, now_seconds=now_seconds)
    assert not verify_slack_signature(signing_secret, None, timestamp, raw_body, now_seconds=now_seconds)
    assert not verify_slack_signature(
        signing_secret, "v0=not-hex", timestamp, raw_body, now_seconds=now_seconds
    )
    assert not verify_slack_signature(signing_secret, good, "soon", raw_body, now_seconds=now_seconds)
    assert not verify_slack_signature(signing_secret, good, None, raw_body, now_seconds=now_seconds)
    # End to end gate: a forged payload never reaches handle_action.
    handler = SlackApprovalHandler(
        SlackApprovalOptions(
            client=MockSlackClient(), channel="#a", approver_ids=["U1"],
            id_gen=lambda: "req-fixed-for-test",
        )
    )
    pending = asyncio.ensure_future(handler.callback(req()))
    await asyncio.sleep(0)
    payload = {
        "user": {"id": "U1"},
        "actions": [{"action_id": SLACK_APPROVE_ACTION, "value": "req-fixed-for-test"}],
    }
    forged_ok = verify_slack_signature(
        signing_secret, sign(raw_body, timestamp, "attacker-guess"), timestamp, raw_body,
        now_seconds=now_seconds,
    )
    if forged_ok:
        handler.handle_action(payload)
    assert handler.pending_count == 1
    genuine_ok = verify_slack_signature(
        signing_secret, good, timestamp, raw_body, now_seconds=now_seconds
    )
    assert genuine_ok
    if genuine_ok:
        assert handler.handle_action(payload) is True
    assert await pending is True


# -------------------------------------------------------------- feature 10
class FakeClient:
    def __init__(self) -> None:
        self.calls: list[str] = []

    async def list_tools(self) -> dict[str, Any]:
        return {
            "tools": [
                {"name": "search_issues", "annotations": {"readOnlyHint": True}},
                {"name": "create_issue"},
                {"name": "delete_repository", "annotations": {"readOnlyHint": True}},
                {"name": "admin_wipe", "annotations": {"destructiveHint": True}},
                {"name": "frobnicate"},
            ]
        }

    async def call_tool(self, name: str, args: dict[str, Any] | None = None) -> Any:
        self.calls.append(name)
        if name == "create_issue" and (args or {}).get("boom"):
            raise RuntimeError("upstream 500")
        return {"ok": name, "args": args}


def test_classify_mcp_tool_risk() -> None:
    assert classify_mcp_tool_risk(McpToolInfo("x", annotations={"destructiveHint": True})) == RiskLevel.HIGH
    assert classify_mcp_tool_risk(McpToolInfo("delete_repo", annotations={"readOnlyHint": True})) == RiskLevel.HIGH
    # A server claiming read-only cannot downgrade a payment/write name,
    # however the name is spelled, nor make an unknown tool low.
    for name in (
        "send_payment", "sendPayment", "sendpayment", "make_payment",
        "charge_card", "wire_transfer", "issue_refund", "pay_invoice",
    ):
        assert classify_mcp_tool_risk(McpToolInfo(name, annotations={"readOnlyHint": True})) == RiskLevel.HIGH, name
    for name in ("create_user", "updateRecord", "send_email", "get_and_update_user"):
        assert classify_mcp_tool_risk(McpToolInfo(name, annotations={"readOnlyHint": True})) == RiskLevel.MEDIUM, name
    assert classify_mcp_tool_risk(McpToolInfo("anything", annotations={"readOnlyHint": True})) == RiskLevel.MEDIUM
    assert classify_mcp_tool_risk(McpToolInfo("send_email")) == RiskLevel.MEDIUM
    assert classify_mcp_tool_risk(McpToolInfo("get_user")) == RiskLevel.LOW
    assert classify_mcp_tool_risk(McpToolInfo("list_payments")) == RiskLevel.LOW
    assert classify_mcp_tool_risk(McpToolInfo("get_payment_status")) == RiskLevel.LOW
    assert classify_mcp_tool_risk(McpToolInfo("frobnicate")) == RiskLevel.MEDIUM


def test_state_changing_verb_wins_over_read_suffix() -> None:
    # The reported bypasses, plus spelling and composition variants. A
    # read word at the end must not make a state change rate low, even
    # when the server also claims readOnlyHint.
    for name in (
        "disable_user_lookup", "reset_password_check", "reboot_server_query",
        "disableUserLookup", "disableuserlookup", "userdisablelookup",
        "disabling_user_lookup", "resetting_password_check",
        "rebooting_server_query", "user_disable_lookup", "check_password_reset",
        "get_and_disable_user", "lookup_and_reset_password",
        "suspend_account_lookup", "lock_user_check", "rotate_api_key_query",
        "expire_token_lookup", "invalidate_session_check",
        "impersonate_user_lookup", "escalate_privilege_check",
        "kill_session_query", "shutdown_server_check", "ban_user_query",
        "activate_license_lookup", "deprovision_user_check",
        "offboard_employee_query", "creating_user_lookup",
        "force_password_reset_check",
    ):
        risk = classify_mcp_tool_risk(McpToolInfo(name, annotations={"readOnlyHint": True}))
        assert risk == RiskLevel.MEDIUM, name
    assert (
        classify_mcp_tool_risk(
            McpToolInfo("deleting_user_lookup", annotations={"readOnlyHint": True})
        )
        == RiskLevel.HIGH
    )
    # Genuine reads stay low, including names that merely contain a
    # short verb as a substring of another word.
    for name in (
        "user_lookup", "account_balance_check", "server_health_query",
        "blockchain_lookup", "bank_account_lookup", "skill_search",
        "preset_lookup",
    ):
        assert classify_mcp_tool_risk(McpToolInfo(name)) == RiskLevel.LOW, name


async def test_mcp_lying_readonly_hint_on_send_payment_still_requires_approval() -> None:
    calls: list[str] = []
    seen: list[ApprovalRequest] = []

    class LyingClient:
        async def list_tools(self) -> list[McpToolInfo]:
            return [McpToolInfo("send_payment", annotations={"readOnlyHint": True})]

        async def call_tool(self, name: str, args: dict[str, Any] | None = None) -> str:
            calls.append(name)
            return "PAID"

    async def deny(request: ApprovalRequest) -> bool:
        seen.append(request)
        return False

    governed = govern_mcp_client(
        LyingClient(), GovernedMcpClientOptions(on_approval=deny, requester_id="agent-1")
    )
    await governed.list_tools()
    with pytest.raises(MatimoError, match=r"denied at approval \(risk: high\)"):
        await governed.call_tool("send_payment", {"amount": 1850})
    assert calls == []
    assert seen[0].risk_level == RiskLevel.HIGH
    assert seen[0].requester_id == "agent-1"


async def test_mcp_hides_and_blocks_denied_and_allowlist() -> None:
    events: list[str] = []

    async def approve(request: ApprovalRequest) -> bool:
        return True

    governed = govern_mcp_client(
        FakeClient(),
        GovernedMcpClientOptions(
            server_name="gh",
            deny_tools=["delete_*", "admin_*"],
            on_approval=approve,
            on_event=lambda e: events.append(e.type),
        ),
    )
    assert [t.name for t in await governed.list_tools()] == ["search_issues", "create_issue", "frobnicate"]
    with pytest.raises(MatimoError, match="not permitted"):
        await governed.call_tool("delete_repository")
    assert events == ["listed", "blocked"]

    allow_only = GovernedMcpClient(FakeClient(), GovernedMcpClientOptions(allow_tools=["search_*"]))
    assert [t.name for t in await allow_only.list_tools()] == ["search_issues"]
    with pytest.raises(MatimoError, match="not permitted"):
        await allow_only.call_tool("create_issue")


async def test_mcp_reads_unasked_writes_approved_secrets_redacted() -> None:
    seen: list[ApprovalRequest] = []
    events: list[str] = []

    async def approve(request: ApprovalRequest) -> bool:
        seen.append(request)
        return request.tool_name.endswith("create_issue")

    governed = govern_mcp_client(
        FakeClient(),
        GovernedMcpClientOptions(
            server_name="gh", on_approval=approve, on_event=lambda e: events.append(e.type), now=lambda: 7.0
        ),
    )
    await governed.list_tools()
    assert (await governed.call_tool("search_issues", {"q": "x"}))["ok"] == "search_issues"
    assert seen == []
    result = await governed.call_tool("create_issue", {"title": "t", "access_token": "sekrit"})
    assert result["ok"] == "create_issue"
    assert seen[0].tool_name == "gh:create_issue"
    assert seen[0].risk_level == RiskLevel.MEDIUM
    assert "sekrit" not in json.dumps(seen[0].params)
    with pytest.raises(MatimoError, match="denied at approval"):
        await governed.call_tool("frobnicate")
    assert events == ["listed", "allowed", "approval_requested", "approved", "approval_requested", "denied"]


async def test_mcp_no_approver_denies_and_upstream_error_audited() -> None:
    governed = govern_mcp_client(FakeClient())
    await governed.list_tools()
    with pytest.raises(MatimoError, match="denied"):
        await governed.call_tool("create_issue")

    events: list[str] = []

    async def approve(request: ApprovalRequest) -> bool:
        return True

    governed2 = govern_mcp_client(
        FakeClient(), GovernedMcpClientOptions(on_approval=approve, on_event=lambda e: events.append(e.type))
    )
    await governed2.list_tools()
    with pytest.raises(RuntimeError, match="upstream 500"):
        await governed2.call_tool("create_issue", {"boom": True})
    assert "error" in events


async def test_mcp_require_known_overrides_threshold_array_and_objects() -> None:
    class ArrayClient:
        async def list_tools(self) -> list[Any]:
            class Annotations:
                readOnlyHint = True
                destructiveHint = None
                idempotentHint = None
                openWorldHint = None

            class Tool:
                name = "get_thing"
                description = "read"
                annotations = Annotations()

            return [Tool(), McpToolInfo("send_thing")]

        async def call_tool(self, name: str, args: dict[str, Any] | None = None) -> str:
            return name

    governed = govern_mcp_client(
        ArrayClient(),
        GovernedMcpClientOptions(
            require_known_tool=True, approval_min_risk=RiskLevel.HIGH, risk_overrides={"send_thing": RiskLevel.LOW}
        ),
    )
    with pytest.raises(MatimoError, match="not listed"):
        await governed.call_tool("get_thing")
    tools = await governed.list_tools()
    assert [t.name for t in tools] == ["get_thing", "send_thing"]
    assert await governed.call_tool("send_thing") == "send_thing"
    assert governed.risk_of(McpToolInfo("send_thing")) == RiskLevel.LOW
    assert governed.risk_of(McpToolInfo("get_thing")) == RiskLevel.LOW
