#!/usr/bin/env python3
"""
============================================================================
MCP HTTP HARDENING, Origin allowlist, body cap, HITL fail-loud (B6)
============================================================================

Starts a real Matimo MCP server over HTTP on loopback and shows:
  1. enable_hitl=True with no on_hitl handler refuses to start (fail loud,
     instead of silently denying quarantined calls);
  2. a browser Origin that is not allowlisted gets 403, even on /health,
     so a malicious web page cannot drive this server (DNS rebinding);
  3. an allowlisted origin gets an exact CORS echo, never a wildcard;
  4. a POST body over max_body_bytes gets 413;
  5. a non-browser client (no Origin) with the bearer token is unaffected.

No API keys needed. Mirrors mcp-http-hardening-demo.ts.

USAGE:
  uv run python native/policy/mcp_http_hardening_demo.py
============================================================================
"""

from __future__ import annotations

import asyncio
import http.client
import socket

from matimo import Matimo, MatimoError, PolicyConfig
from matimo.mcp import MCPServer, MCPServerOptions

TOKEN = "demo-token"  # noqa: S105, demo only; real servers use MATIMO_MCP_TOKEN


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def request(
    port: int, method: str, path: str, headers: dict[str, str], body: bytes = b""
) -> tuple[int, dict[str, str]]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, path, body=body or None, headers=headers)
    response = conn.getresponse()
    response.read()
    result = (response.status, {k.lower(): v for k, v in response.getheaders()})
    conn.close()
    return result


async def main() -> None:
    matimo = await Matimo.init([])

    print("1. enable_hitl=True with no on_hitl handler:")
    try:
        MCPServer(matimo, MCPServerOptions(policy_config=PolicyConfig(enable_hitl=True)))
        raise AssertionError("server with enable_hitl and no on_hitl must refuse to start")
    except MatimoError as exc:
        print(f"   refused to start: {exc}")

    async def on_hitl(_request: object) -> bool:
        return True

    port = free_port()
    server = MCPServer(
        matimo,
        MCPServerOptions(
            transport="http",
            port=port,
            mcp_token=TOKEN,
            policy_config=PolicyConfig(enable_hitl=True),
            on_hitl=on_hitl,
            allowed_origins=["https://app.example.com"],
            max_body_bytes=64,
        ),
    )
    task = asyncio.create_task(server.start())
    try:
        for _ in range(50):  # wait for the listener
            try:
                status, _ = await asyncio.to_thread(request, port, "GET", "/health", {})
                break
            except OSError:
                await asyncio.sleep(0.1)
        print(f"2. non-browser GET /health (no Origin): {status}")
        assert status == 200, status

        status, headers = await asyncio.to_thread(
            request, port, "GET", "/health", {"Origin": "https://evil.example.com"}
        )
        print(f"3. evil Origin GET /health: {status} (CORS grant: "
              f"{headers.get('access-control-allow-origin', 'none')})")
        assert status == 403, status
        assert "access-control-allow-origin" not in headers

        status, headers = await asyncio.to_thread(
            request, port, "OPTIONS", "/mcp", {"Origin": "https://app.example.com"}
        )
        print(f"4. allowlisted preflight: {status}, "
              f"Access-Control-Allow-Origin: {headers.get('access-control-allow-origin')}")
        assert status == 204, status
        assert headers.get("access-control-allow-origin") == "https://app.example.com"

        status, _ = await asyncio.to_thread(
            request,
            port,
            "POST",
            "/mcp",
            {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
            b"x" * 65,
        )
        print(f"5. POST body over the 64-byte cap: {status}")
        assert status == 413, status
        print("All HTTP hardening checks passed.")
    finally:
        # Graceful stop, not task.cancel(): cancelling tears down the MCP
        # session manager's anyio cancel scope from the wrong task and
        # prints a shutdown traceback even though every check passed.
        server.stop()
        await asyncio.wait_for(task, timeout=10)


if __name__ == "__main__":
    asyncio.run(main())
