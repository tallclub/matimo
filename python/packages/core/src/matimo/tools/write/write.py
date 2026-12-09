"""Write tool: create a file, or replace one when overwrite is set.

Mirrors: typescript/packages/core/tools/write/write.ts
"""
from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

MAX_BYTES = 10 * 1024 * 1024

ENCODINGS = {
    "utf8": "utf-8",
    "utf-8": "utf-8",
    # No byte order mark, as in TypeScript.
    "utf16": "utf-16-le",
    "utf-16": "utf-16-le",
    "ascii": "ascii",
    "latin1": "latin-1",
}


def _invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, details)


def _encode(content: str, name: str) -> bytes:
    encoding = ENCODINGS.get(name.lower())
    if encoding is None:
        raise _invalid("Unsupported encoding", {"encoding": name})
    try:
        return content.encode(encoding)
    except UnicodeEncodeError:
        raise _invalid("Content cannot be written in this encoding", {"encoding": name}) from None


async def run(params: dict[str, Any]) -> dict[str, Any]:
    file_path = params.get("filePath")
    content = params.get("content")
    overwrite = params.get("overwrite") is True
    encoding = str(params.get("encoding") or "utf8")
    start = time.monotonic()

    if not file_path:
        raise _invalid("Missing required parameter", {"reason": "filePath is required"})
    if not isinstance(content, str):
        raise _invalid("Missing required parameter", {"reason": "content must be a string"})

    given = Path(str(file_path)).expanduser()
    resolved = enforce_file_roots(given.resolve())
    data = _encode(content, encoding)
    if len(data) > MAX_BYTES:
        raise _invalid("Content too large", {"bytes": len(data), "maxBytes": MAX_BYTES})
    if resolved.is_dir():
        raise _invalid("Path is a directory", {"filePath": str(resolved)})

    # lexists also reports a link whose target is missing, as TypeScript does.
    existed = os.path.lexists(given)
    exists_error = _invalid(
        "File already exists",
        {"filePath": str(resolved), "reason": "set overwrite to true to replace it"},
    )
    if existed and not overwrite:
        raise exists_error

    resolved.parent.mkdir(parents=True, exist_ok=True)
    try:
        # "x" fails if the file was created since the check above.
        with resolved.open("wb" if overwrite else "xb") as handle:
            handle.write(data)
    except FileExistsError:
        raise exists_error from None

    return {
        "success": True,
        "filePath": str(resolved),
        "bytesWritten": len(data),
        "created": not existed,
        "duration": int((time.monotonic() - start) * 1000),
    }
