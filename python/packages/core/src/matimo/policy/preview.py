"""
Diff preview + undo (compensating action) declarations.

A tool may declare, in its YAML definition:

    preview:
      summary: "Set {field} to {value} on record {id}"  # {param} templates
      code: "./preview.py"   # optional hook: def preview(params) -> dict
    undo:
      tool: revert_record    # compensating tool, run through execute() gates, OR
      code: "./undo.py"      # hook: def undo(payload) with {params, result}
      params:                # templates resolved from the original call
        id: "{params.id}"
        value: "{result.previous}"
      description: "Restore the previous value"

``preview.code`` / ``undo.code`` are arbitrary code, exactly like a
``type: function`` tool: the content validator blocks them on
agent-created tools unless function tools are allowed.

This module is pure (no I/O): template rendering, change normalisation
and undo-parameter resolution. The instance runs the hooks and the
compensating tool. Mirrors policy/preview.ts in the TypeScript SDK; both
assert conformance/policy/diff-preview-undo.json.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal, cast

from pydantic import BaseModel, model_validator

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.audit_sink import redact_secrets

ChangeKind = Literal["create", "update", "delete", "set"]
_CHANGE_KINDS: tuple[str, ...] = ("create", "update", "delete", "set")
_PLACEHOLDER = re.compile(r"\{([^{}]+)\}")
_WHOLE_PLACEHOLDER = re.compile(r"^\{([^{}]+)\}$")


class PreviewDeclaration(BaseModel):
    """Declared ``preview:`` block. At least one field. Mirrors TS."""

    summary: str | None = None
    code: str | None = None

    @model_validator(mode="after")
    def _at_least_one(self) -> PreviewDeclaration:
        if not self.summary and not self.code:
            raise ValueError("preview must declare summary and/or code")
        return self


class UndoDeclaration(BaseModel):
    """Declared ``undo:`` block. Exactly one of tool / code. Mirrors TS."""

    tool: str | None = None
    code: str | None = None
    params: dict[str, str] | None = None
    description: str | None = None

    @model_validator(mode="after")
    def _exactly_one(self) -> UndoDeclaration:
        if bool(self.tool) == bool(self.code):
            raise ValueError("undo must declare exactly one of tool or code")
        if self.code and self.params is not None:
            raise ValueError("undo params only apply to a compensating tool, not a code hook")
        return self


@dataclass
class PreviewChange:
    path: str
    kind: ChangeKind
    before: Any = None
    after: Any = None
    has_before: bool = field(default=False, repr=False)
    has_after: bool = field(default=False, repr=False)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"path": self.path, "kind": self.kind}
        if self.has_before:
            out["before"] = self.before
        if self.has_after:
            out["after"] = self.after
        return out


@dataclass
class DiffPreview:
    """What ``matimo.preview(tool, params)`` returns; approvers see it too."""

    tool_name: str
    summary: str
    changes: list[PreviewChange]
    reversible: bool
    declared: bool
    undo_tool: str | None = None
    undo_description: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "tool_name": self.tool_name,
            "summary": self.summary,
            "changes": [change.to_dict() for change in self.changes],
            "reversible": self.reversible,
            "declared": self.declared,
        }
        if self.undo_tool is not None:
            out["undo_tool"] = self.undo_tool
        if self.undo_description is not None:
            out["undo_description"] = self.undo_description
        return out


@dataclass
class ExecutionReceipt:
    """Receipt from execute_tracked(); execution_id is the audit trace_id."""

    execution_id: str
    tool_name: str
    result: Any
    undoable: bool
    timestamp: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "execution_id": self.execution_id,
            "tool_name": self.tool_name,
            "result": self.result,
            "undoable": self.undoable,
            "timestamp": self.timestamp,
        }


def lookup_path(root: Any, dotted: str) -> Any:  # noqa: ANN401
    """Resolve a dotted path (``a.b.0``) inside a value; None when absent."""
    current: Any = root
    for part in dotted.split("."):
        if isinstance(current, dict):
            current = current.get(part)
        elif isinstance(current, (list, tuple)) and part.isdigit():
            index = int(part)
            current = current[index] if index < len(current) else None
        else:
            return None
    return current


def _render_value(value: Any) -> str:  # noqa: ANN401
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    return json.dumps(value, separators=(",", ":"), default=str)


def _resolve_placeholder(name: str, roots: dict[str, Any], template: str, what: str) -> Any:  # noqa: ANN401
    root_names = list(roots)
    head, dot, rest = name.partition(".")
    if dot and head in roots:
        value = lookup_path(roots[head], rest)
    else:
        value = lookup_path(roots[root_names[0]], name)
    if value is None:
        raise MatimoError(
            f"{what} template references missing value '{{{name}}}'",
            ErrorCode.INVALID_PARAMETER,
            {"template": template, "placeholder": name},
        )
    return value


def render_template(template: str, roots: dict[str, Any], what: str) -> str:
    """
    Render a ``{placeholder}`` template against named roots. A placeholder is
    either ``root.path`` or a bare name looked up in the first root.
    Secret-named values are redacted before rendering. Raises
    INVALID_PARAMETER when a placeholder cannot be resolved — a declared
    template naming a missing value is a definition bug, and a preview must
    not silently misdescribe the call an approver is about to allow.
    Mirrors renderTemplate() in preview.ts. Note: a legitimately-None value
    counts as missing, same as ``undefined`` in TypeScript.
    """
    safe_roots: dict[str, Any] = redact_secrets(roots)

    def replace(match: re.Match[str]) -> str:
        name = match.group(1).strip()
        return _render_value(_resolve_placeholder(name, safe_roots, template, what))

    return _PLACEHOLDER.sub(replace, template)


def resolve_undo_params(
    templates: dict[str, str] | None,
    params: dict[str, Any],
    result: Any,  # noqa: ANN401
) -> dict[str, Any]:
    """
    Resolve undo parameter templates against the original params and result.
    A template that is exactly one placeholder keeps the value's type;
    anything else is rendered as a string. Values are NOT redacted — they
    are inputs to the compensating call, not display text.
    Mirrors resolveUndoParams() in preview.ts.
    """
    roots: dict[str, Any] = {"params": params, "result": result}
    resolved: dict[str, Any] = {}
    for key, template in (templates or {}).items():
        whole = _WHOLE_PLACEHOLDER.match(template.strip())
        if whole:
            name = whole.group(1).strip()
            resolved[key] = _resolve_placeholder(name, roots, template, "undo params")
        else:

            def replace(match: re.Match[str], template: str = template) -> str:
                name = match.group(1).strip()
                return _render_value(_resolve_placeholder(name, roots, template, "undo params"))

            resolved[key] = _PLACEHOLDER.sub(replace, template)
    return resolved


def normalize_change(raw: Any) -> PreviewChange:  # noqa: ANN401
    """Infer/normalise one change from a preview hook; redacts secret values."""
    if not isinstance(raw, dict):
        raise MatimoError(
            "preview hook change must be an object",
            ErrorCode.INVALID_PARAMETER,
            {"change": raw},
        )
    path = raw.get("path")
    if not isinstance(path, str) or not path:
        raise MatimoError(
            "preview hook change needs a non-empty string path",
            ErrorCode.INVALID_PARAMETER,
            {"change": raw},
        )
    has_before = raw.get("before") is not None
    has_after = raw.get("after") is not None
    kind = raw.get("kind")
    if kind is not None:
        if kind not in _CHANGE_KINDS:
            raise MatimoError(
                f"preview hook change kind must be one of {', '.join(_CHANGE_KINDS)}",
                ErrorCode.INVALID_PARAMETER,
                {"change": raw},
            )
    elif not has_before and has_after:
        kind = "create"
    elif has_before and not has_after:
        kind = "delete"
    else:
        kind = "update"
    # Redact through a wrapper keyed by the leaf name so a change at
    # ``credentials.api_key`` is redacted like a secret-named param.
    leaf = path.split(".")[-1]
    change = PreviewChange(
        path=path,
        kind=cast(ChangeKind, kind),  # validated against _CHANGE_KINDS above
        has_before=has_before,
        has_after=has_after,
    )
    if has_before:
        change.before = redact_secrets({leaf: raw["before"]})[leaf]
    if has_after:
        change.after = redact_secrets({leaf: raw["after"]})[leaf]
    return change


def build_preview(
    tool: Any,  # noqa: ANN401 - ToolDefinition, avoids a models import cycle
    params: dict[str, Any],
    hook_result: Any = None,  # noqa: ANN401
) -> DiffPreview:
    """
    Build a DiffPreview from a tool, its params and an optional hook result.
    Without a hook, changes are the (redacted) params themselves, kind
    ``set`` — an honest generic preview claiming no before-state it does
    not know. Mirrors buildPreview() in preview.ts.
    """
    declaration = tool.preview
    undo = tool.undo
    summary: str | None = None
    changes: list[PreviewChange] | None = None

    if hook_result is not None:
        if not isinstance(hook_result, dict):
            raise MatimoError(
                "preview hook must return an object { summary?, changes? }",
                ErrorCode.INVALID_PARAMETER,
                {"tool_name": tool.name},
            )
        if hook_result.get("summary") is not None:
            if not isinstance(hook_result["summary"], str):
                raise MatimoError(
                    "preview hook summary must be a string",
                    ErrorCode.INVALID_PARAMETER,
                    {"tool_name": tool.name},
                )
            summary = hook_result["summary"]
        if hook_result.get("changes") is not None:
            if not isinstance(hook_result["changes"], list):
                raise MatimoError(
                    "preview hook changes must be an array",
                    ErrorCode.INVALID_PARAMETER,
                    {"tool_name": tool.name},
                )
            changes = [normalize_change(entry) for entry in hook_result["changes"]]

    if summary is None and declaration is not None and declaration.summary:
        summary = render_template(declaration.summary, {"params": params}, "preview summary")
    if summary is None:
        summary = f"{tool.name}: {tool.description}"
    if changes is None:
        safe_params: dict[str, Any] = redact_secrets(params)
        changes = [
            PreviewChange(path=path, kind="set", after=after, has_after=True) for path, after in safe_params.items()
        ]

    return DiffPreview(
        tool_name=tool.name,
        summary=summary,
        changes=changes,
        reversible=undo is not None,
        declared=declaration is not None,
        undo_tool=undo.tool if undo is not None else None,
        undo_description=undo.description if undo is not None else None,
    )


def validate_preview_undo(preview: PreviewDeclaration | None, undo: UndoDeclaration | None) -> list[str]:
    """
    Validate preview/undo declarations. Returns human-readable problems;
    empty means valid. Mirrors validatePreviewUndo() in preview.ts.
    """
    problems: list[str] = []
    if preview is not None and not preview.summary and not preview.code:
        problems.append("preview must declare summary and/or code")
    if undo is not None:
        if bool(undo.tool) == bool(undo.code):
            problems.append("undo must declare exactly one of tool or code")
        if undo.code and undo.params is not None:
            problems.append("undo params only apply to a compensating tool, not a code hook")
    return problems
