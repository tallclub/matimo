"""Approval channels, mirrors test/unit/approval-channels.test.ts.

Mock-verified only: senders are fakes. Live delivery needs real provider
credentials (mail, Teams webhook, Telegram bot, push service).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo.approval.channels import (
    ApprovalChannelRequest,
    EmailApprovalChannel,
    MobilePushApprovalChannel,
    MultiChannelApprovalChannel,
    TeamsApprovalChannel,
    TelegramApprovalChannel,
    create_approval_callback,
    parse_approval_decision,
    redact_params,
)
from matimo.approval.handler import ApprovalRequest

FIXTURE = json.loads((Path(__file__).resolve().parents[5] / "conformance" / "approval" / "channels.json").read_text())

REQUEST = ApprovalChannelRequest(
    tool_name="stripe_create_refund",
    description="Refund a customer",
    params={"amount": 750, "api_key": "sk-live-secret"},
    request_id="req-1",
    approve_url="https://example.com/approve/req-1",
    deny_url="https://example.com/deny/req-1",
)


class FakeSender:
    def __init__(self, response: Any = None, error: Exception | None = None) -> None:
        self.response = response
        self.error = error
        self.payloads: list[dict[str, Any]] = []

    async def __call__(self, payload: dict[str, Any]) -> Any:
        self.payloads.append(payload)
        if self.error is not None:
            raise self.error
        return self.response


@pytest.mark.parametrize("case", FIXTURE["decision_cases"], ids=[c["name"] for c in FIXTURE["decision_cases"]])
def test_decision_conformance(case: dict) -> None:
    assert parse_approval_decision(case["response"]) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["redact_cases"], ids=[c["name"] for c in FIXTURE["redact_cases"]])
def test_redact_conformance(case: dict) -> None:
    assert redact_params(case["params"]) == case["expected"]


async def test_email_payload_and_approval() -> None:
    sender = FakeSender({"decision": "approved"})
    channel = EmailApprovalChannel(to="ops@example.com", sender=sender, from_address="matimo@example.com")
    assert await channel.request_approval(REQUEST) is True
    payload = sender.payloads[0]
    assert payload["channel"] == "email"
    assert payload["to"] == "ops@example.com"
    assert payload["from"] == "matimo@example.com"
    assert payload["subject"] == "[Matimo approval] stripe_create_refund"
    assert "sk-live-secret" not in payload["body"]
    assert "[REDACTED]" in payload["body"]
    assert "Approve: https://example.com/approve/req-1" in payload["body"]
    assert channel.last_error is None


async def test_teams_payload_card_actions() -> None:
    sender = FakeSender(True)
    channel = TeamsApprovalChannel(webhook_url="https://outlook.office.com/webhook/abc", sender=sender)
    assert await channel.request_approval(REQUEST) is True
    card = sender.payloads[0]["card"]
    assert card["type"] == "AdaptiveCard"
    assert [a["title"] for a in card["actions"]] == ["Approve", "Deny"]


async def test_telegram_payload_no_token() -> None:
    sender = FakeSender({"approved": True})
    channel = TelegramApprovalChannel(chat_id="12345", sender=sender, bot_token="123:secret-token")
    assert await channel.request_approval(REQUEST) is True
    payload = sender.payloads[0]
    assert payload["chat_id"] == "12345"
    assert "secret-token" not in json.dumps(payload)
    assert "secret-token" not in repr(channel)
    buttons = payload["reply_markup"]["inline_keyboard"][0]
    assert [b["text"] for b in buttons] == ["Approve", "Deny"]


async def test_mobile_push_payload() -> None:
    sender = FakeSender({"status": "yes"})
    channel = MobilePushApprovalChannel(device_tokens=["tok-1", " "], sender=sender)
    assert await channel.request_approval(REQUEST) is True
    payload = sender.payloads[0]
    assert payload["device_tokens"] == ["tok-1"]
    assert payload["data"]["params"]["api_key"] == "[REDACTED]"
    assert payload["data"]["approve_url"] == "https://example.com/approve/req-1"


async def test_no_urls_no_buttons_and_generated_id() -> None:
    sender = FakeSender(False)
    channel = TelegramApprovalChannel(chat_id="1", sender=sender)
    bare = ApprovalChannelRequest(tool_name="x_tool")
    assert await channel.request_approval(bare) is False
    payload = sender.payloads[0]
    assert payload["reply_markup"]["inline_keyboard"] == []
    assert payload["request_id"]


async def test_fail_closed_on_error_and_unknown_response() -> None:
    channel = EmailApprovalChannel(to="ops@example.com", sender=FakeSender(error=RuntimeError("smtp down")))
    assert await channel.request_approval(REQUEST) is False
    assert channel.last_error == "smtp down"

    channel2 = EmailApprovalChannel(to="ops@example.com", sender=FakeSender({"ok": True}))
    assert await channel2.request_approval(REQUEST) is False
    assert "No recognisable" in (channel2.last_error or "")


async def test_multi_any_and_all() -> None:
    deny = EmailApprovalChannel(to="a@example.com", sender=FakeSender(False))
    approve = TelegramApprovalChannel(chat_id="1", sender=FakeSender(True))
    assert await MultiChannelApprovalChannel([deny, approve], "any").request_approval(REQUEST) is True
    assert await MultiChannelApprovalChannel([approve, deny], "all").request_approval(REQUEST) is False
    assert await MultiChannelApprovalChannel([approve], "all").request_approval(REQUEST) is True
    assert await MultiChannelApprovalChannel([deny], "any").request_approval(REQUEST) is False


async def test_callback_adapter() -> None:
    sender = FakeSender(True)
    channel = EmailApprovalChannel(to="ops@example.com", sender=sender)
    callback = create_approval_callback(channel)
    result = await callback(ApprovalRequest(tool_name="delete_user", description="d", params={"id": 1}))
    assert result is True
    assert sender.payloads[0]["tool_name"] == "delete_user"


def test_validation() -> None:
    sender = FakeSender(True)
    with pytest.raises(ValueError, match="Invalid approver email"):
        EmailApprovalChannel(to="not-an-email", sender=sender)
    with pytest.raises(ValueError, match="https://"):
        TeamsApprovalChannel(webhook_url="http://example.com/hook", sender=sender)
    with pytest.raises(ValueError, match="chat_id"):
        TelegramApprovalChannel(chat_id=" ", sender=sender)
    with pytest.raises(ValueError, match="device token"):
        MobilePushApprovalChannel(device_tokens=[], sender=sender)
    with pytest.raises(ValueError, match="at least one channel"):
        MultiChannelApprovalChannel([])
    with pytest.raises(ValueError, match="Invalid multi-channel mode"):
        MultiChannelApprovalChannel([EmailApprovalChannel(to="a@example.com", sender=sender)], mode="first")


async def test_bare_request_all_channels() -> None:
    bare = ApprovalChannelRequest(tool_name="x_tool", params={"id": 1})
    teams = TeamsApprovalChannel(webhook_url="https://example.com/hook", sender=FakeSender(True))
    assert await teams.request_approval(bare) is True
    push_sender = FakeSender(True)
    push = MobilePushApprovalChannel(device_tokens=["t"], sender=push_sender)
    assert await push.request_approval(bare) is True
    assert push_sender.payloads[0]["data"]["approve_url"] is None


async def test_deep_redaction_nested_secrets_never_reach_payload() -> None:
    sender = FakeSender(True)
    channel = EmailApprovalChannel(to="ops@example.com", sender=sender)
    result = await channel.request_approval(
        ApprovalChannelRequest(
            tool_name="update_user",
            params={
                "user": {"name": "Ada", "password": "hunter2"},
                "headers": {"Authorization": "Bearer abc123"},
                "items": [{"api_key": "key-1"}],
            },
        )
    )
    assert result is True
    body = sender.payloads[0]["body"]
    assert "hunter2" not in body
    assert "abc123" not in body
    assert "key-1" not in body
    assert "[REDACTED]" in body
    assert "Ada" in body


async def test_callback_forwards_preview_risk_requester_to_every_channel() -> None:
    from matimo.policy.preview import DiffPreview, PreviewChange
    from matimo.policy.types import RiskLevel

    approval_request = ApprovalRequest(
        tool_name="delete_user",
        description="Delete a user",
        params={"id": 1},
        risk_level=RiskLevel.HIGH,
        requester_id="agent-7",
        preview=DiffPreview(
            tool_name="delete_user",
            summary="Delete user 1 (ada@example.com)",
            changes=[
                PreviewChange(
                    path="user.status", kind="update", before="active", after="deleted",
                    has_before=True, has_after=True,
                ),
                PreviewChange(path="user.password", kind="set", after="hunter2", has_after=True),
            ],
            reversible=False,
            declared=True,
        ),
    )
    senders = [FakeSender(True) for _ in range(4)]
    channels = [
        EmailApprovalChannel(to="ops@example.com", sender=senders[0]),
        TeamsApprovalChannel(webhook_url="https://example.com/hook", sender=senders[1]),
        TelegramApprovalChannel(chat_id="1", sender=senders[2]),
        MobilePushApprovalChannel(device_tokens=["t"], sender=senders[3]),
    ]
    for sender, channel in zip(senders, channels, strict=True):
        assert await create_approval_callback(channel)(approval_request) is True
        payload = sender.payloads[0]
        text = json.dumps(payload)
        assert "Delete user 1 (ada@example.com)" in text
        assert "user.status" in text and "active" in text and "deleted" in text
        assert "high" in text and "agent-7" in text
        assert "hunter2" not in text
        assert payload["risk_level"] == "high"
        assert payload["requester_id"] == "agent-7"
        assert payload["preview"]["summary"] == "Delete user 1 (ada@example.com)"
        assert len(payload["preview"]["changes"]) == 2
    # Human-readable lines, not only structured fields.
    assert "Risk: high" in senders[0].payloads[0]["body"]
    assert "Requester: agent-7" in senders[0].payloads[0]["body"]
    assert "Preview: Delete user 1" in senders[0].payloads[0]["body"]
    assert "Preview: Delete user 1" in senders[2].payloads[0]["text"]
    assert "Preview: Delete user 1" in senders[3].payloads[0]["body"]
    push_data = senders[3].payloads[0]["data"]
    assert push_data["risk_level"] == "high"
    assert push_data["requester_id"] == "agent-7"
    assert push_data["preview"]


def test_deep_redaction_circular_and_over_deep_bounded() -> None:
    circular: dict = {"name": "x"}
    circular["self"] = circular
    assert redact_params(circular) == {"name": "x", "self": "[Circular]"}
    circular_list: list = []
    circular_list.append(circular_list)
    assert redact_params({"list": circular_list}) == {"list": ["[Circular]"]}
    deep: dict = {"leaf": 1}
    for _ in range(12):
        deep = {"next": deep}
    assert "[Truncated]" in str(redact_params(deep))
    deep_list: object = 1
    for _ in range(12):
        deep_list = [deep_list]
    assert "[Truncated]" in str(redact_params({"deep_list": deep_list}))
