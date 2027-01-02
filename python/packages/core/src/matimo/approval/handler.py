"""
Approval handler, human-in-the-loop approval gating for sensitive tools.
Mirrors: packages/core/src/approval/approval-handler.ts
"""
from __future__ import annotations

import fnmatch
import logging
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from matimo.errors import ErrorCode, MatimoError

if TYPE_CHECKING:
    from matimo.core.models import ToolDefinition
    from matimo.policy.types import GovernanceMode, RiskLevel

logger = logging.getLogger("matimo")

# Destructive action keywords that trigger approval prompts
DEFAULT_DESTRUCTIVE_KEYWORDS: list[str] = [
    "CREATE", "DELETE", "DESTROY", "DROP", "ALTER", "TRUNCATE", "UPDATE",
    "INSERT", "UPSERT", "REPLACE", "MERGE", "GRANT", "REVOKE",
    "EDIT", "WRITE", "APPEND", "REMOVE", "PURGE", "RENAME", "SHUTDOWN",
    "EXECUTE", "EXEC",
    # SQL escape hatches: file/OS/remote access and session control, even inside a SELECT
    "COPY", "PROGRAM", "CALL", "DO $$", "DO LANGUAGE", "VACUUM", "REINDEX", "PG_READ_FILE",
    "PG_READ_BINARY_FILE", "PG_LS_DIR", "PG_STAT_FILE", "LO_IMPORT", "LO_EXPORT", "DBLINK",
    "SET_CONFIG", "PG_TERMINATE_BACKEND", "PG_CANCEL_BACKEND",
]


# Tools whose approval prompt nothing may skip: neither MATIMO_AUTO_APPROVE nor
# an approved pattern (not even "*"). Approving a tool is the step that lets
# agent-written code run, so a human must always see it.
# Mirrors NEVER_PRE_APPROVED_TOOLS in approval-handler.ts.
NEVER_PRE_APPROVED_TOOLS: frozenset[str] = frozenset({"matimo_approve_tool"})


def requires_mandatory_human_approval(
    tool_name: str, params: dict[str, Any] | None = None
) -> bool:
    """
    Whether this particular call needs a human decision that nothing may skip:
    neither MATIMO_AUTO_APPROVE, an approved pattern (not even "*"), nor a
    caller-supplied `approved=True`. `execute` with a `shell` runs its command
    through that shell, where metacharacters are live, so every such call is
    shown to a human. Mirrors requiresMandatoryHumanApproval() in approval-handler.ts.
    """
    if tool_name != "execute" or not params:
        return False
    shell = params.get("shell")
    return shell is not None and shell != ""


def definition_requires_approval(tool: ToolDefinition, mode: GovernanceMode = "secure") -> bool:
    """
    Whether a tool's definition alone makes every call need approval.
    Mirrors definitionRequiresApproval() in approval-handler.ts: an explicit
    `requires_approval` in the YAML always wins, so a developer can opt a tool
    out with `requires_approval: false`. When it is absent, in "secure" mode
    every tool whose execution risk is medium or above needs approval by
    default, HTTP POST/PUT/PATCH/DELETE writes, `type: command` (shell)
    tools, and function tools declaring `risk: medium` or higher (or no risk
    at all). Wiring an `on_approval` reviewer therefore gates medium writes
    without also having to enable HITL quarantine; the two callbacks are no
    longer a trap where the reviewer is silently never called. "legacy" mode
    keeps the pre-secure default: nothing needs approval unless declared.
    """
    if "requires_approval" in tool.model_fields_set:
        return tool.requires_approval
    if mode == "legacy":
        return False
    # Local import: risk_classifier pulls in the core models, and this module
    # is imported early by the package __init__.
    from matimo.policy.risk_classifier import classify_execution_risk, meets_risk_threshold
    from matimo.policy.types import RiskLevel

    return meets_risk_threshold(classify_execution_risk(tool), RiskLevel.MEDIUM)


@dataclass
class ApprovalRequest:
    """Represents a pending approval for a tool execution.

    ``requester_id`` is the caller's identity (``PolicyContext.agent_id``)
    when the host supplied one, so the approver can see who is asking and
    Matimo can refuse a decision where approver and requester are the same
    identity. ``environment`` mirrors the policy context.
    """

    tool_name: str
    description: str | None = None
    params: dict[str, Any] = field(default_factory=dict)
    # Risk of this call, when known, approver routing matches on it.
    risk_level: RiskLevel | None = None
    # Who/what asked. Routing never lets the requester approve their own call,
    # and a named approver equal to the requester is refused (self-approval).
    requester_id: str | None = None
    environment: str | None = None
    metadata: dict[str, Any] | None = None
    # Diff preview of what this call will change, when the tool declares a
    # ``preview:`` block. Secret-named values are already redacted.
    # Approvers should decide on this, not on raw params alone.
    preview: Any = None


@dataclass
class ApprovalDecision:
    """An approval decision that also names who decided.

    Returning this (or a dict with ``approved`` / ``approver_id``) instead
    of a bare bool lets Matimo enforce requester != approver: a decision
    whose ``approver_id`` matches the request's ``requester_id`` (compared
    trimmed and case-insensitively) is refused as self-approval. A bare
    bool carries no approver identity, so there is nothing to compare.
    Truthiness is the decision itself, so ``if not await
    handler.request_approval(...)`` keeps working.
    """

    approved: bool
    approver_id: str | None = None

    def __bool__(self) -> bool:
        return self.approved


ApprovalCallback = Callable[
    [ApprovalRequest], Awaitable[bool | ApprovalDecision | dict[str, Any]]
]


def normalize_approval_decision(
    decision: bool | ApprovalDecision | dict[str, Any],
) -> ApprovalDecision:
    """Normalise whatever an approval callback returned.

    Only an exact ``True`` or ``approved=True`` approves, truthy stand-ins
    (``"yes"``, ``1``, ``{"approved": "true"}``) fail closed.
    ``approver_id`` counts only as a non-empty string. Mirrors
    normalizeApprovalDecision() in TypeScript.
    """
    if decision is True:
        return ApprovalDecision(approved=True)
    approved = False
    approver_id: str | None = None
    if isinstance(decision, ApprovalDecision):
        approved = decision.approved is True
        approver_id = decision.approver_id
    elif isinstance(decision, dict):
        approved = decision.get("approved") is True
        raw = decision.get("approver_id", decision.get("approverId"))
        approver_id = raw if isinstance(raw, str) else None
    if isinstance(approver_id, str) and approver_id.strip():
        return ApprovalDecision(approved=approved, approver_id=approver_id.strip())
    return ApprovalDecision(approved=approved)


def identities_match(a: str | None, b: str | None) -> bool:
    """Whether two identities name the same party (trimmed, case-insensitive)."""
    if not a or not a.strip() or not b or not b.strip():
        return False
    return a.strip().casefold() == b.strip().casefold()


def is_production_environment_name(environment: str | None) -> bool:
    """Whether an environment name means production (substring, any case)."""
    return "prod" in (environment or "").lower()


def is_waiver_strict_mode(
    mode: GovernanceMode,
    environment: str | None = None,
    process_env: dict[str, str | None] | None = None,
) -> bool:
    """Waiver strict mode (B4): whether per-call approval waivers are ignored.

    When strict, ``approved=True`` and a per-call ``on_approval`` callback
    supplied to ``execute()`` cannot bypass the approval gate; only the
    host-configured path (instance ``on_approval``, global handler,
    operator pre-approval, or a host integration's internal trusted
    channel) can decide. Strict in the default ``"secure"`` governance
    mode and whenever the call is in production (policy-context
    environment, or ``NODE_ENV``/``MATIMO_ENV`` set to
    ``production``/``prod``). The only escape is explicit: ``"legacy"``
    governance outside production. Mirrors isWaiverStrictMode() in
    TypeScript; both run conformance/approval/waiver-strict-mode.json.
    """
    if mode != "legacy":
        return True
    if is_production_environment_name(environment):
        return True
    env = process_env if process_env is not None else os.environ
    return any(
        (env.get(name) or "").strip().lower() in ("production", "prod")
        for name in ("NODE_ENV", "MATIMO_ENV")
    )


@dataclass
class TrustedApproval:
    """Internal channel for approvals a host integration already obtained.

    MCP elicitation / ``trust_client_approval`` and framework confirmation
    (Agno) construct this; it is not part of the public ``execute()``
    surface, so a caller cannot mint it the way it can pass
    ``approved=True``. Not exported from the package index.
    """

    approved: bool = False
    on_approval: ApprovalCallback | None = None
    quarantine_approved: bool = False
    """One-call quarantine waiver: this exact call may pass a
    pending-approval policy decision without a HITL prompt and without
    writing a permanent approval-manifest record. Set only by
    resume_async_approval, where a human approved these exact params;
    it must never unquarantine the tool for other calls. Policy
    denials and voided tool approvals still block the call."""


class ApprovalHandler:
    """
    Manages interactive approval gating for sensitive tool executions.
    Mirrors: ApprovalHandler in approval-handler.ts

    Approval flow:
    1. auto_approve=True (MATIMO_AUTO_APPROVE env) → always approve
    2. tool_name matches an approved pattern → approve
    3. HITL callback set → invoke it and return its decision
    4. Default → deny
    """

    def __init__(self) -> None:
        self.auto_approve: bool = (
            os.environ.get("MATIMO_AUTO_APPROVE", "").lower() == "true"
        )
        self.approved_patterns: set[str] = self._load_approved_patterns()
        self.destructive_keywords: list[str] = list(DEFAULT_DESTRUCTIVE_KEYWORDS)
        self._callback: ApprovalCallback | None = None

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def set_approval_callback(self, callback: ApprovalCallback | None) -> None:
        """Wire an async approval callback (e.g., Slack DM, CLI prompt), or clear it."""
        self._callback = callback

    def get_approval_callback(self) -> ApprovalCallback | None:
        """Return the current approval callback (for save/restore patterns)."""
        return self._callback

    def requires_approval(
        self, requires_approval_in_yaml: bool | None, content: str | None = None
    ) -> bool:
        """
        Whether a call needs per-call approval. Mirrors requiresApproval() in
        approval-handler.ts: an explicit YAML `requires_approval: true` always
        does; otherwise the supplied content (SQL, shell command, ...) is
        scanned for destructive keywords.
        """
        if requires_approval_in_yaml is True:
            return True
        if content:
            upper = content.upper()
            return any(kw in upper for kw in self.destructive_keywords)
        return False

    def is_pre_approved(self, tool_name: str, params: dict[str, Any] | None = None) -> bool:
        """True when MATIMO_AUTO_APPROVE is on or the tool matches an approved pattern.
        Never for NEVER_PRE_APPROVED_TOOLS or a call needing mandatory human approval."""
        if tool_name in NEVER_PRE_APPROVED_TOOLS or requires_mandatory_human_approval(
            tool_name, params
        ):
            return False
        return self.auto_approve or self._matches_approved_pattern(tool_name)

    async def request_approval(
        self, request: ApprovalRequest, callback: ApprovalCallback | None = None
    ) -> bool:
        """
        Gate execution on approval. Returns True if approved, False if
        denied. Raises MatimoError on self-approval (approver ==
        requester, where both are known).
        """
        decision = await self.request_approval_decision(request, callback)
        return decision.approved

    async def request_approval_decision(
        self, request: ApprovalRequest, callback: ApprovalCallback | None = None
    ) -> ApprovalDecision:
        """
        Like request_approval(), but returns the full decision, carrying
        the approver identity when the callback named one.
        `callback` overrides this handler's callback for this request (a Matimo
        instance passes its own `on_approval` here).
        """
        callback = callback if callback is not None else self._callback
        # 1-2. MATIMO_AUTO_APPROVE (CI / testing) or an approved pattern,
        # never for NEVER_PRE_APPROVED_TOOLS
        if self.is_pre_approved(request.tool_name, request.params):
            logger.debug(
                "Tool '%s' is pre-approved (MATIMO_AUTO_APPROVE or approved pattern)",
                request.tool_name,
            )
            return ApprovalDecision(approved=True)

        # 3. HITL callback
        if callback is not None:
            decision = normalize_approval_decision(await callback(request))
            if decision.approved and identities_match(
                request.requester_id, decision.approver_id
            ):
                raise MatimoError(
                    f"Self-approval refused for '{request.tool_name}': approver "
                    f"'{decision.approver_id}' is the requester "
                    f"'{request.requester_id}'",
                    ErrorCode.EXECUTION_FAILED,
                    {
                        "tool_name": request.tool_name,
                        "requester_id": request.requester_id,
                        "approver_id": decision.approver_id,
                        "approval_error_code": "self_approval",
                    },
                )
            if not decision.approved:
                logger.info(
                    "Approval denied for tool '%s' by callback", request.tool_name
                )
            return decision

        # 4. No callback → default deny
        logger.warning(
            "Approval required for tool '%s' but no callback configured, denying",
            request.tool_name,
        )
        return ApprovalDecision(approved=False)

    def is_destructive(self, tool_name: str, params: dict[str, Any]) -> bool:
        """
        Heuristically determine whether a tool invocation is destructive,
        based on keyword scanning of the tool name and string parameter values.
        """
        combined = tool_name.upper()
        for v in params.values():
            if isinstance(v, str):
                combined += " " + v.upper()

        return any(kw in combined for kw in self.destructive_keywords)

    def add_approved_pattern(self, pattern: str) -> None:
        """Add a glob pattern to the pre-approved tool allowlist."""
        self.approved_patterns.add(pattern)

    # ------------------------------------------------------------------
    # Internal
    # ------------------------------------------------------------------

    def _load_approved_patterns(self) -> set[str]:
        raw = os.environ.get("MATIMO_APPROVED_PATTERNS", "")
        if not raw:
            return set()
        return {p.strip() for p in raw.split(",") if p.strip()}

    def _matches_approved_pattern(self, tool_name: str) -> bool:
        # Case-insensitive on every OS, like matchesPattern() in approval-handler.ts
        return any(
            fnmatch.fnmatchcase(tool_name.lower(), pattern.lower())
            for pattern in self.approved_patterns
        )


# ---------------------------------------------------------------------------
# Module-level singleton
# ---------------------------------------------------------------------------

_global_handler: ApprovalHandler | None = None


def get_global_approval_handler() -> ApprovalHandler:
    """Return the global ApprovalHandler, creating one if necessary."""
    global _global_handler
    if _global_handler is None:
        _global_handler = ApprovalHandler()
    return _global_handler


def set_global_approval_handler(handler: ApprovalHandler) -> None:
    """Replace the global approval handler (useful in tests)."""
    global _global_handler
    _global_handler = handler
