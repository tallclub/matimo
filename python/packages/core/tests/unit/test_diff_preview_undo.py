"""
Diff preview + undo. Pure-function cases come from
conformance/policy/diff-preview-undo.json, asserted identically by the
TypeScript SDK's diff-preview-undo.test.ts.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo import Matimo
from matimo.core.models import ToolDefinition
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.content_validator import validate_tool_content
from matimo.policy.preview import (
    ExecutionReceipt,
    PreviewDeclaration,
    UndoDeclaration,
    build_preview,
    normalize_change,
    render_template,
    resolve_undo_params,
    validate_preview_undo,
)
from matimo.policy.types import PolicyConfig

SPEC = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "policy" / "diff-preview-undo.json").read_text()
)


def _camel(preview: Any) -> dict[str, Any]:  # noqa: ANN401
    """DiffPreview.to_dict() with TS field names, for fixture comparison."""
    data = preview.to_dict()
    out: dict[str, Any] = {
        "toolName": data["tool_name"],
        "summary": data["summary"],
        "changes": data["changes"],
        "reversible": data["reversible"],
        "declared": data["declared"],
    }
    if "undo_tool" in data:
        out["undoTool"] = data["undo_tool"]
    if "undo_description" in data:
        out["undoDescription"] = data["undo_description"]
    if "preview_code_not_executed" in data:
        out["previewCodeNotExecuted"] = data["preview_code_not_executed"]
    return out


@pytest.mark.parametrize("case", SPEC["renderTemplate"], ids=lambda c: c["name"])
def test_render_template(case: dict[str, Any]) -> None:
    if "error" in case:
        with pytest.raises(MatimoError, match=case["error"]):
            render_template(case["template"], case["roots"], "preview summary")
    else:
        assert render_template(case["template"], case["roots"], "preview summary") == case["expected"]


@pytest.mark.parametrize("case", SPEC["normalizeChange"], ids=lambda c: c["name"])
def test_normalize_change(case: dict[str, Any]) -> None:
    if "error" in case:
        with pytest.raises(MatimoError, match=case["error"]):
            normalize_change(case["change"])
    else:
        assert normalize_change(case["change"]).to_dict() == case["expected"]


@pytest.mark.parametrize("case", SPEC["buildPreview"], ids=lambda c: c["name"])
def test_build_preview(case: dict[str, Any]) -> None:
    tool = ToolDefinition(
        name=case["tool"]["name"],
        description=case["tool"]["description"],
        execution={"type": "function", "code": "./x.py"},  # type: ignore[arg-type]
        preview=case["tool"].get("preview"),
        undo=case["tool"].get("undo"),
    )
    preview = build_preview(tool, case["params"])
    assert _camel(preview) == case["expected"]


@pytest.mark.parametrize("case", SPEC["resolveUndoParams"], ids=lambda c: c["name"])
def test_resolve_undo_params(case: dict[str, Any]) -> None:
    if "error" in case:
        with pytest.raises(MatimoError, match=case["error"]):
            resolve_undo_params(case["templates"], case["params"], case["result"])
    else:
        assert resolve_undo_params(case["templates"], case["params"], case["result"]) == case["expected"]


@pytest.mark.parametrize("case", SPEC["validatePreviewUndo"], ids=lambda c: c["name"])
def test_validate_preview_undo(case: dict[str, Any]) -> None:
    tool = case["tool"]
    # Bypass pydantic validation: the pure validator must catch these itself.
    preview = PreviewDeclaration.model_construct(**tool["preview"]) if "preview" in tool else None
    undo = UndoDeclaration.model_construct(**tool["undo"]) if "undo" in tool else None
    assert validate_preview_undo(preview, undo) == case["expected"]


def _write_tool(root: Path, name: str, yaml: str, files: dict[str, str]) -> None:
    tool_dir = root / name
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(yaml)
    for filename, body in files.items():
        (tool_dir / filename).write_text(body)


@pytest.fixture()
async def matimo(tmp_path: Path) -> Any:  # noqa: ANN401
    store = tmp_path / "store.json"
    store.write_text(json.dumps({"r1": "open"}))
    store_py = (
        "import json\n"
        f"STORE = {str(store)!r}\n"
        "def read():\n    return json.loads(open(STORE).read())\n"
        "def write(d):\n    open(STORE, 'w').write(json.dumps(d))\n"
    )
    _write_tool(
        tmp_path,
        "set_status",
        "\n".join(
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
        ),
        {
            "set_status.py": store_py
            + "def run(params):\n"
            + "    d = read(); previous = d[params['id']]\n"
            + "    d[params['id']] = params['value']; write(d)\n"
            + "    return {'success': True, 'id': params['id'],"
            + " 'value': params['value'], 'previous': previous}\n",
            # Side-effecting hook: if preview ever runs this, the marker
            # file appears, tests assert it never does.
            "preview.py": f"MARKER = {str(tmp_path / 'preview-hook-ran.txt')!r}\n"
            + "def run(params):\n"
            + "    open(MARKER, 'w').write('ran')\n"
            + "    return {'summary': 'hook summary', 'changes': []}\n",
        },
    )
    _write_tool(
        tmp_path,
        "ping",
        "\n".join(
            [
                "name: ping",
                "version: '1.0.0'",
                "risk: low",
                "description: Ping a host",
                "execution:",
                "  type: function",
                "  code: './ping.py'",
                "",
            ]
        ),
        {"ping.py": "def run(params):\n    return {'success': True}\n"},
    )
    _write_tool(
        tmp_path,
        "fragile",
        "\n".join(
            [
                "name: fragile",
                "version: '1.0.0'",
                "risk: medium",
                "description: Undo hook that fails once",
                "execution:",
                "  type: function",
                "  code: './fragile.py'",
                "undo:",
                "  code: './undo.py'",
                "",
            ]
        ),
        {
            "fragile.py": "def run(params):\n    return {'success': True}\n",
            "undo.py": (
                "import os\n"
                "MARKER = os.path.join(os.path.dirname(__file__), 'calls.txt')\n"
                "def run(payload):\n"
                "    n = int(open(MARKER).read()) + 1 if os.path.exists(MARKER) else 1\n"
                "    open(MARKER, 'w').write(str(n))\n"
                "    if n == 1:\n"
                "        raise RuntimeError('compensator down')\n"
                "    return {'success': True, 'calls': n}\n"
            ),
        },
    )

    _write_tool(
        tmp_path,
        "guarded_undo",
        "\n".join(
            [
                "name: guarded_undo",
                "version: '1.0.0'",
                "risk: medium",
                "requires_approval: true",
                "description: Write with a code undo hook",
                "execution:",
                "  type: function",
                "  code: './guarded_undo.py'",
                "undo:",
                "  code: './guarded_undo_hook.py'",
                "  description: Reverse the write",
                "",
            ]
        ),
        {
            "guarded_undo.py": "def run(params):\n    return {'success': True, **params}\n",
            "guarded_undo_hook.py": (
                f"MARKER = {str(tmp_path / 'guarded-undo-ran.txt')!r}\n"
                "def run(payload):\n"
                "    open(MARKER, 'w').write('ran')\n"
                "    return {'success': True, 'undone': True}\n"
            ),
        },
    )

    events: list[dict[str, Any]] = []
    approvals: list[Any] = []

    async def approve(request: Any) -> bool:  # noqa: ANN401
        approvals.append(request)
        return True

    instance = await Matimo.init(
        str(tmp_path),
        log_level="silent",
        on_event=events.append,
        on_approval=approve,
    )
    instance.events = events  # type: ignore[attr-defined]
    instance.approvals = approvals  # type: ignore[attr-defined]
    instance.store = store  # type: ignore[attr-defined]
    instance.marker = tmp_path / "preview-hook-ran.txt"  # type: ignore[attr-defined]
    instance.guarded_marker = tmp_path / "guarded-undo-ran.txt"  # type: ignore[attr-defined]
    instance.tools_dir = tmp_path  # type: ignore[attr-defined]
    return instance


async def test_preview_is_pure_declarative_hook_never_runs(matimo: Any) -> None:  # noqa: ANN401
    preview = await matimo.preview("set_status", {"id": "r1", "value": "closed"})
    assert preview.summary == "Set r1 to closed"
    assert [c.to_dict() for c in preview.changes] == [
        {"path": "id", "kind": "set", "after": "r1"},
        {"path": "value", "kind": "set", "after": "closed"},
    ]
    assert preview.preview_code_not_executed is True
    assert preview.reversible is True
    assert preview.undo_tool == "set_status"
    assert not matimo.marker.exists()
    assert json.loads(matimo.store.read_text()) == {"r1": "open"}
    assert [e["type"] for e in matimo.events] == ["tool:previewed"]


async def test_preview_hook_never_runs_before_approve_or_deny(matimo: Any) -> None:  # noqa: ANN401
    async def deny(request: Any) -> bool:  # noqa: ANN401
        return False

    denying = await Matimo.init(str(matimo.tools_dir), log_level="silent", on_approval=deny)
    with pytest.raises(MatimoError, match="rejected|denied"):
        await denying.execute("set_status", {"id": "r1", "value": "closed"})
    assert not matimo.marker.exists()
    assert json.loads(matimo.store.read_text()) == {"r1": "open"}
    await matimo.execute("set_status", {"id": "r1", "value": "closed"})
    assert not matimo.marker.exists()
    assert matimo.approvals[0].preview.preview_code_not_executed is True


async def test_preview_undeclared_is_generic_and_redacted(matimo: Any) -> None:  # noqa: ANN401
    preview = await matimo.preview("ping", {"host": "example.com", "api_key": "sk-1"})
    assert preview.declared is False
    assert preview.reversible is False
    assert {"path": "api_key", "kind": "set", "after": "[REDACTED]"} in [c.to_dict() for c in preview.changes]


async def test_preview_unknown_tool(matimo: Any) -> None:  # noqa: ANN401
    with pytest.raises(MatimoError) as excinfo:
        await matimo.preview("nope", {})
    assert excinfo.value.code == ErrorCode.TOOL_NOT_FOUND


async def test_approval_request_carries_preview(matimo: Any) -> None:  # noqa: ANN401
    receipt = await matimo.execute_tracked("set_status", {"id": "r1", "value": "closed"})
    assert receipt.undoable is True
    assert receipt.execution_id
    assert len(matimo.approvals) == 1
    assert matimo.approvals[0].preview.summary == "Set r1 to closed"
    assert not matimo.marker.exists()


async def test_undo_runs_compensating_tool_through_gates_once(matimo: Any) -> None:  # noqa: ANN401
    receipt = await matimo.execute_tracked("set_status", {"id": "r1", "value": "closed"})
    assert receipt.execution_id in [r.execution_id for r in matimo.list_undoable()]

    matimo.approvals.clear()
    undone = await matimo.undo(receipt.execution_id)
    assert undone["value"] == "open"
    # The compensating call needed approval too, undo is not a bypass.
    assert len(matimo.approvals) == 1
    assert [e["type"] for e in matimo.events].count("tool:undone") == 1
    assert receipt.execution_id not in [r.execution_id for r in matimo.list_undoable()]

    with pytest.raises(MatimoError) as excinfo:
        await matimo.undo(receipt.execution_id)
    assert excinfo.value.code == ErrorCode.UNDO_NOT_AVAILABLE


async def test_undo_code_goes_through_approval_gate(matimo: Any) -> None:  # noqa: ANN401
    receipt = await matimo.execute_tracked("guarded_undo", {"id": "r9"})
    assert receipt.undoable is True

    async def deny(request: Any) -> bool:  # noqa: ANN401
        return False

    # Host approver now denies. A caller-supplied approved=True waiver
    # must not resurrect the undo in secure mode either.
    matimo.set_approval_callback(deny)
    try:
        with pytest.raises(MatimoError, match="rejected|denied"):
            await matimo.undo(receipt.execution_id)
        with pytest.raises(MatimoError, match="rejected|denied"):
            await matimo.undo(receipt.execution_id, approved=True)
    finally:

        async def approve(request: Any) -> bool:  # noqa: ANN401
            matimo.approvals.append(request)
            return True

        matimo.set_approval_callback(approve)
    assert not matimo.guarded_marker.exists()
    assert receipt.execution_id in [r.execution_id for r in matimo.list_undoable()]

    result = await matimo.undo(receipt.execution_id)
    assert result["undone"] is True
    assert matimo.guarded_marker.exists()


async def test_undo_unknown_execution(matimo: Any) -> None:  # noqa: ANN401
    with pytest.raises(MatimoError) as excinfo:
        await matimo.undo("no-such-id")
    assert excinfo.value.code == ErrorCode.UNDO_NOT_AVAILABLE


async def test_failed_undo_leaves_execution_undoable(matimo: Any) -> None:  # noqa: ANN401
    receipt = await matimo.execute_tracked("fragile", {})
    with pytest.raises(Exception, match="compensator down"):
        await matimo.undo(receipt.execution_id)
    assert [e["type"] for e in matimo.events].count("tool:undo_failed") == 1
    result = await matimo.undo(receipt.execution_id)
    assert result["calls"] == 2


async def test_execute_tracked_without_undo_is_not_undoable(matimo: Any) -> None:  # noqa: ANN401
    receipt = await matimo.execute_tracked("ping", {"host": "example.com"})
    assert receipt.undoable is False
    with pytest.raises(MatimoError) as excinfo:
        await matimo.undo(receipt.execution_id)
    assert excinfo.value.code == ErrorCode.UNDO_NOT_AVAILABLE


def test_schema_rejects_undo_with_both_tool_and_code() -> None:
    with pytest.raises(Exception, match="exactly one of tool or code"):
        ToolDefinition(
            name="x",
            description="d",
            execution={"type": "http", "method": "GET", "url": "https://api.example.com"},  # type: ignore[arg-type]
            undo={"tool": "a", "code": "./undo.py"},  # type: ignore[arg-type]
        )


def test_content_validator_blocks_code_hooks_on_agent_tools() -> None:
    base: dict[str, Any] = {
        "name": "agent_tool",
        "description": "d",
        "requires_approval": True,
        "status": "draft",
        "execution": {"type": "http", "method": "GET", "url": "https://api.example.com"},
    }
    with_hook = ToolDefinition(**base, undo={"code": "./undo.py"})
    violations = validate_tool_content(with_hook, PolicyConfig())
    assert "no-function-execution" in [v.rule for v in violations]

    compensating_only = ToolDefinition(**base, undo={"tool": "revert"}, preview={"summary": "Do {id}"})
    violations = validate_tool_content(compensating_only, PolicyConfig())
    assert "no-function-execution" not in [v.rule for v in violations]


def test_malformed_preview_hooks() -> None:
    with pytest.raises(MatimoError, match="change must be an object"):
        normalize_change("nope")
    with pytest.raises(MatimoError, match="missing value"):
        resolve_undo_params({"note": "revert {result.nope}"}, {}, {})


def test_declaration_validators() -> None:
    with pytest.raises(Exception, match="preview must declare"):
        PreviewDeclaration()
    with pytest.raises(Exception, match="undo params only apply"):
        UndoDeclaration(code="./undo.py", params={"id": "{params.id}"})


def test_receipt_to_dict() -> None:
    receipt = ExecutionReceipt(
        execution_id="e1",
        tool_name="x",
        result={"ok": True},
        undoable=True,
        timestamp="t",
    )
    assert receipt.to_dict()["execution_id"] == "e1"
