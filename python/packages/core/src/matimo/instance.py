"""
Matimo, Main entry point for the Python SDK.
Mirrors: packages/core/src/matimo-instance.ts (MatimoInstance class)

Usage:
    # Factory pattern
    matimo = await Matimo.init('./tools')
    result = await matimo.execute('calculator', {'operation': 'add', 'a': 5, 'b': 3})

    # Multi-tenant (per-call credentials)
    result = await matimo.execute('slack_send_channel_message', params,
                                   credentials={'SLACK_BOT_TOKEN': token})

    # With LangChain
    from matimo.integrations.langchain import convert_tools_to_langchain
    lc_tools = convert_tools_to_langchain(matimo.list_tools(), matimo)
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC
from pathlib import Path
from typing import Any

from matimo.approval.async_approval import (
    AsyncApprovalStore,
    AsyncApprovalTicket,
    AsyncApprovalView,
)
from matimo.approval.handler import (
    NEVER_PRE_APPROVED_TOOLS,
    ApprovalCallback,
    ApprovalHandler,
    ApprovalRequest,
    TrustedApproval,
    definition_requires_approval,
    get_global_approval_handler,
    is_waiver_strict_mode,
    requires_mandatory_human_approval,
)
from matimo.auth.injection import inject_auth_parameters
from matimo.core.loader import ToolLoader
from matimo.core.models import (
    FunctionExecution,
    PolicyContext,
    SkillContentOptions,
    SkillDefinition,
    SkillSummary,
    ToolDefinition,
)
from matimo.core.parameter_pattern import validate_parameter_patterns
from matimo.core.parameter_validation import assert_valid_tool_parameters
from matimo.core.registry import ToolRegistry
from matimo.core.response_size_guardrail import apply_response_size_guardrail
from matimo.core.skill_loader import SkillLoader
from matimo.core.skill_registry import SemanticSearchResult, SkillRegistry
from matimo.errors import ErrorCode, MatimoError
from matimo.executors.command_executor import CommandExecutor
from matimo.executors.function_executor import FunctionExecutor
from matimo.executors.http_executor import HttpExecutor
from matimo.executors.process_registry import stop_instance_processes
from matimo.integrations.langchain import build_relevant_skill_prompt
from matimo.logging import MatimoLogger, setup_logger
from matimo.policy.approval_manifest import ApprovalManifest
from matimo.policy.audit_sink import AuditSink
from matimo.policy.default_policy import DefaultPolicyEngine, PolicyEngine
from matimo.policy.denial import (
    DenialInput,
    denial_code_for_policy_reason,
    denial_details,
)
from matimo.policy.idempotency import IdempotencyStore, idempotency_principal
from matimo.policy.preflight import (
    PreflightInput,
    PreflightOptions,
    PreflightResult,
    evaluate_preflight,
)
from matimo.policy.preview import (
    DiffPreview,
    ExecutionReceipt,
    build_preview,
    resolve_undo_params,
)
from matimo.policy.risk_classifier import classify_execution_risk, max_risk
from matimo.policy.shadow import assert_enforcement_mode, classify_shadow_decision
from matimo.policy.types import (
    EnforcementMode,
    GovernanceMode,
    HITLCallback,
    MatimoEventHandler,
    PolicyConfig,
    PolicyDecision,
    PolicyDenied,
    PolicyPendingApproval,
    RiskLevel,
)

logger = logging.getLogger("matimo")


@dataclass
class ReloadResult:
    """Result of a hot-reload operation. Mirrors TS ReloadResult."""

    loaded: int = 0
    removed: int = 0
    revalidated: int = 0
    rejected: list[str] = field(default_factory=list)
    rolled_back: bool = False


@dataclass
class InitOptions:
    """
    Initialisation options for Matimo.
    Mirrors: InitOptions in matimo-instance.ts
    """

    tool_paths: list[str] | None = None
    skill_paths: list[str] | None = None
    auto_discover: bool = False
    include_core: bool = True

    # Policy
    policy: PolicyEngine | None = None
    policy_config: PolicyConfig | None = None
    policy_file: str | None = None
    trusted_paths: list[str] | None = None
    untrusted_paths: list[str] | None = None

    # Approval manifest
    approval_secret: str | None = None
    approval_dir: str | None = None
    approval_ttl_seconds: int | None = None

    # Events / HITL
    on_event: MatimoEventHandler | None = None
    audit_sink: AuditSink | None = None
    on_hitl: HITLCallback | None = None
    on_approval: ApprovalCallback | None = None
    governance_mode: GovernanceMode | None = None
    enforcement: EnforcementMode | None = None
    hitl_timeout_ms: int | None = None

    # Logging
    log_level: str | None = None
    log_format: str | None = None

    # Response size guardrail
    default_max_response_size: int | None = None

    # Skills
    default_skill_write_dir: str | None = None

    # Undo: max undoable executions kept in memory (FIFO eviction).
    # Only tools declaring ``undo:`` are recorded.
    max_execution_records: int = 1000
    # Idempotency: how long a key replays its first result (seconds) and
    # how many records are kept. In-memory only.
    idempotency_ttl_seconds: float = 3600
    idempotency_max_entries: int = 10000
    """Default directory matimo_create_skill writes new skills to when the
    caller doesn't pass target_dir explicitly. Falls back to
    ./matimo-tools/skills."""


_AUTO_APPROVE_WARNING = (
    "MATIMO_AUTO_APPROVE=true: every tool call that needs approval (requires_approval, "
    "destructive SQL/commands) is approved without a human seeing it. Use only in CI or tests."
)


class Matimo:
    """
    Main entry point for the Matimo Python SDK.
    Mirrors: MatimoInstance in matimo-instance.ts

    Never instantiate directly, use Matimo.init() instead.
    """

    def __init__(
        self,
        registry: ToolRegistry,
        policy_engine: PolicyEngine,
        loader: ToolLoader,
        tool_paths: list[str],
        on_event: MatimoEventHandler | None,
        on_hitl: HITLCallback | None,
        matimo_logger: MatimoLogger,
        hitl_timeout_ms: int | None = None,
        skill_registry: SkillRegistry | None = None,
        untrusted_paths: list[str] | None = None,
        approval_manifest: ApprovalManifest | None = None,
        skill_paths: list[str] | None = None,
        skill_loader: SkillLoader | None = None,
        default_max_response_size: int | None = None,
        default_skill_write_dir: str | None = None,
        approval_handler: ApprovalHandler | None = None,
        on_approval: ApprovalCallback | None = None,
        audit_sink: AuditSink | None = None,
        governance_mode: GovernanceMode | None = None,
        approval_secret: str | None = None,
        enforcement: EnforcementMode | None = None,
        max_execution_records: int = 1000,
        idempotency_ttl_seconds: float = 3600,
        idempotency_max_entries: int = 10000,
    ) -> None:
        self._registry = registry
        self._policy = policy_engine
        self._loader = loader
        self._tool_paths = tool_paths
        self._on_event = on_event
        self._audit_sink = audit_sink
        self._governance_mode = governance_mode
        self._enforcement = (
            None if enforcement is None else assert_enforcement_mode(enforcement)
        )
        self._on_hitl = on_hitl
        self._hitl_timeout_ms = hitl_timeout_ms
        self._logger = matimo_logger
        self._skill_registry: SkillRegistry = skill_registry or SkillRegistry()
        self._untrusted_paths = untrusted_paths or []
        self._approval_manifest = approval_manifest
        self._skill_paths = skill_paths or []
        self._skill_loader = skill_loader or SkillLoader()
        self._default_max_response_size = default_max_response_size
        self._default_skill_write_dir = default_skill_write_dir

        self._http_executor = HttpExecutor()
        self._command_executor = CommandExecutor()
        self._function_executor = FunctionExecutor()
        self._instance_id = str(uuid.uuid4())
        self._approval_handler: ApprovalHandler = approval_handler or get_global_approval_handler()
        self._on_approval = on_approval
        # Snapshots are HMAC-signed with the approval secret (stable
        # across restarts when configured); without one the store
        # generates an ephemeral secret for this instance only.
        self._async_approvals = AsyncApprovalStore(
            snapshot_secret=approval_secret or os.environ.get("MATIMO_APPROVAL_SECRET")
        )
        # Validate the resolved enforcement mode now (an invalid value in a
        # policy config must fail at init, not silently enforce), and make
        # shadow mode impossible to miss in the logs: allowed calls still run.
        if self.get_enforcement() == "shadow":
            self._logger.warn(
                'enforcement="shadow", allowed calls execute for real; calls that '
                "would require approval or would be blocked are withheld and "
                "returned as shadow decisions. No approver will be asked."
            )
        self._max_execution_records = max_execution_records
        self._execution_records: dict[str, dict[str, Any]] = {}
        self._idempotency = IdempotencyStore(idempotency_ttl_seconds, idempotency_max_entries)
        if self._approval_handler.auto_approve:
            self._logger.warn(_AUTO_APPROVE_WARNING)

    # ------------------------------------------------------------------
    # Factory
    # ------------------------------------------------------------------

    @classmethod
    async def init(
        cls,
        tool_paths: str | list[str] | None = None,
        *,
        auto_discover: bool = False,
        skill_paths: list[str] | None = None,
        policy: PolicyEngine | None = None,
        policy_config: PolicyConfig | None = None,
        policy_file: str | None = None,
        trusted_paths: list[str] | None = None,
        untrusted_paths: list[str] | None = None,
        approval_secret: str | None = None,
        approval_dir: str | None = None,
        approval_ttl_seconds: int | None = None,
        on_event: MatimoEventHandler | None = None,
        audit_sink: AuditSink | None = None,
        on_hitl: HITLCallback | None = None,
        on_approval: ApprovalCallback | None = None,
        governance_mode: GovernanceMode | None = None,
        enforcement: EnforcementMode | None = None,
        hitl_timeout_ms: int | None = None,
        log_level: str | None = None,
        log_format: str | None = None,
        default_max_response_size: int | None = None,
        default_skill_write_dir: str | None = None,
        max_execution_records: int = 1000,
        idempotency_ttl_seconds: float = 3600,
        idempotency_max_entries: int = 10000,
    ) -> Matimo:
        """
        Initialise Matimo by loading tool definitions and configuring the policy engine.

        Args:
            tool_paths:    One or more directories containing definition.yaml files.
                           Defaults to auto-discovery if auto_discover=True.
            auto_discover: Scan installed matimo-* packages for additional tools.
            policy:        Custom PolicyEngine instance.
            policy_config: Shorthand, build a DefaultPolicyEngine with this config.
            policy_file:   Path to a policy.yaml file.
            trusted_paths: Paths considered developer-authored (skip content validation).
            untrusted_paths: Paths considered agent-created (undergo content validation).
            on_event:      Audit event handler.
            audit_sink:    Durable destination for the same audit events, e.g.
                           JsonlFileSink("./matimo-audit.jsonl"). Runs alongside
                           on_event; a failing sink is logged and never fails the
                           tool call.
            on_hitl:       Human-in-the-loop callback for quarantined tools.
            on_approval:   Per-call approval callback for this instance: decides
                           calls to tools that declare requires_approval or whose
                           command/SQL contains a destructive keyword. Takes
                           precedence over the global approval handler's callback,
                           so instances serving different tenants never share a
                           reviewer.
            governance_mode: Default approval behaviour for tools that don't
                           declare requires_approval. "secure" (default):
                           medium-risk-or-above tools (writes, command tools)
                           ask before every call. "legacy": the earlier
                           defaults. Overrides
                           governance_mode in the policy config or policy file.
            enforcement:   Whether gate decisions are enforced or only
                           observed. "enforce" (default): denials block and
                           approval-required calls ask a human. "shadow":
                           every gate is evaluated but no real approver is
                           asked, allowed calls execute for real (not a dry
                           run), while calls that would require approval or
                           would be blocked are withheld and execute()
                           returns a structured shadow decision instead of
                           raising. Every decision is emitted as a
                           tool:shadow_decision audit event with redacted
                           params. Overrides enforcement in the policy
                           config or policy file. Open-source SDK behaviour
                           only; not the hosted Matimo platform's Shadow Mode.
            hitl_timeout_ms: Timeout in milliseconds for the HITL callback.
                           If the callback does not resolve within this time the tool
                           is auto-rejected. Defaults to None (waits indefinitely).
            log_level:     One of 'silent' | 'error' | 'warn' | 'info' | 'debug'.
            log_format:    'json' | 'simple'.
            default_max_response_size: Instance-wide default cap (UTF-8 bytes) on a
                           tool's serialized response size, applied to every tool that
                           doesn't declare its own output_schema.max_response_size.
                           Falls back to DEFAULT_MAX_RESPONSE_SIZE_BYTES when unset.
            default_skill_write_dir: Default directory matimo_create_skill writes new
                           skills to when the caller doesn't pass target_dir explicitly.
                           Falls back to ./matimo-tools/skills.

        Returns:
            Configured Matimo instance.
        """
        matimo_logger = setup_logger(level=log_level, log_format=log_format)

        # Normalise paths
        if isinstance(tool_paths, str):
            paths: list[str] = [tool_paths]
        elif tool_paths:
            paths = list(tool_paths)
        else:
            paths = []

        loader = ToolLoader()

        discovered: list[str] = []
        if auto_discover:
            discovered = loader.auto_discover_packages()
            paths.extend(p for p in discovered if p not in paths)

        # Build policy engine
        engine = cls._build_policy_engine(policy, policy_config, policy_file, trusted_paths, untrusted_paths)

        # Approval manifest, used by reload() to distinguish an already-legitimately-
        # approved tool (via matimo_approve_tool) from a brand-new/never-approved one.
        approval_manifest = ApprovalManifest(
            approval_dir or ".",
            approval_secret,
            approval_ttl_seconds,
        )

        # Load tools
        registry = ToolRegistry()
        all_tools = loader.load_tools_from_multiple_paths(paths)
        for tool in all_tools.values():
            try:
                registry.register(tool)
            except MatimoError as exc:
                matimo_logger.warn(f"Failed to register tool '{tool.name}': {exc}")

        matimo_logger.info(f"Matimo initialised, {registry.count()} tool(s) loaded from {len(paths)} path(s)")

        # Load skills (optional)
        skill_reg = SkillRegistry()
        skill_loader = SkillLoader()

        skill_discovery_paths = list(skill_paths) if skill_paths else []

        # Core skills ship inside matimo-core and are always included
        core_skills = Path(__file__).parent / "skills"
        if core_skills.is_dir() and str(core_skills) not in skill_discovery_paths:
            skill_discovery_paths.append(str(core_skills))

        # With auto_discover, also pick up each provider's skills/ directory, the
        # sibling of its tools/ directory, as in the TypeScript SDK
        if auto_discover:
            for tool_path in discovered:
                provider_skills = Path(tool_path).parent / "skills"
                if provider_skills.is_dir() and str(provider_skills) not in skill_discovery_paths:
                    skill_discovery_paths.append(str(provider_skills))

        if skill_discovery_paths:
            for sp in skill_discovery_paths:
                skills = skill_loader.load_skills_from_directory(sp)
                skill_reg.register_all(skills)

        if skill_reg.count() > 0:
            matimo_logger.info(f"{skill_reg.count()} skill(s) loaded")

        return cls(
            registry=registry,
            policy_engine=engine,
            loader=loader,
            tool_paths=paths,
            on_event=on_event,
            audit_sink=audit_sink,
            on_hitl=on_hitl,
            on_approval=on_approval,
            governance_mode=governance_mode,
            enforcement=enforcement,
            matimo_logger=matimo_logger,
            hitl_timeout_ms=hitl_timeout_ms,
            skill_registry=skill_reg,
            untrusted_paths=untrusted_paths,
            approval_manifest=approval_manifest,
            skill_paths=skill_discovery_paths,
            skill_loader=skill_loader,
            default_max_response_size=default_max_response_size,
            default_skill_write_dir=default_skill_write_dir,
            approval_secret=approval_secret,
            max_execution_records=max_execution_records,
            idempotency_ttl_seconds=idempotency_ttl_seconds,
            idempotency_max_entries=idempotency_max_entries,
        )

    # ------------------------------------------------------------------
    # Execute
    # ------------------------------------------------------------------


    def request_async_approval(
        self,
        tool_name: str,
        params: dict[str, Any],
        *,
        context: PolicyContext | None = None,
        ttl_seconds: float = 3600,
        approver: str | None = None,
        reason: str | None = None,
    ) -> AsyncApprovalTicket:
        """
        Async approval: submit a call for a human to decide later,
        without blocking the agent on the synchronous ``on_approval``
        callback.

        Policy is checked now (a policy-denied call gets no token); the
        approval itself is bound to these exact params, expires after
        ``ttl_seconds`` (default 1h), and can be resumed exactly once
        with :meth:`resume_async_approval`. The token is returned once,
        only its hash is stored.
        """
        tool = self._registry.get_or_raise(tool_name)
        ctx = context or PolicyContext()
        decision = self._policy.can_execute(ctx, tool)
        if isinstance(decision, PolicyDenied):
            raise MatimoError(
                f"Policy denied execution of '{tool_name}': {decision.reason}",
                ErrorCode.POLICY_DENIED,
                {
                    "tool_name": tool_name,
                    "reason": decision.reason,
                    **denial_details(
                        DenialInput(
                            code=denial_code_for_policy_reason(decision.reason),
                            tool=tool_name,
                            reason=decision.reason,
                        )
                    ),
                },
            )
        ticket = self._async_approvals.create(
            tool_name,
            params,
            context=ctx,
            ttl_seconds=ttl_seconds,
            approver=approver,
            reason=reason,
        )
        event: dict[str, Any] = {
            "type": "tool:async_approval_requested",
            "tool_name": tool_name,
            "approval_id": ticket.approval_id,
            "expires_at": ticket.expires_at,
            "timestamp": _now(),
        }
        if ctx.agent_id is not None:
            event["agent_id"] = ctx.agent_id
        self._emit_event(event)
        return ticket

    def get_async_approval_status(self, approval_id: str) -> AsyncApprovalView | None:
        """Status of an async approval (params redacted), or None when unknown."""
        return self._async_approvals.status(approval_id)

    def approve_async_approval(
        self,
        approval_id: str,
        token: str,
        *,
        approver: str,
        reason: str | None = None,
    ) -> AsyncApprovalView:
        """Record a human's approval. Refuses self-approval by the requester."""
        view = self._async_approvals.approve(
            approval_id, token, approver=approver, reason=reason
        )
        self._emit_event({
            "type": "tool:approval_granted",
            "tool_name": view.tool,
            "timestamp": _now(),
        })
        return view

    def deny_async_approval(
        self,
        approval_id: str,
        token: str,
        *,
        approver: str,
        reason: str | None = None,
    ) -> AsyncApprovalView:
        """Record a human's denial. The call can never be resumed."""
        view = self._async_approvals.deny(
            approval_id, token, approver=approver, reason=reason
        )
        self._emit_event({
            "type": "tool:approval_denied",
            "tool_name": view.tool,
            "reason": reason or f"Async approval denied by {approver}",
            "timestamp": _now(),
        })
        return view

    async def resume_async_approval(
        self,
        approval_id: str,
        token: str,
        *,
        params: dict[str, Any] | None = None,
        credentials: dict[str, str] | None = None,
    ) -> Any:  # noqa: ANN401
        """
        Execute an approved async approval exactly once, with the exact
        params that were approved. Consumes the token before executing,
        so a failed execution cannot be replayed. Policy is re-checked
        by ``execute()``. The approval is bound to these params, so it
        waives quarantine for this one call only (over the internal
        trusted channel): it writes no approval-manifest record and
        does not unquarantine the tool for other params or later calls.

        The recorded decision is presented to ``execute()`` over the
        internal trusted channel (waiver strict mode, B4), never as
        the public ``approved=True`` waiver, which secure mode ignores.
        Mandatory-human calls (``execute`` with a shell,
        ``matimo_approve_tool``) are the exception: the async decision
        does not waive them, the host-configured approver is asked
        synchronously at resume, and if none is configured the resume
        is refused WITHOUT consuming the approval. A host approver's
        rejection at resume does consume it.

        Limits: the approver name is caller-supplied and not
        authenticated by Matimo (the host must verify identity and keep
        approve/deny away from the requesting agent), and restoring an
        older pre-resume snapshot into a fresh instance can replay a
        call whose consumed state was never persisted. See
        docs/api-reference/ASYNC_APPROVAL.md.
        """
        # Validate without consuming first: a mandatory-human call
        # still needs the host approver at resume, and refusing here
        # (no host approver configured) must not burn the approval.
        peeked = self._async_approvals.peek_approved(approval_id, token, params)
        mandatory_human = peeked.tool in NEVER_PRE_APPROVED_TOOLS or (
            requires_mandatory_human_approval(peeked.tool, peeked.params)
        )
        host_approver = self._on_approval or self._approval_handler.get_approval_callback()
        if mandatory_human and host_approver is None:
            raise MatimoError(
                f"Async approval {approval_id} for '{peeked.tool}' needs a "
                "host-configured approver at resume (mandatory-human call); "
                "the approval was not consumed. Configure on_approval on "
                "the instance and resume again before it expires.",
                ErrorCode.EXECUTION_FAILED,
                {
                    "toolName": peeked.tool,
                    "approvalId": approval_id,
                    "approvalErrorCode": "approval_mandatory_human_required",
                },
            )
        record = self._async_approvals.consume(approval_id, token, params)
        return await self.execute(
            record.tool,
            record.params,
            credentials=credentials,
            context=record.context,
            # Internal trusted channel (B4): the human decision was
            # recorded by approve_async_approval for these exact params.
            # The public approved=True waiver is ignored in waiver
            # strict mode and must never present an async decision.
            # quarantine_approved waives quarantine for this call only;
            # no manifest record is written, so the tool stays
            # quarantined for every other call.
            _trusted_approval=TrustedApproval(approved=True, quarantine_approved=True),
        )

    def export_async_approvals(self) -> dict[str, Any]:
        """Snapshot pending/decided async approvals for host persistence."""
        return self._async_approvals.export_snapshot()

    def import_async_approvals(self, snapshot: dict[str, Any]) -> int:
        """Restore a snapshot from :meth:`export_async_approvals`. Returns count."""
        return self._async_approvals.import_snapshot(snapshot)
    def preflight(
        self,
        tool_name: str,
        params: dict[str, Any],
        options: PreflightOptions | None = None,
    ) -> PreflightResult:
        """
        Agent Preflight: "can I do this?", evaluate every gate
        ``execute()`` would apply (tool lookup, policy, parameter sanity,
        quarantine, per-call approval, host limits) WITHOUT executing the
        tool and WITHOUT asking an approver.

        Returns a machine-readable decision (``allow`` /
        ``require_approval`` / ``deny``), a stable ``code``, the
        ``approver`` who would decide, a redacted ``diff`` of the proposed
        change, and a ``safe_alternative`` when the call as proposed should
        not run. Never raises for a denied call, denial is data here, so
        agents can branch on it. ``result.to_dict()`` is the same JSON
        shape the TypeScript SDK returns.
        """
        opts = options or PreflightOptions()
        tool = self._registry.get(tool_name)
        context = opts.context or PolicyContext()
        decision = self._policy.can_execute(context, tool) if tool else None

        requires_approval = False
        approval_bypassed = False
        quarantine_pre_approved = False
        risk_level: RiskLevel = RiskLevel.MEDIUM
        if tool is not None:
            requires_approval = requires_mandatory_human_approval(
                tool_name, params
            ) or self._approval_handler.requires_approval(
                definition_requires_approval(tool, self.get_governance_mode()),
                _approval_scan_content(tool, params),
            )
            approval_bypassed = self._approval_handler.is_pre_approved(tool_name, params)
            if isinstance(decision, PolicyPendingApproval) and self._approval_manifest:
                quarantine_pre_approved = self._approval_manifest.is_approved(tool.name, self._definition_hash(tool))
            decision_risk = getattr(decision, "risk_level", None)
            risk_level = decision_risk or classify_execution_risk(tool)

        metadata_approver = (context.metadata or {}).get("approver")
        return evaluate_preflight(
            PreflightInput(
                tool_name=tool_name,
                tool=tool,
                available_tools=[t.name for t in self._registry.get_all()],
                params=params,
                policy_decision=decision,
                risk_level=risk_level,
                requires_approval=requires_approval,
                approval_bypassed=approval_bypassed,
                quarantine_pre_approved=quarantine_pre_approved,
                approver=opts.approver or (metadata_approver if isinstance(metadata_approver, str) else None),
                limits=opts.limits,
                current=opts.current,
            )
        )

    def can_i(
        self,
        tool_name: str,
        params: dict[str, Any],
        options: PreflightOptions | None = None,
    ) -> PreflightResult:
        """Alias for :meth:`preflight`: ``matimo.can_i("refund_create", {...})``."""
        return self.preflight(tool_name, params, options)

    async def execute(
        self,
        tool_name: str,
        params: dict[str, Any],
        *,
        credentials: dict[str, str] | None = None,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
        _trusted_approval: TrustedApproval | None = None,
        idempotency_key: str | None = None,
    ) -> Any:  # noqa: ANN401
        """
        Execute a tool by name.

        Args:
            tool_name:   Name of the tool to execute.
            params:      Parameter values for the tool.
            credentials: Per-call credential overrides (multi-tenant).
                         SECURITY: never logged.
            context:     Policy context (agent ID, roles, environment).
            approved:    Skip the per-call approval prompt (use when a human already
                         confirmed this call out-of-band). Policy denials and HITL
                         quarantine still apply. Waiver strict mode (B4): ignored
                         in the default "secure" governance mode and in
                         production; honoured only under explicit "legacy"
                         governance outside production.
            on_approval: Approval callback for this call only. In "legacy"
                         governance outside production it takes precedence over
                         the instance's on_approval; in waiver strict mode it
                         is ignored, so a caller cannot supply its own
                         approver. Configure the approver on the instance
                         (``Matimo.init(on_approval=...)``) instead.

        Returns:
            Tool execution result, arbitrary value (JSON, text, etc.).
            Under enforcement="shadow", a call that would require approval
            or would be blocked is withheld instead: it returns a structured
            shadow decision (shadow=True, executed=False, success=False,
            decision, gate, reason, redactedParams, the same keys as the
            TypeScript SDK) and no approver is asked. Allowed calls execute
            and return their normal result.

        Raises:
            MatimoError(TOOL_NOT_FOUND)    if tool is not registered.
            MatimoError(VALIDATION_FAILED) if params violate the tool's schema.
            MatimoError(POLICY_DENIED)     if the policy engine blocks execution.
            MatimoError(EXECUTION_FAILED)  on runtime errors.
        """
        result, _trace_id, _replayed = await self._run_idempotent(
            tool_name,
            params,
            credentials=credentials,
            context=context,
            approved=approved,
            on_approval=on_approval,
            idempotency_key=idempotency_key,
            _trusted_approval=_trusted_approval,
        )
        return result

    async def _run_idempotent(
        self,
        tool_name: str,
        params: dict[str, Any],
        *,
        credentials: dict[str, str] | None = None,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
        idempotency_key: str | None = None,
        _trusted_approval: TrustedApproval | None = None,
    ) -> tuple[Any, str, bool]:
        """
        Single entry point for execute() and execute_tracked() so an
        idempotency key is honoured identically by both, including
        across entry points: a key first used via execute() replays
        (with the original trace_id) via execute_tracked(), and vice
        versa, instead of executing a second time. The stored record
        wraps the result with its trace_id; the wrapper never escapes
        this class. A result reporting success=False marks the wrapper
        the same way, so the store still frees the key for a genuine
        retry. Mirrors _runIdempotent() in TypeScript.
        """
        if idempotency_key is None:
            trace_ids: list[str] = []
            result = await self._execute_impl(
                tool_name,
                params,
                credentials=credentials,
                context=context,
                approved=approved,
                on_approval=on_approval,
                    trace_sink=trace_ids,
                _trusted_approval=_trusted_approval,
            )
            return result, trace_ids[-1] if trace_ids else "", False

        async def run_once() -> dict[str, Any]:
            trace_ids: list[str] = []
            result = await self._execute_impl(
                tool_name,
                params,
                credentials=credentials,
                context=context,
                approved=approved,
                on_approval=on_approval,
                    trace_sink=trace_ids,
                _trusted_approval=_trusted_approval,
            )
            wrapper: dict[str, Any] = {
                "__matimo_result__": result,
                "__matimo_trace_id__": trace_ids[-1] if trace_ids else "",
            }
            if isinstance(result, dict) and result.get("success") is False:
                wrapper["success"] = False
            return wrapper

        stored, replayed = await self._idempotency.run(
            tool_name,
            idempotency_key,
            params,
            run_once,
            # Scope the key to the caller: another principal reusing the
            # same key must execute (and be approved) on its own, never
            # replay this caller's result.
            principal=idempotency_principal(context, credentials),
        )
        if replayed:
            event: dict[str, Any] = {
                "type": "tool:idempotent_replay",
                "tool_name": tool_name,
            }
            if context is not None and context.agent_id is not None:
                event["agent_id"] = context.agent_id
            event.update(
                {
                    "idempotency_key": idempotency_key,
                    "timestamp": _now(),
                }
            )
            self._emit_event(event)
        return stored["__matimo_result__"], stored["__matimo_trace_id__"], replayed

    async def _execute_impl(
        self,
        tool_name: str,
        params: dict[str, Any],
        *,
        credentials: dict[str, str] | None = None,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
        trace_sink: list[str] | None = None,
        _trusted_approval: TrustedApproval | None = None,
    ) -> Any:  # noqa: ANN401
        trace_id = str(uuid.uuid4())
        if trace_sink is not None:
            trace_sink.append(trace_id)

        tool = self._registry.get_or_raise(tool_name)
        ctx = context or PolicyContext()

        self._assert_approval_not_voided(tool, ctx)

        # Argument validation first, before policy, human approval (incl.
        # MCP elicitation) or execution, so a malformed call is rejected
        # outright instead of being put in front of an approver or run.
        assert_valid_tool_parameters(tool, params)

        # Parameter patterns (e.g. provider host labels) are checked before
        # policy/approval so a malformed or injected value is never put in
        # front of a human approver or an executor.
        validate_parameter_patterns(tool, params)

        # Policy check, always runs. `approved` only skips the per-call
        # approval prompt below; it can never override a policy denial or
        # quarantine (same as MatimoInstance.execute()). Every gate is
        # evaluated before any of them is acted on, so shadow mode can
        # report the first gate that would have stopped the call without
        # asking a real approver. Evaluating a gate has no side effects;
        # acting on it (below) is what enforcement means.
        decision = self._policy.can_execute(ctx, tool)
        requires_approval, approval_bypassed = self._approval_gate(
            tool,
            params,
            skip_prompt=approved,
            environment=ctx.environment,
            trusted_approval=_trusted_approval,
        )

        if self.get_enforcement() == "shadow":
            if isinstance(decision, PolicyDenied):
                policy_decision = "denied"
                policy_reason: str | None = decision.reason
                risk_level = decision.risk_level or classify_execution_risk(tool)
            elif isinstance(decision, PolicyPendingApproval):
                policy_decision = "pending_approval"
                policy_reason = decision.reason
                risk_level = decision.risk_level
            else:
                policy_decision = "allowed"
                policy_reason = None
                risk_level = classify_execution_risk(tool)
            shadow_decision = classify_shadow_decision(
                tool_name=tool_name,
                risk_level=risk_level,
                params=params,
                policy_decision=policy_decision,  # type: ignore[arg-type]
                policy_reason=policy_reason,
                quarantine_pre_approved=(
                    isinstance(decision, PolicyPendingApproval)
                    and (
                        self._is_quarantine_pre_approved(tool)
                        or self._trusted_quarantine_approved(_trusted_approval)
                    )
                ),
                requires_approval=requires_approval,
                approval_bypassed=approval_bypassed,
            )
            self._emit_shadow_decision(shadow_decision, ctx)
            if not shadow_decision["executed"]:
                # Withheld: not executed, no approver asked. success=False so
                # generic result handling never mistakes this for a completed call.
                return {**shadow_decision, "success": False}
            # Allowed: fall through and execute for real. The gates below are
            # already known to pass without asking anyone, policy allowed
            # (or quarantine was manifest-approved) and approval is not
            # required or would be bypassed, so enforcement would not
            # prompt either.
        else:
            if isinstance(decision, PolicyDenied):
                self._emit_event({
                    "type": "tool:execution_denied",
                    "tool_name": tool_name,
                    "reason": decision.reason,
                    "agent_id": ctx.agent_id,
                    "timestamp": _now(),
                })
                raise MatimoError(
                    f"Policy denied execution of '{tool_name}': {decision.reason}",
                    ErrorCode.POLICY_DENIED,
                    {
                        "tool_name": tool_name,
                        "reason": decision.reason,
                        **denial_details(
                            DenialInput(
                                code=denial_code_for_policy_reason(decision.reason),
                                tool=tool_name,
                                reason=decision.reason,
                            )
                        ),
                    },
                )

            if isinstance(decision, PolicyPendingApproval):
                # A trusted one-call quarantine waiver (async approval
                # resume, exact params already approved by a human)
                # passes this call only, no manifest record is written.
                if self._trusted_quarantine_approved(_trusted_approval):
                    self._emit_quarantine_outcome(tool_name, approved=True)
                    hitl_approved = True
                else:
                    hitl_approved = await self._resolve_hitl(decision, tool, ctx)
                if not hitl_approved:
                    raise MatimoError(
                        f"Human approval denied for tool '{tool_name}'",
                        ErrorCode.POLICY_DENIED,
                        {
                            "tool_name": tool_name,
                            "reason": decision.reason,
                            **denial_details(
                                DenialInput(
                                    code="quarantine_denied",
                                    tool=tool_name,
                                    reason=decision.reason,
                                )
                            ),
                        },
                    )

            await self._require_call_approval(
                tool,
                params,
                context,
                skip_prompt=approved,
                on_approval=on_approval,
                credentials=credentials,
                trusted_approval=_trusted_approval,
                decision_risk=decision.risk_level
                if isinstance(decision, PolicyPendingApproval)
                else None,
            )


        # Every gate (policy, quarantine, approval) has passed: from here on
        # this is the tool's own run, ending in tool:executed or
        # tool:execution_failed. Gate refusals have their own events.
        run_started = time.monotonic()
        try:
            result = await self._run_tool(tool, params, credentials, context, trace_id)
        except Exception as exc:
            self._emit_run_outcome(tool, context, trace_id, run_started, error=exc)
            raise
        self._emit_run_outcome(tool, context, trace_id, run_started, result=result)
        self._record_execution(tool, params, result, trace_id)
        return result

    async def preview(
        self,
        tool_name: str,
        params: dict[str, Any],
        *,
        context: PolicyContext | None = None,
        credentials: dict[str, str] | None = None,
    ) -> DiffPreview:
        """
        Compute the diff preview for a call without executing it: what will
        change, and whether it can be undone. Pure and declarative, it
        renders the declared summary template (or a generic param listing)
        and NEVER runs ``preview.code`` or any other user code, so
        computing a preview cannot cause side effects before a human
        approve/deny decision. Secret-named values are redacted. Policy
        still applies: a denied context gets no preview.
        Mirrors MatimoInstance.preview() in TypeScript.
        """
        tool = self._registry.get_or_raise(tool_name)
        decision = self._policy.can_execute(context or PolicyContext(), tool)
        if isinstance(decision, PolicyDenied):
            raise MatimoError(
                f"Policy denied preview of '{tool_name}': {decision.reason}",
                ErrorCode.POLICY_DENIED,
                {
                    "tool_name": tool_name,
                    "reason": decision.reason,
                    **denial_details(
                        DenialInput(
                            code=denial_code_for_policy_reason(decision.reason),
                            tool=tool_name,
                            reason=decision.reason,
                        )
                    ),
                },
            )
        preview = build_preview(tool, params)
        event: dict[str, Any] = {"type": "tool:previewed", "tool_name": tool_name}
        if context is not None and context.agent_id is not None:
            event["agent_id"] = context.agent_id
        event.update(
            {
                "summary": preview.summary,
                "change_count": len(preview.changes),
                "reversible": preview.reversible,
                "timestamp": _now(),
            }
        )
        self._emit_event(event)
        return preview

    async def execute_tracked(
        self,
        tool_name: str,
        params: dict[str, Any],
        *,
        credentials: dict[str, str] | None = None,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
        idempotency_key: str | None = None,
    ) -> ExecutionReceipt:
        """
        execute() plus a receipt: the execution_id (the audit trace_id) a
        caller later passes to undo(). Plain execute() records undoable
        calls too; this surfaces the id without subscribing to events.
        An idempotency_key is honoured exactly as in execute(): a replay
        returns the first call's result and execution_id without
        executing again.
        Mirrors MatimoInstance.executeTracked() in TypeScript.
        """
        result, execution_id, _replayed = await self._run_idempotent(
            tool_name,
            params,
            credentials=credentials,
            context=context,
            approved=approved,
            on_approval=on_approval,
            idempotency_key=idempotency_key,
        )
        tool = self._registry.get(tool_name)
        return ExecutionReceipt(
            execution_id=execution_id,
            tool_name=tool_name,
            result=result,
            undoable=bool(tool is not None and tool.undo is not None and execution_id in self._execution_records),
            timestamp=_now(),
        )

    def list_undoable(self) -> list[ExecutionReceipt]:
        """Executions still available to undo(), oldest first."""
        return [
            ExecutionReceipt(
                execution_id=execution_id,
                tool_name=record["tool_name"],
                result=record["result"],
                undoable=True,
                timestamp=record["timestamp"],
            )
            for execution_id, record in self._execution_records.items()
            if not record["undone"]
        ]

    async def undo(
        self,
        execution_id: str,
        *,
        credentials: dict[str, str] | None = None,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
    ) -> Any:  # noqa: ANN401
        """
        Undo an earlier execution by running its declared compensating
        action. A compensating tool goes through execute(), and an
        ``undo.code`` hook goes through the same policy, quarantine and
        approval gates (against the tool that declared it), so undo is
        not a bypass either way. In shadow enforcement a withheld undo
        returns the shadow decision and leaves the execution undoable.
        Each execution can be undone once; a failed undo leaves it
        undoable. Records are in-memory only: undo does not survive a
        restart. Mirrors MatimoInstance.undo() in TypeScript.
        """
        record = self._execution_records.get(execution_id)
        if record is None:
            raise MatimoError(
                f"No undoable execution '{execution_id}' (unknown, evicted, or the tool declares no undo)",
                ErrorCode.UNDO_NOT_AVAILABLE,
                {"execution_id": execution_id},
            )
        if record["undone"] or record["undoing"]:
            raise MatimoError(
                f"Execution '{execution_id}' was already undone",
                ErrorCode.UNDO_NOT_AVAILABLE,
                {"execution_id": execution_id, "tool_name": record["tool_name"]},
            )
        tool = self._registry.get(record["tool_name"])
        undo = tool.undo if tool is not None else None
        if tool is None or undo is None:
            raise MatimoError(
                f"Tool '{record['tool_name']}' no longer declares an undo action",
                ErrorCode.UNDO_NOT_AVAILABLE,
                {"execution_id": execution_id, "tool_name": record["tool_name"]},
            )
        record["undoing"] = True
        try:
            if undo.tool:
                undo_params = resolve_undo_params(undo.params, record["params"], record["result"])
                result = await self.execute(
                    undo.tool,
                    undo_params,
                    credentials=credentials,
                    context=context,
                    approved=approved,
                    on_approval=on_approval,
                )
            else:
                shadow_withheld = await self._gate_undo_code(
                    tool,
                    record,
                    context=context,
                    approved=approved,
                    on_approval=on_approval,
                    credentials=credentials,
                )
                if shadow_withheld is not None:
                    return {**shadow_withheld, "success": False}
                result = await self._run_hook(
                    tool,
                    str(undo.code),
                    {"params": record["params"], "result": record["result"]},
                    context,
                    credentials,
                )
            record["undone"] = True
            event: dict[str, Any] = {
                "type": "tool:undone",
                "tool_name": record["tool_name"],
            }
            if context is not None and context.agent_id is not None:
                event["agent_id"] = context.agent_id
            event["execution_id"] = execution_id
            if undo.tool is not None:
                event["undo_tool"] = undo.tool
            event["timestamp"] = _now()
            self._emit_event(event)
            return result
        except Exception as exc:
            event = {"type": "tool:undo_failed", "tool_name": record["tool_name"]}
            if context is not None and context.agent_id is not None:
                event["agent_id"] = context.agent_id
            event.update(
                {
                    "execution_id": execution_id,
                    "error": str(exc),
                    "timestamp": _now(),
                }
            )
            self._emit_event(event)
            raise
        finally:
            record["undoing"] = False

    async def _run_hook(
        self,
        tool: ToolDefinition,
        code: str,
        payload: dict[str, Any],
        context: PolicyContext | None,
        credentials: dict[str, str] | None,
    ) -> Any:  # noqa: ANN401
        """Run an undo code hook colocated with the tool definition."""
        hook_tool = tool.model_copy(update={"execution": FunctionExecution(type="function", code=code)})
        if tool.definition_path is not None:
            hook_tool.set_definition_path(tool.definition_path)
        result = await self._function_executor.execute(hook_tool, payload, credentials, context, self._instance_id)
        if isinstance(result, dict) and result.get("success") is False and isinstance(result.get("error"), str):
            raise MatimoError(
                f"Hook for '{tool.name}' failed: {result['error']}",
                ErrorCode.EXECUTION_FAILED,
                {"tool_name": tool.name},
            )
        return result

    def _record_execution(
        self,
        tool: ToolDefinition,
        params: dict[str, Any],
        result: Any,  # noqa: ANN401
        trace_id: str,
    ) -> None:
        """Keep an undoable execution for undo(); bounded FIFO, in-memory."""
        if tool.undo is None:
            return
        if isinstance(result, dict) and result.get("success") is False:
            return
        self._execution_records[trace_id] = {
            "tool_name": tool.name,
            "params": params,
            "result": result,
            "timestamp": _now(),
            "undone": False,
            "undoing": False,
        }
        while len(self._execution_records) > self._max_execution_records:
            oldest = next(iter(self._execution_records))
            del self._execution_records[oldest]

    async def _run_tool(
        self,
        tool: ToolDefinition,
        params: dict[str, Any],
        credentials: dict[str, str] | None,
        context: PolicyContext | None,
        trace_id: str,
    ) -> Any:  # noqa: ANN401
        """Run a tool that has passed every gate and cap the size of its result."""
        tool_name = tool.name
        # Built-in interception: matimo_reload_tools must run on the instance
        # itself because reload() clears/rebuilds the in-memory registry.
        # The function executor has no reference to the Matimo instance, so we
        # handle it directly here. Works identically for SDK, LangChain, and MCP.
        if tool_name == "matimo_reload_tools":
            reload_result = await self.reload()
            self._logger.info(
                "matimo_reload_tools: reload completed",
                loaded=reload_result.loaded,
                removed=reload_result.removed,
                rejected=len(reload_result.rejected),
            )
            return {
                "success": True,
                "loaded": reload_result.loaded,
                "removed": reload_result.removed,
                "revalidated": reload_result.revalidated,
                "rejected": reload_result.rejected,
                "message": (
                    f"Reload complete. {reload_result.loaded} tools loaded, "
                    f"{reload_result.removed} removed, {len(reload_result.rejected)} rejected."
                ),
            }

        # Auth injection
        working_params = inject_auth_parameters(tool, params, credentials)

        # Execute
        try:
            raw_result = await self._dispatch(tool, working_params, credentials, context)
        except MatimoError:
            raise
        except Exception as exc:
            raise MatimoError(
                f"Unexpected error executing '{tool_name}': {exc}",
                ErrorCode.EXECUTION_FAILED,
                {"tool_name": tool_name, "trace_id": trace_id},
                cause=exc,
            ) from exc

        # Cap the result size here, the one place every execution path
        # (direct SDK, LangChain, CrewAI, MCP) funnels through, so an
        # oversized page doesn't silently consume the caller's whole
        # context budget regardless of which entry point they used.
        result = apply_response_size_guardrail(tool, raw_result, self._default_max_response_size)

        return result

    def _emit_run_outcome(
        self,
        tool: ToolDefinition,
        context: PolicyContext | None,
        trace_id: str,
        started: float,
        *,
        result: Any = None,  # noqa: ANN401
        error: BaseException | None = None,
    ) -> None:
        """
        Emit how a tool's own run ended: tool:executed when it returned
        (success False if it returned {"success": False}), or
        tool:execution_failed when it raised. Fields follow
        conformance/events/execution-events.json, shared with the TS SDK.
        """
        event: dict[str, Any] = {"tool_name": tool.name}
        if context is not None and context.agent_id is not None:
            event["agent_id"] = context.agent_id
        event.update(
            {
                "trace_id": trace_id,
                "duration_ms": round((time.monotonic() - started) * 1000),
                "risk_level": classify_execution_risk(tool).value,
                "timestamp": _now(),
            }
        )
        if error is not None:
            code = error.code if isinstance(error, MatimoError) else ErrorCode.UNKNOWN_ERROR
            self._emit_event(
                {
                    "type": "tool:execution_failed",
                    **event,
                    "error_code": code.value,
                    "error": str(error),
                }
            )
            return
        reported_failure = isinstance(result, dict) and result.get("success") is False
        self._emit_event({"type": "tool:executed", **event, "success": not reported_failure})

    # ------------------------------------------------------------------
    # Tool discovery API
    # ------------------------------------------------------------------

    async def close(self) -> None:
        """
        Stop the background processes this instance started with execute_start.
        Call it when you are done with the instance.
        """
        await asyncio.to_thread(stop_instance_processes, self._instance_id)

    def list_tools(self) -> list[ToolDefinition]:
        """Return all registered tools."""
        return self._registry.get_all()

    def search_tools(self, query: str) -> list[ToolDefinition]:
        """Substring search over tool names and descriptions."""
        return self._registry.search(query)

    def get_tool(self, name: str) -> ToolDefinition | None:
        """Return a tool by exact name, or None."""
        return self._registry.get(name)

    def get_tools_for_agent(self, context: PolicyContext) -> list[ToolDefinition]:
        """Return only the tools this agent context is permitted to use."""
        return self._policy.filter_for_agent(context, self._registry.get_all())

    def get_governance_mode(self) -> GovernanceMode:
        """
        The governance mode in force: ``governance_mode`` passed to init(), else
        the policy config's ``governance_mode`` (followed across reload_policy),
        else "secure". Mirrors getGovernanceMode() in matimo-instance.ts.
        """
        if self._governance_mode is not None:
            return self._governance_mode
        if isinstance(self._policy, DefaultPolicyEngine):
            return self._policy.config.governance_mode or "secure"
        return "secure"

    def set_hitl_callback(self, callback: HITLCallback | None) -> None:
        """
        Set or clear the HITL callback for quarantined tools (see `on_hitl`).
        Mirrors MatimoInstance.setHITLCallback().
        """
        self._on_hitl = callback

    def get_enforcement(self) -> EnforcementMode:
        """
        The enforcement mode in force: ``enforcement`` passed to init(), else
        the policy config's ``enforcement``, else "enforce". An unknown
        value raises instead of being guessed at. Mirrors getEnforcement()
        in matimo-instance.ts.
        """
        if self._enforcement is not None:
            return self._enforcement
        if isinstance(self._policy, DefaultPolicyEngine):
            configured = self._policy.config.enforcement
            return "enforce" if configured is None else assert_enforcement_mode(configured)
        return "enforce"

    def _emit_shadow_decision(
        self, decision: dict[str, Any], context: PolicyContext
    ) -> None:
        """Record one shadow decision in the audit stream and the log. Params
        are already redacted by classify_shadow_decision; the audit sink
        redacts again on write. Mirrors #emitShadowDecision in TS."""
        self._logger.info(
            f"Shadow decision for {decision['toolName']}: {decision['decision']} "
            f"(gate: {decision['gate']})"
        )
        event: dict[str, Any] = {
            "type": "tool:shadow_decision",
            "tool_name": decision["toolName"],
            "decision": decision["decision"],
            "gate": decision["gate"],
            "executed": decision["executed"],
            "risk_level": decision["riskLevel"],
            "reason": decision["reason"],
            "redacted_params": decision["redactedParams"],
            "timestamp": decision["timestamp"],
        }
        if context.agent_id is not None:
            event["agent_id"] = context.agent_id
        self._emit_event(event)

    def _is_quarantine_pre_approved(self, tool: ToolDefinition) -> bool:
        """Whether a quarantined tool's current definition already has a
        signed approval in the manifest, so it passes quarantine without a
        human being asked. Read-only: shadow mode uses this to classify the
        call without invoking the HITL callback or writing to the manifest."""
        return self._approval_manifest is not None and self._approval_manifest.is_approved(
            tool.name, self._definition_hash(tool)
        )

    @staticmethod
    def _trusted_quarantine_approved(
        trusted_approval: TrustedApproval | None,
    ) -> bool:
        """True only for a genuine TrustedApproval carrying the one-call
        quarantine waiver. Duck-typed lookalikes never count."""
        return (
            isinstance(trusted_approval, TrustedApproval)
            and trusted_approval.quarantine_approved is True
        )

    def _approval_gate(
        self,
        tool: ToolDefinition,
        params: dict[str, Any],
        *,
        skip_prompt: bool,
        environment: str | None = None,
        trusted_approval: TrustedApproval | None = None,
    ) -> tuple[bool, bool]:
        """Evaluate the per-call approval gate without acting on it:
        (requires_approval, approval_bypassed). Mirrors the bypass rules in
        _require_call_approval exactly, so shadow classification can never
        call a call "allowed" that enforcement would have prompted on:
        approval is bypassed by a pre-approved pattern / auto-approve, by a
        genuine trusted-channel approval, or, outside waiver-strict mode
        (secure governance or production) only, by the caller's
        approved=True. Never for a mandatory-human call."""
        handler = self._approval_handler
        mandatory_human = tool.name in NEVER_PRE_APPROVED_TOOLS or (
            requires_mandatory_human_approval(tool.name, params)
        )
        requires_approval = mandatory_human or handler.requires_approval(
            definition_requires_approval(tool, self.get_governance_mode()),
            _approval_scan_content(tool, params),
        )
        waiver_strict = is_waiver_strict_mode(self.get_governance_mode(), environment)
        trusted_skip = bool(
            isinstance(trusted_approval, TrustedApproval)
            and trusted_approval.approved is True
        )
        approval_bypassed = handler.is_pre_approved(tool.name, params) or (
            (trusted_skip or (skip_prompt and not waiver_strict))
            and not mandatory_human
        )
        return requires_approval, approval_bypassed
    def set_approval_callback(self, callback: ApprovalCallback | None) -> None:
        """
        Set this instance's per-call approval callback (see `on_approval`).
        Pass None to fall back to the global approval handler's callback.
        Mirrors MatimoInstance.setApprovalCallback().
        """
        self._on_approval = callback

    def has_policy(self) -> bool:
        """Return True if a policy engine is configured (always True in Matimo)."""
        return True

    # ------------------------------------------------------------------
    # Skills API
    # ------------------------------------------------------------------

    def list_skills(self) -> list[SkillSummary]:
        """Return Level-1 metadata (name + description) for all loaded skills."""
        return self._skill_registry.list()

    def get_all_skills(self) -> list[SkillDefinition]:
        """Return all loaded SkillDefinition objects."""
        return self._skill_registry.get_all()

    def get_skill(self, name: str) -> SkillDefinition | None:
        """Return a skill by exact name, or None."""
        return self._skill_registry.get(name)

    def get_skill_content(self, name: str, options: SkillContentOptions | None = None) -> str | None:
        """Return the full markdown content of a skill, or None if not found."""
        return self._skill_registry.get_skill_content(name, options)

    def get_skill_sections(self, name: str) -> list[dict[str, object]] | None:
        """List a skill's sections and their token costs (Level 2.5 progressive disclosure)."""
        return self._skill_registry.get_skill_sections(name)

    def get_approval_manifest(self) -> ApprovalManifest | None:
        """The manifest that records approvals made with matimo_approve_tool."""
        return self._approval_manifest

    def get_skill_paths(self) -> list[str]:
        """Return the configured skill directories."""
        return list(self._skill_paths)

    def add_skill_path(self, skill_path: str) -> None:
        """
        Add a skill path at runtime, the mutable counterpart to the
        construction-time `skill_paths` option. A skill path is a filesystem
        directory (local disk, or anything the OS mounts as one, NFS/EFS/SMB,
        a synced git checkout, a FUSE-mounted bucket); it is read on the next
        `reload_skills()` call, not eagerly. For skills that don't live on a
        filesystem (Postgres, S3 via its API, an internal service), use
        `register_skill()`/`register_skills()` instead.
        """
        if skill_path not in self._skill_paths:
            self._skill_paths.append(skill_path)
            self._logger.debug(f"Skill path added: {skill_path}")

    def get_default_skill_write_dir(self) -> str | None:
        """Return the default directory matimo_create_skill writes new skills to."""
        return self._default_skill_write_dir

    def register_skill(self, skill: SkillDefinition) -> None:
        """
        Register a single skill directly, bypassing the filesystem entirely.
        The "storage can be anywhere" answer for skills: a host with skills in
        Postgres, MongoDB, S3, or an internal API fetches them however it
        wants and pushes plain SkillDefinition objects straight into the
        running instance, visible immediately to list_skills()/search_skills().
        """
        self._skill_registry.register(skill)

    def register_skills(self, skills: list[SkillDefinition]) -> None:
        """Register multiple skills directly. See register_skill()."""
        self._skill_registry.register_all(skills)

    def notify_skill_created(self, skill_name: str, source: str = "user") -> None:
        """
        Emit a skill:created event to the configured on_event handler. Called
        by the matimo_create_skill meta-tool after it successfully writes a
        new skill to disk, so a host can observe an agent's skill creation in
        real time and mirror it into its own storage.
        """
        self._emit_event(
            {
                "type": "skill:created",
                "skill_name": skill_name,
                "source": source,
                "timestamp": _now(),
            }
        )

    async def build_skill_prompt_context(
        self,
        query: str,
        *,
        top_k: int = 3,
        min_score: float = 0.3,
        header: str | None = None,
    ) -> str:
        """
        Build a per-request system-prompt snippet from semantically relevant skills.
        Instance-method counterpart to the standalone `build_relevant_skill_prompt()`
        in `matimo.integrations.langchain`, for integrators who already hold a
        `Matimo` instance and would rather call a method than import a free function.
        Both call styles do the same thing; see `docs/skills/SKILLS.md`.
        """
        return await build_relevant_skill_prompt(self, query, top_k=top_k, min_score=min_score, header=header)

    async def execute_tool(
        self,
        tool_name: str,
        params: dict[str, Any] | None = None,
        *,
        credentials: dict[str, str] | None = None,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
        _trusted_approval: TrustedApproval | None = None,
    ) -> Any:  # noqa: ANN401
        """
        Execute a tool (alias for execute() with simpler params).

        Args:
            tool_name: Name of the tool to execute
            params: Tool parameters (defaults to empty dict)
            credentials: Per-call credential overrides
            context: Policy context
            approved: Whether tool is pre-approved

        Returns:
            Tool execution result
        """
        return await self.execute(
            tool_name,
            params or {},
            credentials=credentials,
            context=context,
            approved=approved,
            on_approval=on_approval,
            _trusted_approval=_trusted_approval,
        )

    async def semantic_search_skills(
        self,
        query: str,
        *,
        limit: int = 10,
        min_score: float = 0.1,
    ) -> list[SemanticSearchResult]:
        """Semantic (TF-IDF) search over loaded skills. Returns ranked results."""
        return await self._skill_registry.semantic_search(query, limit=limit, min_score=min_score)

    # ------------------------------------------------------------------
    # Hot-reload
    # ------------------------------------------------------------------

    async def reload(self) -> ReloadResult:
        """
        Reload all tool definitions from disk.
        New tools are added; changed tools are replaced; removed YAMLs are unregistered.

        Untrusted tools (under a configured untrusted_paths entry) are re-validated via
        the policy engine on every reload: an already-legitimately-approved tool (its
        current on-disk YAML hash matches a signed approval record) is evaluated with
        can_reload() instead of can_create(), otherwise the tool's own post-approval
        status/requires_approval fields would trip the "new proposal" content rules on
        every reload. Falls back to can_create()'s stricter gate for anything never
        legitimately approved, including a hand-edited `status: approved` that bypassed
        matimo_approve_tool, which keeps the anti-self-approval hole closed.
        """
        result = ReloadResult()

        # Approvals are typically granted by matimo_approve_tool, which constructs its
        # own ApprovalManifest instance per call, refresh so this reload sees approvals
        # written since this Matimo instance was created or last reloaded.
        if self._approval_manifest is not None:
            self._approval_manifest.refresh()

        new_tools = self._loader.load_tools_from_multiple_paths(self._tool_paths)
        existing_names = {t.name for t in self._registry.get_all()}
        new_names = set(new_tools.keys())

        # Remove tools that no longer exist on disk
        for name in existing_names - new_names:
            self._registry.remove(name)
            result.removed += 1

        # Add / replace tools
        for name, tool in new_tools.items():
            if self._is_untrusted_tool(tool):
                decision = self._evaluate_untrusted_reload(tool)
                if isinstance(decision, PolicyDenied):
                    result.rejected.append(name)
                    if self._registry.get(name) is not None:
                        self._registry.remove(name)
                        result.removed += 1
                    self._emit_event(
                        {
                            "type": "tool:rejected",
                            "tool_name": name,
                            "violations": [{"rule": "policy-denied", "severity": "high", "message": decision.reason}],
                            "timestamp": _now(),
                        }
                    )
                    logger.warning("Reload: rejected '%s': %s", name, decision.reason)
                    continue
                if isinstance(decision, PolicyPendingApproval):
                    self._emit_event(
                        {
                            "type": "tool:quarantined",
                            "tool_name": name,
                            "risk_level": decision.risk_level.value,
                            "reason": decision.reason,
                            "timestamp": _now(),
                        }
                    )
                    logger.info(
                        "Reload: quarantined '%s' (risk=%s): %s",
                        name,
                        decision.risk_level.value,
                        decision.reason,
                    )
                    # Still register the tool so it exists, but it will be blocked
                    # at execution time until approved.
                # As in TypeScript: revalidated counts untrusted tools re-checked
                # against the policy, loaded counts every tool now registered.
                result.revalidated += 1

            existing = self._registry.get(name)
            if existing is not None:
                self._registry.register_or_replace(tool)
                result.loaded += 1
            else:
                try:
                    self._registry.register(tool)
                    result.loaded += 1
                except MatimoError as exc:
                    result.rejected.append(name)
                    logger.warning("Reload: failed to register '%s': %s", name, exc)

        self._emit_event(
            {
                "type": "tools:reloaded",
                "loaded": result.loaded,
                "removed": result.removed,
                "rejected": result.rejected,
                "timestamp": _now(),
            }
        )

        return result

    async def reload_skills(self) -> dict[str, int]:
        """
        Hot-reload skills from all configured skill paths.
        Structural mirror of `reload()`: clears the skill registry and re-walks
        `skill_paths` via `skill_loader`, so newly written SKILL.md files become
        visible without recreating the whole Matimo instance.
        """
        previous_names = {s.name for s in self._skill_registry.list()}

        self._skill_registry.clear()

        for skill_path in self._skill_paths:
            try:
                skills = self._skill_loader.load_skills_from_directory(skill_path)
                self._skill_registry.register_all(skills)
            except Exception as exc:
                self._logger.warn(f"reload_skills: failed to load skills from path: {skill_path}: {exc}")

        current_names = {s.name for s in self._skill_registry.list()}
        loaded = len(current_names - previous_names)
        removed = len(previous_names - current_names)

        self._emit_event(
            {
                "type": "skills:reloaded",
                "loaded": loaded,
                "removed": removed,
                "timestamp": _now(),
            }
        )

        return {"loaded": loaded, "removed": removed}

    # ------------------------------------------------------------------
    # Internal
    # ------------------------------------------------------------------

    async def _dispatch(
        self,
        tool: ToolDefinition,
        params: dict[str, Any],
        credentials: dict[str, str] | None,
        context: PolicyContext | None = None,
    ) -> Any:  # noqa: ANN401
        # Returns Any: tool execution results are arbitrary JSON/values dispatched to executors.
        exec_type = tool.execution.type
        if exec_type == "http":
            return await self._http_executor.execute(tool, params, credentials)
        if exec_type == "command":
            return await self._command_executor.execute(tool, params, credentials)
        if exec_type == "function":
            # Function tools also get the caller's PolicyContext (e.g. so
            # matimo_approve_tool can check the approver's role and identity).
            # The instance is also exposed to the tool so meta-tools such as
            # matimo_list_skills see this instance without a global registration.
            from matimo.decorators import _executing_instance

            token = _executing_instance.set(self)
            try:
                return await self._function_executor.execute(tool, params, credentials, context, self._instance_id)
            finally:
                _executing_instance.reset(token)
        raise MatimoError(
            f"Unknown execution type: '{exec_type}'",
            ErrorCode.EXECUTION_FAILED,
            {"tool_name": tool.name, "execution_type": exec_type},
        )

    def _is_untrusted_tool(self, tool: ToolDefinition) -> bool:
        """Return True if `tool` was loaded from a configured untrusted_paths entry."""
        definition_path = tool.definition_path or ""
        if not definition_path or not self._untrusted_paths:
            return False
        return any(definition_path.startswith(up) for up in self._untrusted_paths)

    def _is_legitimately_approved(self, tool: ToolDefinition) -> bool:
        """
        Check whether a tool's *current on-disk YAML* matches a signed approval
        record, i.e. it was approved via matimo_approve_tool and hasn't been
        modified since. Hashes the raw file content the same way
        matimo_approve_tool does, since that's what the approval record's hash
        was computed against.
        """
        if self._approval_manifest is None:
            return False
        definition_path = tool.definition_path
        if not definition_path:
            return False
        try:
            content = Path(definition_path).read_text(encoding="utf-8")
        except OSError:
            return False
        content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
        return self._approval_manifest.is_approved(tool.name, content_hash)

    def _voided_approval_reason(self, tool: ToolDefinition) -> str | None:
        """
        Why an untrusted tool claiming `status: approved` must not run, or
        None when it may. The claim is only honoured while the current
        on-disk YAML hashes to a signed, unexpired approval record; a
        post-approval edit, a forged status, an expired approval, or a
        manifest signed under a different (e.g. ephemeral, pre-restart)
        secret all void it. Trusted/developer-authored tools are not
        checked, they may legitimately declare `status: approved` in YAML.
        """
        if tool.status.value != "approved" or not self._is_untrusted_tool(tool):
            return None
        if self._approval_manifest is not None:
            # Approvals may have been recorded by another process (CLI review)
            # since this instance loaded; re-read before judging the claim.
            self._approval_manifest.refresh()
        if self._is_legitimately_approved(tool):
            return None
        return (
            f"Tool '{tool.name}' claims status 'approved' but its current "
            "definition does not match a signed approval record, editing a "
            "tool after approval voids that approval. A reviewer other than "
            "its creator must re-approve the current definition with "
            "matimo_approve_tool before it can run."
        )

    @staticmethod
    def _definition_hash(tool: ToolDefinition) -> str:
        """
        Hash identifying the exact tool definition a HITL approval covers: the
        on-disk YAML when available (the same hash matimo_approve_tool signs),
        otherwise the serialized definition.
        """
        if tool.definition_path:
            try:
                content = Path(tool.definition_path).read_text(encoding="utf-8")
                return hashlib.sha256(content.encode("utf-8")).hexdigest()
            except OSError:
                pass
        return hashlib.sha256(tool.model_dump_json().encode("utf-8")).hexdigest()

    def _evaluate_untrusted_reload(self, tool: ToolDefinition) -> PolicyDecision:
        """
        Decide policy for an untrusted tool during reload(): use the looser
        can_reload() gate for an already-legitimately-approved tool, otherwise
        fall back to can_create()'s stricter "new proposal" gate. can_reload is
        optional on PolicyEngine, so third-party engines that don't implement it
        always fall back to can_create.
        """
        context = PolicyContext()
        can_reload = getattr(self._policy, "can_reload", None)
        if can_reload is not None and self._is_legitimately_approved(tool):
            return can_reload(context, tool)  # type: ignore[no-any-return]
        return self._policy.can_create(context, tool)

    async def _resolve_hitl(
        self,
        decision: PolicyPendingApproval,
        tool: ToolDefinition,
        context: PolicyContext,
    ) -> bool:
        """
        Resolve a quarantined tool. Mirrors #resolveHITL in matimo-instance.ts:
        1. A matching signed approval in the manifest lets the tool through.
        2. Otherwise ask the HITL callback; an approval is recorded in the manifest.
        3. No callback, fail closed.
        """
        import asyncio

        from matimo.policy.types import HITLRequest

        approval_hash = self._definition_hash(tool)
        if self._is_quarantine_pre_approved(tool):
            self._emit_quarantine_outcome(tool.name, approved=True)
            return True

        if self._on_hitl is None:
            self._logger.warn(f"Tool '{tool.name}' requires HITL approval but no on_hitl callback is set, denying")
            self._emit_quarantine_outcome(tool.name, approved=False)
            return False

        event: dict[str, Any] = {
            "type": "tool:quarantined",
            "tool_name": tool.name,
            "risk_level": decision.risk_level.value,
            "reason": decision.reason,
            "timestamp": _now(),
        }
        if context.environment is not None:
            event["environment"] = context.environment
        self._emit_event(event)

        request = HITLRequest(
            tool_name=tool.name,
            risk_level=decision.risk_level,
            reason=decision.reason,
            environment=context.environment,
            agent_id=context.agent_id,
            tool_definition=tool.model_dump(exclude={"_definition_path"}),
        )

        if self._hitl_timeout_ms is not None:
            timeout_s = self._hitl_timeout_ms / 1000.0
            try:
                approved = await asyncio.wait_for(self._on_hitl(request), timeout=timeout_s)
            except TimeoutError:
                self._logger.warn(
                    f"HITL callback timed out after {self._hitl_timeout_ms}ms for tool '{tool.name}', auto-rejecting"
                )
                approved = False
        else:
            approved = await self._on_hitl(request)

        if approved and self._approval_manifest is not None:
            self._approval_manifest.approve(tool.name, approval_hash)

        self._emit_quarantine_outcome(tool.name, approved=approved)
        return approved

    def _emit_quarantine_outcome(self, tool_name: str, *, approved: bool) -> None:
        """Every quarantine ends in one of these events, as in TypeScript's execute()."""
        self._emit_event(
            {
                "type": "tool:quarantine_approved" if approved else "tool:quarantine_rejected",
                "tool_name": tool_name,
                "timestamp": _now(),
            }
        )

    def _assert_approval_not_voided(
        self, tool: ToolDefinition, ctx: PolicyContext
    ) -> None:
        """
        Approval-integrity check: an untrusted (agent-created) tool
        claiming ``status: approved`` may only run while its current
        on-disk YAML matches a signed approval record. Editing the
        definition after approval voids that approval, and neither HITL
        quarantine nor the per-call prompt may resurrect it: it must go
        through matimo_approve_tool again (admin, not the creator).
        This also covers a tool loaded at init() from an already-edited
        file, which never passes through reload() validation. Mirrors
        #assertApprovalNotVoided() in the TypeScript SDK.
        """
        voided = self._voided_approval_reason(tool)
        if voided is None:
            return
        self._emit_event({
            "type": "tool:execution_denied",
            "tool_name": tool.name,
            "reason": voided,
            "agent_id": ctx.agent_id,
            "timestamp": _now(),
        })
        raise MatimoError(
            f"Policy denied execution of '{tool.name}': {voided}",
            ErrorCode.POLICY_DENIED,
            {
                "tool_name": tool.name,
                "reason": voided,
                **denial_details(
                    DenialInput(
                        code=denial_code_for_policy_reason(voided),
                        tool=tool.name,
                        reason=voided,
                    )
                ),
            },
        )

    async def _gate_undo_code(
        self,
        tool: ToolDefinition,
        record: dict[str, Any],
        *,
        context: PolicyContext | None = None,
        approved: bool = False,
        on_approval: ApprovalCallback | None = None,
        credentials: dict[str, str] | None = None,
    ) -> dict[str, Any] | None:
        """
        Gate an ``undo.code`` hook exactly as execute() gates the tool
        that declared it: voided-approval integrity, policy, HITL
        quarantine, and per-call approval. Returns the shadow decision
        when shadow enforcement withholds the undo, otherwise None.
        Mirrors #gateUndoCode() in the TypeScript SDK.
        """
        ctx = context or PolicyContext()
        params: dict[str, Any] = record["params"]
        self._assert_approval_not_voided(tool, ctx)
        decision = self._policy.can_execute(ctx, tool)
        requires_approval, approval_bypassed = self._approval_gate(
            tool,
            params,
            skip_prompt=approved,
            environment=ctx.environment,
        )
        if self.get_enforcement() == "shadow":
            if isinstance(decision, PolicyDenied):
                policy_decision = "denied"
                policy_reason: str | None = decision.reason
                risk_level = decision.risk_level or classify_execution_risk(tool)
            elif isinstance(decision, PolicyPendingApproval):
                policy_decision = "pending_approval"
                policy_reason = decision.reason
                risk_level = decision.risk_level
            else:
                policy_decision = "allowed"
                policy_reason = None
                risk_level = classify_execution_risk(tool)
            shadow_decision = classify_shadow_decision(
                tool_name=tool.name,
                risk_level=risk_level,
                params=params,
                policy_decision=policy_decision,  # type: ignore[arg-type]
                policy_reason=policy_reason,
                quarantine_pre_approved=(
                    isinstance(decision, PolicyPendingApproval)
                    and self._is_quarantine_pre_approved(tool)
                ),
                requires_approval=requires_approval,
                approval_bypassed=approval_bypassed,
            )
            self._emit_shadow_decision(shadow_decision, ctx)
            return None if shadow_decision["executed"] else shadow_decision
        if isinstance(decision, PolicyDenied):
            self._emit_event({
                "type": "tool:execution_denied",
                "tool_name": tool.name,
                "reason": decision.reason,
                "agent_id": ctx.agent_id,
                "timestamp": _now(),
            })
            raise MatimoError(
                f"Policy denied execution of '{tool.name}': {decision.reason}",
                ErrorCode.POLICY_DENIED,
                {
                    "tool_name": tool.name,
                    "reason": decision.reason,
                    **denial_details(
                        DenialInput(
                            code=denial_code_for_policy_reason(decision.reason),
                            tool=tool.name,
                            reason=decision.reason,
                        )
                    ),
                },
            )
        if isinstance(decision, PolicyPendingApproval):
            hitl_approved = await self._resolve_hitl(decision, tool, ctx)
            if not hitl_approved:
                raise MatimoError(
                    f"Human approval denied for tool '{tool.name}'",
                    ErrorCode.POLICY_DENIED,
                    {
                        "tool_name": tool.name,
                        "reason": decision.reason,
                        **denial_details(
                            DenialInput(
                                code="quarantine_denied",
                                tool=tool.name,
                                reason=decision.reason,
                            )
                        ),
                    },
                )
        undo = tool.undo
        description = f"Undo {tool.name}"
        if undo is not None and undo.description:
            description = f"{description}: {undo.description}"
        await self._require_call_approval(
            tool,
            params,
            context,
            skip_prompt=approved,
            on_approval=on_approval,
            credentials=credentials,
            decision_risk=decision.risk_level
            if isinstance(decision, PolicyPendingApproval)
            else None,
            description=description,
            approval_params={"params": params, "result": record["result"]},
            include_preview=False,
        )
        return None

    async def _require_call_approval(
        self,
        tool: ToolDefinition,
        params: dict[str, Any],
        context: PolicyContext | None,
        *,
        skip_prompt: bool,
        on_approval: ApprovalCallback | None = None,
        trusted_approval: TrustedApproval | None = None,
        decision_risk: Any = None,  # noqa: ANN401 - RiskLevel | None
        credentials: dict[str, str] | None = None,
        description: str | None = None,
        approval_params: dict[str, Any] | None = None,
        include_preview: bool = True,
    ) -> None:
        """
        Per-call approval for tools that declare `requires_approval` or whose
        command/SQL contains a destructive keyword. Mirrors the approval step
        in MatimoInstance.execute().

        Waiver strict mode (B4): in "secure" governance (the default) or
        production, per-call waivers cannot bypass the gate, neither
        `approved=True` nor a caller-supplied `on_approval` that could
        simply approve itself. Only the host-configured path decides:
        instance `on_approval`, the global handler, operator pre-approval,
        or a host integration's internal trusted channel (MCP elicitation /
        trust_client_approval, framework confirmation). The explicit escape
        is "legacy" governance outside production. With no approver the
        call fails closed.
        """
        handler = self._approval_handler
        # Some calls (execute with a shell) always need a human, whatever the YAML,
        # the pre-approval settings or the caller's `approved` flag say.
        mandatory_human = tool.name in NEVER_PRE_APPROVED_TOOLS or (
            requires_mandatory_human_approval(tool.name, params)
        )
        if not mandatory_human and not handler.requires_approval(
            definition_requires_approval(tool, self.get_governance_mode()),
            _approval_scan_content(tool, params),
        ):
            return
        environment = context.environment if context else None
        waiver_strict = is_waiver_strict_mode(self.get_governance_mode(), environment)
        if waiver_strict and (skip_prompt or on_approval is not None):
            self._logger.warn(
                f"Ignoring per-call approval waiver for '{tool.name}': waiver "
                f"strict mode ({self.get_governance_mode()} governance"
                + (f", environment '{environment}'" if environment else "")
                + ") requires the host-configured approver"
            )
        # Only a genuine TrustedApproval counts. Duck-typed lookalikes
        # (dicts, objects with an ``approved`` attribute) passed through
        # public options are forged channels: ignore them, fail-closed.
        if trusted_approval is not None and not isinstance(
            trusted_approval, TrustedApproval
        ):
            self._logger.warn(
                f"Ignoring forged trusted-approval value for '{tool.name}': "
                "not a TrustedApproval"
            )
            trusted_approval = None
        trusted_skip = bool(trusted_approval and trusted_approval.approved is True)
        if (
            (trusted_skip or (skip_prompt and not waiver_strict))
            and not mandatory_human
        ) or handler.is_pre_approved(tool.name, params):
            return

        agent_id = context.agent_id if context else None
        trusted_callback = (
            trusted_approval.on_approval
            if trusted_approval and callable(trusted_approval.on_approval)
            else None
        )
        callback = (
            trusted_callback
            or (None if waiver_strict else on_approval)
            or self._on_approval
            or handler.get_approval_callback()
        )
        try:
            if callback is None:
                raise MatimoError(
                    f"Destructive operation requires approval: {tool.name}",
                    ErrorCode.EXECUTION_FAILED,
                    {
                        "tool_name": tool.name,
                        "hint": "Pass on_approval to Matimo.init() (or "
                        "matimo.set_approval_callback()) to have a human decide, or "
                        "pre-approve trusted tools with MATIMO_APPROVED_PATTERNS",
                        **denial_details(
                            DenialInput(
                                code="approval_unavailable",
                                tool=tool.name,
                                reason=(
                                    f"Destructive operation requires approval: {tool.name}"
                                ),
                            )
                        ),
                    },
                )
            # Approver routing matches on risk and drops the requester from
            # every tier, so both must travel with the request: risk from
            # the tool definition, raised (never lowered) by any
            # policy-decision risk; requester from the call's context.
            risk = classify_execution_risk(tool)
            if decision_risk is not None:
                risk = max_risk(risk, decision_risk)
            metadata = (context.metadata if context else None) or {}
            metadata_requester = metadata.get("requester_id") or metadata.get("requesterId")
            # Approvers decide on the diff, not raw params. A declared
            # preview that fails to compute blocks the call: approving
            # blind is worse than not approving.
            preview = (
                await self.preview(tool.name, params, context=context, credentials=credentials)
                if tool.preview is not None and include_preview
                else None
            )
            request = ApprovalRequest(
                tool_name=tool.name,
                description=description if description is not None else tool.description,
                params=approval_params if approval_params is not None else params,
                risk_level=risk,
                requester_id=agent_id
                or (metadata_requester if isinstance(metadata_requester, str) else None),
                environment=environment,
                preview=preview,
            )
            decision = await handler.request_approval_decision(request, callback)
            if not decision:
                raise MatimoError(
                    f"Operation rejected by approval handler: {tool.name}",
                    ErrorCode.EXECUTION_FAILED,
                    {
                        "tool_name": tool.name,
                        "message": "User or policy rejected the operation",
                        **denial_details(
                            DenialInput(
                                code="approval_denied",
                                tool=tool.name,
                                reason=(
                                    f"Operation rejected by approval handler: {tool.name}"
                                ),
                            )
                        ),
                    },
                )
        except MatimoError as error:
            # Includes a callback that cannot ask anyone (e.g. an MCP client
            # without elicitation), audited as a denial, as in TS.
            self._emit_event(
                {
                    "type": "tool:approval_denied",
                    "tool_name": tool.name,
                    "reason": str(error),
                    "agent_id": agent_id,
                    "timestamp": _now(),
                }
            )
            raise

        granted: dict[str, Any] = {
            "type": "tool:approval_granted",
            "tool_name": tool.name,
            "agent_id": agent_id,
            "timestamp": _now(),
        }
        if decision.approver_id:
            granted["approver_id"] = decision.approver_id
        self._emit_event(granted)
        self._logger.info(f"Destructive operation approved: {tool.name}")

    def _emit_event(self, event_dict: dict[str, Any]) -> None:
        """Emit an audit event to the handler and audit sink, if configured."""
        if self._on_event is not None:
            try:
                self._on_event(event_dict)  # type: ignore[arg-type]
            except Exception as exc:
                logger.debug("Event handler raised: %s", exc)
        if self._audit_sink is not None:
            try:
                self._audit_sink.write(event_dict)
            except Exception as exc:
                self._logger.warn(f"Audit sink failed to record {event_dict.get('type')}: {exc}")

    @staticmethod
    def _build_policy_engine(
        policy: PolicyEngine | None,
        policy_config: PolicyConfig | None,
        policy_file: str | None,
        trusted_paths: list[str] | None,
        untrusted_paths: list[str] | None,
    ) -> PolicyEngine:
        if policy is not None:
            return policy
        if policy_file is not None:
            from matimo.policy.policy_loader import load_policy_from_file

            return load_policy_from_file(
                policy_file,
                trusted_paths=trusted_paths,
                untrusted_paths=untrusted_paths,
            )
        return DefaultPolicyEngine(
            config=policy_config,
            trusted_paths=trusted_paths,
            untrusted_paths=untrusted_paths,
        )


def _approval_scan_content(tool: ToolDefinition, params: dict[str, Any]) -> str | None:
    """
    The text scanned for destructive keywords. Mirrors execute() in
    matimo-instance.ts: a command tool's `command` param, else a `sql` param,
    else (only with MATIMO_APPROVAL_SCAN_ALL_PARAMS=true) every string param.
    """
    command = params.get("command")
    if tool.execution.type == "command" and isinstance(command, str):
        return command
    sql = params.get("sql")
    if isinstance(sql, str):
        return sql
    if os.environ.get("MATIMO_APPROVAL_SCAN_ALL_PARAMS") == "true":
        parts = [v for v in params.values() if isinstance(v, str)]
        return " ".join(parts) if parts else None
    return None


# ---------------------------------------------------------------------------
# Module-level convenience namespace (mirrors `export const matimo = { init }`)
# ---------------------------------------------------------------------------


class _MatimoNamespace:
    """Mirrors the `matimo` export from TypeScript: `matimo.init()`."""

    @staticmethod
    async def init(
        tool_paths: str | list[str] | None = None,
        **kwargs: Any,  # noqa: ANN401, forwarded unchanged to Matimo.init
    ) -> Matimo:
        return await Matimo.init(tool_paths, **kwargs)


matimo = _MatimoNamespace()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _now() -> str:
    from datetime import datetime

    return datetime.now(UTC).isoformat()
