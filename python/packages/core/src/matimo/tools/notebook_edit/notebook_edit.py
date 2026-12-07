"""Notebook edit tool: replace, insert or delete one cell of a Jupyter notebook.

Mirrors: typescript/packages/core/tools/notebook_edit/notebook_edit.ts
"""
from __future__ import annotations

import json
import re
import time
import uuid
from pathlib import Path
from typing import Any, cast

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

MAX_BYTES = 10 * 1024 * 1024
OPERATIONS = ["replace", "insert", "delete"]
CELL_TYPES = ["code", "markdown", "raw"]


def _invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, details)


def _to_lines(source: str) -> list[str]:
    """Jupyter stores source as a list of lines, each keeping its newline."""
    return re.findall(r"[^\n]*\n|[^\n]+", source)


def _load(resolved: Path) -> dict[str, Any]:
    if not resolved.is_file():
        raise MatimoError("File not found", ErrorCode.FILE_NOT_FOUND, {"filePath": str(resolved)})
    size = resolved.stat().st_size
    if size > MAX_BYTES:
        raise _invalid("File too large", {"bytes": size, "maxBytes": MAX_BYTES})
    try:
        notebook = json.loads(resolved.read_bytes().decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise _invalid("Not a Jupyter notebook", {"filePath": str(resolved)}) from None
    version = notebook.get("nbformat") if isinstance(notebook, dict) else None
    if not isinstance(version, int) or version < 4 or not isinstance(notebook.get("cells"), list):
        raise _invalid(
            "Not a Jupyter notebook",
            {"filePath": str(resolved), "reason": "notebook format 4 or later is required"},
        )
    return cast("dict[str, Any]", notebook)


def _build_cell(previous: dict[str, Any], cell_type: str, source: str) -> dict[str, Any]:
    """A cell of the given type, with keys in the order Jupyter writes them."""
    handled = ("cell_type", "execution_count", "outputs", "id", "metadata", "source")
    cell: dict[str, Any] = {"cell_type": cell_type}
    # Old results would no longer belong to the new source.
    if cell_type == "code":
        cell["execution_count"] = None
    if "id" in previous:
        cell["id"] = previous["id"]
    cell["metadata"] = previous.get("metadata", {})
    if cell_type == "code":
        cell["outputs"] = []
    cell["source"] = _to_lines(source)
    cell.update({k: v for k, v in previous.items() if k not in handled})
    return cell


async def run(params: dict[str, Any]) -> dict[str, Any]:
    file_path = params.get("filePath")
    operation = params.get("operation")
    cell_index = params.get("cellIndex")
    cell_type = params.get("cellType")
    source = params.get("source")
    start = time.monotonic()

    if not file_path:
        raise _invalid("Missing required parameter", {"reason": "filePath is required"})
    if operation not in OPERATIONS:
        raise _invalid(
            "Unknown operation", {"operation": operation, "supportedOperations": OPERATIONS}
        )
    if cell_type is not None and cell_type not in CELL_TYPES:
        raise _invalid("Unknown cellType", {"cellType": cell_type, "supportedTypes": CELL_TYPES})
    if operation != "delete" and not isinstance(source, str):
        raise _invalid("Missing required parameter", {"reason": "source is required"})
    if operation == "insert" and cell_type is None:
        raise _invalid("Missing required parameter", {"reason": "cellType is required to insert"})

    resolved = enforce_file_roots(Path(str(file_path)).expanduser().resolve())
    notebook = _load(resolved)
    cells: list[dict[str, Any]] = notebook["cells"]

    # Inserting may also place a cell after the last one.
    last = len(cells) if operation == "insert" else len(cells) - 1
    if isinstance(cell_index, float) and cell_index.is_integer():
        cell_index = int(cell_index)
    if not isinstance(cell_index, int) or not 0 <= cell_index <= last:
        raise _invalid("Invalid cellIndex", {"cellIndex": cell_index, "cellCount": len(cells)})

    if operation == "delete":
        del cells[cell_index]
    elif operation == "replace":
        current = cells[cell_index]
        cells[cell_index] = _build_cell(
            current, cell_type or str(current.get("cell_type")), str(source)
        )
    else:
        # Cell ids exist from format 4.5.
        needs_id = notebook["nbformat"] > 4 or (notebook.get("nbformat_minor") or 0) >= 5
        seed = {"id": uuid.uuid4().hex[:8]} if needs_id else {}
        cells.insert(cell_index, _build_cell(seed, str(cell_type), str(source)))

    resolved.write_bytes((json.dumps(notebook, indent=1, ensure_ascii=False) + "\n").encode())

    return {
        "success": True,
        "filePath": str(resolved),
        "operation": operation,
        "cellIndex": cell_index,
        "cellCount": len(cells),
        "duration": int((time.monotonic() - start) * 1000),
    }
