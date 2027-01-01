"""
OpenTelemetry audit sink — Matimo events as spans.

``OtelAuditSink`` is an audit sink (see audit_sink.py) that turns every
governance event into one span on a tracer you supply, so approvals,
denials, quarantines and executions show up in the same trace backend as
the rest of the agent. It depends on no OpenTelemetry package: the tracer
is duck-typed against ``opentelemetry.trace``, so the real API tracer works
as-is and tests can pass a fake. When ``opentelemetry-api`` is installed the
span status is set from its ``Status``/``StatusCode``; otherwise the status
is still recorded in the ``matimo.success`` / ``error.type`` attributes.

.. code-block:: python

    from opentelemetry import trace
    matimo = await Matimo.init(
        audit_sink=OtelAuditSink(trace.get_tracer("matimo")),
    )

Span names are ``matimo.<event type>`` (e.g. ``matimo.tool:executed``).
Attributes follow the OpenTelemetry GenAI semantic conventions where one
exists (``gen_ai.tool.name``, ``error.type``) and ``matimo.*`` otherwise.
Only scalar fields become attributes, and secret-named keys are redacted
before anything reaches the span.

The event→span mapping is shared with the TypeScript SDK
(conformance/audit/evidence-otel.json).

Mirrors: typescript/packages/core/src/policy/otel.ts
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from matimo.policy.audit_sink import REDACTED, is_secret_key

# Event field -> span attribute. Both camelCase (TS) and snake_case (Python)
# keys map: (camelCase field, snake_case field, attribute).
_ATTRIBUTE_MAP: tuple[tuple[str, str, str], ...] = (
    ("toolName", "tool_name", "gen_ai.tool.name"),
    ("skillName", "skill_name", "matimo.skill.name"),
    ("agentId", "agent_id", "matimo.agent.id"),
    ("traceId", "trace_id", "matimo.trace_id"),
    ("durationMs", "duration_ms", "matimo.duration_ms"),
    ("success", "success", "matimo.success"),
    ("riskLevel", "risk_level", "matimo.risk_level"),
    ("errorCode", "error_code", "error.type"),
    ("approvedBy", "approved_by", "matimo.approved_by"),
    ("source", "source", "matimo.source"),
    ("environment", "environment", "matimo.environment"),
    ("loaded", "loaded", "matimo.tools.loaded"),
    ("removed", "removed", "matimo.tools.removed"),
)

_ERROR_EVENT_TYPES = frozenset(
    {
        "tool:execution_failed",
        "tool:execution_denied",
        "tool:approval_denied",
        "tool:quarantine_rejected",
        "tool:rejected",
        "tool:revoked",
    }
)


@dataclass(frozen=True)
class OtelSpanData:
    name: str
    attributes: dict[str, str | int | float | bool]
    """'error' for failed, denied, rejected and revoked events."""
    status: str


def event_to_span(event: dict[str, Any]) -> OtelSpanData:
    """Map one audit event to span name, attributes and status (pure)."""
    raw_type = event.get("type")
    event_type: str = raw_type if isinstance(raw_type, str) else "unknown"
    attributes: dict[str, str | int | float | bool] = {"matimo.event.type": event_type}
    for camel, snake, attribute in _ATTRIBUTE_MAP:
        value = event.get(camel)
        if value is None:
            value = event.get(snake)
        if isinstance(value, (str, int, float, bool)):
            attributes[attribute] = REDACTED if isinstance(value, str) and is_secret_key(camel) else value
    failed = event_type in _ERROR_EVENT_TYPES or event.get("success") is False
    return OtelSpanData(
        name=f"matimo.{event_type}",
        attributes=attributes,
        status="error" if failed else "ok",
    )


class OtelAuditSink:
    """Audit sink emitting one OpenTelemetry span per Matimo event."""

    def __init__(self, tracer: Any) -> None:  # noqa: ANN401
        self._tracer = tracer

    def write(self, event: dict[str, Any]) -> None:
        data = event_to_span(event)
        span = self._tracer.start_span(data.name, attributes=data.attributes)
        try:
            self._set_status(span, data.status)
        finally:
            span.end()

    @staticmethod
    def _set_status(span: Any, status: str) -> None:  # noqa: ANN401
        set_status = getattr(span, "set_status", None)
        if set_status is None:
            return
        try:
            from opentelemetry.trace import Status, StatusCode
        except ImportError:
            return
        set_status(Status(StatusCode.ERROR if status == "error" else StatusCode.OK))
