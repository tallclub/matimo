#!/usr/bin/env python3
"""
============================================================================
DIFF PREVIEW + UNDO — see what will change, then take it back
============================================================================

A tool declares `preview:` (summary template and/or code hook) and `undo:`
(a compensating tool, or a code hook) in its YAML. Approvers see the diff
in the approval request, `preview()` computes it without executing, and
`undo(execution_id)` runs the compensating action through the same policy
and approval gates as any other call — undo is not a bypass.

No API keys needed; the "record store" is a temp JSON file.
Mirrors diff-preview-undo-demo.ts.

USAGE:
  uv run python native/policy/diff_preview_undo_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path
from typing import Any

from matimo import ApprovalRequest, Matimo


async def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="matimo-preview-"))
    try:
        store = root / "store.json"
        store.write_text(json.dumps({"r1": "open"}))
        store_py = (
            "import json\n"
            f"STORE = {str(store)!r}\n"
            "def read():\n    return json.loads(open(STORE).read())\n"
            "def write(d):\n    open(STORE, 'w').write(json.dumps(d))\n"
        )
        tool_dir = root / "set_status"
        tool_dir.mkdir()
        (tool_dir / "definition.yaml").write_text(
            "\n".join(  # noqa: FLY002 - readable YAML lines
                [
                    "name: set_status",
                    "version: '1.0.0'",
                    "risk: medium",
                    "requires_approval: true",
                    "description: Set a record status",
                    "execution:",
                    "  type: function",
                    "  code: './set_status.py'",
                    "preview:",
                    '  summary: "Set {id} to {value}"',
                    "  code: './preview.py'",
                    "undo:",
                    "  tool: set_status",
                    "  description: Restore the previous status",
                    "  params:",
                    '    id: "{params.id}"',
                    '    value: "{result.previous}"',
                    "",
                ]
            )
        )
        (tool_dir / "set_status.py").write_text(
            store_py
            + "def run(params):\n"
            + "    d = read(); previous = d[params['id']]\n"
            + "    d[params['id']] = params['value']; write(d)\n"
            + "    return {'success': True, 'id': params['id'],"
            + " 'value': params['value'], 'previous': previous}\n"
        )
        (tool_dir / "preview.py").write_text(
            store_py
            + "def run(params):\n"
            + "    before = read()[params['id']]\n"
            + "    return {'summary': f\"Set {params['id']} from {before} "
            + "to {params['value']}\", 'changes': [{'path': params['id'] + "
            + "'.status', 'before': before, 'after': params['value']}]}\n"
        )

        async def approve(request: ApprovalRequest) -> bool:
            print(f"approver sees: {request.preview.summary}")
            for change in request.preview.changes:
                print(f"  {change.path}: {change.before} -> {change.after}")
            return True

        matimo = await Matimo.init(str(root), log_level="silent", on_approval=approve)

        preview = await matimo.preview("set_status", {"id": "r1", "value": "closed"})
        print(f"preview: {preview.summary} (reversible={preview.reversible})")
        print(f"store after preview: {store.read_text()}")

        receipt = await matimo.execute_tracked("set_status", {"id": "r1", "value": "closed"})
        print(f"executed: {receipt.result} undoable={receipt.undoable}")
        print(f"store after execute: {store.read_text()}")

        undone: Any = await matimo.undo(receipt.execution_id)
        print(f"undone: {undone}")
        print(f"store after undo: {store.read_text()}")

        try:
            await matimo.undo(receipt.execution_id)
        except Exception as exc:  # noqa: BLE001 - demo shows the refusal
            print(f"second undo refused: {exc}")
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
