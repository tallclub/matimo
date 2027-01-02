"""
Evidence export, a JSON bundle of a Matimo audit log (not tamper-proof).

``export_evidence_bundle`` packages the hash-chained JSONL audit log (see
audit_sink.py) into one JSON document a reviewer, auditor or customer can
check without Matimo installed: the entries, the chain verification result,
a summary (event types, tools, time range, chain head) and a ``bundleHash``
over the whole document. ``verify_evidence_bundle`` recomputes the chain and
the bundle hash, so an edit that does not recompute the hashes is detected.

A log whose chain is already broken still exports, the bundle records
``verification.valid: false`` with the first bad line, because evidence of
tampering is still evidence. A line that is not JSON at all cannot be
bundled and raises. Verification of such a bundle fails: recomputing
the chain never upgrades a recorded invalid result (for example an
anchor mismatch or tail truncation, where the bundled entries chain
cleanly) to valid.

Not tamper-proof: the chain and ``bundleHash`` are unkeyed SHA-256, so
anyone who can edit the bundle can also recompute the entry hashes, the
summary and ``bundleHash`` and verification will pass. It is tamper-evident
only against a hash anchored or signed outside the bundle, sign
``bundleHash`` (or the chain head) with a key the bundle holder does not
control and/or anchor it externally (timestamping, WORM storage, a
transparency log) at export time, and verify against that anchor. Without
an external anchor, verification only catches edits that did not recompute
the hashes.

The bundle format and hashing rules are shared with the TypeScript SDK
(conformance/audit/evidence-otel.json): a bundle exported by either SDK
verifies in the other.

Mirrors: typescript/packages/core/src/policy/evidence.ts
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from matimo.policy.audit_sink import (
    AUDIT_GENESIS_HASH,
    AuditLogVerification,
    canonical_json,
    hash_audit_entry,
    redact_secrets,
    verify_audit_log,
)

EVIDENCE_FORMAT = "matimo-evidence/1"


@dataclass(frozen=True)
class EvidenceBundleVerification:
    valid: bool
    entries: int
    reason: str | None = None


def read_audit_log(file_path: str | Path) -> list[dict[str, Any]]:
    """Read a JSONL audit log into entries. Raises ValueError on non-JSON lines."""
    entries: list[dict[str, Any]] = []
    lines = Path(file_path).read_text(encoding="utf-8").split("\n")
    for index, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise ValueError(f"Audit log {file_path} line {index} is not valid JSON") from exc
    return entries


def _event_field(event: dict[str, Any], camel: str, snake: str) -> Any:  # noqa: ANN401
    value = event.get(camel)
    return event.get(snake) if value is None else value


def _summarise(entries: list[dict[str, Any]]) -> dict[str, Any]:
    event_types: dict[str, int] = {}
    tools: set[str] = set()
    first_timestamp: str | None = None
    last_timestamp: str | None = None
    for entry in entries:
        event = entry.get("event") or {}
        if isinstance(event.get("type"), str):
            event_types[event["type"]] = event_types.get(event["type"], 0) + 1
        tool = _event_field(event, "toolName", "tool_name")
        if isinstance(tool, str):
            tools.add(tool)
        if isinstance(event.get("timestamp"), str):
            if first_timestamp is None:
                first_timestamp = event["timestamp"]
            last_timestamp = event["timestamp"]
    summary: dict[str, Any] = {
        "entries": len(entries),
        "chainHead": entries[-1]["hash"] if entries else AUDIT_GENESIS_HASH,
        "eventTypes": event_types,
        "tools": sorted(tools),
    }
    if first_timestamp is not None:
        summary["firstTimestamp"] = first_timestamp
    if last_timestamp is not None:
        summary["lastTimestamp"] = last_timestamp
    return summary


def _bundle_hash(unsigned: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json(unsigned).encode("utf-8")).hexdigest()


def build_evidence_bundle(
    entries: list[dict[str, Any]],
    verification: AuditLogVerification,
    exported_at: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build an evidence bundle from audit entries (pure; no file I/O)."""
    unsigned: dict[str, Any] = {
        "format": EVIDENCE_FORMAT,
        "exportedAt": exported_at or datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "metadata": redact_secrets(metadata or {}),
        "verification": {
            {"head_hash": "headHash", "anchor_entries": "anchorEntries"}.get(k, k): v
            for k, v in asdict(verification).items()
            if v is not None
        },
        "summary": _summarise(entries),
        "entries": entries,
    }
    return {**unsigned, "bundleHash": _bundle_hash(unsigned)}


def export_evidence_bundle(
    audit_log_path: str | Path,
    out_path: str | Path,
    exported_at: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Export the audit log at ``audit_log_path`` as an evidence bundle JSON
    file at ``out_path``. Returns the bundle. The log is verified first and
    the result is recorded in the bundle, valid or not.
    """
    bundle = build_evidence_bundle(
        read_audit_log(audit_log_path),
        verify_audit_log(audit_log_path),
        exported_at=exported_at,
        metadata=metadata,
    )
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
    return bundle


def verify_evidence_bundle(
    bundle_or_path: dict[str, Any] | str | Path,
) -> EvidenceBundleVerification:
    """
    Recompute an evidence bundle's hash chain, summary and bundle hash.
    Accepts the bundle dict or a path to the exported JSON file.
    """
    if isinstance(bundle_or_path, (str, Path)):
        try:
            bundle = json.loads(Path(bundle_or_path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return EvidenceBundleVerification(False, 0, "not valid JSON")
    else:
        bundle = bundle_or_path
    entries = bundle.get("entries") if isinstance(bundle.get("entries"), list) else []

    def fail(reason: str) -> EvidenceBundleVerification:
        return EvidenceBundleVerification(False, len(entries), reason)

    if bundle.get("format") != EVIDENCE_FORMAT:
        return fail(f"unknown format {bundle.get('format')}")

    prev_hash = AUDIT_GENESIS_HASH
    for index, entry in enumerate(entries):
        if entry.get("seq") != index + 1:
            return fail(f"expected seq {index + 1}, got {entry.get('seq')}")
        if entry.get("prevHash") != prev_hash:
            return fail("prevHash does not match the previous entry")
        if hash_audit_entry(entry["seq"], prev_hash, entry.get("event")) != entry.get("hash"):
            return fail("hash does not match the entry")
        prev_hash = entry["hash"]
    if canonical_json(bundle.get("summary")) != canonical_json(_summarise(entries)):
        return fail("summary does not match the entries")
    unsigned = {k: v for k, v in bundle.items() if k != "bundleHash"}
    if _bundle_hash(unsigned) != bundle.get("bundleHash"):
        return fail("bundleHash does not match the bundle")
    # A recorded invalid verification stays invalid, even when the
    # bundled entries recompute cleanly (anchor mismatch, tail
    # truncation) and bundleHash was recomputed over the whole document.
    recorded = bundle.get("verification")
    if not isinstance(recorded, dict) or recorded.get("valid") is not True:
        reason = recorded.get("reason") if isinstance(recorded, dict) else None
        line = recorded.get("line") if isinstance(recorded, dict) else None
        detail = f": {reason}" if reason else ""
        line_detail = f" (line {line})" if line is not None else ""
        return fail(f"recorded verification is invalid{detail}{line_detail}")
    return EvidenceBundleVerification(True, len(entries))


def evidence_to_csv(bundle: dict[str, Any]) -> str:
    """One CSV row per entry: seq, timestamp, type, tool, risk, success, hash."""
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(["seq", "timestamp", "type", "tool", "risk", "success", "hash"])
    for entry in bundle.get("entries", []):
        event = entry.get("event") or {}
        success = event.get("success")
        writer.writerow(
            [
                entry.get("seq", ""),
                event.get("timestamp", ""),
                event.get("type", ""),
                _event_field(event, "toolName", "tool_name") or "",
                _event_field(event, "riskLevel", "risk_level") or "",
                "" if success is None else str(success).lower(),
                entry.get("hash", ""),
            ]
        )
    return buffer.getvalue()
