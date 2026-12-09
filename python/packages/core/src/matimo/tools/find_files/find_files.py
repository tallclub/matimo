"""Find files tool: list files whose path matches a glob, by the same rules as search.

Mirrors: typescript/packages/core/tools/find_files/find_files.ts
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from matimo.core.file_match import match_files
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

DEFAULT_MAX_RESULTS = 100
MAX_RESULTS = 1000


def _invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, details)


def _inside_roots(path: Path) -> bool:
    try:
        # A symlink inside the directory may point outside MATIMO_FILE_ROOTS.
        enforce_file_roots(path.resolve())
    except MatimoError:
        return False
    return True


async def run(params: dict[str, Any]) -> dict[str, Any]:
    pattern = params.get("pattern")
    directory = str(params.get("directory") or ".")
    exclude_patterns: list[str] = params.get("excludePatterns") or []
    max_results = params.get("maxResults")
    start = time.monotonic()

    if not pattern:
        raise _invalid("Missing required parameter", {"reason": "pattern is required"})
    requested = DEFAULT_MAX_RESULTS if max_results is None else max_results
    if not isinstance(requested, int | float) or requested != int(requested) or requested < 1:
        raise _invalid("Invalid maxResults", {"reason": "maxResults must be a positive integer"})
    limit = min(int(requested), MAX_RESULTS)

    resolved_dir = enforce_file_roots(Path(directory).expanduser().resolve())
    if not resolved_dir.exists():
        raise MatimoError(
            "Directory not found", ErrorCode.FILE_NOT_FOUND, {"directory": str(resolved_dir)}
        )
    if not resolved_dir.is_dir():
        raise _invalid("Not a directory", {"directory": str(resolved_dir)})

    files = sorted(
        path.relative_to(resolved_dir).as_posix()
        for path in match_files(resolved_dir, str(pattern), exclude_patterns)
        if path.is_file() and _inside_roots(path)
    )

    return {
        "success": True,
        "directory": str(resolved_dir),
        "pattern": pattern,
        "files": files[:limit],
        "totalMatches": len(files),
        "truncated": len(files) > limit,
        "duration": int((time.monotonic() - start) * 1000),
    }
