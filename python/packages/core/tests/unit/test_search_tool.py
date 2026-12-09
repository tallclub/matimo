"""Tests for the built-in search tool's directory walk."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

from matimo.tools.search.search import run


def _write(root: Path, rel: str, text: str = "NEEDLE\n") -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _link_dir(target: Path, link: Path) -> None:
    """Link a directory the way pnpm does: a junction on Windows, a symlink elsewhere."""
    link.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        import _winapi

        _winapi.CreateJunction(str(target), str(link))
    else:
        os.symlink(target, link, target_is_directory=True)


async def _found(directory: Path, **params: object) -> list[str]:
    result = await run({"query": "NEEDLE", "directory": str(directory), **params})
    base = directory.resolve()
    return sorted(Path(m["filePath"]).relative_to(base).as_posix() for m in result["matches"])


@pytest.fixture
def tree(tmp_path: Path) -> Path:
    for rel in ("src/a.ts", "src/nested/b.ts", "src/c.md", "vendor/d.ts"):
        _write(tmp_path, rel)
    return tmp_path


async def test_directory_cycle_is_not_followed(tree: Path) -> None:
    _link_dir(tree, tree / "src" / "loop")
    assert await _found(tree, filePattern="*.ts") == ["src/a.ts", "src/nested/b.ts", "vendor/d.ts"]


async def test_packages_linking_each_other_are_searched_once(tmp_path: Path) -> None:
    _write(tmp_path, "pkgs/one/one.ts")
    _write(tmp_path, "pkgs/two/two.ts")
    _link_dir(tmp_path / "pkgs" / "two", tmp_path / "pkgs" / "one" / "linked" / "two")
    _link_dir(tmp_path / "pkgs" / "one", tmp_path / "pkgs" / "two" / "linked" / "one")
    assert await _found(tmp_path) == ["pkgs/one/one.ts", "pkgs/two/two.ts"]


async def test_excluded_folders_are_not_walked(tree: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write(tree, "node_modules/dep/index.ts")
    walked: list[str] = []
    real_scandir = os.scandir

    def recording_scandir(path: str = ".") -> object:
        walked.append(Path(path).name)
        return real_scandir(path)

    monkeypatch.setattr(os, "scandir", recording_scandir)
    assert await _found(tree, excludePatterns=["vendor/**"]) == ["src/a.ts", "src/c.md", "src/nested/b.ts"]
    assert "src" in walked
    assert not {"node_modules", "dep", "vendor"} & set(walked)


async def test_leading_double_star_also_excludes_a_top_level_folder(tree: Path) -> None:
    assert await _found(tree, excludePatterns=["**/vendor/**", "**/nested/**"]) == ["src/a.ts", "src/c.md"]


async def test_exclude_pattern_for_files_does_not_prune_folders(tree: Path) -> None:
    assert await _found(tree, excludePatterns=["*.md"]) == ["src/a.ts", "src/nested/b.ts", "vendor/d.ts"]


async def test_file_roots_still_apply_to_resolved_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    allowed = tmp_path / "allowed"
    _write(allowed, "in.ts")
    _write(tmp_path, "outside/secret.ts")
    _link_dir(tmp_path / "outside", allowed / "escape")
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(allowed))
    assert await _found(allowed) == ["in.ts"]


# Keep this table in step with typescript/packages/core/test/unit/tools/search-glob.test.ts.
RULE_FILES = [
    "top.ts",
    "src/a.ts",
    "src/c.md",
    "src/nested/b.ts",
    "dist/out.ts",
    ".env",
    ".github/ci.ts",
    "node_modules/dep/index.ts",
    ".git/hook.ts",
]
RULE_CASES = [
    ("*.ts", None, ["dist/out.ts", "src/a.ts", "src/nested/b.ts", "top.ts"]),
    ("**/*.ts", None, ["dist/out.ts", "src/a.ts", "src/nested/b.ts", "top.ts"]),
    (None, None, ["dist/out.ts", "src/a.ts", "src/c.md", "src/nested/b.ts", "top.ts"]),
    ("src/*.ts", None, ["src/a.ts"]),
    ("./src/**/*.ts", None, ["src/a.ts", "src/nested/b.ts"]),
    ("*.{md,ts}", None, ["dist/out.ts", "src/a.ts", "src/c.md", "src/nested/b.ts", "top.ts"]),
    ("src/{a,nested/b}.ts", None, ["src/a.ts", "src/nested/b.ts"]),
    (".env", None, [".env"]),
    (".github/*.ts", None, [".github/ci.ts"]),
    ("node_modules/**/*.ts", None, ["node_modules/dep/index.ts"]),
    ("*.ts", ["dist/**"], ["src/a.ts", "src/nested/b.ts", "top.ts"]),
    ("*.ts", ["a.ts"], ["dist/out.ts", "src/nested/b.ts", "top.ts"]),
    ("*.ts", ["src/*"], ["dist/out.ts", "src/nested/b.ts", "top.ts"]),
    ("*.ts", ["**/nested/**"], ["dist/out.ts", "src/a.ts", "top.ts"]),
]


@pytest.mark.parametrize(("file_pattern", "excludes", "expected"), RULE_CASES)
async def test_matching_rules(
    tmp_path: Path, file_pattern: str | None, excludes: list[str] | None, expected: list[str]
) -> None:
    for rel in RULE_FILES:
        _write(tmp_path, rel)
    params: dict[str, object] = {}
    if file_pattern is not None:
        params["filePattern"] = file_pattern
    if excludes is not None:
        params["excludePatterns"] = excludes
    assert await _found(tmp_path, **params) == expected


async def test_absolute_exclude_pattern(tree: Path) -> None:
    excluded = str(tree.resolve() / "vendor" / "**")
    assert await _found(tree, excludePatterns=[excluded]) == ["src/a.ts", "src/c.md", "src/nested/b.ts"]
