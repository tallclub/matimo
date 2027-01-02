#!/usr/bin/env python3
"""
============================================================================
EVIDENCE EXPORT + OPENTELEMETRY — hand an auditor a bundle they can verify
============================================================================

1. Governance events go to two sinks at once: the hash-chained JSONL audit
   log (durable record) and OtelAuditSink (one span per event).
2. export_evidence_bundle packages the log into one JSON document:
   entries, chain verification, summary, bundle hash.
3. verify_evidence_bundle recomputes everything — edit one entry in the
   exported file without recomputing the hashes and verification fails,
   no Matimo install needed to check. Not tamper-proof: the hashes are
   unkeyed, so anyone can edit and recompute them; it is tamper-evident
   only against a bundleHash signed/anchored outside the bundle.
4. evidence_to_csv gives the same entries as a spreadsheet-ready table.

The tracer here is a tiny in-memory fake (labelled) so the example runs with
no collector. In production pass the real one:

    from opentelemetry import trace
    audit_sink=OtelAuditSink(trace.get_tracer("matimo"))

No API keys, no network. Mirrors evidence-otel-demo.ts.

USAGE:
  uv run python native/policy/evidence_otel_demo.py
============================================================================
"""

from __future__ import annotations

import json
import shutil
import tempfile
from dataclasses import asdict
from pathlib import Path
from typing import Any

from matimo import (
    JsonlFileSink,
    OtelAuditSink,
    evidence_to_csv,
    export_evidence_bundle,
    verify_evidence_bundle,
)


class FakeSpan:
    """In-memory span stand-in — NOT OpenTelemetry, just records the calls."""

    def __init__(self, name: str, attributes: dict[str, Any]) -> None:
        self.name = name
        self.attributes = attributes
        self.ended = False

    def end(self) -> None:
        self.ended = True


class FakeTracer:
    """In-memory tracer stand-in; swap for opentelemetry.trace.get_tracer()."""

    def __init__(self) -> None:
        self.spans: list[FakeSpan] = []

    def start_span(self, name: str, attributes: dict[str, Any]) -> FakeSpan:
        span = FakeSpan(name, attributes)
        self.spans.append(span)
        return span


EVENTS: list[dict[str, Any]] = [
    {
        "type": "tool:approval_granted",
        "tool_name": "stripe_create_refund",
        "agent_id": "support-agent",
        "timestamp": "2026-09-30T10:00:00.000Z",
    },
    {
        "type": "tool:executed",
        "tool_name": "stripe_create_refund",
        "agent_id": "support-agent",
        "trace_id": "trace-1",
        "duration_ms": 42,
        "success": True,
        "risk_level": "high",
        "timestamp": "2026-09-30T10:00:01.000Z",
    },
    {
        "type": "tool:approval_denied",
        "tool_name": "github_delete_repo",
        "agent_id": "support-agent",
        "reason": "approver declined",
        "timestamp": "2026-09-30T10:00:02.000Z",
    },
]


def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-evidence-"))
    try:
        log_file = work_dir / "audit.jsonl"
        file_sink = JsonlFileSink(log_file)
        tracer = FakeTracer()
        otel_sink = OtelAuditSink(tracer)

        print("1. Events → audit log + OpenTelemetry spans")
        for event in EVENTS:
            file_sink.write(event)
            otel_sink.write(event)
        for span in tracer.spans:
            print(
                f"   span {span.name:<28} {json.dumps(span.attributes, sort_keys=True)}"
            )

        print("\n2. Export the evidence bundle")
        bundle_file = work_dir / "evidence.json"
        bundle = export_evidence_bundle(
            log_file, bundle_file, metadata={"exporter": "demo", "ticket": "SEC-1"}
        )
        print(f"   summary: {json.dumps(bundle['summary'], sort_keys=True)}")
        print(f"   bundleHash: {bundle['bundleHash']}")

        print("\n3. Verify it (as an auditor would, from the file alone)")
        print(f"   {asdict(verify_evidence_bundle(bundle_file))}")

        print("\n4. Edit one entry (hashes not recomputed) and verify again")
        tampered = json.loads(bundle_file.read_text())
        tampered["entries"][1]["event"]["tool_name"] = "stripe_create_payout"
        tampered_file = work_dir / "tampered.json"
        tampered_file.write_text(json.dumps(tampered))
        print(f"   {asdict(verify_evidence_bundle(tampered_file))}")

        print("\n5. The same entries as CSV")
        print(evidence_to_csv(bundle))
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
