"""Edit tool: insert, replace, delete and append lines, or replace exact text."""
from __future__ import annotations

import shutil
import time
from pathlib import Path
from typing import Any

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

# replace_text reads and writes whole files, so it has a size limit.
MAX_TEXT_BYTES = 10 * 1024 * 1024


def _resolve(file_path: str) -> Path:
    if file_path.startswith("~"):
        file_path = str(Path.home()) + file_path[1:]
    return enforce_file_roots(Path(file_path).resolve())


def _invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, details)


def _backup(resolved: Path) -> str:
    # The backup name may already be a link that points outside MATIMO_FILE_ROOTS.
    backup_path = enforce_file_roots(Path(f"{resolved}.backup").resolve())
    shutil.copy2(resolved, backup_path)
    return str(backup_path)


def _replace_text(params: dict[str, Any]) -> dict[str, Any]:
    """Replace an exact piece of text. Everything else in the file is left byte for byte."""
    start = time.monotonic()
    old_text = params.get("oldText")
    new_text = params.get("newText")
    if not isinstance(old_text, str) or not old_text:
        raise _invalid("Missing required parameter", {"reason": "oldText is required"})
    if not isinstance(new_text, str):
        raise _invalid("Missing required parameter", {"reason": "newText is required"})

    resolved = _resolve(str(params["filePath"]))
    if not resolved.is_file():
        raise MatimoError("File not found", ErrorCode.FILE_NOT_FOUND, {"filePath": str(resolved)})
    size = resolved.stat().st_size
    if size > MAX_TEXT_BYTES:
        raise _invalid("File too large", {"bytes": size, "maxBytes": MAX_TEXT_BYTES})

    # Bytes, not read_text, so line endings are not translated.
    try:
        original = resolved.read_bytes().decode("utf-8")
    except UnicodeDecodeError:
        raise _invalid("File is not UTF-8 text", {"filePath": str(resolved)}) from None

    search, replacement = old_text, new_text
    # A caller usually writes \n even when the file has Windows line endings.
    if search not in original and "\r\n" in original:
        search = old_text.replace("\r\n", "\n").replace("\n", "\r\n")
        replacement = new_text.replace("\r\n", "\n").replace("\n", "\r\n")

    occurrences = original.count(search)
    if occurrences == 0:
        raise _invalid("oldText not found", {"filePath": str(resolved)})
    if occurrences > 1 and params.get("replaceAll") is not True:
        raise _invalid(
            "oldText is not unique",
            {
                "occurrences": occurrences,
                "reason": "include more surrounding text, or set replaceAll to true",
            },
        )

    updated = original.replace(search, replacement)
    data = updated.encode("utf-8")
    if len(data) > MAX_TEXT_BYTES:
        raise _invalid("Result too large", {"maxBytes": MAX_TEXT_BYTES})

    backup_path = _backup(resolved) if params.get("backup", True) else None
    resolved.write_bytes(data)

    return {
        "success": True,
        "filePath": str(resolved),
        "operation": "replace_text",
        "linesAffected": occurrences * len(old_text.split("\n")),
        "backupCreated": backup_path is not None,
        "backupPath": backup_path,
        "previousContent": old_text,
        "newLineCount": len(updated.split("\n")),
        "replacements": occurrences,
        "duration": int((time.monotonic() - start) * 1000),
    }


async def run(params: dict) -> dict:  # type: ignore[type-arg]
    if str(params.get("operation", "")).lower() == "replace_text":
        return _replace_text(params)

    file_path: str = params["filePath"]
    operation: str = params["operation"].lower()
    content: str = params.get("content", "")
    if params.get("startLine") is None:
        raise _invalid("Missing required parameter", {"reason": "startLine is required"})
    start_line: int = int(params["startLine"])
    end_line: int | None = int(params["endLine"]) if params.get("endLine") is not None else None
    do_backup: bool = params.get("backup", True)

    resolved = _resolve(file_path)
    if not resolved.exists():
        raise FileNotFoundError(f"File not found: {resolved}")

    start = time.monotonic()
    original = resolved.read_text(encoding="utf-8")
    lines = original.splitlines(keepends=True)

    backup_created = False
    backup_path = None
    if do_backup:
        backup_path = _backup(resolved)
        backup_created = True

    prev_content = None
    lines_affected = 0

    if operation == "insert":
        new_lines = [ln + ("\n" if not ln.endswith("\n") else "") for ln in content.splitlines()]
        idx = start_line - 1
        lines = lines[:idx] + new_lines + lines[idx:]
        lines_affected = len(new_lines)
    elif operation == "replace":
        e = end_line or start_line
        s = start_line - 1
        prev_content = "".join(lines[s:e])
        new_lines = [ln + ("\n" if not ln.endswith("\n") else "") for ln in content.splitlines()]
        lines = lines[:s] + new_lines + lines[e:]
        lines_affected = len(new_lines)
    elif operation == "delete":
        e = end_line or start_line
        s = start_line - 1
        prev_content = "".join(lines[s:e])
        lines_affected = e - s
        lines = lines[:s] + lines[e:]
    elif operation == "append":
        new_lines = [ln + ("\n" if not ln.endswith("\n") else "") for ln in content.splitlines()]
        lines = lines + new_lines
        lines_affected = len(new_lines)
    else:
        raise ValueError(f"Unknown operation: {operation}")

    resolved.write_text("".join(lines), encoding="utf-8")
    duration = int((time.monotonic() - start) * 1000)

    return {
        "success": True,
        "filePath": str(resolved),
        "operation": operation,
        "linesAffected": lines_affected,
        "backupCreated": backup_created,
        "backupPath": backup_path,
        "previousContent": prev_content,
        "newLineCount": len(lines),
        "duration": duration,
    }
