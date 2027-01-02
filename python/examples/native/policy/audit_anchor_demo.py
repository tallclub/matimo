#!/usr/bin/env python3
"""
============================================================================
AUDIT ANCHORING — detecting tail truncation of the audit log
============================================================================

A hash chain detects edited, deleted or reordered lines, but not *tail
truncation*: deleting the last lines leaves a shorter chain that still
verifies. JsonlFileSink therefore maintains a chain-head anchor — a small
commitment to {entries, headHash} — in a sidecar file after every write, and
verify_audit_log() checks the log against it.

This example:
  1. Writes 14 audit entries; the log verifies as anchored
  2. Deletes the last 2 entries -> verification fails (tail truncated)
  3. Shows a signed anchor (HMAC) rejecting a forged shorter anchor
  4. Shows publishing sink.anchor() externally and verifying against it

No API keys, no network. Mirrors audit-anchor-demo.ts.

USAGE:
  uv run python native/policy/audit_anchor_demo.py
============================================================================
"""

from __future__ import annotations

import json
import shutil
import tempfile
from dataclasses import asdict
from pathlib import Path

from matimo import AuditAnchor, JsonlFileSink, verify_audit_log


def event(tool_name: str) -> dict[str, str]:
    return {
        "type": "tool:executed",
        "tool_name": tool_name,
        "timestamp": "2026-09-30T00:00:00.000Z",
    }


def main() -> None:
    work_dir = Path(tempfile.mkdtemp(prefix="matimo-audit-anchor-"))
    try:
        log_file = work_dir / "audit.jsonl"
        sink = JsonlFileSink(log_file)
        for i in range(14):
            sink.write(event(f"tool_{i}"))

        print("1. Fourteen entries, anchored")
        print(f"   anchor: {sink.anchor().to_dict()}")
        print(f"   sidecar: {Path(f'{log_file}.anchor.json').read_text().strip()}")
        result = verify_audit_log(log_file)
        print(f"   {asdict(result)}")
        assert result.valid and result.anchored and result.entries == 14

        print("\n2. Delete the last 2 entries (tail truncation)")
        lines = log_file.read_text().strip().split("\n")
        log_file.write_text("\n".join(lines[:12]) + "\n")
        result = verify_audit_log(log_file)
        print(f"   {asdict(result)}")
        assert not result.valid and "tail truncated" in (result.reason or "")

        print("\n   Reopening the truncated log is refused, not re-anchored:")
        try:
            JsonlFileSink(log_file)
        except ValueError as exc:
            print(f"   ValueError: {exc}")

        print("\n3. Signed anchor: a forged shorter anchor does not verify")
        signed_log = work_dir / "signed.jsonl"
        signed = JsonlFileSink(signed_log, anchor_secret="demo-anchor-secret")
        for name in ("a", "b", "c"):
            signed.write(event(name))
        first_hash = json.loads(signed_log.read_text().strip().split("\n")[0])["hash"]
        forged = AuditAnchor(
            entries=1, head_hash=first_hash, signature=signed.anchor().signature
        )
        result = verify_audit_log(
            signed_log, anchor=forged, anchor_secret="demo-anchor-secret"
        )
        print(f"   {asdict(result)}")
        assert not result.valid
        assert verify_audit_log(signed_log, anchor_secret="demo-anchor-secret").anchored

        print("\n4. Publish the anchor somewhere the log writer cannot rewrite")
        published = signed.anchor()
        print(f"   published: {published.to_dict()}")
        signed_log.write_text(
            "\n".join(signed_log.read_text().strip().split("\n")[:2]) + "\n"
        )
        result = verify_audit_log(
            signed_log, anchor=published, anchor_secret="demo-anchor-secret"
        )
        print(f"   after truncation: {asdict(result)}")
        assert not result.valid
        print("\n✅ Tail truncation is detected in every case above.")
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
