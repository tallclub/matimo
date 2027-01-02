"""
Evidence bundle + OpenTelemetry span mapping come from
conformance/audit/evidence-otel.json, which the TS SDK asserts too.
"""

from __future__ import annotations

import copy
import json
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from matimo import (
    AuditLogVerification,
    JsonlFileSink,
    OtelAuditSink,
    build_evidence_bundle,
    event_to_span,
    evidence_to_csv,
    export_evidence_bundle,
    read_audit_log,
    verify_evidence_bundle,
)

_SPEC: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "audit" / "evidence-otel.json").read_text(encoding="utf-8")
)


def _bundle() -> dict[str, Any]:
    return build_evidence_bundle(
        copy.deepcopy(_SPEC["entries"]),
        AuditLogVerification(True, 3),
        exported_at=_SPEC["exportedAt"],
        metadata=copy.deepcopy(_SPEC["metadata"]),
    )


def test_bundle_matches_conformance_fixture() -> None:
    bundle = _bundle()
    assert bundle == _SPEC["expectedBundle"]
    assert bundle["metadata"]["apiKey"] == "[REDACTED]"
    assert verify_evidence_bundle(bundle).valid


def test_csv_matches_conformance_fixture() -> None:
    assert evidence_to_csv(_bundle()) == _SPEC["expectedCsv"]


def test_span_mapping_matches_conformance_fixture() -> None:
    for case in _SPEC["spanCases"]:
        assert asdict(event_to_span(case["event"])) == case["expected"]


def test_export_and_verify_round_trip(tmp_path: Path) -> None:
    log = tmp_path / "audit.jsonl"
    sink = JsonlFileSink(log)
    sink.write(
        {
            "type": "tool:executed",
            "tool_name": "read",
            "trace_id": "t-1",
            "duration_ms": 3,
            "success": True,
            "risk_level": "low",
            "timestamp": "2026-09-30T10:00:00.000Z",
        }
    )
    sink.write(
        {
            "type": "tool:approval_denied",
            "tool_name": "edit",
            "reason": 'no, "quoted"',
            "timestamp": "2026-09-30T10:00:01.000Z",
        }
    )
    out = tmp_path / "nested" / "evidence.json"
    bundle = export_evidence_bundle(log, out, metadata={"ticket": "SEC-1"})
    assert bundle["verification"]["valid"] is True
    assert bundle["verification"]["entries"] == 2
    assert bundle["verification"]["anchored"] is True
    assert bundle["verification"]["anchorEntries"] == 2
    assert bundle["summary"]["tools"] == ["edit", "read"]
    assert verify_evidence_bundle(out).valid
    assert read_audit_log(log) == bundle["entries"]
    assert '"quoted"' not in evidence_to_csv(bundle)  # reason is not a CSV column


def test_tampered_bundle_is_detected() -> None:
    bundle = _bundle()
    bundle["entries"][0]["event"]["toolName"] = "other_tool"
    result = verify_evidence_bundle(bundle)
    assert not result.valid and result.reason == "hash does not match the entry"

    bundle = _bundle()
    bundle["summary"]["tools"] = ["forged"]
    assert verify_evidence_bundle(bundle).reason == "summary does not match the entries"

    bundle = _bundle()
    bundle["metadata"]["exporter"] = "forged"
    assert verify_evidence_bundle(bundle).reason == "bundleHash does not match the bundle"

    bundle = _bundle()
    bundle["entries"][1]["seq"] = 9
    assert verify_evidence_bundle(bundle).reason == "expected seq 2, got 9"

    bundle = _bundle()
    bundle["entries"][1]["prevHash"] = "f" * 64
    assert verify_evidence_bundle(bundle).reason == "prevHash does not match the previous entry"

    bundle = _bundle()
    bundle["format"] = "other/9"
    assert verify_evidence_bundle(bundle).reason == "unknown format other/9"


def test_broken_log_still_exports_with_verification_recorded(tmp_path: Path) -> None:
    log = tmp_path / "audit.jsonl"
    sink = JsonlFileSink(log)
    sink.write({"type": "policy:reloaded", "timestamp": "2026-09-30T10:00:00.000Z"})
    lines = log.read_text().replace("policy:reloaded", "tool:executed")
    log.write_text(lines)
    bundle = export_evidence_bundle(log, tmp_path / "evidence.json")
    assert bundle["verification"]["valid"] is False
    assert bundle["verification"]["line"] == 1
    assert not verify_evidence_bundle(bundle).valid


def test_recorded_invalid_verification_fails_even_with_valid_chain() -> None:
    # Anchor mismatch / truncation case: entries chain cleanly and
    # bundleHash is recomputed, but the exporter recorded that the log
    # did not verify. Recomputation must not upgrade that to valid.
    bundle = build_evidence_bundle(
        copy.deepcopy(_SPEC["entries"]),
        AuditLogVerification(
            False,
            2,
            anchored=False,
            anchor_entries=3,
            reason="audit log is shorter than its anchor (tail truncated)",
        ),
    )
    result = verify_evidence_bundle(bundle)
    assert not result.valid
    assert result.reason is not None
    assert "recorded verification is invalid" in result.reason
    assert "tail truncated" in result.reason

    flipped = build_evidence_bundle(
        copy.deepcopy(_SPEC["entries"]),
        AuditLogVerification(False, 3),
    )
    assert not verify_evidence_bundle(flipped).valid


def test_empty_log_and_malformed_log(tmp_path: Path) -> None:
    log = tmp_path / "audit.jsonl"
    log.write_text("\n")
    bundle = export_evidence_bundle(log, tmp_path / "evidence.json")
    assert bundle["summary"]["entries"] == 0
    assert bundle["summary"]["chainHead"] == "0" * 64
    assert "firstTimestamp" not in bundle["summary"]
    assert verify_evidence_bundle(bundle).valid

    log.write_text("not json\n")
    with pytest.raises(ValueError, match="line 1 is not valid JSON"):
        export_evidence_bundle(log, tmp_path / "evidence.json")

    bad = tmp_path / "bad.json"
    bad.write_text("{nope")
    result = verify_evidence_bundle(bad)
    assert not result.valid and result.reason == "not valid JSON"


class _FakeSpan:
    def __init__(self) -> None:
        self.ended = False
        self.status: Any = None

    def set_status(self, status: Any) -> None:  # noqa: ANN401
        self.status = status

    def end(self) -> None:
        self.ended = True


class _FakeTracer:
    def __init__(self) -> None:
        self.spans: list[tuple[str, dict[str, Any], _FakeSpan]] = []

    def start_span(self, name: str, attributes: dict[str, Any]) -> _FakeSpan:
        span = _FakeSpan()
        self.spans.append((name, attributes, span))
        return span


def test_otel_sink_emits_span_per_event() -> None:
    tracer = _FakeTracer()
    sink = OtelAuditSink(tracer)
    sink.write(_SPEC["spanCases"][0]["event"])
    sink.write(_SPEC["spanCases"][2]["event"])
    assert [name for name, _, _ in tracer.spans] == [
        "matimo.tool:executed",
        "matimo.tool:approval_denied",
    ]
    assert tracer.spans[0][1]["gen_ai.tool.name"] == "slack_send_message"
    assert all(span.ended for _, _, span in tracer.spans)


def test_otel_sink_without_opentelemetry_installed_still_ends_span(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The fake span has set_status; with no opentelemetry-api importable the
    # sink must not fail and must still end the span.
    import builtins

    real_import = builtins.__import__

    def blocked(name: str, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        if name.startswith("opentelemetry"):
            raise ImportError("blocked for test")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", blocked)
    tracer = _FakeTracer()
    OtelAuditSink(tracer).write(_SPEC["spanCases"][0]["event"])
    assert tracer.spans[0][2].ended
    assert tracer.spans[0][2].status is None


def test_event_to_span_redacts_and_skips_non_scalars() -> None:
    data = event_to_span(
        {
            "type": "tool:executed",
            "toolName": "read",
            "success": False,
            "violations": [{"rule": "x"}],
            "timestamp": "2026-09-30T10:00:00.000Z",
        }
    )
    assert data.status == "error"  # success False
    assert "matimo.violations" not in data.attributes
    assert event_to_span({"nope": 1}).name == "matimo.unknown"


def test_otel_sink_span_without_set_status() -> None:
    class BareSpan:
        ended = False

        def end(self) -> None:
            self.ended = True

    class BareTracer:
        def __init__(self) -> None:
            self.span = BareSpan()

        def start_span(self, name: str, attributes: dict[str, Any]) -> BareSpan:
            return self.span

    tracer = BareTracer()
    OtelAuditSink(tracer).write(_SPEC["spanCases"][0]["event"])
    assert tracer.span.ended
