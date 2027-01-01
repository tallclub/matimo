"""Tests for ``matimo simulate``. Mirrors simulate.test.ts."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo_cli.commands.simulate import parse_simulate_args, simulate_command

CALLS: list[dict[str, Any]] = [
    {
        "tool": {
            "name": "get_post",
            "version": "1.0.0",
            "description": "read",
            "execution": {
                "type": "http",
                "method": "GET",
                "url": "https://api.example.com/posts/1",
            },
        },
        "recordedDecision": "would_allow",
    },
    {
        "tool": {
            "name": "create_refund",
            "version": "1.0.0",
            "description": "refund",
            "requires_approval": True,
            "execution": {
                "type": "http",
                "method": "POST",
                "url": "https://api.example.com/refunds",
            },
        },
        "recordedDecision": "would_allow",
    },
]


def write(tmp_path: Path, name: str, content: str) -> str:
    file = tmp_path / name
    file.write_text(content)
    return str(file)


def test_parse_args() -> None:
    parsed = parse_simulate_args(["--calls", "c.jsonl", "--json"])
    assert parsed.calls == "c.jsonl"
    assert parsed.json is True
    assert parse_simulate_args(["--help"]).help is True
    with pytest.raises(ValueError, match="Missing required --calls"):
        parse_simulate_args([])
    with pytest.raises(ValueError, match="Missing value for --calls"):
        parse_simulate_args(["--calls"])
    with pytest.raises(ValueError, match="Missing value for --calls"):
        parse_simulate_args(["--calls", "--json"])
    with pytest.raises(ValueError, match="Unknown argument: --nope"):
        parse_simulate_args(["--nope"])


def test_help_and_usage_error(capsys: pytest.CaptureFixture[str]) -> None:
    assert simulate_command(["--help"]) == 0
    assert "Usage: matimo simulate" in capsys.readouterr().out
    assert simulate_command([]) == 1
    assert "Missing required --calls" in capsys.readouterr().err


def test_replay_and_fail_on_change(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    calls = write(tmp_path, "calls.jsonl", "\n".join(json.dumps(c) for c in CALLS))
    assert simulate_command(["--calls", calls]) == 0
    out = capsys.readouterr().out
    assert "would_allow 1, would_require_approval 1" in out
    assert "changed 1" in out
    assert simulate_command(["--calls", calls, "--fail-on-change"]) == 2


def test_json_output_and_policy_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    calls = write(tmp_path, "calls.json", json.dumps(CALLS))
    policy = write(
        tmp_path, "policy.yaml", "enableHITL: true\nquarantineRiskLevels: [low]\n"
    )
    assert simulate_command(["--calls", calls, "--policy", policy, "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    # HITL at low quarantines even the read.
    assert report["summary"]["would_require_approval"] == 2
    assert report["results"][0]["gate"] == "hitl"


def test_audit_log_with_tools_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    audit = write(
        tmp_path,
        "audit.jsonl",
        json.dumps(
            {
                "seq": 1,
                "prevHash": "genesis",
                "hash": "h1",
                "event": {
                    "type": "tool:executed",
                    "toolName": "get_post",
                    "timestamp": "2027-01-01T00:00:00Z",
                },
            }
        ),
    )
    tools = write(tmp_path, "tools.json", json.dumps([CALLS[0]["tool"]]))
    assert simulate_command(["--calls", audit, "--tools", tools]) == 0
    assert "would_allow 1" in capsys.readouterr().out


def test_scan_all_params(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    calls = write(
        tmp_path,
        "calls.json",
        json.dumps(
            [{"tool": CALLS[0]["tool"], "params": {"note": "DELETE everything"}}]
        ),
    )
    assert simulate_command(["--calls", calls, "--scan-all-params"]) == 0
    assert "would_require_approval 1" in capsys.readouterr().out


def test_missing_and_malformed_files(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert simulate_command(["--calls", str(tmp_path / "missing.jsonl")]) == 1
    assert "Cannot read calls file" in capsys.readouterr().err
    bad = write(tmp_path, "bad.jsonl", "not json")
    assert simulate_command(["--calls", bad]) == 1
    assert "Invalid JSON" in capsys.readouterr().err
    calls = write(tmp_path, "calls.json", json.dumps(CALLS))
    assert (
        simulate_command(["--calls", calls, "--policy", str(tmp_path / "missing.yaml")])
        == 1
    )
