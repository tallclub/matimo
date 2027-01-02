#!/usr/bin/env python3
"""
============================================================================
MATIMO DOCTOR, find config, reviewer and policy gaps before they bite
============================================================================

`matimo doctor` inspects a project, not just the runtime:
  config    policy.yaml gaps (legacy governance, wildcard domains, HITL
            threshold too high, unknown keys, DELETE allowed…)
  tools     tool definitions: schema, missing risk, missing credential env
            vars, medium+ writes that would run unasked
  reviewer  on_approval/on_hitl wiring in source, MATIMO_AUTO_APPROVE and
            MATIMO_APPROVED_PATTERNS bypasses, MATIMO_APPROVAL_SECRET
  audit     audit log chain + chain-head anchor (tail-truncation evidence)

This example builds a deliberately gappy project, runs doctor on it
(exit 1, gaps listed), fixes the project, and runs doctor again (clean).
Use --json + --strict in CI to fail builds on gaps.

No API keys, no network. Mirrors doctor-demo.ts. Needs matimo-cli:
  pip install matimo-cli

USAGE:
  uv run python native/policy/doctor_demo.py
============================================================================
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

GAPPY_POLICY = """\
allowedDomains: [api.example.com]
allowedHttpMethods: [GET, POST, DELETE]
enableHITL: true
hitlMinRiskLevel: high
governanceMode: legacy
bogusKey: true
"""

FIXED_POLICY = """\
allowedDomains: [api.example.com]
allowedCredentials: [EXAMPLE_TOKEN]
allowedHttpMethods: [GET, POST]
enableHITL: true
hitlMinRiskLevel: medium
approvalTtlSeconds: 3600
"""

SEND_TOOL = """\
name: send_email
version: '1.0.0'
{risk}description: Send an email
execution:
  type: http
  method: POST
  url: 'https://api.example.com/send'
  headers:
    Authorization: 'Bearer {{EXAMPLE_TOKEN}}'
"""

GAPPY_APP = """\
from matimo import Matimo

async def main():
    matimo = await Matimo.init(policy_file="policy.yaml")
"""

FIXED_APP = """\
from matimo import JsonlFileSink, Matimo

async def main():
    matimo = await Matimo.init(
        policy_file="policy.yaml",
        audit_sink=JsonlFileSink("matimo-audit.jsonl"),
        on_approval=lambda req: True,
        on_hitl=lambda req: True,
    )
"""


def run_doctor(root: Path, env: dict[str, str]) -> tuple[int, dict]:
    proc = subprocess.run(
        [sys.executable, "-m", "matimo_cli", "doctor", "--root", str(root), "--json"],
        capture_output=True,
        text=True,
        env={**os.environ, **env},
        check=False,
    )
    try:
        report = json.loads(proc.stdout)
    except json.JSONDecodeError:
        # Do not mask the real failure (missing matimo-cli, crash) as a
        # JSON parse error: show what doctor actually said.
        raise SystemExit(
            "matimo doctor did not return JSON "
            f"(exit={proc.returncode}). Is matimo-cli installed? "
            f"stderr: {proc.stderr.strip() or '(empty)'} "
            f"stdout: {proc.stdout.strip() or '(empty)'}"
        ) from None
    return proc.returncode, report


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="matimo-doctor-demo-"))
    try:
        (root / "tools" / "send_email").mkdir(parents=True)
        (root / "policy.yaml").write_text(GAPPY_POLICY)
        (root / "tools" / "send_email" / "definition.yaml").write_text(
            SEND_TOOL.format(risk="")
        )
        (root / "app.py").write_text(GAPPY_APP)

        print("1. Doctor on a gappy project (medium write unasked, HITL unwired…)")
        code, report = run_doctor(root, {})
        for check in report["checks"]:
            if check["severity"] in ("warn", "error"):
                print(f"   {check['severity']:5} {check['id']}: {check['message']}")
        print(f"   exit={code} errors={report['errors']} warnings={report['warnings']}")
        assert code == 1
        ids = {c["id"] for c in report["checks"]}
        assert "tools.approval-gap" in ids
        assert "reviewer.on-hitl-missing" in ids
        assert "config.governance-legacy" in ids

        print("\n2. Fix the project: secure policy, risk + approval, reviewer, audit")
        (root / "policy.yaml").write_text(FIXED_POLICY)
        (root / "tools" / "send_email" / "definition.yaml").write_text(
            SEND_TOOL.format(risk="risk: medium\nrequires_approval: true\n")
        )
        (root / "app.py").write_text(FIXED_APP)
        # An anchored audit log, as written by a current JsonlFileSink.
        from matimo import JsonlFileSink

        log_file = root / "matimo-audit.jsonl"
        sink = JsonlFileSink(log_file)
        sink.write(
            {
                "type": "tool:execution_denied",
                "tool_name": "send_email",
                "reason": "demo",
                "timestamp": "2026-09-30T00:00:00.000Z",
            }
        )
        if not Path(f"{log_file}.anchor.json").exists():
            lines = log_file.read_text().strip().split("\n")
            last = json.loads(lines[-1])
            Path(f"{log_file}.anchor.json").write_text(
                json.dumps(
                    {"version": 1, "entries": len(lines), "headHash": last["hash"]}
                )
            )

        code, report = run_doctor(
            root,
            {"MATIMO_APPROVAL_SECRET": "a-stable-secret-value", "EXAMPLE_TOKEN": "tok"},
        )
        for check in report["checks"]:
            print(f"   {check['severity']:5} {check['id']}: {check['message']}")
        print(f"   exit={code} errors={report['errors']} warnings={report['warnings']}")
        assert code == 0 and report["errors"] == 0
        print("\n✅ Doctor found the gaps, then verified the fixes.")
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
