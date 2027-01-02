"""Unit tests for the size reported by the web core tool.

Mirrors: typescript/packages/core/test/unit/tools/web-size.test.ts
"""
from __future__ import annotations

import gzip
import importlib.util
from pathlib import Path

import httpx
import pytest
import respx

MODULE_PATH = (
    Path(__file__).parent.parent.parent / "src" / "matimo" / "tools" / "web" / "web.py"
)
# An IP address, so the SSRF guard needs no DNS lookup.
URL = "https://93.184.216.34/"
HTML = b'<p class="a">"quoted" and\n\tescaped \\ text</p>'
JSON_BODY = '{\n  "name": "café ₹ 🚀",\n  "count": 1.0\n}'.encode()
BINARY = bytes([0x89, 0x50, 0x4E, 0x47, 0x00, 0xFF, 0xFE, 0x80])
JSON_TYPE = {"content-type": "application/json"}


async def _size(response: httpx.Response) -> int:
    spec = importlib.util.spec_from_file_location("matimo_tool_web", MODULE_PATH)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with respx.mock:
        respx.get(URL).mock(return_value=response)
        result = await module.run({"url": URL})
    assert result["statusCode"] == response.status_code, result["content"]
    return int(result["size"])


@pytest.mark.parametrize(
    ("headers", "body", "expected"),
    [
        pytest.param({"content-type": "text/html"}, HTML, len(HTML), id="html"),
        pytest.param(JSON_TYPE, JSON_BODY, len(JSON_BODY), id="json"),
        pytest.param(
            {**JSON_TYPE, "content-encoding": "gzip"},
            gzip.compress(JSON_BODY),
            len(JSON_BODY),
            id="gzip",
        ),
        pytest.param({"content-type": "image/png"}, BINARY, len(BINARY), id="binary"),
        pytest.param({"content-type": "text/plain"}, b"", 0, id="empty"),
    ],
)
async def test_size_counts_decompressed_body_bytes(
    headers: dict[str, str], body: bytes, expected: int
) -> None:
    assert await _size(httpx.Response(200, headers=headers, content=body)) == expected
