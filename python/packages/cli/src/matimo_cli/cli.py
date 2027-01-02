"""
Matimo CLI — main command router.

Mirrors: packages/cli/src/cli.ts

Usage::

    matimo install slack gmail
    matimo list
    matimo search slack
    matimo mcp
    matimo mcp setup
    matimo doctor
    matimo demo
    matimo demo --json
    matimo review list
"""

from __future__ import annotations

import sys
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _pkg_version

from matimo_cli.commands.demo import demo_command
from matimo_cli.commands.doctor import doctor_command
from matimo_cli.commands.install import install_command
from matimo_cli.commands.list_cmd import list_command
from matimo_cli.commands.mcp import mcp_command
from matimo_cli.commands.review import review_command
from matimo_cli.commands.search import search_command
from matimo_cli.commands.simulate import simulate_command

try:
    _VERSION = _pkg_version("matimo-cli")
except PackageNotFoundError:  # running from a source tree without install metadata
    _VERSION = "unknown"

_HELP = f"""\
🔨 Matimo CLI — Tool Package Manager  (v{_VERSION})

Usage: matimo [command] [options]

Commands:
  install <tools...>    Install tool packages (pip install matimo-<name>)
  list                  List installed Matimo tool packages
  search <query>        Search for available tools
  mcp                   Start MCP server (Model Context Protocol)
  mcp setup             Generate config for Claude Desktop / Cursor
  doctor                Diagnose your Matimo setup: config/policy gaps, tool
                        definitions, reviewer wiring, audit log + anchor
                        Options: --root <dir> --policy <path> --tools <dir>
                                 --audit-log <path> --strict --json
  demo                  Run a zero-credential governance demo (local mocks,
                        scripted approver): a read flows, a risky refund is
                        held for approval, denied, then approved
  review                Review agent-created tools awaiting approval
  simulate              Replay recorded calls against a candidate policy
  help                  Show this help message
  version               Show version information

Examples:
  matimo install slack gmail
  matimo list
  matimo search email
  matimo mcp
  matimo mcp --transport http --port 3000
  matimo mcp setup
  matimo doctor
  matimo demo
  matimo demo --json
  matimo review list
  matimo review approve my_tool
  matimo simulate --calls calls.jsonl --policy policy.yaml

Documentation: https://github.com/tallclub/matimo#readme
"""


def _ensure_utf8_output() -> None:
    """Avoid UnicodeEncodeError on consoles with a legacy code page (e.g. cp1252 on Windows)."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")


def main(cli_args: list[str] | None = None) -> None:
    """Main CLI handler — parses commands and routes to handlers."""
    _ensure_utf8_output()
    args = cli_args if cli_args is not None else sys.argv[1:]
    command = args[0] if args else None
    params = args[1:] if args else []

    if not command:
        print(_HELP)
        return

    try:
        match command.lower():
            case "install":
                install_command(params)
            case "list":
                list_command()
            case "search":
                search_command(params[0] if params else "")
            case "mcp":
                mcp_command(params)
            case "doctor":
                doctor_command(params)
            case "demo":
                demo_command(params)
            case "review":
                review_command(params)
            case "simulate":
                exit_code = simulate_command(params)
                if exit_code != 0:
                    sys.exit(exit_code)
            case "help" | "-h" | "--help":
                print(_HELP)
            case "version" | "-v" | "--version":
                print(f"matimo-cli v{_VERSION}")
            case _:
                print(f"❌ Unknown command: {command}", file=sys.stderr)
                print('\nRun "matimo help" for available commands')
                sys.exit(1)
    except KeyboardInterrupt:
        print("\nInterrupted.")
        sys.exit(130)
    except Exception as exc:
        print(f"❌ Error: {exc}", file=sys.stderr)
        sys.exit(1)
