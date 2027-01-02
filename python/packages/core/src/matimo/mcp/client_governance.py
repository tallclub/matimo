"""
MCP *client* governance (feature 10).
Mirrors typescript/packages/core/src/mcp/client-governance.ts.

Wrap a third-party MCP server's client so every tool it exposes passes
Matimo policy before the agent can see or call it: allow/deny globs, risk
classification from MCP annotations + name heuristics, human approval
at/above a risk threshold, and an audit event per decision with secrets
redacted. The wrapped client is structural (``list_tools``/``call_tool``).
"""

from __future__ import annotations

import fnmatch
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from matimo.approval.handler import (
    ApprovalCallback,
    ApprovalRequest,
    identities_match,
    normalize_approval_decision,
)
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.audit_sink import redact_secrets
from matimo.policy.risk_classifier import meets_risk_threshold
from matimo.policy.types import RiskLevel


@dataclass
class McpToolInfo:
    name: str
    description: str | None = None
    annotations: dict[str, Any] = field(default_factory=dict)


class McpClientLike(Protocol):
    async def list_tools(self) -> Any: ...  # noqa: ANN401 - list[McpToolInfo] or {"tools": [...]}

    async def call_tool(self, name: str, args: dict[str, Any] | None = None) -> Any: ...  # noqa: ANN401


McpGovernanceEventType = Literal[
    "listed", "allowed", "approval_requested", "approved", "denied", "blocked", "error"
]


@dataclass
class McpGovernanceEvent:
    type: str
    server_name: str
    at_ms: float
    tool_name: str | None = None
    risk_level: RiskLevel | None = None
    params: Any = None
    detail: str | None = None


@dataclass
class GovernedMcpClientOptions:
    server_name: str = "mcp-server"
    allow_tools: list[str] | None = None
    deny_tools: list[str] = field(default_factory=list)
    approval_min_risk: RiskLevel = RiskLevel.MEDIUM
    on_approval: ApprovalCallback | None = None
    # Who/what is asking; forwarded as requester_id so routing can enforce
    # the two-person rule (requester never approves their own call).
    requester_id: str | None = None
    risk_overrides: dict[str, RiskLevel] = field(default_factory=dict)
    require_known_tool: bool = False
    on_event: Callable[[McpGovernanceEvent], None] | None = None
    now: Callable[[], float] = field(default=lambda: time.time() * 1000)


_DESTRUCTIVE_TOKENS = frozenset(
    {"delete", "drop", "destroy", "remove", "purge", "revoke", "terminate", "wipe", "erase", "truncate"}
)
# Money movement is high risk, whatever the server claims about itself.
_PAYMENT_TOKENS = frozenset(
    {
        "pay", "payment", "payments", "charge", "refund", "transfer", "payout", "wire",
        "disburse", "withdraw", "debit", "chargeback",
    }
)
_WRITE_TOKENS = frozenset(
    {
        "create", "update", "insert", "write", "send", "post", "put", "patch", "edit", "set",
        "add", "upload", "execute", "run", "approve", "issue", "grant", "invite", "publish",
        "deploy", "merge", "cancel", "book", "purchase", "buy", "sell", "deposit", "credit",
        "submit", "move", "rename", "archive", "close", "start", "stop", "restart", "trigger",
        "invoke",
    }
)
# State-changing verbs that are not plain writes. These win over a read
# word anywhere else in the name: ``disable_user_lookup``,
# ``reset_password_check`` and ``reboot_server_query`` change state even
# though they end in lookup/check/query, so they must never rate low
# just because a read token is present.
_STATE_CHANGING_TOKENS = frozenset(
    {
        "disable", "enable", "activate", "deactivate", "suspend", "unsuspend",
        "resume", "pause", "lock", "unlock", "block", "unblock",
        "ban", "unban", "reset", "reboot", "shutdown", "kill",
        "rotate", "expire", "invalidate", "refresh", "renew", "extend",
        "assign", "unassign", "attach", "detach", "connect", "disconnect",
        "link", "unlink", "sync", "import", "restore", "backup",
        "migrate", "upgrade", "downgrade", "install", "uninstall", "configure",
        "provision", "deprovision", "onboard", "offboard", "enroll", "unenroll",
        "register", "deregister", "verify", "confirm", "reject", "deny",
        "accept", "decline", "sign", "authorize", "authenticate", "login",
        "logout", "impersonate", "escalate", "promote", "demote", "change",
        "modify", "alter", "replace", "swap", "toggle", "switch",
        "mark", "flag", "unflag", "pin", "unpin", "mute",
        "unmute", "follow", "unfollow", "subscribe", "unsubscribe", "join",
        "leave", "claim", "release", "reserve", "process", "fulfill",
        "ship", "generate", "force",
    }
)
_READ_TOKENS = frozenset(
    {"get", "list", "search", "read", "fetch", "find", "describe", "show", "view", "check", "lookup", "query", "count"}
)
# Concatenated names (``sendpayment``) hide tokens; check the squashed name too.
_SQUASHED_HIGH = ("payment", "refund", "payout", "chargeback", "wiretransfer")
# Squashed state-changing verbs. Long, distinctive verbs match anywhere
# in a concatenated name (``userdisablelookup``); short verbs only match
# as a prefix, so ``blockchain_lookup``, ``bank_account_lookup``,
# ``skill_search`` and ``preset_lookup`` are not misread as lock/ban/
# kill/reset.
_SQUASHED_STATE_ANYWHERE = (
    "disable", "deactivate", "suspend", "reboot", "shutdown", "invalidate",
    "impersonate", "deprovision", "offboard", "unenroll", "disconnect",
    "unsubscribe", "deregister", "authenticate",
)
_SQUASHED_STATE_PREFIX_EXCEPTIONS = ("blockchain", "bank", "locksmith", "skill", "preset")
_SQUASHED_STATE_PREFIX = (
    "enable", "activate", "lock", "unlock", "block", "unblock", "ban",
    "unban", "reset", "kill", "rotate", "expire", "refresh", "provision",
    "onboard", "enroll", "verify", "authorize", "escalate", "toggle", "force",
)


def _name_tokens(name: str) -> list[str]:
    """Split ``sendPayment``, ``send-payment``, ``send_payment2`` into lowercase tokens."""
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", name)
    spaced = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", spaced)
    return [t for t in re.split(r"[^a-z]+", spaced.lower()) if t]


def _token_matches_verb(token: str, verbs: frozenset[str]) -> bool:
    """True when a token is a verb in ``verbs``, allowing common
    inflections: ``disabling``, ``resets``, ``resetting``, ``rebooted``,
    ``creating``, ``deleting``. A read suffix must not hide an inflected
    state verb. Mirrors tokenMatchesVerb in client-governance.ts.
    """
    if token in verbs:
        return True
    candidates: set[str] = set()
    # Only -ing/-ed inflections: stripping -s would turn noun plurals
    # like ``issues`` in ``search_issues`` into the write verb ``issue``.
    for suffix in ("ing", "ed"):
        if len(token) > len(suffix) + 2 and token.endswith(suffix):
            stem = token[: -len(suffix)]
            candidates.add(stem)
            candidates.add(stem + "e")
            if len(stem) > 2 and stem[-1] == stem[-2]:
                candidates.add(stem[:-1])
    return bool(candidates.intersection(verbs))


def classify_mcp_tool_risk(tool: McpToolInfo) -> RiskLevel:
    """
    Classify a third-party MCP tool. Name heuristics first, server annotations
    last: annotations are the (untrusted) server's own claim, so a
    ``readOnlyHint`` can never lower the risk a payment/write/destructive name
    implies, and it cannot make an unrecognised tool low either, unknown
    tools are medium (approval-gated by default), never assumed read-only.
    ``destructiveHint`` only ever raises risk. A state-changing verb anywhere
    in the name wins over a read word anywhere else in it:
    ``disable_user_lookup``, ``reset_password_check`` and
    ``reboot_server_query`` ask, even though they end in lookup/check/query.
    The one way to low is a read-shaped name with no state-changing, write,
    payment or destructive token anywhere in it (``list_payments`` and
    ``user_lookup`` read; ``send_payment`` and ``get_and_update_user`` ask).
    Operator ``risk_overrides`` remain the explicit, trusted way to
    reclassify a name the heuristics misread.
    Mirrors classifyMcpToolRisk in client-governance.ts.
    """
    annotations = tool.annotations or {}
    tokens = _name_tokens(tool.name)
    squashed = "".join(tokens)
    read_shaped = bool(tokens) and tokens[0] in _READ_TOKENS

    def has(verbs: frozenset[str]) -> bool:
        return any(_token_matches_verb(t, verbs) for t in tokens)

    if annotations.get("destructiveHint") or has(_DESTRUCTIVE_TOKENS):
        return RiskLevel.HIGH
    squashed_prefix_exception = squashed.startswith(_SQUASHED_STATE_PREFIX_EXCEPTIONS)
    state_changing = (
        has(_STATE_CHANGING_TOKENS)
        or any(k in squashed for k in _SQUASHED_STATE_ANYWHERE)
        or (
            not squashed_prefix_exception
            and any(
                squashed.startswith(k) and len(squashed) > len(k) for k in _SQUASHED_STATE_PREFIX
            )
        )
    )
    write_named = has(_WRITE_TOKENS)
    payment_named = has(_PAYMENT_TOKENS) or any(k in squashed for k in _SQUASHED_HIGH)
    if payment_named and not (read_shaped and not write_named and not state_changing):
        return RiskLevel.HIGH
    if state_changing or write_named:
        return RiskLevel.MEDIUM
    if read_shaped or has(_READ_TOKENS):
        return RiskLevel.LOW
    return RiskLevel.MEDIUM

def _glob(pattern: str, value: str) -> bool:
    return fnmatch.fnmatchcase(value.lower(), pattern.lower())


def _as_tool_info(raw: Any) -> McpToolInfo:  # noqa: ANN401
    if isinstance(raw, McpToolInfo):
        return raw
    if isinstance(raw, dict):
        return McpToolInfo(
            name=raw["name"],
            description=raw.get("description"),
            annotations=raw.get("annotations") or {},
        )
    annotations = getattr(raw, "annotations", None)
    if annotations is not None and not isinstance(annotations, dict):
        annotations = {
            k: getattr(annotations, k)
            for k in ("readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint")
            if getattr(annotations, k, None) is not None
        }
    return McpToolInfo(name=raw.name, description=getattr(raw, "description", None), annotations=annotations or {})


class GovernedMcpClient:
    def __init__(self, client: McpClientLike, options: GovernedMcpClientOptions | None = None) -> None:
        self._client = client
        self._options = options or GovernedMcpClientOptions()
        self._known: dict[str, McpToolInfo] = {}

    def _emit(self, type_: str, **kw: Any) -> None:  # noqa: ANN401
        if self._options.on_event is not None:
            self._options.on_event(
                McpGovernanceEvent(
                    type=type_,
                    server_name=self._options.server_name,
                    at_ms=self._options.now(),
                    **kw,
                )
            )

    def _is_permitted(self, name: str) -> bool:
        if any(_glob(p, name) for p in self._options.deny_tools):
            return False
        allow = self._options.allow_tools
        return allow is None or any(_glob(p, name) for p in allow)

    def risk_of(self, tool: McpToolInfo) -> RiskLevel:
        for pattern, risk in self._options.risk_overrides.items():
            if _glob(pattern, tool.name):
                return risk
        return classify_mcp_tool_risk(tool)

    async def list_tools(self) -> list[McpToolInfo]:
        """Tools the agent may see: denied/unlisted tools are hidden, not just blocked."""
        raw = await self._client.list_tools()
        raw_tools = raw["tools"] if isinstance(raw, dict) else raw
        tools = [_as_tool_info(t) for t in raw_tools]
        self._known = {t.name: t for t in tools}
        visible = [t for t in tools if self._is_permitted(t.name)]
        self._emit("listed", detail=f"{len(visible)}/{len(tools)} tools visible")
        return visible

    async def call_tool(self, name: str, args: dict[str, Any] | None = None) -> Any:  # noqa: ANN401
        args = args or {}
        redacted = redact_secrets(args)
        server = self._options.server_name
        if not self._is_permitted(name):
            self._emit("blocked", tool_name=name, params=redacted, detail="allow/deny list")
            raise MatimoError(
                f"MCP tool '{name}' on {server} is not permitted by policy",
                ErrorCode.EXECUTION_FAILED,
            )
        known = self._known.get(name)
        if known is None and self._options.require_known_tool:
            self._emit("blocked", tool_name=name, params=redacted, detail="unknown tool")
            raise MatimoError(
                f"MCP tool '{name}' on {server} was not listed; refusing unknown tool",
                ErrorCode.EXECUTION_FAILED,
            )
        risk = self.risk_of(known or McpToolInfo(name=name))
        if meets_risk_threshold(risk, self._options.approval_min_risk):
            self._emit("approval_requested", tool_name=name, risk_level=risk, params=redacted)
            approved = False
            if self._options.on_approval is not None:
                decision = normalize_approval_decision(
                    await self._options.on_approval(
                        ApprovalRequest(
                            tool_name=f"{server}:{name}",
                            description=known.description if known else None,
                            params=redacted,
                            risk_level=risk,
                            requester_id=self._options.requester_id,
                        )
                    )
                )
                approved = decision.approved and not identities_match(
                    self._options.requester_id, decision.approver_id
                )
            if not approved:
                self._emit("denied", tool_name=name, risk_level=risk, params=redacted)
                raise MatimoError(
                    f"MCP tool '{name}' on {server} was denied at approval (risk: {risk})",
                    ErrorCode.EXECUTION_FAILED,
                )
            self._emit("approved", tool_name=name, risk_level=risk, params=redacted)
        else:
            self._emit("allowed", tool_name=name, risk_level=risk, params=redacted)
        try:
            return await self._client.call_tool(name, args)
        except Exception as error:
            self._emit("error", tool_name=name, risk_level=risk, params=redacted, detail=str(error))
            raise


def govern_mcp_client(client: McpClientLike, options: GovernedMcpClientOptions | None = None) -> GovernedMcpClient:
    """Convenience wrapper: ``govern_mcp_client(client, GovernedMcpClientOptions(...))``."""
    return GovernedMcpClient(client, options)
