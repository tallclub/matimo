#!/usr/bin/env python3
"""
============================================================================
CONVERT_TO_FILE TOOL, DECORATOR PATTERN
============================================================================

PATTERN: @tool Decorator
────────────────────────────────────────────────────────────────────────────
Wraps Matimo tool calls in a class using the @tool("tool-name") decorator.
The decorator intercepts method calls and routes them through Matimo
automatically, the method body is never executed.

Use this pattern when:
  ✅ Building class-based applications or services
  ✅ Encapsulating content-conversion logic in strongly-typed wrappers
  ✅ Combining multiple tools in a single service layer
  ✅ Object-oriented design

SETUP:
────────────────────────────────────────────────────────────────────────────
  No API key required, convert_to_file is a built-in core tool.

USAGE:
────────────────────────────────────────────────────────────────────────────
  uv run python native/convert_to_file/convert_to_file_decorator.py   # asks before each call
  MATIMO_APPROVED_PATTERNS="convert_to_file" uv run python native/convert_to_file/convert_to_file_decorator.py   # unattended

============================================================================
"""

import asyncio
import sys
import base64
from pathlib import Path

from dotenv import load_dotenv

from matimo import ApprovalRequest, Matimo
from matimo.decorators import set_global_matimo_instance, tool

load_dotenv(Path(__file__).parent.parent.parent / ".env")


# Failure accounting: an operation that is denied or fails must not exit 0.
# Non-interactive runs reject approvals (no terminal to ask), so they exit
# nonzero with this message instead of printing errors and "completing".
# To run unattended for real, pre-approve the tool, for example:
#   MATIMO_APPROVED_PATTERNS="<tool-name>" python <this-file>
_FAILURES: list[str] = []


def _fail(message: object = "") -> None:
    _FAILURES.append(str(message))
    print(message)


def _exit_if_failed() -> None:
    if _FAILURES:
        print(
            f"\nExample FAILED: {len(_FAILURES)} operation(s) did not succeed "
            "(approval denied or error, see above). Run in a terminal to "
            "approve interactively, or pre-approve with "
            "MATIMO_APPROVED_PATTERNS."
        )
        sys.exit(1)



async def approve(request: ApprovalRequest) -> bool:
    """
    convert_to_file declares requires_approval: true, so every call is shown to a human
    first. Pre-approve it for scripts and CI with MATIMO_APPROVED_PATTERNS="convert_to_file".
    """
    print(f"\n🔒 Approval required, {request.tool_name}: {request.params.get('source_format')} -> {request.params.get('target_format')}")
    if not sys.stdin.isatty():
        _fail('   ❌ Rejected: no terminal. Pre-approve with MATIMO_APPROVED_PATTERNS="convert_to_file"')
        return False
    return input("   Approve? (y/n): ").strip().lower() in ("y", "yes")


# ───────────────────────────────────────────────────────────────────────────
# Service class, each method is auto-routed to the matching Matimo tool
# ───────────────────────────────────────────────────────────────────────────

class FileConverter:
    """High-level content-conversion service using the @tool decorator pattern."""

    @tool("convert_to_file")
    async def convert(self, content: str, source_format: str, target_format: str) -> dict:
        """
        Decorator auto-calls matimo.execute('convert_to_file', {...}).

        Args:
            content: The source content to convert
            source_format: 'json' | 'csv' | 'markdown' | 'text'
            target_format: 'pdf' | 'docx' | 'csv' | 'json' | 'txt'

        Returns:
            output_path / file_base64 / mime_type / size_bytes
        """
        ...


# ───────────────────────────────────────────────────────────────────────────
# Main
# ───────────────────────────────────────────────────────────────────────────

async def main() -> None:
    print("\n╔════════════════════════════════════════════════════════╗")
    print("║     Convert To File Tool, Decorator Pattern            ║")
    print("║     (@tool decorators for automatic execution)          ║")
    print("╚════════════════════════════════════════════════════════╝\n")

    print("🚀  Initializing Matimo…")
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    set_global_matimo_instance(matimo)
    print("✅  Matimo initialized\n")

    converter = FileConverter()

    try:
        print("1. Converting CSV to JSON\n")
        csv_content = "name,role\nAda,Mathematician\nAlan,Computer Scientist\n"
        result = await converter.convert(csv_content, "csv", "json")
        if result.get("success"):
            decoded = base64.b64decode(result["file_base64"]).decode("utf-8")
            print(f"✅  MIME type: {result.get('mime_type')}")
            print(f"📝  JSON output:\n{decoded}")
        else:
            _fail(f"Error: {result.get('error')}")
        print("---\n")

        _exit_if_failed()
        print("✅  Decorator example completed successfully")
    except Exception as error:
        _fail(f"❌  Error: {error}\n")


if __name__ == "__main__":
    asyncio.run(main())
    _exit_if_failed()
