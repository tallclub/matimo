"""The file matching rules shared by the search and find_files tools.

Mirrors: typescript/packages/core/src/core/file-match.ts
"""
from __future__ import annotations

import fnmatch
import os
import stat
from collections.abc import Iterator
from pathlib import Path

# Skipped unless filePattern names the folder.
DEFAULT_SKIPPED = ("node_modules", ".git")


def _expand_braces(pattern: str) -> list[str]:
    """Expand {a,b} alternatives, including nested ones. A brace without a comma is literal."""
    stack: list[tuple[int, list[int]]] = []
    for i, char in enumerate(pattern):
        if char == "{":
            stack.append((i, []))
        elif char == "," and stack:
            stack[-1][1].append(i)
        elif char == "}" and stack:
            start, commas = stack.pop()
            if not commas:
                continue
            cuts = [start, *commas, i]
            return [
                expanded
                for left, right in zip(cuts, cuts[1:], strict=False)
                for expanded in _expand_braces(pattern[:start] + pattern[left + 1 : right] + pattern[i + 1 :])
            ]
    return [pattern]


def _compile(pattern: str) -> list[list[str]]:
    """
    Turn a glob into segment lists, one per brace alternative, relative to the searched
    directory. A pattern without a slash, such as *.ts, matches at any depth.
    """
    posix = pattern.replace(os.sep, "/")
    compiled = []
    for alternative in _expand_braces(posix):
        segments = [s for s in alternative.split("/") if s not in ("", ".")]
        compiled.append(segments if "/" in alternative else ["**", *segments])
    return compiled


def _match_segments(parts: tuple[str, ...], patterns: list[str], dot: bool) -> bool:
    """
    Match path segments one by one: * stays inside a folder, ** spans any number.
    Unless dot is True, a wildcard does not match a name that starts with a dot.
    """
    if not patterns:
        return not parts
    head, rest = patterns[0], patterns[1:]
    hidden = bool(parts) and parts[0].startswith(".") and not dot
    if head == "**":
        if _match_segments(parts, rest, dot):
            return True
        return bool(parts) and not hidden and _match_segments(parts[1:], patterns, dot)
    if not parts or (hidden and not head.startswith(".")):
        return False
    return fnmatch.fnmatch(parts[0], head) and _match_segments(parts[1:], rest, dot)


class _Filter:
    """Decides which folders to walk and which files to search."""

    def __init__(self, root: Path, file_pattern: str, exclude_patterns: list[str]) -> None:
        self.include = _compile(file_pattern)
        named = {segment for segments in self.include for segment in segments}
        self.skipped = {d for d in DEFAULT_SKIPPED if d not in named}
        # Hidden folders are only worth walking if the pattern names one.
        self.walk_hidden = any(s.startswith(".") for segments in self.include for s in segments[:-1])
        prefix = root.as_posix() + "/"
        self.exclude = [
            segments
            for raw in exclude_patterns
            for segments in _compile(raw.replace(os.sep, "/").removeprefix(prefix))
        ]

    def skips_folder(self, rel: Path) -> bool:
        if rel.name in self.skipped or (rel.name.startswith(".") and not self.walk_hidden):
            return True
        # Only a pattern ending in /** covers everything below a folder.
        return any(s[-1] == "**" and _match_segments(rel.parts, s[:-1], dot=True) for s in self.exclude)

    def selects_file(self, rel: Path) -> bool:
        if not any(_match_segments(rel.parts, s, dot=False) for s in self.include):
            return False
        return not any(_match_segments(rel.parts, s, dot=True) for s in self.exclude)


def _is_junction(path: str) -> bool:
    """Windows junctions (used by pnpm) are not symlinks, so os.walk would follow them."""
    try:
        tag = getattr(os.lstat(path), "st_reparse_tag", 0)
    except OSError:
        return False
    return tag != 0 and tag == getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", None)


def _walk_files(root: Path, wanted: _Filter) -> Iterator[Path]:
    """Yield wanted files without entering skipped folders, symlinked folders or junctions."""
    for current, dirs, files in os.walk(root):  # os.walk does not follow symlinked folders
        folder = Path(current)
        rel_folder = folder.relative_to(root)
        dirs[:] = [
            d for d in dirs if not wanted.skips_folder(rel_folder / d) and not _is_junction(os.path.join(current, d))
        ]
        for name in files:
            if wanted.selects_file(rel_folder / name):
                yield folder / name


def match_files(
    root: Path, file_pattern: str, exclude_patterns: list[str] | None = None
) -> Iterator[Path]:
    """Files under root that file_pattern selects, in no particular order."""
    return _walk_files(root, _Filter(root, file_pattern, exclude_patterns or []))
