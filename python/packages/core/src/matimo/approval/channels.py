"""
Approval channels: ask a human over email, Teams, Telegram, or mobile push.

Each channel builds a provider-shaped payload and hands it to a *sender*
callable you inject, your SMTP/API client, webhook POST, bot client, or
push service. Matimo never holds your provider credentials and never calls
a provider itself, so these channels are mock-verified in tests; live
delivery needs your credentials and your sender (see each class).

Every channel fails closed: a sender error, a timeout in your sender, or a
response with no recognisable decision all mean "not approved".

Params are deep-redacted before they enter any payload: secret-named keys
(password/token/authorization/…, case-insensitive, including nested
objects, arrays and header maps) and credential-looking string values
(Bearer tokens, ``password=…``, secret query params) never reach the
approver channel.

Wire a channel into the approval handler::

    channel = TelegramApprovalChannel(chat_id="123", sender=my_sender)
    handler.set_approval_callback(create_approval_callback(channel))

Mirrors: typescript/packages/core/src/approval/channels.ts
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

# A sender delivers one payload and returns the provider/approver response
# (bool, or a dict carrying a decision). Raising means delivery failed.
ApprovalSender = Callable[[dict[str, Any]], Awaitable[Any]]

_SECRET_KEY_SEGMENTS = frozenset(
    {
        "secret", "password", "passwd", "pwd", "token", "authorization",
        "auth", "credential", "credentials", "cookie", "session", "bearer",
        "otp",
    }
)
_SECRET_KEY_SUBSTRINGS = (
    "secret", "password", "passwd", "token", "apikey", "authorization",
    "credential", "privatekey", "accesskey", "secretkey", "cookie",
)
_MAX_REDACT_DEPTH = 10
_APPROVE_WORDS = frozenset({"approved", "approve", "yes", "true"})
_DENY_WORDS = frozenset({"denied", "deny", "rejected", "reject", "no", "false"})


@dataclass
class ApprovalChannelRequest:
    """One approval ask. Mirrors ApprovalChannelRequest in channels.ts.

    ``risk_level``, ``requester_id`` and ``preview`` (a DiffPreview, a
    dict, or a summary string) are shown to the approver in every channel
    payload, so the decision is made on the change, its risk, and who is
    asking, not on raw params alone.
    """

    tool_name: str
    description: str | None = None
    params: dict[str, Any] = field(default_factory=dict)
    request_id: str | None = None
    approve_url: str | None = None
    deny_url: str | None = None
    risk_level: Any = None
    requester_id: str | None = None
    preview: Any = None

    def resolved_id(self) -> str:
        return self.request_id or uuid.uuid4().hex


def _is_secret_key(key: str) -> bool:
    """True when a key names a credential, in any casing or separator style."""
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key)
    segments = [seg for seg in re.split(r"[^a-z0-9]+", spaced.lower()) if seg]
    if any(segment in _SECRET_KEY_SEGMENTS for segment in segments):
        return True
    joined = "".join(segments)
    return any(part in joined for part in _SECRET_KEY_SUBSTRINGS)


def _scrub_string(value: str) -> str:
    """Scrub credential-looking fragments out of a free-text string value."""
    scrubbed = re.sub(r"\bBearer\s+\S+", "Bearer [REDACTED]", value, flags=re.IGNORECASE)
    scrubbed = re.sub(
        r"\b(password|passwd|pwd|token|secret|api[-_]?key|authorization|credential)"
        r"\s*[:=]\s*[^\s&,;]+",
        r"\1=[REDACTED]",
        scrubbed,
        flags=re.IGNORECASE,
    )
    scrubbed = re.sub(
        r"([?&](?:password|passwd|token|secret|api[-_]?key|authorization|credential)=)"
        r"[^&#\s]+",
        r"\1[REDACTED]",
        scrubbed,
        flags=re.IGNORECASE,
    )
    return scrubbed[:200] + "…" if len(scrubbed) > 200 else scrubbed


def _redact_value(value: Any, depth: int, seen: set[int]) -> Any:  # noqa: ANN401
    if isinstance(value, str):
        return _scrub_string(value)
    if isinstance(value, (list, tuple)):
        if depth >= _MAX_REDACT_DEPTH:
            return "[Truncated]"
        if id(value) in seen:
            return "[Circular]"
        seen.add(id(value))
        out = [_redact_value(item, depth + 1, seen) for item in value]
        seen.discard(id(value))
        return out
    if isinstance(value, dict):
        if depth >= _MAX_REDACT_DEPTH:
            return "[Truncated]"
        if id(value) in seen:
            return "[Circular]"
        seen.add(id(value))
        out_dict = {
            key: "[REDACTED]" if _is_secret_key(str(key)) else _redact_value(item, depth + 1, seen)
            for key, item in value.items()
        }
        seen.discard(id(value))
        return out_dict
    return value


def redact_params(params: dict[str, Any]) -> dict[str, Any]:
    """Deep-copy params with secret-named values redacted at any depth
    (nested objects, arrays, header maps), credential-looking string
    fragments scrubbed, and long strings cut."""
    result: dict[str, Any] = _redact_value(params, 0, set())
    return result


_SECRET_PREVIEW_PATH = re.compile(
    r"(secret|password|passwd|token|api[-_]?key|authorization|credential|cookie|session)",
    re.IGNORECASE,
)


def normalize_approval_preview(preview: Any) -> dict[str, Any] | None:  # noqa: ANN401
    """Normalise a diff preview for an approver payload: deep-redacted
    copy, or None when there is no preview. A change whose path names a
    secret has its before/after values replaced, because the path, not a
    key name, is what marks those values as secret. Mirrors
    normalizeApprovalPreview in channels.ts.
    """
    if preview is None:
        return None
    if isinstance(preview, str):
        return {"summary": _scrub_string(preview)} if preview else None
    to_dict = getattr(preview, "to_dict", None)
    if callable(to_dict):
        preview = to_dict()
    if not isinstance(preview, dict):
        return {"summary": _scrub_string(str(preview))}
    redacted: dict[str, Any] = _redact_value(preview, 0, set())
    changes = redacted.get("changes")
    if isinstance(changes, list):
        cleaned: list[Any] = []
        for change in changes:
            if isinstance(change, dict):
                entry = dict(change)
                path = entry.get("path")
                if isinstance(path, str) and _SECRET_PREVIEW_PATH.search(path):
                    if "before" in entry:
                        entry["before"] = "[REDACTED]"
                    if "after" in entry:
                        entry["after"] = "[REDACTED]"
                cleaned.append(entry)
            else:
                cleaned.append(change)
        redacted["changes"] = cleaned
    return redacted


def _preview_value_text(value: Any) -> str:  # noqa: ANN401
    if isinstance(value, str):
        return value
    return json.dumps(value, default=str)


def preview_summary_lines(preview: dict[str, Any]) -> list[str]:
    """Human-readable preview lines for approver messages: the summary,
    then one line per change. Mirrors previewSummaryLines in channels.ts.
    """
    lines: list[str] = []
    summary = preview.get("summary")
    if isinstance(summary, str) and summary:
        lines.append(f"Preview: {summary}")
    changes = preview.get("changes")
    if isinstance(changes, list):
        for change in changes:
            if not isinstance(change, dict):
                continue
            path = change.get("path")
            if not isinstance(path, str) or not path:
                continue
            kind = change.get("kind")
            kind_text = kind if isinstance(kind, str) and kind else "set"
            line = f"- {path} ({kind_text})"
            if "before" in change or "after" in change:
                before = _preview_value_text(change["before"]) if "before" in change else "(none)"
                after = _preview_value_text(change["after"]) if "after" in change else "(none)"
                line += f": {before} -> {after}"
            lines.append(line[:300])
    if not lines:
        lines.append("Preview: " + json.dumps(preview, default=str)[:500])
    return lines


def parse_approval_decision(response: Any) -> bool | None:  # noqa: ANN401
    """Extract an approve/deny decision from a sender response, else None."""
    if isinstance(response, bool):
        return response
    if isinstance(response, dict):
        approved = response.get("approved")
        if isinstance(approved, bool):
            return approved
        for key in ("decision", "status"):
            word = response.get(key)
            if isinstance(word, str):
                lowered = word.strip().lower()
                if lowered in _APPROVE_WORDS:
                    return True
                if lowered in _DENY_WORDS:
                    return False
    return None


def _summary_lines(request: ApprovalChannelRequest, request_id: str) -> list[str]:
    lines = [f"Approval requested for tool: {request.tool_name}"]
    if request.description:
        lines.append(request.description)
    if request.risk_level:
        lines.append(f"Risk: {request.risk_level}")
    if request.requester_id:
        lines.append(f"Requester: {request.requester_id}")
    preview = normalize_approval_preview(request.preview)
    if preview:
        lines.extend(preview_summary_lines(preview))
    lines.append(f"Request: {request_id}")
    lines.append("Params: " + json.dumps(redact_params(request.params), sort_keys=True, default=str))
    if request.approve_url:
        lines.append(f"Approve: {request.approve_url}")
    if request.deny_url:
        lines.append(f"Deny: {request.deny_url}")
    return lines


def _approval_context_fields(request: ApprovalChannelRequest) -> dict[str, Any]:
    """Structured risk/requester/preview fields carried by every payload."""
    return {
        "risk_level": str(request.risk_level) if request.risk_level else None,
        "requester_id": request.requester_id,
        "preview": normalize_approval_preview(request.preview),
    }


class _BaseChannel:
    """Shared send/parse/fail-closed behaviour. Mirrors channels.ts."""

    channel_name = "base"

    def __init__(self, sender: ApprovalSender) -> None:
        self._sender = sender
        self.last_error: str | None = None

    def build_payload(
        self, request: ApprovalChannelRequest, request_id: str
    ) -> dict[str, Any]:  # pragma: no cover - overridden by every channel
        raise NotImplementedError

    async def request_approval(self, request: ApprovalChannelRequest) -> bool:
        """Send the ask; True only on an explicit approval. Fails closed."""
        request_id = request.resolved_id()
        try:
            response = await self._sender(self.build_payload(request, request_id))
        except Exception as exc:  # noqa: BLE001 - fail closed on any sender error
            self.last_error = str(exc)
            return False
        decision = parse_approval_decision(response)
        if decision is None:
            self.last_error = "No recognisable approval decision in sender response"
            return False
        self.last_error = None
        return decision


class EmailApprovalChannel(_BaseChannel):
    """Email ask. Live use needs your mail sender (SMTP/API) + credentials."""

    channel_name = "email"

    def __init__(
        self,
        *,
        to: str,
        sender: ApprovalSender,
        from_address: str | None = None,
        subject_prefix: str = "[Matimo approval]",
    ) -> None:
        if "@" not in to:
            raise ValueError(f"Invalid approver email address: {to!r}")
        super().__init__(sender)
        self.to = to
        self.from_address = from_address
        self.subject_prefix = subject_prefix

    def build_payload(self, request: ApprovalChannelRequest, request_id: str) -> dict[str, Any]:
        return {
            "channel": "email",
            "to": self.to,
            "from": self.from_address,
            "subject": f"{self.subject_prefix} {request.tool_name}",
            "body": "\n".join(_summary_lines(request, request_id)),
            "request_id": request_id,
            "tool_name": request.tool_name,
            **_approval_context_fields(request),
        }


class TeamsApprovalChannel(_BaseChannel):
    """Microsoft Teams ask via incoming-webhook Adaptive Card.

    Live use needs a Teams incoming webhook URL for your channel and a
    sender that POSTs the payload to it. Approve/deny buttons appear when
    the request carries approve/deny URLs (your own callback endpoint
    records the decision; the sender response reports it back).
    """

    channel_name = "teams"

    def __init__(self, *, webhook_url: str, sender: ApprovalSender) -> None:
        if not webhook_url.startswith("https://"):
            raise ValueError("Teams webhook_url must start with https://")
        super().__init__(sender)
        self.webhook_url = webhook_url

    def build_payload(self, request: ApprovalChannelRequest, request_id: str) -> dict[str, Any]:
        actions: list[dict[str, Any]] = []
        if request.approve_url:
            actions.append({"type": "Action.OpenUrl", "title": "Approve", "url": request.approve_url})
        if request.deny_url:
            actions.append({"type": "Action.OpenUrl", "title": "Deny", "url": request.deny_url})
        card: dict[str, Any] = {
            "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
            "type": "AdaptiveCard",
            "version": "1.4",
            "body": [
                {
                    "type": "TextBlock",
                    "text": "\n".join(_summary_lines(request, request_id)),
                    "wrap": True,
                }
            ],
            "actions": actions,
        }
        return {
            "channel": "teams",
            "webhook_url": self.webhook_url,
            "request_id": request_id,
            "tool_name": request.tool_name,
            **_approval_context_fields(request),
            "card": card,
        }


class TelegramApprovalChannel(_BaseChannel):
    """Telegram ask via Bot API sendMessage shape.

    Live use needs a bot token + chat id; your sender calls
    ``https://api.telegram.org/bot<token>/sendMessage``. The token is
    never put in the payload.
    """

    channel_name = "telegram"

    def __init__(self, *, chat_id: str, sender: ApprovalSender, bot_token: str | None = None) -> None:
        if not chat_id.strip():
            raise ValueError("Telegram chat_id must not be empty")
        super().__init__(sender)
        self.chat_id = chat_id
        self._bot_token = bot_token

    def __repr__(self) -> str:
        return f"TelegramApprovalChannel(chat_id={self.chat_id!r}, bot_token='[REDACTED]')"

    def build_payload(self, request: ApprovalChannelRequest, request_id: str) -> dict[str, Any]:
        buttons: list[dict[str, Any]] = []
        if request.approve_url:
            buttons.append({"text": "Approve", "url": request.approve_url})
        if request.deny_url:
            buttons.append({"text": "Deny", "url": request.deny_url})
        return {
            "channel": "telegram",
            "chat_id": self.chat_id,
            "text": "\n".join(_summary_lines(request, request_id)),
            "reply_markup": {"inline_keyboard": [buttons] if buttons else []},
            "request_id": request_id,
            "tool_name": request.tool_name,
            **_approval_context_fields(request),
        }


class MobilePushApprovalChannel(_BaseChannel):
    """Mobile push ask (FCM/APNs-agnostic payload).

    Live use needs device tokens and your push sender (FCM, APNs, Expo…).
    """

    channel_name = "mobile_push"

    def __init__(
        self,
        *,
        device_tokens: list[str],
        sender: ApprovalSender,
        title: str = "Matimo approval requested",
    ) -> None:
        tokens = [t for t in device_tokens if t.strip()]
        if not tokens:
            raise ValueError("Mobile push needs at least one device token")
        super().__init__(sender)
        self.device_tokens = tokens
        self.title = title

    def build_payload(self, request: ApprovalChannelRequest, request_id: str) -> dict[str, Any]:
        context = _approval_context_fields(request)
        body_lines = [f"{request.tool_name} needs your approval"]
        if request.risk_level:
            body_lines.append(f"Risk: {request.risk_level}")
        if request.requester_id:
            body_lines.append(f"Requester: {request.requester_id}")
        if context["preview"]:
            body_lines.extend(preview_summary_lines(context["preview"]))
        return {
            "channel": "mobile_push",
            "device_tokens": list(self.device_tokens),
            "title": self.title,
            "body": "\n".join(body_lines),
            "data": {
                "request_id": request_id,
                "tool_name": request.tool_name,
                "approve_url": request.approve_url,
                "deny_url": request.deny_url,
                "params": redact_params(request.params),
                **context,
            },
            "request_id": request_id,
            "tool_name": request.tool_name,
            **context,
        }


class MultiChannelApprovalChannel:
    """Ask several channels: ``any`` approver or ``all`` must approve."""

    channel_name = "multi"

    def __init__(self, channels: list[_BaseChannel], mode: str = "any") -> None:
        if not channels:
            raise ValueError("Multi-channel approval needs at least one channel")
        if mode not in ("any", "all"):
            raise ValueError(f"Invalid multi-channel mode: {mode!r} (use 'any' or 'all')")
        self.channels = channels
        self.mode = mode
        self.last_error: str | None = None

    async def request_approval(self, request: ApprovalChannelRequest) -> bool:
        if self.mode == "any":
            for channel in self.channels:
                if await channel.request_approval(request):
                    return True
            return False
        for channel in self.channels:
            if not await channel.request_approval(request):
                return False
        return True


def create_approval_callback(
    channel: _BaseChannel | MultiChannelApprovalChannel,
) -> Callable[[Any], Awaitable[bool]]:
    """Adapt a channel to ApprovalHandler's approval callback shape. The
    diff preview, risk level and requester are forwarded, not dropped, so
    the approver sees what will change, how risky it is, and who is asking.
    """

    async def callback(approval_request: Any) -> bool:  # noqa: ANN401
        return await channel.request_approval(
            ApprovalChannelRequest(
                tool_name=approval_request.tool_name,
                description=getattr(approval_request, "description", None),
                params=dict(getattr(approval_request, "params", {}) or {}),
                risk_level=getattr(approval_request, "risk_level", None),
                requester_id=getattr(approval_request, "requester_id", None),
                preview=getattr(approval_request, "preview", None),
            )
        )

    return callback


__all__ = [
    "ApprovalChannelRequest",
    "ApprovalSender",
    "EmailApprovalChannel",
    "MobilePushApprovalChannel",
    "MultiChannelApprovalChannel",
    "TeamsApprovalChannel",
    "TelegramApprovalChannel",
    "create_approval_callback",
    "normalize_approval_preview",
    "parse_approval_decision",
    "preview_summary_lines",
    "redact_params",
]
