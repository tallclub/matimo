"""write, edit replace_text and find_files.

Keep the case tables in step with typescript/packages/core/test/unit/tools/file-tools.test.ts.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from matimo.errors import ErrorCode, MatimoError
from matimo.tools.edit.edit import run as edit_run
from matimo.tools.find_files.find_files import run as find_run
from matimo.tools.write.write import run as write_run


@pytest.fixture(autouse=True)
def _no_roots(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MATIMO_FILE_ROOTS", raising=False)


def _put(root: Path, name: str, content: str | bytes = "") -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode("utf-8") if isinstance(content, str) else content)
    return path


async def _code(coroutine: Any) -> ErrorCode:
    with pytest.raises(MatimoError) as exc:
        await coroutine
    return exc.value.code


# ---------------------------------------------------------------- write


@pytest.mark.asyncio
async def test_write_creates_file_and_folders(tmp_path: Path) -> None:
    target = tmp_path / "a" / "b" / "new.txt"
    result = await write_run({"filePath": str(target), "content": "héllo\n"})
    assert (result["success"], result["created"], result["bytesWritten"]) == (True, True, 7)
    assert target.read_bytes() == "héllo\n".encode()


@pytest.mark.asyncio
async def test_write_keeps_existing_file_unless_overwrite(tmp_path: Path) -> None:
    target = _put(tmp_path, "a.txt", "old")
    params = {"filePath": str(target), "content": "new"}
    assert await _code(write_run(params)) == ErrorCode.INVALID_PARAMETER
    assert target.read_bytes() == b"old"
    result = await write_run({**params, "overwrite": True})
    assert result["created"] is False
    assert target.read_bytes() == b"new"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("encoding", "content", "size"),
    [("utf8", "é", 2), ("utf16", "é", 2), ("latin1", "é", 1), ("ascii", "e", 1)],
)
async def test_write_encodings(tmp_path: Path, encoding: str, content: str, size: int) -> None:
    result = await write_run(
        {"filePath": str(tmp_path / "e.txt"), "content": content, "encoding": encoding}
    )
    assert result["bytesWritten"] == size


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params",
    [
        {"filePath": "", "content": "x"},
        {"filePath": "x"},
        {"filePath": "x", "content": "x", "encoding": "ebcdic"},
        {"filePath": "x", "content": "é", "encoding": "ascii"},
        {"filePath": "x", "content": "€", "encoding": "latin1"},
        {"filePath": "x", "content": "x" * (10 * 1024 * 1024 + 1)},
    ],
    ids=["no path", "no content", "encoding", "ascii", "latin1", "too large"],
)
async def test_write_rejects(tmp_path: Path, params: dict[str, Any]) -> None:
    if params["filePath"]:
        params = {**params, "filePath": str(tmp_path / params["filePath"])}
    assert await _code(write_run(params)) == ErrorCode.INVALID_PARAMETER
    assert not (tmp_path / "x").exists()


@pytest.mark.asyncio
async def test_write_rejects_directory(tmp_path: Path) -> None:
    params = {"filePath": str(tmp_path), "content": "x", "overwrite": True}
    assert await _code(write_run(params)) == ErrorCode.INVALID_PARAMETER


@pytest.mark.asyncio
async def test_write_stays_inside_roots(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _put(tmp_path, "root/keep")
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(tmp_path / "root"))
    params = {"filePath": str(tmp_path / "out.txt"), "content": "x"}
    assert await _code(write_run(params)) == ErrorCode.POLICY_DENIED
    assert not (tmp_path / "out.txt").exists()


# ---------------------------------------------------------------- edit replace_text


async def _replace(target: Path, **extra: Any) -> dict[str, Any]:
    return await edit_run(
        {"filePath": str(target), "operation": "replace_text", "backup": False, **extra}
    )


# before, oldText, newText, replaceAll, after
REPLACE_CASES = {
    "one occurrence": ("a = 1\nb = 2\n", "b = 2", "b = 3", False, "a = 1\nb = 3\n"),
    "every occurrence": ("x x x", "x", "y", True, "y y y"),
    "removal": ("keep DROP keep", " DROP", "", False, "keep keep"),
    "dollar signs stay literal": ("price", "price", "$& $1 $'", False, "$& $1 $'"),
    "pattern characters are literal": ("f(a.*b)", "(a.*b)", "()", False, "f()"),
    "LF text in a CRLF file": ("a\r\nb\r\nc\r\n", "a\nb", "A\nB", False, "A\r\nB\r\nc\r\n"),
    "LF endings are kept": ("a\nb\n", "b", "c", False, "a\nc\n"),
    "a byte order mark is kept": ("﻿a", "a", "b", False, "﻿b"),
}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", REPLACE_CASES.values(), ids=REPLACE_CASES.keys())
async def test_replace_text(tmp_path: Path, case: tuple[str, str, str, bool, str]) -> None:
    before, old, new, replace_all, after = case
    target = _put(tmp_path, "t.txt", before)
    result = await _replace(target, oldText=old, newText=new, replaceAll=replace_all)
    assert target.read_bytes() == after.encode("utf-8")
    assert result["success"] is True


@pytest.mark.asyncio
async def test_replace_text_reports_and_backs_up(tmp_path: Path) -> None:
    target = _put(tmp_path, "t.txt", "one\ntwo\none\n")
    result = await edit_run(
        {
            "filePath": str(target),
            "operation": "replace_text",
            "oldText": "one",
            "newText": "1",
            "replaceAll": True,
        }
    )
    assert (result["replacements"], result["linesAffected"], result["newLineCount"]) == (2, 2, 4)
    assert Path(result["backupPath"]).read_bytes() == b"one\ntwo\none\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "extra",
    [
        {"oldText": "zzz", "newText": "y"},
        {"oldText": "a", "newText": "y"},
        {"oldText": "", "newText": "y"},
        {"oldText": "a"},
    ],
    ids=["missing", "not unique", "empty oldText", "no newText"],
)
async def test_replace_text_rejects(tmp_path: Path, extra: dict[str, Any]) -> None:
    target = _put(tmp_path, "t.txt", "a a")
    assert await _code(_replace(target, **extra)) == ErrorCode.INVALID_PARAMETER
    assert target.read_bytes() == b"a a"
    assert not (tmp_path / "t.txt.backup").exists()


@pytest.mark.asyncio
async def test_replace_text_leaves_non_utf8_files_alone(tmp_path: Path) -> None:
    target = _put(tmp_path, "t.txt", b"a\xffb")
    assert await _code(_replace(target, oldText="a", newText="b")) == ErrorCode.INVALID_PARAMETER
    assert target.read_bytes() == b"a\xffb"


@pytest.mark.asyncio
async def test_replace_text_missing_file(tmp_path: Path) -> None:
    call = _replace(tmp_path / "t.txt", oldText="a", newText="b")
    assert await _code(call) == ErrorCode.FILE_NOT_FOUND


@pytest.mark.asyncio
async def test_line_operations_still_require_start_line(tmp_path: Path) -> None:
    target = _put(tmp_path, "t.txt", "a")
    call = edit_run({"filePath": str(target), "operation": "delete"})
    assert await _code(call) == ErrorCode.INVALID_PARAMETER


# ---------------------------------------------------------------- find_files

FIND_FILES = [
    "b.ts",
    "a.ts",
    "readme.md",
    "src/c.ts",
    "src/deep/d.ts",
    ".env",
    "node_modules/x/index.ts",
]

FIND_CASES: list[tuple[str, list[str], list[str]]] = [
    ("*.ts", [], ["a.ts", "b.ts", "src/c.ts", "src/deep/d.ts"]),
    ("src/*.ts", [], ["src/c.ts"]),
    ("*.{ts,md}", ["src/**"], ["a.ts", "b.ts", "readme.md"]),
    ("node_modules/**/*.ts", [], ["node_modules/x/index.ts"]),
    (".env", [], [".env"]),
    ("*.py", [], []),
]


@pytest.fixture
def tree(tmp_path: Path) -> Path:
    for name in FIND_FILES:
        _put(tmp_path, name)
    return tmp_path


@pytest.mark.asyncio
@pytest.mark.parametrize(("pattern", "exclude", "expected"), FIND_CASES)
async def test_find_files(
    tree: Path, pattern: str, exclude: list[str], expected: list[str]
) -> None:
    result = await find_run(
        {"pattern": pattern, "directory": str(tree), "excludePatterns": exclude}
    )
    assert result["files"] == expected
    assert (result["totalMatches"], result["truncated"]) == (len(expected), False)


@pytest.mark.asyncio
async def test_find_files_limit(tree: Path) -> None:
    result = await find_run({"pattern": "*.ts", "directory": str(tree), "maxResults": 2})
    assert result["files"] == ["a.ts", "b.ts"]
    assert (result["totalMatches"], result["truncated"]) == (4, True)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params",
    [{"pattern": ""}, {"pattern": "*", "maxResults": 0}, {"pattern": "*", "maxResults": 1.5}],
    ids=["no pattern", "zero", "fraction"],
)
async def test_find_files_rejects(tree: Path, params: dict[str, Any]) -> None:
    call = find_run({"directory": str(tree), **params})
    assert await _code(call) == ErrorCode.INVALID_PARAMETER


@pytest.mark.asyncio
async def test_find_files_directory_errors(tree: Path) -> None:
    on_file = find_run({"pattern": "*", "directory": str(tree / "a.ts")})
    assert await _code(on_file) == ErrorCode.INVALID_PARAMETER
    missing = find_run({"pattern": "*", "directory": str(tree / "nope")})
    assert await _code(missing) == ErrorCode.FILE_NOT_FOUND


@pytest.mark.asyncio
async def test_find_files_stays_inside_roots(tree: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(tree / "src"))
    call = find_run({"pattern": "*", "directory": str(tree)})
    assert await _code(call) == ErrorCode.POLICY_DENIED
