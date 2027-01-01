"""
Policy simulator / replay.
Mirrors: packages/core/src/policy/simulator.ts

Replays recorded tool calls against a candidate policy and reports, per
call, what the candidate policy *would* have done — allow it, require a
human approval, or block it — plus the diff against the decision that was
recorded at the time. It NEVER executes a tool, never asks a human, and
reads no environment variables: the same input always produces the same
report, in this SDK and in the TypeScript SDK
(conformance/policy/policy-simulator.json).

The gate order mirrors Matimo.execute():
  1. unknown tool            -> would_block (gate: unknown_tool)
  2. policy can_execute deny -> would_block (gate: policy)
  3. HITL quarantine         -> would_require_approval (gate: hitl)
  4. per-call approval       -> would_require_approval (gate: approval)
     (mandatory human approval, requires_approval / secure-mode default,
     or a destructive keyword in the scanned command/SQL content)
  5. otherwise               -> would_allow (gate: none)

Deliberately not modelled, because they are runtime state rather than
policy: MATIMO_AUTO_APPROVE / MATIMO_APPROVED_PATTERNS pre-approvals, the
approval manifest, HITL/approval callbacks and their answers, and
MATIMO_APPROVAL_SCAN_ALL_PARAMS (pass ``scan_all_params=True`` instead).
"would_require_approval" therefore means "a human decision or a
pre-approval would be needed", not "a human would say no".

Input formats (parse_recorded_calls):
  - recorded calls, as a JSON array, a ``{"calls": [...]}`` object, one
    object, or JSONL (one object per line). Each call embeds its tool
    definition (``tool``) or names one (``toolName`` / ``tool_name``) to
    resolve against the ``tools`` argument, and may carry ``params``,
    ``context`` ({agentId, environment, roles}), ``timestamp`` and
    ``recordedDecision`` (would_allow | would_require_approval | would_block).
  - audit logs: JsonlFileSink lines (``{seq, prevHash, event, hash}``) or
    bare audit events, camelCase (TypeScript) or snake_case (Python).
    Audit events carry no params or tool definition, so tools must be
    supplied via ``tools``, and keyword scanning cannot run for them.
    Approval/quarantine marker events annotate the next terminal event
    for the same tool instead of becoming calls of their own.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import ValidationError

from matimo.approval.handler import (
    DEFAULT_DESTRUCTIVE_KEYWORDS,
    definition_requires_approval,
    requires_mandatory_human_approval,
)
from matimo.core.models import PolicyContext, ToolDefinition
from matimo.policy.default_policy import DefaultPolicyEngine, PolicyEngine
from matimo.policy.risk_classifier import classify_execution_risk
from matimo.policy.types import GovernanceMode, PolicyConfig, RiskLevel

SimulationOutcome = Literal["would_allow", "would_require_approval", "would_block"]
"""What the candidate policy would have done with a recorded call."""

SimulationGate = Literal["none", "policy", "hitl", "approval", "unknown_tool"]
"""Which gate produced the outcome, in execute() order."""


@dataclass
class RecordedCall:
    """One recorded tool call to replay."""

    tool: ToolDefinition | None = None
    """Embedded tool definition. Takes precedence over ``tool_name`` lookup."""
    tool_name: str | None = None
    """Tool name, resolved against the ``tools`` argument when ``tool`` is absent."""
    params: dict[str, Any] = field(default_factory=dict)
    """Recorded call parameters (scanned for destructive keywords)."""
    context: PolicyContext | None = None
    """Recorded caller context (environment, roles, agent_id)."""
    recorded_decision: SimulationOutcome | None = None
    """The decision recorded when the call originally ran, if known."""
    timestamp: str | None = None
    """When the call was recorded (carried through, never interpreted)."""


@dataclass
class SimulationResult:
    index: int
    """0-based position of the call in the input."""
    tool_name: str
    outcome: SimulationOutcome
    gate: SimulationGate
    reason: str
    risk_level: RiskLevel | None
    """Execution risk of the tool, or None when the tool is unknown."""
    recorded_decision: SimulationOutcome | None
    changed: bool | None
    """True/False when a recorded decision exists, else None."""

    def to_dict(self) -> dict[str, Any]:
        return {
            "index": self.index,
            "tool_name": self.tool_name,
            "outcome": self.outcome,
            "gate": self.gate,
            "reason": self.reason,
            "risk_level": self.risk_level.value if self.risk_level else None,
            "recorded_decision": self.recorded_decision,
            "changed": self.changed,
        }


@dataclass
class SimulationSummary:
    total: int
    would_allow: int
    would_require_approval: int
    would_block: int
    changed: int
    unchanged: int
    without_recorded_decision: int

    def to_dict(self) -> dict[str, int]:
        return {
            "total": self.total,
            "would_allow": self.would_allow,
            "would_require_approval": self.would_require_approval,
            "would_block": self.would_block,
            "changed": self.changed,
            "unchanged": self.unchanged,
            "without_recorded_decision": self.without_recorded_decision,
        }


@dataclass
class SimulationReport:
    results: list[SimulationResult]
    summary: SimulationSummary

    def to_dict(self) -> dict[str, Any]:
        """The canonical JSON shape shared with the TypeScript SDK."""
        return {
            "results": [r.to_dict() for r in self.results],
            "summary": self.summary.to_dict(),
        }


# PolicyConfig keys as written in policy.yaml / the TypeScript SDK.
_POLICY_CAMEL_TO_SNAKE: dict[str, str] = {
    "allowedDomains": "allowed_domains",
    "allowedCredentials": "allowed_credentials",
    "allowedHttpMethods": "allowed_http_methods",
    "allowCommandTools": "allow_command_tools",
    "allowFunctionTools": "allow_function_tools",
    "protectedNamespaces": "protected_namespaces",
    "enableHITL": "enable_hitl",
    "quarantineRiskLevels": "quarantine_risk_levels",
    "hitlMinRiskLevel": "hitl_min_risk_level",
    "approvalTtlSeconds": "approval_ttl_seconds",
    "governanceMode": "governance_mode",
}


def _coerce_policy_config(policy: PolicyConfig | Mapping[str, Any] | None) -> PolicyConfig | None:
    if policy is None or isinstance(policy, PolicyConfig):
        return policy
    normalised = {_POLICY_CAMEL_TO_SNAKE.get(k, k): v for k, v in policy.items()}
    return PolicyConfig.model_validate(normalised)


def simulate_policy(
    calls: Sequence[RecordedCall | Mapping[str, Any]],
    policy: PolicyConfig | Mapping[str, Any] | None = None,
    *,
    engine: PolicyEngine | None = None,
    tools: Sequence[ToolDefinition] | Mapping[str, ToolDefinition] | None = None,
    governance_mode: GovernanceMode | None = None,
    scan_all_params: bool = False,
) -> SimulationReport:
    """
    Replay recorded calls against a candidate policy. Pure: executes
    nothing, asks nobody, reads no environment.

    ``policy`` is the candidate PolicyConfig (or a dict with policy.yaml /
    TypeScript camelCase keys); ignored when ``engine`` is given.
    ``governance_mode`` defaults to the candidate policy's governance mode,
    else "secure" — as in execute(). ``scan_all_params`` scans every string
    param for destructive keywords, as MATIMO_APPROVAL_SCAN_ALL_PARAMS=true
    does at runtime; by default only a command tool's ``command`` param and
    any ``sql`` param are scanned. Calls may be RecordedCall objects or
    plain dicts in the recorded-call format.
    """
    config = _coerce_policy_config(policy)
    resolved_engine: PolicyEngine = engine or DefaultPolicyEngine(config=config)
    if governance_mode is None:
        governance_mode = config.governance_mode if config else None
    if governance_mode is None and isinstance(resolved_engine, DefaultPolicyEngine):
        governance_mode = resolved_engine.config.governance_mode
    resolved_governance: GovernanceMode = governance_mode or "secure"
    tools_by_name = _index_tools(tools)

    parsed_calls = [
        call if isinstance(call, RecordedCall) else _parse_recorded_call(call, i) for i, call in enumerate(calls)
    ]
    results = [
        _simulate_call(call, i, resolved_engine, tools_by_name, resolved_governance, scan_all_params)
        for i, call in enumerate(parsed_calls)
    ]
    summary = SimulationSummary(
        total=len(results),
        would_allow=sum(1 for r in results if r.outcome == "would_allow"),
        would_require_approval=sum(1 for r in results if r.outcome == "would_require_approval"),
        would_block=sum(1 for r in results if r.outcome == "would_block"),
        changed=sum(1 for r in results if r.changed is True),
        unchanged=sum(1 for r in results if r.changed is False),
        without_recorded_decision=sum(1 for r in results if r.changed is None),
    )
    return SimulationReport(results=results, summary=summary)


def _simulate_call(
    call: RecordedCall,
    index: int,
    engine: PolicyEngine,
    tools_by_name: dict[str, ToolDefinition],
    governance_mode: GovernanceMode,
    scan_all_params: bool,
) -> SimulationResult:
    tool_name = call.tool.name if call.tool else (call.tool_name or "")

    def finish(
        outcome: SimulationOutcome,
        gate: SimulationGate,
        reason: str,
        risk_level: RiskLevel | None,
    ) -> SimulationResult:
        return SimulationResult(
            index=index,
            tool_name=tool_name,
            outcome=outcome,
            gate=gate,
            reason=reason,
            risk_level=risk_level,
            recorded_decision=call.recorded_decision,
            changed=(None if call.recorded_decision is None else call.recorded_decision != outcome),
        )

    tool = call.tool or tools_by_name.get(tool_name)
    if tool is None:
        return finish(
            "would_block",
            "unknown_tool",
            f'Tool "{tool_name}" not found in the supplied tool definitions',
            None,
        )
    risk_level = classify_execution_risk(tool)
    decision = engine.can_execute(call.context or PolicyContext(), tool)
    if decision.allowed is False:
        return finish("would_block", "policy", decision.reason, decision.risk_level or risk_level)
    if decision.allowed == "pending_approval":
        return finish("would_require_approval", "hitl", decision.reason, decision.risk_level)
    if requires_mandatory_human_approval(tool.name, call.params):
        return finish(
            "would_require_approval",
            "approval",
            "Mandatory human approval: execute with a shell always needs a human decision",
            risk_level,
        )
    if definition_requires_approval(tool, governance_mode):
        return finish(
            "would_require_approval",
            "approval",
            "Tool definition requires approval (requires_approval or secure-mode default)",
            risk_level,
        )
    scan_content = _approval_scan_content(tool, call.params, scan_all_params)
    if scan_content is not None and _contains_destructive_keyword(scan_content):
        return finish(
            "would_require_approval",
            "approval",
            "Scanned content contains a destructive keyword",
            risk_level,
        )
    return finish(
        "would_allow",
        "none",
        "Allowed by the candidate policy; no approval required",
        risk_level,
    )


def _approval_scan_content(tool: ToolDefinition, params: dict[str, Any], scan_all_params: bool) -> str | None:
    """The text scanned for destructive keywords, mirroring execute()."""
    command = params.get("command")
    if tool.execution.type == "command" and isinstance(command, str):
        return command
    sql = params.get("sql")
    if isinstance(sql, str):
        return sql
    if scan_all_params:
        parts = [v for v in params.values() if isinstance(v, str)]
        return " ".join(parts) if parts else None
    return None


def _contains_destructive_keyword(content: str) -> bool:
    upper = content.upper()
    return any(keyword in upper for keyword in DEFAULT_DESTRUCTIVE_KEYWORDS)


def _index_tools(
    tools: Sequence[ToolDefinition] | Mapping[str, ToolDefinition] | None,
) -> dict[str, ToolDefinition]:
    by_name: dict[str, ToolDefinition] = {}
    if not tools:
        return by_name
    tool_list = list(tools.values()) if isinstance(tools, Mapping) else list(tools)
    for tool in tool_list:
        if tool.name in by_name:
            raise ValueError(f'Duplicate tool definition for "{tool.name}"')
        by_name[tool.name] = tool
    return by_name


def format_simulation_report(report: SimulationReport) -> str:
    """Human-readable report. Byte-identical to the TypeScript formatter."""
    s = report.summary
    lines = [
        f"Policy simulation: {s.total} call(s) — would_allow {s.would_allow}, "
        f"would_require_approval {s.would_require_approval}, "
        f"would_block {s.would_block}; changed {s.changed}, "
        f"unchanged {s.unchanged}, "
        f"no recorded decision {s.without_recorded_decision}"
    ]
    for r in report.results:
        if r.recorded_decision is None:
            recorded = "no recorded decision"
        else:
            recorded = f"recorded {r.recorded_decision}" + (", changed" if r.changed else "")
        lines.append(f"#{r.index + 1} {r.tool_name}: {r.outcome} ({recorded}, gate {r.gate}) — {r.reason}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------

_RECORDED_DECISION_ALIASES: dict[str, SimulationOutcome] = {
    "would_allow": "would_allow",
    "allowed": "would_allow",
    "allow": "would_allow",
    "would_require_approval": "would_require_approval",
    "pending_approval": "would_require_approval",
    "approval_required": "would_require_approval",
    "would_block": "would_block",
    "blocked": "would_block",
    "denied": "would_block",
    "deny": "would_block",
}


def parse_recorded_calls(text: str) -> list[RecordedCall]:
    """
    Parse recorded calls (or an audit log) from text: a JSON array, a
    ``{"calls": [...]}`` object, a single call/event object, or JSONL.
    Raises ValueError naming the offending entry on malformed input.
    """
    return _items_to_calls(_parse_items(text, "recorded calls"))


def parse_tool_definitions(text: str) -> list[ToolDefinition]:
    """
    Parse tool definitions from text: a JSON array of definitions, or an
    object mapping tool name to definition.
    """
    trimmed = text.strip()
    if not trimmed:
        return []
    try:
        parsed = json.loads(trimmed)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON in tool definitions: {exc}") from exc
    if isinstance(parsed, list):
        items = parsed
    elif isinstance(parsed, dict):
        items = list(parsed.values())
    else:
        raise ValueError("Tool definitions must be a JSON array or an object mapping name to definition")
    tools = [_parse_tool_definition(item, f"Tool definition {i + 1}") for i, item in enumerate(items)]
    _index_tools(tools)  # duplicate-name check, same error as simulate_policy
    return tools


def _parse_items(text: str, label: str) -> list[Any]:
    trimmed = text.strip()
    if not trimmed:
        return []
    try:
        parsed = json.loads(trimmed)
    except json.JSONDecodeError:
        # Not one JSON document — try JSONL, one object per line.
        items: list[Any] = []
        for i, line in enumerate(line for line in trimmed.split("\n") if line.strip() != ""):
            try:
                items.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid JSON on line {i + 1} of {label}: {exc}") from exc
        return items
    if isinstance(parsed, list):
        return parsed
    if isinstance(parsed, dict):
        calls = parsed.get("calls")
        if isinstance(calls, list):
            return calls
    if isinstance(parsed, dict):
        return [parsed]
    raise ValueError(f"{label} must be a JSON array, object, or JSONL")


def _parse_tool_definition(value: Any, label: str) -> ToolDefinition:  # noqa: ANN401
    try:
        return ToolDefinition.model_validate(value)
    except ValidationError as exc:
        issues = "; ".join(
            f"{'.'.join(str(p) for p in error['loc']) or '(root)'}: {error['msg']}" for error in exc.errors()
        )
        raise ValueError(f"{label} is not a valid tool definition: {issues}") from exc


@dataclass
class _PendingAuditMarker:
    approval: bool
    environment: str | None = None


def _items_to_calls(items: list[Any]) -> list[RecordedCall]:
    calls: list[RecordedCall] = []
    pending: dict[str, _PendingAuditMarker] = {}
    for i, item in enumerate(items):
        event = _audit_event_of(item)
        if event is not None:
            call = _audit_event_to_call(event, pending)
            if call is not None:
                calls.append(call)
        else:
            calls.append(_parse_recorded_call(item, i))
    return calls


def _audit_event_of(item: Any) -> dict[str, Any] | None:  # noqa: ANN401
    """The audit event inside an item, or None when it is a recorded call."""
    if not isinstance(item, dict):
        return None
    event = item.get("event")
    if isinstance(event, dict) and isinstance(event.get("type"), str) and ":" in event["type"]:
        return event
    if isinstance(item.get("type"), str) and ":" in item["type"]:
        return item
    return None


def _string_field(record: Mapping[str, Any], camel: str, snake: str) -> str | None:
    value = record.get(camel, record.get(snake))
    return value if isinstance(value, str) and value != "" else None


def _audit_event_to_call(event: dict[str, Any], pending: dict[str, _PendingAuditMarker]) -> RecordedCall | None:
    tool_name = _string_field(event, "toolName", "tool_name")
    if not tool_name:
        return None
    marker = pending.get(tool_name)
    environment = event.get("environment")
    if not isinstance(environment, str):
        environment = marker.environment if marker else None
    context = PolicyContext(
        agent_id=_string_field(event, "agentId", "agent_id"),
        environment=environment,
    )
    timestamp = event.get("timestamp")
    if not isinstance(timestamp, str):
        timestamp = None

    def terminal(recorded_decision: SimulationOutcome) -> RecordedCall:
        pending.pop(tool_name, None)
        return RecordedCall(
            tool_name=tool_name,
            context=context,
            recorded_decision=recorded_decision,
            timestamp=timestamp,
        )

    event_type = event["type"]
    if event_type in ("tool:approval_granted", "tool:quarantine_approved", "tool:quarantined"):
        pending[tool_name] = _PendingAuditMarker(approval=True, environment=environment)
        return None
    if event_type in ("tool:executed", "tool:execution_failed"):
        # The call ran. A preceding approval/quarantine marker for the same
        # tool means a human decision was needed first.
        return terminal("would_require_approval" if marker and marker.approval else "would_allow")
    if event_type == "tool:execution_denied":
        return terminal("would_block")
    if event_type in ("tool:approval_denied", "tool:quarantine_rejected"):
        return terminal("would_require_approval")
    return None


def _parse_recorded_call(item: Any, index: int) -> RecordedCall:  # noqa: ANN401
    label = f"Recorded call {index + 1}"
    if not isinstance(item, Mapping):
        raise ValueError(f"{label} must be an object")
    call = RecordedCall()
    if item.get("tool") is not None:
        call.tool = _parse_tool_definition(item["tool"], f"{label} tool")
    call.tool_name = _string_field(item, "toolName", "tool_name")
    if call.tool is None and not call.tool_name:
        raise ValueError(f'{label} needs a "tool" definition or a "toolName"')
    if call.tool is not None and call.tool_name and call.tool.name != call.tool_name:
        raise ValueError(f'{label} tool name "{call.tool.name}" does not match toolName "{call.tool_name}"')
    if item.get("params") is not None:
        if not isinstance(item["params"], Mapping):
            raise ValueError(f'{label} "params" must be an object')
        call.params = dict(item["params"])
    if item.get("context") is not None:
        call.context = _parse_context(item["context"], label)
    recorded = item.get("recordedDecision", item.get("recorded_decision"))
    if recorded is not None:
        outcome = _RECORDED_DECISION_ALIASES.get(recorded) if isinstance(recorded, str) else None
        if outcome is None:
            raise ValueError(f"{label} recordedDecision must be would_allow, would_require_approval, or would_block")
        call.recorded_decision = outcome
    if isinstance(item.get("timestamp"), str):
        call.timestamp = item["timestamp"]
    return call


def _parse_context(value: Any, label: str) -> PolicyContext:  # noqa: ANN401
    if not isinstance(value, Mapping):
        raise ValueError(f'{label} "context" must be an object')
    environment = value.get("environment")
    if environment is not None and not isinstance(environment, str):
        raise ValueError(f"{label} context.environment must be a string")
    roles = value.get("roles")
    if roles is not None and (not isinstance(roles, list) or any(not isinstance(r, str) for r in roles)):
        raise ValueError(f"{label} context.roles must be an array of strings")
    metadata = value.get("metadata")
    if metadata is not None and not isinstance(metadata, Mapping):
        raise ValueError(f"{label} context.metadata must be an object")
    return PolicyContext(
        agent_id=_string_field(value, "agentId", "agent_id"),
        environment=environment,
        roles=roles,
        metadata=dict(metadata) if metadata is not None else None,
    )
