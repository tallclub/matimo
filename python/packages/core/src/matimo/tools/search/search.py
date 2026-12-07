"""Search tool — search files by name or content."""
from __future__ import annotations

import fnmatch
import logging
import os
import re
import stat
import time
from collections.abc import Iterator
from pathlib import Path

from matimo.errors import MatimoError
from matimo.policy.file_roots import enforce_file_roots

logger = logging.getLogger("matimo")

ALWAYS_EXCLUDE = {"node_modules", ".git", "dist", "build", "__pycache__", ".venv", ".mypy_cache"}


def _resolve_dir(directory: str) -> Path:
    if directory.startswith("~"):
        directory = str(Path.home()) + directory[1:]
    return enforce_file_roots(Path(directory).resolve())


def _match_segments(parts: list[str], patterns: list[str]) -> bool:
    """Match path segments one by one: * stays inside a folder, ** spans any number."""
    if not patterns:
        return not parts
    if patterns[0] == "**":
        return _match_segments(parts, patterns[1:]) or (bool(parts) and _match_segments(parts[1:], patterns))
    return bool(parts) and fnmatch.fnmatch(parts[0], patterns[0]) and _match_segments(parts[1:], patterns[1:])


def _matches_pattern(path: Path, rel: Path, file_pattern: str) -> bool:
    if fnmatch.fnmatch(path.name, file_pattern) or fnmatch.fnmatch(str(path), file_pattern):
        return True
    posix = file_pattern.replace(os.sep, "/")
    if "/" not in posix:
        return False
    # A pattern with a folder in it, such as src/*.ts, is relative to the searched directory.
    segments = [s for s in posix.split("/") if s not in ("", ".")]
    return _match_segments(list(rel.parts), segments)


def _matches_exclude(rel: str, pattern: str) -> bool:
    if fnmatch.fnmatch(rel, pattern):
        return True
    # A leading **/ also matches zero folders, as it does in the TypeScript SDK.
    return pattern.startswith("**/") and _matches_exclude(rel, pattern[3:])


def _excluded(path: Path, exclude_patterns: list[str]) -> bool:
    for part in path.parts:
        if part in ALWAYS_EXCLUDE:
            return True
    return any(_matches_exclude(str(path), pat) for pat in exclude_patterns)


def _excluded_dir(rel_dir: Path, exclude_patterns: list[str]) -> bool:
    """True when every file under rel_dir would be excluded, so the walk can skip it."""
    if rel_dir.name in ALWAYS_EXCLUDE:
        return True
    posix = rel_dir.as_posix()
    return any(
        _matches_exclude(posix, pat[: pat.rindex("/")])
        for pat in (p.replace(os.sep, "/") for p in exclude_patterns)
        if pat.endswith(("/**", "/*"))
    )


def _is_junction(path: str) -> bool:
    """Windows junctions (used by pnpm) are not symlinks, so os.walk would follow them."""
    try:
        tag = getattr(os.lstat(path), "st_reparse_tag", 0)
    except OSError:
        return False
    return tag != 0 and tag == getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", None)


def _walk_files(root: Path, exclude_patterns: list[str]) -> Iterator[Path]:
    """Yield files under root without entering excluded folders, symlinked folders or junctions."""
    for current, dirs, files in os.walk(root):  # os.walk does not follow symlinked folders
        folder = Path(current)
        rel_folder = folder.relative_to(root)
        dirs[:] = [
            d
            for d in dirs
            if not _excluded_dir(rel_folder / d, exclude_patterns) and not _is_junction(os.path.join(current, d))
        ]
        for name in files:
            yield folder / name


async def run(params: dict) -> dict:  # type: ignore[type-arg]
    query: str = params["query"]
    directory: str = params.get("directory", ".")
    file_pattern: str = params.get("filePattern", "*")
    is_regex: bool = bool(params.get("isRegex", False))
    case_sensitive: bool = bool(params.get("caseSensitive", False))
    max_results: int = int(params.get("maxResults", 50))
    context_lines: int = int(params.get("contextLines", 2))
    exclude_patterns: list[str] = params.get("excludePatterns", ["**/node_modules/**", "**/.git/**"])

    resolved_dir = _resolve_dir(directory)
    if not resolved_dir.exists():
        raise FileNotFoundError(f"Directory not found: {resolved_dir}")

    flags = 0 if case_sensitive else re.IGNORECASE
    if is_regex:
        pattern = re.compile(query, flags)
    else:
        escaped = re.escape(query)
        pattern = re.compile(escaped, flags)

    start = time.monotonic()
    matches = []
    files_searched = 0
    truncated = False

    for fp in sorted(_walk_files(resolved_dir, exclude_patterns)):
        rel = fp.relative_to(resolved_dir)
        if _excluded(rel, exclude_patterns):
            continue
        if file_pattern != "*" and not _matches_pattern(fp, rel, file_pattern):
            continue
        if not fp.is_file():
            continue
        try:
            enforce_file_roots(fp.resolve())  # symlinks may point outside MATIMO_FILE_ROOTS
        except MatimoError:
            continue
        try:
            text = fp.read_text(encoding="utf-8", errors="ignore")
        except Exception as exc:
            logger.debug("search: skipping unreadable file %s: %s", fp, exc)
            continue
        files_searched += 1
        lines = text.splitlines()
        for i, line in enumerate(lines):
            m = pattern.search(line)
            if m:
                ctx_start = max(0, i - context_lines)
                ctx_end = min(len(lines), i + context_lines + 1)
                context = lines[ctx_start:ctx_end]
                matches.append({
                    "filePath": str(fp),
                    "lineNumber": i + 1,
                    "lineContent": line,
                    "matchIndex": m.start(),
                    "context": context,
                })
                if len(matches) >= max_results:
                    truncated = True
                    break
        if truncated:
            break

    duration = int((time.monotonic() - start) * 1000)
    return {
        "success": True,
        "query": query,
        "directory": str(resolved_dir),
        "pattern": file_pattern,
        "matches": matches,
        "totalMatches": len(matches),
        "filesSearched": files_searched,
        "duration": duration,
        "truncated": truncated,
    }
