"""`matimo mcp` HTTP-hardening flags."""
from __future__ import annotations

import pytest

from matimo_cli.commands.mcp import _parse_args


def test_allowed_origins_and_max_body_bytes_flags() -> None:
    args = _parse_args(
        [
            "--transport",
            "http",
            "--allowed-origins",
            "https://app.example.com, http://localhost:5173",
            "--max-body-bytes",
            "2048",
        ]
    )
    assert args.allowed_origins == ["https://app.example.com", "http://localhost:5173"]
    assert args.max_body_bytes == 2048


@pytest.mark.parametrize("value", ["0", "-5", "abc", "1.5"])
def test_invalid_max_body_bytes_exits(value: str) -> None:
    with pytest.raises(SystemExit):
        _parse_args(["--max-body-bytes", value])
