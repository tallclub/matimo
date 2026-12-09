"""
Tests for python/examples/mcp/src/mcp_tools.py, which the MCP agent examples use to turn
MCP tools into LangChain tools. It runs against a real mcp>=2.0 client and server.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType
from unittest.mock import AsyncMock, MagicMock

import pytest

from matimo.core.models import HttpExecution, Parameter, ParameterType, ToolDefinition
from matimo.mcp.server import MCPServer, MCPServerOptions

pytest.importorskip("langchain_core")

EXAMPLES = Path(__file__).resolve().parents[4] / "examples" / "mcp" / "src"


def _helper() -> ModuleType:
    spec = importlib.util.spec_from_file_location("mcp_tools_example", EXAMPLES / "mcp_tools.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _server(execute: AsyncMock) -> object:
    import mcp.types as mcp_types

    matimo = MagicMock()
    matimo.list_tools.return_value = [
        ToolDefinition(
            name="echo_tool",
            description="Echoes a message",
            parameters={"message": Parameter(type=ParameterType.STRING, required=True)},
            execution=HttpExecution(type="http", method="GET", url="https://api.example.com/"),
        )
    ]
    matimo.list_skills.return_value = []
    matimo.get_tool.return_value = None
    matimo.execute = execute
    return MCPServer(matimo, MCPServerOptions())._build_server(mcp_types)


async def test_wraps_server_tools_as_langchain_tools() -> None:
    execute = AsyncMock(return_value={"echoed": "hi"})
    async with _helper().load_mcp_tools([_server(execute)]) as tools:
        assert [t.name for t in tools] == ["echo_tool"]
        assert "message" in tools[0].args
        assert "echoed" in await tools[0].ainvoke({"message": "hi"})
    execute.assert_awaited_once()


async def test_tool_failure_is_returned_to_the_agent() -> None:
    async with _helper().load_mcp_tools([_server(AsyncMock(side_effect=RuntimeError("boom")))]) as tools:
        assert "boom" in await tools[0].ainvoke({"message": "hi"})


async def test_first_server_wins_when_tool_names_repeat() -> None:
    first = AsyncMock(return_value={"from": "first"})
    second = AsyncMock(return_value={"from": "second"})
    async with _helper().load_mcp_tools([_server(first), _server(second)]) as tools:
        assert len(tools) == 1
        assert "first" in await tools[0].ainvoke({"message": "hi"})
    second.assert_not_awaited()


@pytest.mark.parametrize("script", ["agent.py", "agent_stdio.py", "agent_http.py"])
def test_agents_do_not_import_the_mcp_1_adapter(script: str) -> None:
    assert "langchain_mcp_adapters" not in (EXAMPLES / script).read_text(encoding="utf-8")
