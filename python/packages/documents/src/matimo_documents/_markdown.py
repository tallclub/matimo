"""Markdown as a flat list of blocks, so DOCX and PDF are built from the same thing.

Mirrors: typescript/packages/documents/tools/shared/markdown.ts
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import mistune


@dataclass
class Run:
    text: str
    bold: bool = False
    italic: bool = False
    code: bool = False


@dataclass
class Block:
    type: str
    runs: list[Run] = field(default_factory=list)
    level: int = 0
    ordered: bool = False
    list_id: int = 0
    header: list[list[Run]] = field(default_factory=list)
    rows: list[list[list[Run]]] = field(default_factory=list)
    text: str = ""


Token = dict[str, Any]


def _inline(tokens: list[Token], bold: bool = False, italic: bool = False) -> list[Run]:
    runs: list[Run] = []
    for token in tokens:
        kind = token["type"]
        children = token.get("children") or []
        if kind == "strong":
            runs += _inline(children, True, italic)
        elif kind == "emphasis":
            runs += _inline(children, bold, True)
        elif kind == "codespan":
            runs.append(Run(token["raw"], bold, italic, True))
        elif kind == "link":
            label = _inline(children, bold, italic)
            runs += label
            url = token["attrs"]["url"]
            # A printed page cannot be clicked, so show the address too.
            if "".join(r.text for r in label) != url:
                runs.append(Run(f" ({url})", bold, italic))
        elif kind == "linebreak":
            runs.append(Run("\n", bold, italic))
        elif kind == "softbreak":
            runs.append(Run(" ", bold, italic))
        elif children:
            # Images are not fetched: their description stands in for them.
            runs += _inline(children, bold, italic)
        else:
            runs.append(Run(token.get("raw", ""), bold, italic))
    return runs


def parse_markdown(source: str) -> list[Block]:
    blocks: list[Block] = []
    lists = 0

    def walk_list(token: Token, level: int, list_id: int) -> None:
        nonlocal lists
        ordered = bool(token["attrs"].get("ordered"))
        for item in token["children"]:
            runs: list[Run] = []
            nested: list[Token] = []
            for child in item["children"]:
                if child["type"] == "list":
                    nested.append(child)
                elif child["type"] != "blank_line":
                    if runs:
                        runs.append(Run("\n"))
                    runs += _inline(child.get("children") or [child])
            blocks.append(
                Block(
                    "item", runs, level=min(level, 2), ordered=ordered, list_id=list_id
                )
            )
            for child in nested:
                if child["attrs"].get("ordered"):
                    lists += 1
                    walk_list(child, level + 1, lists)
                else:
                    walk_list(child, level + 1, list_id)

    def walk(tokens: list[Token], quoted: bool) -> None:
        nonlocal lists
        for token in tokens:
            kind = token["type"]
            if kind == "heading":
                blocks.append(
                    Block(
                        "heading",
                        _inline(token["children"]),
                        level=token["attrs"]["level"],
                    )
                )
            elif kind in ("paragraph", "block_text"):
                blocks.append(
                    Block(
                        "quote" if quoted else "paragraph", _inline(token["children"])
                    )
                )
            elif kind == "list":
                lists += 1
                walk_list(token, 0, lists)
            elif kind == "table":
                header: list[list[Run]] = []
                rows: list[list[list[Run]]] = []
                for part in token["children"]:
                    if part["type"] == "table_head":
                        header = [_inline(c["children"]) for c in part["children"]]
                    else:
                        rows = [
                            [_inline(c["children"]) for c in row["children"]]
                            for row in part["children"]
                        ]
                blocks.append(Block("table", header=header, rows=rows))
            elif kind == "block_code":
                blocks.append(Block("code", text=token["raw"].removesuffix("\n")))
            elif kind == "block_quote":
                walk(token["children"], True)
            elif kind == "thematic_break":
                blocks.append(Block("rule"))
            elif kind == "block_html":
                blocks.append(Block("paragraph", [Run(token["raw"].strip())]))

    parser = mistune.create_markdown(renderer=None, plugins=["table"])
    walk(parser(source), False)  # type: ignore[arg-type]
    return blocks


def all_text(blocks: list[Block]) -> list[str]:
    """Every piece of text in the document."""
    texts: list[str] = []
    for block in blocks:
        texts.append(block.text)
        texts += [r.text for r in block.runs]
        for cell in [*block.header, *(c for row in block.rows for c in row)]:
            texts += [r.text for r in cell]
    return texts
