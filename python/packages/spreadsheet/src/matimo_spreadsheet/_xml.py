"""A small XML reader and writer that keeps everything it reads: prefixes, namespaces, comments
and unknown elements. It is used to change a few parts of an .xlsx file and nothing else.

The standard library parsers rename prefixes, which damages Office files.
Mirrors: typescript/packages/spreadsheet/tools/shared/xml.ts
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field

TOKEN = re.compile(
    r"<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>"
    r"|</\s*([^\s>]+)\s*>"
    r"|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:\"[^\"]*\"|'[^']*'))*)\s*(/?)>"
    r"|[^<]+"
)
ATTRIBUTE = re.compile(r"([^\s=/>]+)\s*=\s*(?:\"([^\"]*)\"|'([^']*)')")
ENTITY = re.compile(r"&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);")
NAMED = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}


@dataclass(eq=False)
class Element:
    name: str
    attributes: list[list[str]] = field(default_factory=list)  # values still escaped
    # Text, comments and declarations are kept as the characters in the file.
    children: list[Element | str] = field(default_factory=list)

    @property
    def local(self) -> str:
        return self.name[self.name.find(":") + 1 :]

    @property
    def prefix(self) -> str:
        return self.name[: self.name.find(":") + 1]


def parse_xml(source: str) -> Element:
    """The whole document, as an element with no name."""
    document = Element("")
    stack = [document]
    at = 0
    while at < len(source):
        match = TOKEN.match(source, at)
        if not match:
            raise ValueError(f"bad XML at {at}")
        at = match.end()
        closing, name, attributes, self_closing = match.groups()
        parent = stack[-1]
        if closing is not None:
            if len(stack) < 2 or parent.name != closing:
                raise ValueError(f"unexpected </{closing}>")
            stack.pop()
        elif name is not None:
            found = Element(name)
            for key, double, single in ATTRIBUTE.findall(attributes):
                found.attributes.append([key, double or single.replace('"', "&quot;")])
            parent.children.append(found)
            if not self_closing:
                stack.append(found)
        else:
            parent.children.append(match[0])
    if len(stack) > 1:
        raise ValueError(f"<{stack[-1].name}> is not closed")
    return document


def write_xml(node: Element | str) -> str:
    parts: list[str] = []

    def write(item: Element | str) -> None:
        if isinstance(item, str):
            parts.append(item)
            return
        if not item.name:
            for child in item.children:
                write(child)
            return
        parts.append(f"<{item.name}")
        for key, value in item.attributes:
            parts.append(f' {key}="{value}"')
        if not item.children:
            parts.append("/>")
            return
        parts.append(">")
        for child in item.children:
            write(child)
        parts.append(f"</{item.name}>")

    write(node)
    return "".join(parts)


def children_of(node: Element, local: str) -> list[Element]:
    return [c for c in node.children if isinstance(c, Element) and c.local == local]


def child_of(node: Element, local: str) -> Element | None:
    return next(
        (c for c in node.children if isinstance(c, Element) and c.local == local), None
    )


def root_of(document: Element) -> Element:
    root = next((c for c in document.children if isinstance(c, Element)), None)
    if root is None:
        raise ValueError("the XML has no element")
    return root


def escape_text(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def escape_xml(text: str) -> str:
    """For attribute values, where line breaks and tabs must be written as numbers."""
    return (
        escape_text(text)
        .replace('"', "&quot;")
        .replace("\r", "&#13;")
        .replace("\n", "&#10;")
        .replace("\t", "&#9;")
    )


def unescape_xml(text: str) -> str:
    def one(match: re.Match[str]) -> str:
        code = match[1]
        if code[0] != "#":
            return NAMED[code]
        return chr(int(code[2:], 16) if code[1] == "x" else int(code[1:]))

    return ENTITY.sub(one, text)


def attribute(node: Element, name: str) -> str | None:
    return next((unescape_xml(v) for k, v in node.attributes if k == name), None)


def set_attribute(node: Element, name: str, value: object) -> None:
    """Set, replace or (with None) remove an attribute."""
    at = next((i for i, (k, _) in enumerate(node.attributes) if k == name), -1)
    if value is None:
        if at >= 0:
            del node.attributes[at]
    elif at >= 0:
        node.attributes[at] = [name, escape_xml(str(value))]
    else:
        node.attributes.append([name, escape_xml(str(value))])


def element(
    name: str,
    attributes: Mapping[str, object] | None = None,
    children: list[Element | str] | None = None,
) -> Element:
    return Element(
        name,
        [[k, escape_xml(str(v))] for k, v in (attributes or {}).items()],
        list(children or []),
    )


def text_of(node: Element) -> str:
    """All the text inside an element."""
    parts: list[str] = []
    for child in node.children:
        if isinstance(child, Element):
            parts.append(text_of(child))
        elif child.startswith("<![CDATA["):
            parts.append(child[9:-3])
        elif not child.startswith("<"):  # comments and processing instructions are not text
            parts.append(unescape_xml(child))
    return "".join(parts)
