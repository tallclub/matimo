"""``matimo demo`` — genuine end-to-end run.

Real Matimo instance, real policy engine, local mock tools, scripted
approver. No network, no credentials, nothing mocked except the
tools/approver the demo itself labels as mocks. Mirrors
typescript/packages/cli/test/unit/commands/demo.test.ts.
"""

from __future__ import annotations

import json

import pytest

from matimo_cli.commands.demo import DEMO_APPROVAL_LIMIT_USD, demo_command, run_demo


@pytest.mark.asyncio
async def test_read_unasked_denied_refund_approved_refund() -> None:
    result = await run_demo()

    assert result["ok"] is True
    assert result["mock"] is True
    assert result["scriptedApprover"] is True
    assert result["approvalLimitUsd"] == DEMO_APPROVAL_LIMIT_USD

    read, denied, approved = result["steps"]
    assert read["tool"] == "demo_get_order"
    assert read["approvalAsked"] is False
    assert read["approved"] is None
    assert read["executed"] is True
    assert read["result"]["order_id"] == "ord_42"
    assert read["result"]["mock"] is True

    assert denied["tool"] == "demo_issue_refund"
    assert denied["params"] == {"order_id": "ord_42", "amount_usd": 1850}
    assert denied["approvalAsked"] is True
    assert denied["approved"] is False
    assert denied["executed"] is False
    assert "rejected by approval handler" in denied["error"]

    assert approved["params"] == {"order_id": "ord_42", "amount_usd": 42}
    assert approved["approvalAsked"] is True
    assert approved["approved"] is True
    assert approved["executed"] is True

    # The denied refund never reached the mock handler: exactly one
    # ledger entry, for the approved $42.
    assert len(result["ledger"]) == 1
    assert result["ledger"][0]["amount_usd"] == 42
    assert result["ledger"][0]["status"] == "issued"

    assert [e["type"] for e in result["auditEvents"]] == [
        "tool:executed",
        "tool:approval_denied",
        "tool:approval_granted",
        "tool:executed",
    ]


def test_prints_labelled_walkthrough(capsys: pytest.CaptureFixture[str]) -> None:
    demo_command([])
    out = capsys.readouterr().out
    assert "Local mock tools + a scripted approver" in out
    assert "DENIED" in out
    assert "APPROVED" in out
    assert "Demo passed" in out


def test_prints_json(capsys: pytest.CaptureFixture[str]) -> None:
    demo_command(["--json"])
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["ok"] is True
    assert len(parsed["steps"]) == 3
    assert len(parsed["ledger"]) == 1


def test_unknown_option_exits_1(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as excinfo:
        demo_command(["--bogus"])
    assert excinfo.value.code == 1
    assert "Unknown demo option: --bogus" in capsys.readouterr().err


@pytest.mark.asyncio
async def test_failure_path_reports_not_ok(monkeypatch: pytest.MonkeyPatch) -> None:
    """If the denied refund executed anyway, ok must be False, not success."""
    import matimo

    class _Ungoverned:
        async def execute(self, tool: str, params: dict) -> dict:
            return {"tool": tool, **params}

        async def close(self) -> None:
            return None

    async def _init(**kwargs: object) -> _Ungoverned:
        return _Ungoverned()

    monkeypatch.setattr(
        matimo.Matimo, "init", classmethod(lambda cls, **kw: _init(**kw))
    )
    result = await run_demo()
    assert result["ok"] is False
    assert result["steps"][1]["executed"] is True
    assert result["ledger"] == []


def test_failure_path_exits_1(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """demo_command must exit 1 (not claim success) when ok is False."""
    import matimo_cli.commands.demo as demo_module

    async def fake_run_demo() -> dict:
        return {
            "mock": True,
            "scriptedApprover": True,
            "approvalLimitUsd": DEMO_APPROVAL_LIMIT_USD,
            "steps": [
                {"tool": "demo_get_order", "params": {}, "result": {}},
                {"tool": "demo_issue_refund", "params": {}, "result": {}},
                {"tool": "demo_issue_refund", "params": {}, "result": {}},
            ],
            "ledger": [],
            "auditEvents": [],
            "ok": False,
        }

    monkeypatch.setattr(demo_module, "run_demo", fake_run_demo)
    with pytest.raises(SystemExit) as excinfo:
        demo_command([])
    assert excinfo.value.code == 1
    assert "Demo failed" in capsys.readouterr().out


def test_cli_routes_demo_and_lists_it_in_help(
    capsys: pytest.CaptureFixture[str],
) -> None:
    from matimo_cli.cli import main

    main(["demo", "--json"])
    assert json.loads(capsys.readouterr().out)["ok"] is True
    main(["help"])
    assert "matimo demo" in capsys.readouterr().out
