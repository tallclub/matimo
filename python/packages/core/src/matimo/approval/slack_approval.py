"""
Slack approval channel (feature 9) — mock-first.
Mirrors typescript/packages/core/src/approval/slack-approval.ts.

``MockSlackClient`` needs no token and no network: it records the Block Kit
message Matimo would post, and a test/example simulates the button click via
``SlackApprovalHandler.handle_action(...)``.

Live mode (``create_slack_web_client``) posts via Slack's ``chat.postMessage``
and DOES require a real bot token (``SLACK_BOT_TOKEN``, scope ``chat:write``)
plus a Slack app interactivity endpoint forwarding payloads to
``handle_action``. ``requires_real_slack_token`` says which mode you are in.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol, TypedDict

import httpx

from matimo.approval.handler import ApprovalRequest
from matimo.policy.audit_sink import redact_secrets

SLACK_APPROVE_ACTION = "matimo_approve"
SLACK_DENY_ACTION = "matimo_deny"


@dataclass
class SlackPostMessage:
    channel: str
    text: str
    blocks: list[Any]


class SlackClient(Protocol):
    requires_real_slack_token: bool

    async def post_message(self, message: SlackPostMessage) -> dict[str, str]: ...


@dataclass
class RecordedSlackMessage(SlackPostMessage):
    ts: str = ""


class MockSlackClient:
    """In-memory Slack stand-in: records messages, sends nothing anywhere."""

    requires_real_slack_token = False

    def __init__(self) -> None:
        self.messages: list[RecordedSlackMessage] = []
        self._counter = 0

    async def post_message(self, message: SlackPostMessage) -> dict[str, str]:
        self._counter += 1
        ts = f"mock-{self._counter}"
        self.messages.append(
            RecordedSlackMessage(channel=message.channel, text=message.text, blocks=message.blocks, ts=ts)
        )
        return {"channel": message.channel, "ts": ts}


class _SlackWebClient:
    requires_real_slack_token = True

    def __init__(
        self,
        token: str,
        transport: httpx.AsyncBaseTransport | None = None,
        api_base_url: str = "https://slack.com/api",
    ) -> None:
        self._token = token
        self._transport = transport
        self._base = api_base_url.rstrip("/")

    async def post_message(self, message: SlackPostMessage) -> dict[str, str]:
        async with httpx.AsyncClient(transport=self._transport) as client:
            response = await client.post(
                f"{self._base}/chat.postMessage",
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "Authorization": f"Bearer {self._token}",
                },
                json={"channel": message.channel, "text": message.text, "blocks": message.blocks},
            )
        body: dict[str, Any] = response.json()
        if response.status_code >= 400 or not body.get("ok"):
            raise RuntimeError(f"Slack chat.postMessage failed: {body.get('error') or response.status_code}")
        return {"channel": body.get("channel") or message.channel, "ts": body.get("ts") or ""}


def create_slack_web_client(
    token: str | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    api_base_url: str = "https://slack.com/api",
) -> SlackClient:
    """Live Slack client. Raises without a token instead of faking delivery."""
    resolved = token if token is not None else os.environ.get("SLACK_BOT_TOKEN")
    if not resolved:
        raise ValueError(
            "Slack live mode requires a real bot token: pass token= or set SLACK_BOT_TOKEN "
            "(chat:write scope). Use MockSlackClient for demos/tests — it needs no token."
        )
    return _SlackWebClient(resolved, transport=transport, api_base_url=api_base_url)


def build_slack_approval_blocks(
    request: ApprovalRequest, request_id: str, approver_ids: list[str] | None = None
) -> list[Any]:
    """Block Kit payload for one approval request. Secrets in params are redacted."""
    mentions = " ".join(f"<@{i}>" for i in (approver_ids or []))
    params = json.dumps(redact_secrets(request.params or {}), indent=2)[:1500]
    header = f":lock: Approval needed: `{request.tool_name}`" + (f" — {mentions}" if mentions else "")
    lines = [header]
    if request.description:
        lines.append(request.description)
    if request.risk_level:
        lines.append(f"Risk: *{request.risk_level}*")
    lines.append("```" + params + "```")
    return [
        {"type": "section", "text": {"type": "mrkdwn", "text": "\n".join(lines)}},
        {
            "type": "actions",
            "block_id": f"matimo-approval-{request_id}",
            "elements": [
                {
                    "type": "button",
                    "text": {"type": "plain_text", "text": "Approve"},
                    "style": "primary",
                    "action_id": SLACK_APPROVE_ACTION,
                    "value": request_id,
                },
                {
                    "type": "button",
                    "text": {"type": "plain_text", "text": "Deny"},
                    "style": "danger",
                    "action_id": SLACK_DENY_ACTION,
                    "value": request_id,
                },
            ],
        },
    ]


class SlackActionPayload(TypedDict, total=False):
    """The slice of a Slack interactivity payload the handler reads."""

    user: dict[str, Any]
    actions: list[dict[str, Any]]


@dataclass
class SlackWebClientOptions:
    """Options for create_slack_web_client (mirrors the TS interface)."""

    token: str | None = None
    api_base_url: str = "https://slack.com/api"


@dataclass
class SlackApprovalOptions:
    client: SlackClient
    channel: str
    approver_ids: list[str] = field(default_factory=list)
    timeout_seconds: float = 3600.0
    id_gen: Callable[[], str] | None = None
    on_decision: Callable[[dict[str, Any]], None] | None = None


class SlackApprovalHandler:
    """Posts approval requests to Slack and resolves them from button clicks."""

    def __init__(self, options: SlackApprovalOptions) -> None:
        if not math.isfinite(options.timeout_seconds) or options.timeout_seconds <= 0:
            raise ValueError("SlackApprovalHandler timeout_seconds must be a finite number > 0")
        self._options = options
        # request_id -> (future, requester_id); requester may deny, never approve.
        self._pending: dict[str, tuple[asyncio.Future[bool], str | None]] = {}
        self._counter = 0

    @property
    def requires_real_slack_token(self) -> bool:
        return self._options.client.requires_real_slack_token

    @property
    def pending_count(self) -> int:
        return len(self._pending)

    async def callback(self, request: ApprovalRequest) -> bool:
        """Approval callback: plug into Matimo as ``on_approval``."""
        self._counter += 1
        request_id = self._options.id_gen() if self._options.id_gen else f"req-{self._counter}"
        future: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = (future, request.requester_id)
        try:
            await self._options.client.post_message(
                SlackPostMessage(
                    channel=self._options.channel,
                    text=f"Approval needed: {request.tool_name}",
                    blocks=build_slack_approval_blocks(request, request_id, self._options.approver_ids),
                )
            )
        except Exception:
            self._pending.pop(request_id, None)
            raise
        try:
            return await asyncio.wait_for(future, timeout=self._options.timeout_seconds)
        except TimeoutError:
            return False  # silence is denial
        finally:
            self._pending.pop(request_id, None)

    def handle_action(self, payload: dict[str, Any]) -> bool:
        """
        Resolve a pending request from a Slack button payload. Returns False
        (changing nothing) for unknown requests/actions or non-approvers.
        """
        actions = payload.get("actions") or []
        action = actions[0] if actions else {}
        user_id = (payload.get("user") or {}).get("id") or ""
        request_id = action.get("value")
        if not request_id or not user_id:
            return False
        if action.get("action_id") not in (SLACK_APPROVE_ACTION, SLACK_DENY_ACTION):
            return False
        allowed = self._options.approver_ids
        if allowed and user_id not in allowed:
            return False
        entry = self._pending.get(request_id)
        if entry is None:
            return False
        future, requester_id = entry
        if future.done():
            return False
        approved = action["action_id"] == SLACK_APPROVE_ACTION
        # Two-person rule: the requester clicking Approve on their own
        # request changes nothing; it stays pending for a real approver.
        if approved and requester_id is not None and requester_id == user_id:
            return False
        if self._options.on_decision is not None:
            self._options.on_decision({"request_id": request_id, "user_id": user_id, "approved": approved})
        future.set_result(approved)
        return True
