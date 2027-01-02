#!/usr/bin/env python3
"""Matimo MCP template client.

Spawns server.py over stdio, lists its tools, then makes two scripted calls
(MOCK LLM, labelled: no model is invoked — the calls are what a model behind
an MCP client would emit).

  1. calculator   — low risk, runs unasked
  2. issue_refund — requires approval; this client registers no elicitation
                    handler, so Matimo fails closed and the refund never runs

To approve for real, register an elicitation callback that asks your user,
or connect a client that supports elicitation (e.g. Claude Desktop).

Run: pip install -r requirements.txt && python client.py
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main() -> None:
    server = StdioServerParameters(
        command=sys.executable, args=[str(Path(__file__).parent / "server.py")]
    )
    async with (
        stdio_client(server) as (read, write),
        ClientSession(read, write) as session,
    ):
        await session.initialize()
        tools = await session.list_tools()
        names = sorted(t.name for t in tools.tools)
        print(f"MCP tools: {names}")

        print("Mock LLM call 1: calculator (low risk, runs unasked)")
        result = await session.call_tool(
            "calculator", {"operation": "add", "a": 40, "b": 2}
        )
        print(f"   -> {[c.text for c in result.content if hasattr(c, 'text')]}")

        print(
            "Mock LLM call 2: issue_refund $1,850 (needs approval, no elicitation handler)"
        )
        result = await session.call_tool(
            "issue_refund", {"customer_id": "cus_123", "amount_usd": 1850}
        )
        print(
            f"   -> isError={result.is_error} "
            f"{[c.text for c in result.content if hasattr(c, 'text')]}"
        )


if __name__ == "__main__":
    asyncio.run(main())
