"""Markdown as a flat list of blocks, so DOCX and PDF are built from the same thing.

Mirrors: typescript/packages/documents/tools/shared/markdown.ts
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import unquote

import mistune

from matimo_documents._images import is_remote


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
    source: str = ""
    alt: str = ""


Token = dict[str, Any]

# Models often leave out the angle brackets that Markdown needs around a path with spaces.
SPACED_IMAGE = re.compile(
    r"(!\[[^\]\n]*\]\()[ \t]*([^<>()\n\"']*\s[^<>()\n\"']*\.(?:png|jpe?g))[ \t]*\)",
    re.IGNORECASE,
)
DRIVE_IMAGE = re.compile(r"(!\[[^\]\n]*\]\(<?)([a-z]:\\[^)>\n]*)", re.IGNORECASE)
CODE = re.compile(r"(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)")


def _tidy_images(source: str) -> str:
    """Make image paths readable as Markdown, leaving code as it is."""
    parts = CODE.split(source)
    for i in range(0, len(parts), 2):
        spaced = SPACED_IMAGE.sub(r"\1<\2>)", parts[i])
        # A backslash escapes in Markdown, so write Windows drive paths with slashes.
        parts[i] = DRIVE_IMAGE.sub(lambda m: m[1] + m[2].replace("\\", "/"), spaced)
    return "".join(parts)


def _plain(tokens: list[Token]) -> str:
    return "".join(_plain(t["children"]) if t.get("children") else t.get("raw", "") for t in tokens)


def _inline(
    tokens: list[Token], skipped: list[str], bold: bool = False, italic: bool = False
) -> list[Run]:
    runs: list[Run] = []
    for token in tokens:
        kind = token["type"]
        children = token.get("children") or []
        if kind == "strong":
            runs += _inline(children, skipped, True, italic)
        elif kind == "emphasis":
            runs += _inline(children, skipped, bold, True)
        elif kind == "codespan":
            runs.append(Run(token["raw"], bold, italic, True))
        elif kind == "link":
            label = _inline(children, skipped, bold, italic)
            runs += label
            url = token["attrs"]["url"]
            # A printed page cannot be clicked, so show the address too.
            if "".join(r.text for r in label) != url:
                runs.append(Run(f" ({url})", bold, italic))
        elif kind == "linebreak":
            runs.append(Run("\n", bold, italic))
        elif kind == "softbreak":
            runs.append(Run(" ", bold, italic))
        elif kind == "image":
            # An image that cannot be placed here is replaced by its description.
            skipped.append(unquote(token["attrs"]["url"]))
            runs.append(Run(_plain(children), bold, italic))
        elif children:
            runs += _inline(children, skipped, bold, italic)
        else:
            runs.append(Run(token.get("raw", ""), bold, italic))
    return runs


def parse_markdown(source: str, skipped: list[str] | None = None) -> list[Block]:
    """The blocks; ``skipped`` collects images that were written as their description only."""
    blocks: list[Block] = []
    lists = 0
    left_out: list[str] = [] if skipped is None else skipped

    def paragraph(tokens: list[Token], kind: str) -> None:
        # A paragraph is split around its local images, so each can be placed on its own.
        pending: list[Token] = []
        images = 0

        def flush() -> None:
            runs = _inline(pending, left_out)
            pending.clear()
            if not images or any(run.text.strip() for run in runs):
                blocks.append(Block(kind, runs))

        for token in tokens:
            if token["type"] == "image" and not is_remote(token["attrs"]["url"]):
                images += 1
                if pending:
                    flush()
                blocks.append(
                    Block(
                        "image",
                        source=unquote(token["attrs"]["url"]),
                        alt=_plain(token.get("children") or []),
                    )
                )
            else:
                pending.append(token)
        if pending or not images:
            flush()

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
                    runs += _inline(child.get("children") or [child], left_out)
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
                        _inline(token["children"], left_out),
                        level=token["attrs"]["level"],
                    )
                )
            elif kind in ("paragraph", "block_text"):
                paragraph(token["children"], "quote" if quoted else "paragraph")
            elif kind == "list":
                lists += 1
                walk_list(token, 0, lists)
            elif kind == "table":
                header: list[list[Run]] = []
                rows: list[list[list[Run]]] = []
                for part in token["children"]:
                    if part["type"] == "table_head":
                        header = [_inline(c["children"], left_out) for c in part["children"]]
                    else:
                        rows = [
                            [_inline(c["children"], left_out) for c in row["children"]]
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
    walk(parser(_tidy_images(source)), False)  # type: ignore[arg-type]
    return blocks
