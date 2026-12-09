"""notebook_edit.

Keep in step with typescript/packages/core/test/unit/tools/notebook-edit.test.ts.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from matimo.errors import ErrorCode, MatimoError
from matimo.tools.notebook_edit.notebook_edit import run as notebook_run

NOTEBOOK: dict[str, Any] = {
    "cells": [
        {"cell_type": "markdown", "id": "a", "metadata": {}, "source": ["# Title"]},
        {
            "cell_type": "code",
            "execution_count": 4,
            "id": "b",
            "metadata": {"tags": ["keep"]},
            "outputs": [{"output_type": "stream", "name": "stdout", "text": ["1\n"]}],
            "source": ["print(1)"],
        },
    ],
    "metadata": {"kernelspec": {"name": "python3"}},
    "nbformat": 4,
    "nbformat_minor": 5,
}


@pytest.fixture
def book(tmp_path: Path) -> Path:
    path = tmp_path / "n.ipynb"
    path.write_text(json.dumps(NOTEBOOK, indent=1), encoding="utf-8")
    return path


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


async def _run(path: Path, **extra: Any) -> dict[str, Any]:
    return await notebook_run(
        {"filePath": str(path), "operation": "replace", "cellIndex": 0, **extra}
    )


async def _code(coroutine: Any) -> ErrorCode:
    with pytest.raises(MatimoError) as exc:
        await coroutine
    return exc.value.code


@pytest.mark.asyncio
async def test_replace_code_cell_drops_old_results(book: Path) -> None:
    result = await _run(book, cellIndex=1, source='x = 2\nprint("é")\n')
    assert (result["success"], result["cellCount"]) == (True, 2)
    assert _load(book)["cells"][1] == {
        "cell_type": "code",
        "execution_count": None,
        "id": "b",
        "metadata": {"tags": ["keep"]},
        "outputs": [],
        "source": ["x = 2\n", 'print("é")\n'],
    }
    assert _load(book)["metadata"] == NOTEBOOK["metadata"]


@pytest.mark.asyncio
async def test_change_cell_type(book: Path) -> None:
    await _run(book, cellIndex=1, cellType="markdown", source="text")
    assert _load(book)["cells"][1] == {
        "cell_type": "markdown",
        "id": "b",
        "metadata": {"tags": ["keep"]},
        "source": ["text"],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("index", [0, 2])
async def test_insert(book: Path, index: int) -> None:
    result = await _run(book, operation="insert", cellIndex=index, cellType="code", source="y")
    assert result["cellCount"] == 3
    cell = _load(book)["cells"][index]
    assert (cell["cell_type"], cell["outputs"], cell["source"]) == ("code", [], ["y"])
    assert re.fullmatch(r"[0-9a-f]{8}", cell["id"])


@pytest.mark.asyncio
async def test_no_cell_id_before_format_4_5(book: Path) -> None:
    book.write_text(json.dumps({**NOTEBOOK, "cells": [], "nbformat_minor": 4}), encoding="utf-8")
    await _run(book, operation="insert", cellType="raw", source="")
    assert _load(book)["cells"][0] == {"cell_type": "raw", "metadata": {}, "source": []}


@pytest.mark.asyncio
async def test_delete_ends_file_with_newline(book: Path) -> None:
    result = await _run(book, operation="delete")
    assert result["cellCount"] == 1
    assert _load(book)["cells"][0]["id"] == "b"
    assert book.read_bytes().endswith(b"}\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "extra",
    [
        {"operation": "move"},
        {"cellType": "sql", "source": "x"},
        {},
        {"operation": "insert", "source": "x"},
        {"cellIndex": 2, "source": "x"},
        {"operation": "delete", "cellIndex": -1},
        {"operation": "delete", "cellIndex": 0.5},
    ],
    ids=["operation", "type", "no source", "insert no type", "past end", "negative", "fraction"],
)
async def test_rejects_without_changing_the_file(book: Path, extra: dict[str, Any]) -> None:
    before = book.read_bytes()
    assert await _code(_run(book, **extra)) == ErrorCode.INVALID_PARAMETER
    assert book.read_bytes() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    ["not json", '{"a": 1}', '{"nbformat": 3, "cells": []}'],
    ids=["text", "other JSON", "format 3"],
)
async def test_rejects_other_files(book: Path, content: str) -> None:
    book.write_text(content, encoding="utf-8")
    assert await _code(_run(book, source="x")) == ErrorCode.INVALID_PARAMETER


@pytest.mark.asyncio
async def test_missing_file_and_path(book: Path) -> None:
    missing = _run(book.parent / "no.ipynb", source="x")
    assert await _code(missing) == ErrorCode.FILE_NOT_FOUND
    empty = notebook_run({"filePath": "", "operation": "delete", "cellIndex": 0})
    assert await _code(empty) == ErrorCode.INVALID_PARAMETER
