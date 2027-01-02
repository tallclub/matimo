"""async_client tolerates bracketed IPv6 NO_PROXY entries (httpx InvalidURL)."""

from __future__ import annotations

import os

import pytest

from matimo.core.http_client import async_client, sanitize_no_proxy_env


async def test_bracketed_ipv6_no_proxy_does_not_crash_client_construction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Delete both casings first: on Windows they are the same variable,
    # so deleting after setting would remove the value just set.
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1,::1,[::1],[fd00::1],example.com")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example.com:3128")
    client = async_client()
    try:
        assert os.environ["NO_PROXY"] == "localhost,127.0.0.1,::1,::1,fd00::1,example.com"
    finally:
        await client.aclose()


def test_sanitize_is_idempotent_and_leaves_other_entries_alone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    value = "localhost,.example.com,192.168.0.0/16,::1,fd00::/8"
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.setenv("NO_PROXY", value)
    sanitize_no_proxy_env()
    sanitize_no_proxy_env()
    assert os.environ["NO_PROXY"] == value


async def test_trust_env_false_does_not_touch_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.setenv("NO_PROXY", "[::1]")
    client = async_client(trust_env=False)
    try:
        assert os.environ["NO_PROXY"] == "[::1]"
    finally:
        await client.aclose()
