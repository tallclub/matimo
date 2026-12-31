#!/usr/bin/env python3
"""Matimo MCP server (stdio) exposing the mock billing tools.

Run via demo_mcp.py, or point any MCP client (Claude Desktop, Cursor)
at:  python mcp_server.py
Requires: pip install 'matimo[mcp]==0.5.0'
Approval for requires_approval tools is asked of the human behind the
MCP client via MCP elicitation — the model cannot approve its own call.
"""
import asyncio
import os

from matimo import MCPServer, MCPServerOptions, Matimo, PolicyConfig

HERE = os.path.dirname(os.path.abspath(__file__))


async def main():
    matimo = await Matimo.init(
        tool_paths=[os.path.join(HERE, "tools")],
        # NOTE: enable_hitl stays False here. With HITL quarantine on and
        # no on_hitl callback, high-risk calls are denied before the MCP
        # elicitation approval is ever asked (verified on 0.5.0).
        policy_config=PolicyConfig(enable_hitl=False,
                                   allow_function_tools=True),
        log_level="silent",
    )
    server = MCPServer(matimo, MCPServerOptions(transport="stdio"))
    await server.start()


if __name__ == "__main__":
    asyncio.run(main())
