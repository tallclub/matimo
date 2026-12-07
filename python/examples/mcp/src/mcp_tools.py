"""
Use the tools of one or more MCP servers as LangChain tools, with the `mcp` client directly.

`langchain-mcp-adapters` does not support `mcp` 2, which Matimo requires, so the agent
examples use this helper instead.

    async with load_mcp_tools([stdio_params, http_client("http://localhost:3101/mcp")]) as tools:
        agent = create_react_agent(llm, tools)

The client answers no elicitation requests, so a call that needs approval is refused and
the agent sees the server's error.
"""
from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Any

from langchain_core.tools import BaseTool, StructuredTool, ToolException
from mcp import Client
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client


def http_client(url: str, token: str | None = None) -> Any:  # noqa: ANN401
    """A Streamable HTTP transport, with a bearer token when one is given."""
    headers = {"Authorization": f"Bearer {token}"} if token else None
    return streamable_http_client(url, http_client=create_mcp_http_client(headers=headers))


def _to_langchain(client: Client, tool: Any) -> BaseTool:  # noqa: ANN401
    async def call(**arguments: Any) -> str:  # noqa: ANN401
        result = await client.call_tool(tool.name, arguments)
        text = "\n".join(block.text for block in result.content if block.type == "text")
        if result.is_error:
            raise ToolException(text or f"{tool.name} failed")
        return text

    return StructuredTool(
        name=tool.name,
        description=tool.description or tool.name,
        args_schema=tool.input_schema,
        coroutine=call,
        handle_tool_error=True,
    )


@asynccontextmanager
async def load_mcp_tools(servers: Sequence[Any]) -> AsyncIterator[list[BaseTool]]:
    """
    Connect to each server and yield their tools. Connections stay open inside the block.

    A server is anything `mcp.Client` accepts: StdioServerParameters, a URL, a transport
    such as `http_client(...)`, or an in-process server. When two servers offer a tool
    with the same name, the first one wins, because a model needs unique tool names.
    """
    async with AsyncExitStack() as stack:
        tools: dict[str, BaseTool] = {}
        for server in servers:
            client = await stack.enter_async_context(Client(server))
            cursor: str | None = None
            while True:
                page = await client.list_tools(cursor=cursor)
                for tool in page.tools:
                    tools.setdefault(tool.name, _to_langchain(client, tool))
                cursor = page.next_cursor
                if not cursor:
                    break
        yield list(tools.values())
