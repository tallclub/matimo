"""Tests for ``matimo doctor`` — config, tools, reviewer wiring, audit.

Mirrors typescript/packages/cli/test/unit/commands/doctor.test.ts.
"""

from __future__ import annotations

import json
import textwrap
from pathlib import Path

import pytest
from matimo import JsonlFileSink
from matimo_cli.commands.doctor import (
    DoctorOptions,
    DoctorReport,
    doctor_command,
    format_doctor_report,
    parse_doctor_args,
    run_doctor,
)

ENV = {"MATIMO_APPROVAL_SECRET": "a-stable-secret-value", "EXAMPLE_TOKEN": "tok"}

HEALTHY_POLICY = """
allowedDomains: [api.example.com]
allowedCredentials: [EXAMPLE_TOKEN]
allowedHttpMethods: [GET, POST]
enableHITL: true
hitlMinRiskLevel: medium
approvalTtlSeconds: 3600
"""

GET_TOOL = """
name: get_post
version: '1.0.0'
risk: low
description: Fetch a post
execution:
  type: http
  method: GET
  url: 'https://api.example.com/posts/1'
"""

SEND_TOOL = """
name: send_email
version: '1.0.0'
risk: medium
requires_approval: true
description: Send an email
execution:
  type: http
  method: POST
  url: 'https://api.example.com/send'
  headers:
    Authorization: 'Bearer {EXAMPLE_TOKEN}'
"""


@pytest.fixture
def root(tmp_path: Path) -> Path:
    return tmp_path


def write(root: Path, rel: str, content: str) -> Path:
    file = root / rel
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(textwrap.dedent(content).lstrip("\n"))
    return file


def severity_of(report: DoctorReport, check_id: str) -> str | None:
    matches = [c for c in report.checks if c.id == check_id]
    return matches[0].severity if matches else None


def healthy_project(root: Path) -> None:
    write(root, "policy.yaml", HEALTHY_POLICY)
    write(root, "tools/get_post/definition.yaml", GET_TOOL)
    write(root, "tools/send_email/definition.yaml", SEND_TOOL)
    write(
        root,
        "app.py",
        """
        from matimo import JsonlFileSink, Matimo

        async def main():
            matimo = await Matimo.init(
                policy_file="policy.yaml",
                audit_sink=JsonlFileSink("matimo-audit.jsonl"),
                on_approval=lambda req: True,
                on_hitl=lambda req: True,
            )
        """,
    )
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
    # Anchor sidecar as written by an anchoring JsonlFileSink.
    lines = log_file.read_text().strip().split("\n")
    last = json.loads(lines[-1])
    write(
        root,
        "matimo-audit.jsonl.anchor.json",
        json.dumps({"version": 1, "entries": len(lines), "headHash": last["hash"]}),
    )


def test_healthy_project_passes(root: Path) -> None:
    healthy_project(root)
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert report.errors == 0
    assert report.warnings == 0
    assert report.ok
    assert severity_of(report, "reviewer.on-approval") == "pass"
    assert severity_of(report, "reviewer.on-hitl") == "pass"
    assert severity_of(report, "audit.anchored") == "pass"
    assert "Matimo is ready" in format_doctor_report(report)


def test_reports_gaps(root: Path) -> None:
    write(
        root,
        "policy.yaml",
        """
        allowedDomains: [api.example.com]
        allowedCredentials: [EXAMPLE_TOKEN]
        allowedHttpMethods: [GET, POST, DELETE]
        enableHITL: true
        hitlMinRiskLevel: high
        governanceMode: legacy
        bogusKey: true
        """,
    )
    write(
        root,
        "tools/send_email/definition.yaml",
        """
        name: send_email
        version: '1.0.0'
        description: Send
        execution:
          type: http
          method: POST
          url: 'https://api.other.com/send'
          headers:
            Authorization: 'Bearer {EXAMPLE_TOKEN}'
        """,
    )
    write(root, "app.py", 'matimo = await Matimo.init(policy_file="policy.yaml")\n')
    report = run_doctor(DoctorOptions(root=str(root), env={}))
    assert not report.ok
    assert severity_of(report, "config.policy-unknown-keys") == "warn"
    assert severity_of(report, "config.governance-legacy") == "warn"
    assert severity_of(report, "config.hitl-threshold-high") == "warn"
    assert severity_of(report, "config.delete-allowed") == "warn"
    assert severity_of(report, "tools.risk-missing") == "warn"
    assert severity_of(report, "tools.approval-gap") == "warn"
    assert severity_of(report, "tools.missing-env") == "error"
    assert severity_of(report, "tools.domain-not-allowed") == "warn"
    assert severity_of(report, "reviewer.on-hitl-missing") == "error"
    assert severity_of(report, "reviewer.approval-secret-missing") == "warn"
    assert severity_of(report, "audit.none-found") == "warn"
    assert "error(s) found" in format_doctor_report(report)


def test_no_policy_tools_or_source_warns_but_passes(root: Path) -> None:
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert report.errors == 0
    assert report.ok
    assert severity_of(report, "config.policy-missing") == "warn"
    assert severity_of(report, "tools.none-found") == "info"
    strict = run_doctor(DoctorOptions(root=str(root), env=ENV, strict=True))
    assert not strict.ok
    assert "--strict" in format_doctor_report(strict)


def test_approval_tools_without_reviewer(root: Path) -> None:
    write(
        root,
        "tools/delete_thing/definition.yaml",
        """
        name: delete_thing
        version: '1.0.0'
        risk: high
        description: Delete
        execution:
          type: http
          method: DELETE
          url: 'https://api.example.com/things/1'
        """,
    )
    write(root, "app.py", "matimo = await Matimo.init(auto_discover=True)\n")
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "reviewer.on-approval-missing") == "error"

    patterned = run_doctor(
        DoctorOptions(
            root=str(root), env={**ENV, "MATIMO_APPROVED_PATTERNS": "delete_*"}
        )
    )
    assert severity_of(patterned, "reviewer.approved-patterns") == "warn"
    assert severity_of(patterned, "reviewer.on-approval-missing") is None

    auto = run_doctor(
        DoctorOptions(root=str(root), env={**ENV, "MATIMO_AUTO_APPROVE": "true"})
    )
    assert severity_of(auto, "reviewer.auto-approve") == "warn"

    wildcard = run_doctor(
        DoctorOptions(root=str(root), env={**ENV, "MATIMO_APPROVED_PATTERNS": "*"})
    )
    assert severity_of(wildcard, "reviewer.approved-patterns-wildcard") == "error"

    short = run_doctor(
        DoctorOptions(root=str(root), env={"MATIMO_APPROVAL_SECRET": "short"})
    )
    assert severity_of(short, "reviewer.approval-secret-short") == "warn"


def test_reviewer_unverified_without_init(root: Path) -> None:
    write(root, "tools/send_email/definition.yaml", SEND_TOOL)
    write(root, "policy.yaml", "enableHITL: true\n")
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "reviewer.unverified") == "warn"
    assert severity_of(report, "reviewer.on-hitl-unverified") == "warn"


def test_dangerous_policy_values(root: Path) -> None:
    write(
        root,
        "policy.yaml",
        """
        allowedDomains: ['*']
        allowedCredentials: ['*']
        allowCommandTools: true
        allowFunctionTools: true
        protectedNamespaces: [other_]
        quarantineRiskLevels: []
        """,
    )
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "config.allowed-domains-wildcard") == "warn"
    assert severity_of(report, "config.allowed-credentials-wildcard") == "warn"
    assert severity_of(report, "config.allow-command-tools") == "warn"
    assert severity_of(report, "config.allow-function-tools") == "warn"
    assert severity_of(report, "config.protected-namespaces") == "error"
    assert severity_of(report, "config.quarantine-empty") == "warn"
    assert severity_of(report, "config.hitl-disabled") == "info"


def test_invalid_policy_and_missing_explicit_paths(root: Path) -> None:
    write(root, "policy.yaml", "allowedDomains: [unclosed\n")
    report = run_doctor(
        DoctorOptions(
            root=str(root),
            env=ENV,
            policy_path="nope.yaml",
            tool_paths=["no-tools"],
            audit_log_path="no-audit.jsonl",
        )
    )
    assert severity_of(report, "config.policy-missing") == "error"
    assert severity_of(report, "tools.path-missing") == "error"
    assert severity_of(report, "audit.missing") == "error"

    invalid = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(invalid, "config.policy-parse") == "error"

    write(root, "policy.yaml", "allowedHttpMethods: [TELEPORT]\n")
    invalid_value = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(invalid_value, "config.policy-invalid") == "error"


def test_invalid_duplicate_and_opted_out_tools(root: Path) -> None:
    write(root, "tools/bad/definition.yaml", "name: [unclosed\n")
    write(root, "tools/broken/definition.yaml", "name: broken\n")
    write(root, "tools/a/definition.yaml", GET_TOOL)
    write(root, "tools/b/definition.yaml", GET_TOOL)
    write(
        root,
        "tools/optout/definition.yaml",
        """
        name: delete_thing
        version: '1.0.0'
        risk: high
        requires_approval: false
        description: Delete
        execution:
          type: http
          method: DELETE
          url: 'not a url'
        """,
    )
    write(
        root,
        "tools/weird/definition.yaml",
        """
        name: weird
        version: '1.0.0'
        risk: spicy
        description: Weird
        execution:
          type: http
          method: PUT
          url: 'https://api.example.com/x'
          headers:
            Authorization: 'Bearer {OTHER_TOKEN}'
        """,
    )
    write(
        root,
        "policy.yaml",
        "allowedDomains: [api.example.com]\nallowedCredentials: [EXAMPLE_TOKEN]\n",
    )
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "tools.invalid-yaml") == "error"
    assert severity_of(report, "tools.invalid-definition") == "error"
    assert severity_of(report, "tools.duplicate-name") == "error"
    assert severity_of(report, "tools.approval-opt-out") == "error"
    assert severity_of(report, "tools.risk-invalid") == "error"
    assert severity_of(report, "tools.credential-not-allowed") == "warn"
    assert severity_of(report, "tools.method-not-allowed") == "warn"
    assert severity_of(report, "tools.url-unparseable") == "warn"


def test_command_and_function_tools(root: Path) -> None:
    write(
        root,
        "tools/run/definition.yaml",
        """
        name: run_it
        version: '1.0.0'
        risk: high
        requires_approval: true
        description: Run
        execution:
          type: command
          command: 'echo hi'
        """,
    )
    write(
        root,
        "tools/fn/definition.yaml",
        """
        name: fn_tool
        version: '1.0.0'
        risk: low
        description: Fn
        execution:
          type: function
          code: './fn.py'
        """,
    )
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "tools.command-tool") == "info"
    assert severity_of(report, "tools.function-tool") == "info"


def test_misc_config_states(root: Path) -> None:
    write(root, "policy.yaml", "- just\n- a list\n")
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "config.policy-parse") == "error"

    write(
        root, "policy.yaml", "enableHITL: true\nquarantineRiskLevels: [high, medium]\n"
    )
    write(
        root,
        "app.py",
        "sink = JsonlFileSink('x.jsonl')\n"
        "matimo = await Matimo.init(on_hitl=lambda req: True)\n",
    )
    report = run_doctor(
        DoctorOptions(
            root=str(root), env={**ENV, "MATIMO_APPROVED_PATTERNS": "nothing_*"}
        )
    )
    assert severity_of(report, "config.hitl-threshold-high") is None
    assert severity_of(report, "audit.none-found") == "info"


def _write_log(root: Path, entries: int) -> Path:
    log_file = root / "matimo-audit.jsonl"
    sink = JsonlFileSink(log_file)
    for i in range(entries):
        sink.write(
            {
                "type": "tool:execution_denied",
                "tool_name": f"t{i}",
                "reason": "demo",
                "timestamp": "2026-09-30T00:00:00.000Z",
            }
        )
    # JsonlFileSink now anchors every entry; remove the anchor so each
    # scenario starts from a legacy unanchored log.
    Path(f"{log_file}.anchor.json").unlink(missing_ok=True)
    return log_file


def _anchor_for(root: Path, log_file: Path, entries: int | None = None) -> None:
    lines = log_file.read_text().strip().split("\n")
    last = json.loads(lines[-1])
    write(
        root,
        "matimo-audit.jsonl.anchor.json",
        json.dumps(
            {
                "version": 1,
                "entries": entries if entries is not None else len(lines),
                "headHash": last["hash"],
            }
        ),
    )


def test_audit_unanchored_warns(root: Path) -> None:
    _write_log(root, 2)
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.valid") == "pass"
    assert severity_of(report, "audit.unanchored") == "warn"


def test_audit_truncated_errors(root: Path) -> None:
    log_file = _write_log(root, 3)
    _anchor_for(root, log_file)
    lines = log_file.read_text().strip().split("\n")
    log_file.write_text("\n".join(lines[:1]) + "\n")
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.truncated") == "error"


def test_audit_anchor_states(root: Path) -> None:
    log_file = _write_log(root, 2)
    write(
        root,
        "matimo-audit.jsonl.anchor.json",
        json.dumps({"version": 1, "entries": 2, "headHash": "a" * 64}),
    )
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.anchor-mismatch") == "error"

    write(root, "matimo-audit.jsonl.anchor.json", "not json")
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.anchor-malformed") == "error"

    write(root, "matimo-audit.jsonl.anchor.json", json.dumps({"entries": "x"}))
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.anchor-malformed") == "error"

    _anchor_for(root, log_file, entries=1)
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.ahead-of-anchor") == "warn"


def test_audit_signed_anchor_unverified(root: Path) -> None:
    log_file = _write_log(root, 1)
    last = json.loads(log_file.read_text().strip().split("\n")[0])
    write(
        root,
        "matimo-audit.jsonl.anchor.json",
        json.dumps(
            {
                "version": 1,
                "entries": 1,
                "headHash": last["hash"],
                "signature": "b" * 64,
            }
        ),
    )
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.anchor-signed-unverified") == "warn"


def test_audit_tampered_chain(root: Path) -> None:
    log_file = _write_log(root, 2)
    lines = log_file.read_text().strip().split("\n")
    lines[0] = lines[0].replace('"tool_name":"t0"', '"tool_name":"evil"')
    log_file.write_text("\n".join(lines) + "\n")
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "audit.invalid") == "error"


def test_parse_args() -> None:
    options = parse_doctor_args(
        [
            "--root",
            "app",
            "--policy",
            "p.yaml",
            "--tools",
            "t1",
            "--tools",
            "t2",
            "--audit-log",
            "a.jsonl",
            "--strict",
            "--json",
        ]
    )
    assert options.root == "app"
    assert options.policy_path == "p.yaml"
    assert options.tool_paths == ["t1", "t2"]
    assert options.audit_log_path == "a.jsonl"
    assert options.strict and options.json
    assert parse_doctor_args(["--help"]).help
    with pytest.raises(ValueError, match="unknown option"):
        parse_doctor_args(["--bogus"])
    with pytest.raises(ValueError, match="needs a value"):
        parse_doctor_args(["--root"])


def test_command_help_json_and_exit_codes(
    root: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    assert doctor_command(["--help"]) is None
    assert "matimo doctor" in capsys.readouterr().out

    healthy_project(root)
    monkeypatch.setenv("MATIMO_APPROVAL_SECRET", ENV["MATIMO_APPROVAL_SECRET"])
    monkeypatch.setenv("EXAMPLE_TOKEN", ENV["EXAMPLE_TOKEN"])
    report = doctor_command(["--root", str(root), "--json"])
    assert report is not None and report.ok
    assert json.loads(capsys.readouterr().out)["ok"] is True

    with pytest.raises(SystemExit) as excinfo:
        doctor_command(["--bogus"])
    assert excinfo.value.code == 2
    capsys.readouterr()

    write(root, "policy.yaml", "protectedNamespaces: [other_]\n")
    with pytest.raises(SystemExit) as excinfo:
        doctor_command(["--root", str(root)])
    assert excinfo.value.code == 1


def test_invalid_policy_values(root: Path) -> None:
    write(
        root,
        "policy.yaml",
        "governanceMode: relaxed\nhitlMinRiskLevel: spicy\n"
        "quarantineRiskLevels: [medium, spicy]\n",
    )
    report = run_doctor(DoctorOptions(root=str(root), env=ENV))
    assert severity_of(report, "config.policy-invalid") == "error"
    messages = [c.message for c in report.checks if c.id == "config.policy-invalid"]
    assert messages
