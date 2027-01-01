"""Approval channels demo with mock senders (no live credentials).

Live delivery needs your own sender + credentials: mail (SMTP/API),
Teams incoming webhook, Telegram bot token + chat id, push device tokens.

Run from the repo root:
    PYTHONPATH=python/packages/core/src python python/examples/native/policy/approval_channels_demo.py
"""

import asyncio
from typing import Any

from matimo.approval.channels import (
    ApprovalChannelRequest,
    EmailApprovalChannel,
    MobilePushApprovalChannel,
    MultiChannelApprovalChannel,
    TeamsApprovalChannel,
    TelegramApprovalChannel,
)


def mock_sender(decision: str):
    async def send(payload: dict[str, Any]) -> dict[str, Any]:
        print(f"[{payload['channel']}] ask sent for {payload['tool_name']}")
        return {"decision": decision}

    return send


async def main() -> None:
    request = ApprovalChannelRequest(
        tool_name="stripe_create_refund",
        params={"amount": 75000, "headers": {"Authorization": "Bearer sk-secret"}},  # nested, deep-redacted
        request_id="req-1",
        approve_url="https://example.com/approve/req-1",
        deny_url="https://example.com/deny/req-1",
    )
    channels = [
        EmailApprovalChannel(to="ops@example.com", sender=mock_sender("approved")),
        TeamsApprovalChannel(
            webhook_url="https://outlook.office.com/webhook/demo",
            sender=mock_sender("denied"),
        ),
        TelegramApprovalChannel(chat_id="12345", sender=mock_sender("approved")),
        MobilePushApprovalChannel(
            device_tokens=["device-1"], sender=mock_sender("approved")
        ),
    ]
    for channel in channels:
        print(channel.channel_name, "->", await channel.request_approval(request))
    multi = MultiChannelApprovalChannel(channels[:2], mode="any")
    print("multi(any) ->", await multi.request_approval(request))


if __name__ == "__main__":
    asyncio.run(main())
