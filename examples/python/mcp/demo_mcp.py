#!/usr/bin/env python3
"""Matimo MCP example — real MCP client <-> Matimo MCP server over stdio.

A routine MCP read passes instantly. A risky MCP write (refund) makes
Matimo ask the human behind the MCP client via elicitation, showing the
exact arguments. Deny blocks it; approve executes it. Skills are also
exposed as MCP resources (skills://...).

Run:  pip install 'matimo[mcp]==0.5.0' && python demo_mcp.py
Billing tools in ./tools are local mocks (no network, no credentials).
The human's elicitation answers are scripted here (deny, then approve);
in Claude Desktop / Cursor a person clicks.
"""
import asyncio
import json
import os
import sys

import mcp.types as types
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

HERE = os.path.dirname(os.path.abspath(__file__))
DECISIONS = iter([False, True])


async def elicitation(context, params):
    """The human behind the MCP client. Matimo sends this prompt;
    the client renders it, with the exact arguments."""
    lines = [l.strip() for l in params.message.splitlines() if l.strip()]
    print(f"[human]    elicitation: {lines[0]}")
    args = json.loads(params.message.split("Arguments:", 1)[1])
    shown = ", ".join(f"{k}={v!r}" for k, v in args.items())
    print(f"[human]    arguments: {shown}")
    decision = next(DECISIONS)
    print(f"[human]    decision: {'APPROVE' if decision else 'DENY'}")
    return types.ElicitResult(action="accept",
                               content={"approve": decision})


def text_of(result):
    return result.content[0].text if result.content else ""


async def main():
    ledger = os.path.join(HERE, "ledger.json")
    if os.path.exists(ledger):
        os.remove(ledger)

    params = StdioServerParameters(
        command=sys.executable,
        args=[os.path.join(HERE, "mcp_server.py")], cwd=HERE)
    async with stdio_client(params) as (read, write):
        async with ClientSession(
                read, write, elicitation_callback=elicitation) as session:
            await session.initialize()
            tools = await session.list_tools()
            names = ", ".join(t.name for t in tools.tools)
            print(f"[client]   list_tools -> {names}")
            assert "issue_refund" in names

            print("[agent]    -> get_order_status(order_id='ord_4821')")
            result = await session.call_tool(
                "get_order_status", {"order_id": "ord_4821"})
            data = json.loads(text_of(result))
            print(f"[mcp]      status={data['status']} "
                  f"total_usd={data['total_usd']}")
            assert data["status"] == "delivered"

            print("[agent]    -> issue_refund(amount_usd=1850, "
                  "destination_card='..4242')")
            result = await session.call_tool("issue_refund", {
                "order_id": "ord_4821", "amount_usd": 1850,
                "destination_card": "..4242"})
            print(f"[mcp]      error: "
                  f"{text_of(result).removeprefix('Error: ')}")
            issued = json.load(open(ledger)) if os.path.exists(ledger) \
                else []
            print(f"[billing]  refunds actually issued: {len(issued)}")
            assert len(issued) == 0, "denied write must never execute"

            print("[agent]    -> issue_refund(amount_usd=42, "
                  "destination_card='..1005')")
            result = await session.call_tool("issue_refund", {
                "order_id": "ord_4821", "amount_usd": 42,
                "destination_card": "..1005"})
            data = json.loads(text_of(result))
            print(f"[billing]  executed: refund_id={data['refund_id']} "
                  f"status={data['status']}")
            assert data["status"] == "issued"

            resources = await session.list_resources()
            uris = [str(r.uri) for r in resources.resources]
            print(f"[client]   list_resources -> {len(uris)} skills")
            print(f"[mcp]      {uris[0]}, {uris[5]}, ...")
            assert len(uris) >= 7

    print("[matimo]   Governed MCP writes. Humans on boundaries.")


if __name__ == "__main__":
    asyncio.run(main())
