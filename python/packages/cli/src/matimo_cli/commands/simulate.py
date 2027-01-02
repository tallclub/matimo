"""
``matimo simulate`` — replay recorded tool calls against a candidate policy.
Mirrors: packages/cli/src/commands/simulate.ts

    matimo simulate --calls calls.jsonl [--policy policy.yaml]
                    [--tools tools.json] [--json] [--fail-on-change]
                    [--scan-all-params]

The calls file is recorded calls (JSON array / {"calls": [...]} / JSONL)
or an audit log (JsonlFileSink lines or bare events); audit logs need
--tools because events carry no tool definitions. Nothing is executed:
the report says what the candidate policy would have done per call
(would_allow / would_require_approval / would_block) and where that
differs from the recorded decision.

Exit codes: 0 = simulated (and, with --fail-on-change, nothing changed),
1 = usage / file / parse error, 2 = --fail-on-change and at least one
call would be decided differently.
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path

SIMULATE_USAGE = """Usage: matimo simulate --calls <file> [options]

Replay recorded tool calls against a candidate policy. Nothing is executed.

Options:
  --calls <file>       Recorded calls (JSON/JSONL) or audit log (JSONL) [required]
  --policy <file>      Candidate policy.yaml (default: built-in defaults)
  --tools <file>       Tool definitions JSON (array, or name -> definition map)
  --json               Print the report as JSON
  --fail-on-change     Exit 2 when any call would be decided differently
  --scan-all-params    Scan every string param for destructive keywords
  --help               Show this help"""


@dataclass
class SimulateArgs:
    calls: str | None = None
    policy: str | None = None
    tools: str | None = None
    json: bool = False
    fail_on_change: bool = False
    scan_all_params: bool = False
    help: bool = False


_VALUE_FLAGS = {"--calls": "calls", "--policy": "policy", "--tools": "tools"}


def parse_simulate_args(args: list[str]) -> SimulateArgs:
    """Parse ``matimo simulate`` arguments. Raises ValueError on bad usage."""
    parsed = SimulateArgs()
    i = 0
    while i < len(args):
        arg = args[i]
        if arg in ("--help", "-h"):
            parsed.help = True
        elif arg == "--json":
            parsed.json = True
        elif arg == "--fail-on-change":
            parsed.fail_on_change = True
        elif arg == "--scan-all-params":
            parsed.scan_all_params = True
        elif arg in _VALUE_FLAGS:
            value = args[i + 1] if i + 1 < len(args) else None
            if value is None or value.startswith("--"):
                raise ValueError(f"Missing value for {arg}")
            setattr(parsed, _VALUE_FLAGS[arg], value)
            i += 1
        else:
            raise ValueError(f"Unknown argument: {arg}")
        i += 1
    if not parsed.help and not parsed.calls:
        raise ValueError("Missing required --calls <file>")
    return parsed


def _read_file(file_path: str, label: str) -> str:
    try:
        return Path(file_path).read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f'Cannot read {label} file "{file_path}": {exc}') from exc


def simulate_command(args: list[str]) -> int:
    """Run ``matimo simulate``. Returns the process exit code."""
    try:
        parsed = parse_simulate_args(args)
    except ValueError as exc:
        print(f"❌ {exc}\n\n{SIMULATE_USAGE}", file=sys.stderr)
        return 1
    if parsed.help:
        print(SIMULATE_USAGE)
        return 0
    try:
        from matimo import (
            format_simulation_report,
            load_policy_from_file,
            parse_recorded_calls,
            parse_tool_definitions,
            simulate_policy,
        )

        calls = parse_recorded_calls(_read_file(parsed.calls or "", "calls"))
        tools = (
            parse_tool_definitions(_read_file(parsed.tools, "tools"))
            if parsed.tools
            else None
        )
        engine = load_policy_from_file(parsed.policy) if parsed.policy else None
        report = simulate_policy(
            calls, engine=engine, tools=tools, scan_all_params=parsed.scan_all_params
        )
        if parsed.json:
            print(json.dumps(report.to_dict(), indent=2))
        else:
            print(format_simulation_report(report))
        return 2 if parsed.fail_on_change and report.summary.changed > 0 else 0
    except Exception as exc:  # noqa: BLE001 - CLI boundary: report, exit 1
        print(f"❌ {exc}", file=sys.stderr)
        return 1
