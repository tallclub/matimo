"""Matimo MCP server + client-governance module."""
from __future__ import annotations

from matimo.mcp.client_governance import (
    GovernedMcpClient,
    GovernedMcpClientOptions,
    McpClientLike,
    McpGovernanceEvent,
    McpGovernanceEventType,
    McpToolInfo,
    classify_mcp_tool_risk,
    govern_mcp_client,
)
from matimo.mcp.http_hardening import DEFAULT_MAX_BODY_BYTES
from matimo.mcp.server import MCPServer, MCPServerOptions, create_mcp_server

__all__ = [
    "DEFAULT_MAX_BODY_BYTES", "MCPServer", "MCPServerOptions", "create_mcp_server",
    "GovernedMcpClient", "GovernedMcpClientOptions", "McpToolInfo",
    "McpClientLike", "McpGovernanceEvent", "McpGovernanceEventType",
    "classify_mcp_tool_risk", "govern_mcp_client",
]
