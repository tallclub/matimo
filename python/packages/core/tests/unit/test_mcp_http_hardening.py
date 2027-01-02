"""HTTP-mode MCP hardening: auth is mandatory and the bind address defaults to loopback."""
from __future__ import annotations

import json as _json
from pathlib import Path as _Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from matimo.errors import MatimoError
from matimo.mcp.http_hardening import (
    DEFAULT_MAX_BODY_BYTES,
    assert_hitl_handler,
    cors_origin,
    normalize_origin,
    origin_allowed,
    validate_allowed_origins,
    validate_max_body_bytes,
)
from matimo.mcp.server import MCPServer, MCPServerOptions
from matimo.policy.types import PolicyConfig


def test_default_bind_host_is_loopback() -> None:
    assert MCPServerOptions().host == "127.0.0.1"


async def _serve(options: MCPServerOptions) -> tuple[MCPServer, dict[str, Any], MagicMock]:
    matimo = MagicMock()
    matimo.list_tools.return_value = []
    server = MCPServer(matimo, options)
    captured: dict[str, Any] = {}
    sm = MagicMock()
    sm.run.return_value = MagicMock(__aenter__=AsyncMock(), __aexit__=AsyncMock())
    sm.handle_request = AsyncMock()

    def fake_config(app: Any, **kw: Any) -> MagicMock:  # noqa: ANN401
        captured.update(kw, app=app)
        return MagicMock()

    with (
        patch("uvicorn.Config", side_effect=fake_config),
        patch("uvicorn.Server", return_value=MagicMock(serve=AsyncMock())),
        patch("mcp.server.streamable_http_manager.StreamableHTTPSessionManager", return_value=sm),
    ):
        await server._run_http(MagicMock())
    return server, captured, sm


async def _call(app: Any, headers: list[tuple[bytes, bytes]]) -> int:  # noqa: ANN401
    sent: list[dict[str, Any]] = []

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": "/mcp", "headers": headers}
    await app(scope, AsyncMock(return_value={}), send)
    starts = [m for m in sent if m["type"] == "http.response.start"]
    return int(starts[0]["status"]) if starts else 0  # 0: forwarded to the session manager


@pytest.mark.asyncio
async def test_binds_loopback_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MATIMO_MCP_TOKEN", raising=False)
    _, config, _ = await _serve(MCPServerOptions(transport="http"))
    assert config["host"] == "127.0.0.1"


@pytest.mark.asyncio
async def test_host_option_is_honoured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MATIMO_MCP_TOKEN", raising=False)
    _, config, _ = await _serve(MCPServerOptions(transport="http", host="0.0.0.0"))  # noqa: S104
    assert config["host"] == "0.0.0.0"  # noqa: S104


@pytest.mark.asyncio
async def test_unauthenticated_requests_are_rejected_when_no_token_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MATIMO_MCP_TOKEN", raising=False)
    server, config, sm = await _serve(MCPServerOptions(transport="http"))
    assert server.get_active_token()
    assert await _call(config["app"], []) == 401
    sm.handle_request.assert_not_awaited()


@pytest.mark.asyncio
async def test_auto_generated_token_is_accepted_and_printed(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("MATIMO_MCP_TOKEN", raising=False)
    server, config, sm = await _serve(MCPServerOptions(transport="http"))
    token = server.get_active_token()
    assert token
    assert token in capsys.readouterr().err
    assert await _call(config["app"], [(b"authorization", f"Bearer {token}".encode())]) != 401
    sm.handle_request.assert_awaited_once()


@pytest.mark.asyncio
async def test_env_token_is_used_and_not_printed(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("MATIMO_MCP_TOKEN", "env-token")
    server, config, _ = await _serve(MCPServerOptions(transport="http"))
    assert server.get_active_token() == "env-token"
    assert "env-token" not in capsys.readouterr().err
    assert await _call(config["app"], [(b"authorization", b"Bearer wrong")]) == 401


# ── Conformance fixture (shared with TypeScript) ─────────────────────────────

_FIXTURE = _json.loads(
    (
        _Path(__file__).resolve().parents[5]
        / "conformance"
        / "mcp"
        / "http-hardening.json"
    ).read_text(encoding="utf-8")
)


def test_default_body_cap_matches_fixture() -> None:
    assert DEFAULT_MAX_BODY_BYTES == _FIXTURE["defaultMaxBodyBytes"]
    assert validate_max_body_bytes(None) == _FIXTURE["defaultMaxBodyBytes"]


@pytest.mark.parametrize("case", _FIXTURE["originCases"])
def test_origin_conformance(case: dict[str, Any]) -> None:
    allowlist = validate_allowed_origins(case["allowedOrigins"])
    assert origin_allowed(case["origin"], allowlist) is case["allowed"]
    assert cors_origin(case["origin"], allowlist) == case["corsOrigin"]


@pytest.mark.parametrize("allowed", _FIXTURE["invalidAllowedOrigins"])
def test_invalid_allowlist_refused_at_startup(allowed: list[str]) -> None:
    with pytest.raises(MatimoError, match="allowed_origins"):
        validate_allowed_origins(allowed)
    with pytest.raises(MatimoError, match="allowed_origins"):
        MCPServer(MagicMock(), MCPServerOptions(allowed_origins=allowed))


@pytest.mark.parametrize("value", _FIXTURE["invalidMaxBodyBytes"])
def test_invalid_max_body_bytes_refused(value: float) -> None:
    with pytest.raises(MatimoError, match="max_body_bytes"):
        validate_max_body_bytes(value)  # type: ignore[arg-type]
    with pytest.raises(MatimoError, match="max_body_bytes"):
        MCPServer(MagicMock(), MCPServerOptions(max_body_bytes=value))  # type: ignore[arg-type]


@pytest.mark.parametrize("case", _FIXTURE["hitlCases"])
def test_hitl_conformance(case: dict[str, Any]) -> None:
    if case["ok"]:
        assert_hitl_handler(case["enableHitl"], case["hasHandler"])
    else:
        with pytest.raises(MatimoError, match="on_hitl"):
            assert_hitl_handler(case["enableHitl"], case["hasHandler"])


def test_normalize_origin_rejects_smuggled_origins() -> None:
    assert normalize_origin("https://app.example.com https://evil.com") is None
    assert normalize_origin("https://app.example.com@evil.com") is None
    assert normalize_origin("https://app.example.com#frag") is None
    assert normalize_origin("https://app.example.com//") is None
    assert normalize_origin("http://localhost:5173/") == "http://localhost:5173"


def test_bool_max_body_bytes_refused() -> None:
    with pytest.raises(MatimoError, match="max_body_bytes"):
        validate_max_body_bytes(True)  # type: ignore[arg-type]


# ── B6: enable_hitl with no handler fails loud ───────────────────────────────


def _bare_matimo() -> MagicMock:
    matimo = MagicMock()
    matimo._on_hitl = None
    matimo._policy.config.enable_hitl = False
    return matimo


def test_enable_hitl_without_handler_fails_loud_at_construction() -> None:
    with pytest.raises(MatimoError, match="enable_hitl=True but no on_hitl handler"):
        MCPServer(
            _bare_matimo(),
            MCPServerOptions(policy_config=PolicyConfig(enable_hitl=True)),
        )


def test_enable_hitl_on_wrapped_instance_without_handler_fails_loud() -> None:
    matimo = _bare_matimo()
    matimo._policy.config.enable_hitl = True
    with pytest.raises(MatimoError, match="on_hitl"):
        MCPServer(matimo, MCPServerOptions())


def test_enable_hitl_with_options_handler_sets_it_on_instance() -> None:
    matimo = _bare_matimo()

    async def handler(_request: Any) -> bool:  # noqa: ANN401
        return True

    MCPServer(
        matimo,
        MCPServerOptions(policy_config=PolicyConfig(enable_hitl=True), on_hitl=handler),
    )
    matimo.set_hitl_callback.assert_called_once_with(handler)


def test_enable_hitl_with_instance_handler_starts() -> None:
    matimo = _bare_matimo()
    matimo._policy.config.enable_hitl = True
    matimo._on_hitl = AsyncMock()
    MCPServer(matimo, MCPServerOptions())  # no raise


# ── HTTP behaviour: Origin, CORS, body cap ───────────────────────────────────


async def _call_full(
    app: Any,  # noqa: ANN401
    method: str,
    path: str,
    headers: list[tuple[bytes, bytes]],
    chunks: list[bytes] | None = None,
) -> tuple[int, dict[str, str]]:
    sent: list[dict[str, Any]] = []
    queue = [
        {"type": "http.request", "body": chunk, "more_body": i < len(chunks or []) - 1}
        for i, chunk in enumerate(chunks or [b""])
    ]

    async def receive() -> dict[str, Any]:
        return queue.pop(0) if queue else {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    scope = {"type": "http", "method": method, "path": path, "headers": headers}
    await app(scope, receive, send)
    starts = [m for m in sent if m["type"] == "http.response.start"]
    if not starts:
        return 0, {}
    return int(starts[0]["status"]), {
        k.decode(): v.decode() for k, v in starts[0]["headers"]
    }


@pytest.mark.asyncio
async def test_non_allowlisted_origin_refused_before_auth_and_health(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MATIMO_MCP_TOKEN", "tok")
    _, config, sm = await _serve(MCPServerOptions(transport="http"))
    evil = [(b"origin", b"https://evil.example.com"), (b"authorization", b"Bearer tok")]
    for method, path in [("GET", "/health"), ("OPTIONS", "/mcp"), ("POST", "/mcp")]:
        status, headers = await _call_full(config["app"], method, path, evil, [b"{}"])
        assert status == 403
        assert "access-control-allow-origin" not in headers
    sm.handle_request.assert_not_awaited()


@pytest.mark.asyncio
async def test_cors_echoed_only_for_allowlisted_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MATIMO_MCP_TOKEN", "tok")
    _, config, _ = await _serve(
        MCPServerOptions(transport="http", allowed_origins=["https://app.example.com"])
    )
    good = [(b"origin", b"https://app.example.com")]
    status, headers = await _call_full(config["app"], "OPTIONS", "/mcp", good)
    assert status == 204
    assert headers["access-control-allow-origin"] == "https://app.example.com"
    assert headers["vary"] == "Origin"

    status, headers = await _call_full(config["app"], "GET", "/health", good)
    assert status == 200
    assert headers["access-control-allow-origin"] == "https://app.example.com"

    for origin in (b"https://app.example.com.evil.com", b"http://app.example.com"):
        status, headers = await _call_full(
            config["app"], "GET", "/health", [(b"origin", origin)]
        )
        assert status == 403
        assert "access-control-allow-origin" not in headers

    # No Origin (non-browser): served, but no CORS grant.
    status, headers = await _call_full(config["app"], "GET", "/health", [])
    assert status == 200
    assert "access-control-allow-origin" not in headers


@pytest.mark.asyncio
async def test_oversized_body_refused_413_declared_and_chunked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MATIMO_MCP_TOKEN", "tok")
    _, config, sm = await _serve(MCPServerOptions(transport="http", max_body_bytes=16))
    auth = [(b"authorization", b"Bearer tok")]

    status, _ = await _call_full(
        config["app"], "POST", "/mcp", [*auth, (b"content-length", b"100")], [b"x" * 100]
    )
    assert status == 413

    # Lying/absent Content-Length: counted as it streams, across chunks.
    status, _ = await _call_full(
        config["app"], "POST", "/mcp", auth, [b'{"jsonrpc":"2.0",', b'"id":1}']
    )
    assert status == 413
    sm.handle_request.assert_not_awaited()


@pytest.mark.asyncio
async def test_body_exactly_at_cap_is_forwarded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MATIMO_MCP_TOKEN", "tok")
    _, config, sm = await _serve(MCPServerOptions(transport="http", max_body_bytes=16))
    auth = [(b"authorization", b"Bearer tok")]
    status, _ = await _call_full(config["app"], "POST", "/mcp", auth, [b"x" * 16])
    assert status == 0  # forwarded to the session manager
    sm.handle_request.assert_awaited_once()
    # The buffered body is replayed intact.
    replay = sm.handle_request.await_args.args[1]
    message = await replay()
    assert message["body"] == b"x" * 16


@pytest.mark.asyncio
async def test_replay_falls_through_to_live_receive_and_get_is_forwarded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MATIMO_MCP_TOKEN", "tok")
    _, config, sm = await _serve(MCPServerOptions(transport="http", max_body_bytes=16))
    auth = [(b"authorization", b"Bearer tok")]
    await _call_full(config["app"], "POST", "/mcp", auth, [b"{}"])
    replay = sm.handle_request.await_args.args[1]
    assert (await replay())["body"] == b"{}"
    # Buffer drained: further reads come from the live connection.
    assert (await replay())["type"] == "http.disconnect"

    # Non-POST (SSE GET) is forwarded untouched, no body buffering.
    sm.handle_request.reset_mock()
    status, _ = await _call_full(config["app"], "GET", "/mcp", auth)
    assert status == 0
    sm.handle_request.assert_awaited_once()


def test_stop_sets_should_exit_and_is_noop_when_not_running() -> None:
    matimo = MagicMock()
    matimo.list_tools.return_value = []
    server = MCPServer(matimo, MCPServerOptions(transport="http"))
    server.stop()  # not running: no-op, no error
    fake_uv = MagicMock()
    fake_uv.should_exit = False
    server._uv_server = fake_uv
    server.stop()
    assert fake_uv.should_exit is True
