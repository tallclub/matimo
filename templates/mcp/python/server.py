#!/usr/bin/env python3
"""Matimo MCP server (stdio) for the MCP template.

Exposes the template tools (calculator, issue_refund, plus Matimo
meta-tools) to any MCP client. Approval-required tools ask the human behind
the client via MCP elicitation; a client with no elicitation handler gets a
fail-closed denial — there is no one to ask, so the call does not run.

Run standalone: python server.py   (speaks MCP on stdio; no terminal UI)
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from matimo import Matimo, MCPServer, MCPServerOptions


async def main() -> None:
    matimo = await Matimo.init(
        str(Path(__file__).parent / "tools"), auto_discover=True, log_level="silent"
    )
    server = MCPServer(matimo, MCPServerOptions(transport="stdio"))
    await server.start()


if __name__ == "__main__":
    asyncio.run(main())
