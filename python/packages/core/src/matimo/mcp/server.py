"""
MCP (Model Context Protocol) server for Matimo.
Mirrors: packages/core/src/mcp/mcp-server.ts

Exposes Matimo tools over the MCP protocol so Claude and other MCP-compatible
clients can discover and call them.

Dependencies: mcp>=2.0  (install with: pip install matimo[mcp])
Uses the mcp 2.x constructor-callback Server API (see _build_server() below).
"""
from __future__ import annotations

import fnmatch
import hashlib
import hmac
import json as _json
import logging
import os
import secrets
import sys
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from matimo.approval.handler import TrustedApproval
from matimo.errors import ErrorCode, MatimoError
from matimo.mcp.approval_elicitation import create_elicitation_approval_callback
from matimo.mcp.http_hardening import (
    assert_hitl_handler,
    cors_origin,
    origin_allowed,
    validate_allowed_origins,
    validate_max_body_bytes,
)

if TYPE_CHECKING:
    from matimo.instance import Matimo

logger = logging.getLogger("matimo")


def bearer_token_matches(auth_header: str, token: str) -> bool:
    """
    Check an Authorization header against the server's bearer token in
    constant time, so response timing reveals nothing about how much of a
    guessed token was right. Both sides are hashed first because
    compare_digest timing can reveal length for unequal-length inputs.
    Mirrors bearerTokenMatches() in mcp-server.ts.
    """
    if not auth_header:
        return False
    digest_header = hashlib.sha256(auth_header.encode("utf-8")).digest()
    digest_expected = hashlib.sha256(f"Bearer {token}".encode()).digest()
    return hmac.compare_digest(digest_header, digest_expected)


@dataclass
class MCPServerOptions:
    """
    Configuration for the MCP server.
    Mirrors: MCPServerOptions in mcp-server.ts
    """

    # Transport: 'stdio' (default for Claude Desktop) or 'http'
    transport: str = "stdio"
    port: int = 3100
    # Interface to bind in HTTP mode. Default loopback only; set "0.0.0.0" (or a
    # specific address) to accept remote connections, and then use HTTPS.
    host: str = "127.0.0.1"

    # Tool filtering
    tools: list[str] | None = None          # allowlist; None = all
    exclude_tools: list[str] | None = None  # denylist

    # Secret resolution
    secret_resolver: Any | None = None      # SecretResolverChain instance

    # HTTP mode auth token (Bearer). Also reads MATIMO_MCP_TOKEN. If neither is set,
    # a random token is generated: HTTP mode is never unauthenticated.
    mcp_token: str | None = None

    # Matimo instance paths (if creating the server standalone)
    tool_paths: list[str] | None = None
    skill_paths: list[str] | None = None
    auto_discover: bool = False

    # Policy / approval
    policy_config: Any | None = None
    untrusted_paths: list[str] | None = None
    approval_secret: str | None = None
    approval_dir: str | None = None
    # Trust _matimo_approved from MCP tool-call arguments as an out-of-band
    # approval, and advertise that parameter on tools that need approval. Only
    # for clients that confirm every call with their user themselves: the
    # argument is supplied by the client/model, so by default (False) approval
    # is asked of the user via MCP elicitation instead.
    trust_client_approval: bool = False
    # Policy context applied to every tool call from MCP clients, the identity
    # and roles the operator grants this server's callers, e.g.
    # PolicyContext(agent_id="claude-desktop", roles=["admin"]) for a single-user
    # local server so matimo_approve_tool can be used. Default: none (no roles).
    context: Any | None = None
    # HITL quarantine handler. Required when the policy enables HITL
    # (policy_config.enable_hitl, or the wrapped instance's policy): without
    # it the server refuses to start instead of silently denying quarantined
    # calls. MCP elicitation decides per-call approval, not HITL quarantine.
    # Sets the handler on the wrapped Matimo instance.
    on_hitl: Any | None = None
    # Exact browser origins allowed to call the HTTP transport, e.g.
    # ["https://app.example.com"]. Default empty: any request carrying an
    # Origin header is refused 403 (DNS-rebinding defence; no wildcard CORS).
    # Non-browser clients send no Origin and need no entry.
    allowed_origins: list[str] | None = None
    # Maximum HTTP request body size in bytes. Default 1 MiB; larger POSTs
    # are refused 413 before reaching the MCP session manager.
    max_body_bytes: int | None = None


class MCPServer:
    """
    Wraps a Matimo instance and exposes its tools via the MCP protocol.

    Usage:
        matimo = await Matimo.init('./tools')
        server = MCPServer(matimo, MCPServerOptions(transport='stdio'))
        await server.start()

    Requires: pip install matimo[mcp]
    """

    def __init__(
        self,
        matimo: Matimo,
        options: MCPServerOptions | None = None,
    ) -> None:
        self._matimo = matimo
        self._options = options or MCPServerOptions()
        # Fail loud on misconfiguration before serving anything (B6 + HTTP
        # hardening): wildcard/malformed origins, a nonsensical body cap, and
        # HITL quarantine with nobody to ask are startup errors.
        self._allowed_origins = validate_allowed_origins(self._options.allowed_origins)
        self._max_body_bytes = validate_max_body_bytes(self._options.max_body_bytes)
        if self._options.on_hitl is not None:
            set_hitl = getattr(matimo, "set_hitl_callback", None)
            if callable(set_hitl):
                set_hitl(self._options.on_hitl)
        assert_hitl_handler(
            self._hitl_enabled(),
            self._options.on_hitl is not None or getattr(matimo, "_on_hitl", None) is not None,
        )
        self._server: Any = None
        self._uv_server: Any = None
        # Resolved auth secrets held in memory, never written to process.env.
        # Populated by _seed_environment_secrets() during start().
        self._resolved_secrets: dict[str, str] = {}
        self._active_token: str | None = None

    def get_active_token(self) -> str | None:
        """The bearer token in force in HTTP mode (available once serving starts)."""
        return self._active_token

    def _hitl_enabled(self) -> bool:
        """True when HITL quarantine is on via the options or the wrapped instance."""
        if getattr(self._options.policy_config, "enable_hitl", False) is True:
            return True
        policy = getattr(self._matimo, "_policy", None)
        return getattr(getattr(policy, "config", None), "enable_hitl", False) is True

    async def start(self) -> None:
        """Start the MCP server on the configured transport."""
        # Suppress logging in stdio mode, JSON-RPC protocol requires clean stdout/stderr.
        # Mirrors the TypeScript behaviour: setGlobalMatimoLogger(createLogger({ logLevel: 'silent' }))
        if self._options.transport == "stdio":
            logging.getLogger("matimo").setLevel(logging.CRITICAL + 1)

        try:
            import mcp.types as mcp_types
            from mcp.server.models import InitializationOptions  # noqa: F401
        except ImportError as exc:
            raise MatimoError(
                "MCP Python SDK not installed. Install with: pip install matimo[mcp]",
                ErrorCode.EXECUTION_FAILED,
            ) from exc

        # Register the Matimo instance as global so meta-tools can access it
        from matimo.decorators import set_global_matimo_instance
        set_global_matimo_instance(self._matimo)

        server = self._build_server(mcp_types)
        self._server = server

        # Pre-resolve all auth secrets once at startup.
        # Mirrors seedEnvironmentSecrets() in mcp-server.ts.
        all_tools = self._matimo.list_tools()
        filtered = self._filter_tools(all_tools)
        await self._seed_environment_secrets(filtered)

        if self._options.transport == "stdio":
            await self._run_stdio(server)
        else:
            await self._run_http(server)

    def _build_server(self, mcp_types: Any) -> Any:  # noqa: ANN401
        """Build a Server using the mcp 2.x constructor-callback registration API.

        The Server constructor takes on_list_tools/on_call_tool/on_list_resources/
        on_read_resource callables directly, there is no post-construction
        decorator to register them with, and the callbacks' wrapped return types
        (ListToolsResult, CallToolResult, ListResourcesResult, ReadResourceResult)
        are the wrapped result types mcp 2.x requires.
        """
        from mcp.server import Server

        async def on_list_tools(ctx: Any, params: Any) -> Any:  # noqa: ANN401, ARG001
            return mcp_types.ListToolsResult(tools=self._get_mcp_tools())

        async def on_call_tool(ctx: Any, params: Any) -> Any:  # noqa: ANN401
            result = await self._call_tool(
                params.name,
                dict(params.arguments or {}),
                session=getattr(ctx, "session", None),
                request_id=getattr(ctx, "request_id", None),
            )
            if isinstance(result, list):
                return mcp_types.CallToolResult(content=result)
            return result  # already a CallToolResult (error path)

        kwargs: dict[str, Any] = {
            "on_list_tools": on_list_tools,
            "on_call_tool": on_call_tool,
        }

        skills = self._matimo.list_skills()
        if skills:
            on_list_resources, on_read_resource = self._build_skill_resource_handlers(mcp_types)
            kwargs["on_list_resources"] = on_list_resources
            kwargs["on_read_resource"] = on_read_resource

        return Server("matimo", **kwargs)

    async def _run_stdio(self, server: Any) -> None:  # noqa: ANN401
        """Run as stdio MCP server (for Claude Desktop integration).

        server: Any because the MCP Server type is from an optional dependency (mcp).
        """
        from mcp.server import NotificationOptions
        from mcp.server.models import InitializationOptions
        from mcp.server.stdio import stdio_server

        async with stdio_server() as (read_stream, write_stream):
            await server.run(
                read_stream,
                write_stream,
                InitializationOptions(
                    server_name="matimo",
                    server_version="0.1.0",
                    capabilities=server.get_capabilities(
                        notification_options=NotificationOptions(),
                        experimental_capabilities={},
                    ),
                ),
            )

    async def _run_http(self, server: Any) -> None:  # noqa: ANN401
        """Run as Streamable HTTP MCP server transport with bearer-token auth.

        server: Any because the MCP Server type is from an optional dependency (mcp).

        Mirrors connectHttp() + bearer-token auth in mcp-server.ts.
        """
        import uvicorn
        from mcp.server.streamable_http_manager import (
            StreamableHTTPSessionManager,
        )

        mcp_token = (
            self._options.mcp_token
            or os.environ.get("MATIMO_MCP_TOKEN")
            or secrets.token_urlsafe(32)
        )
        self._active_token = mcp_token
        if not self._options.mcp_token and not os.environ.get("MATIMO_MCP_TOKEN"):
            # The user needs this to connect, so it goes to stderr rather than the log.
            print(
                f"Matimo MCP: auto-generated bearer token: {mcp_token}",
                file=sys.stderr,
            )
        if self._options.host not in ("127.0.0.1", "localhost", "::1"):
            logger.warning(
                "MCP server is binding %s: the bearer token and tool traffic are readable "
                "on the network unless you terminate TLS in front of it.",
                self._options.host,
            )
        session_manager = StreamableHTTPSessionManager(server, stateless=True)

        # Pure-ASGI handler: no Starlette required for the routing layer, which
        # avoids BaseHTTPMiddleware's response-buffering issue with SSE streams.
        async def asgi_app(scope: Any, receive: Any, send: Any) -> None:  # noqa: ANN401
            if scope["type"] == "lifespan":
                msg = await receive()
                if msg["type"] == "lifespan.startup":
                    ctx = session_manager.run()
                    scope["_matimo_sm_ctx"] = ctx
                    await ctx.__aenter__()
                    await send({"type": "lifespan.startup.complete"})
                    await receive()  # wait for lifespan.shutdown
                    await ctx.__aexit__(None, None, None)
                    await send({"type": "lifespan.shutdown.complete"})
                return

            if scope["type"] != "http":
                return

            path: str = scope.get("path", "")
            method: str = scope.get("method", "").upper()
            headers = {
                k.decode("latin-1").lower(): v.decode("latin-1")
                for k, v in scope.get("headers", [])
            }
            origin = headers.get("origin")

            async def respond(
                status: int, body: bytes, extra: list[tuple[bytes, bytes]] | None = None
            ) -> None:
                # CORS grant is echoed only for an allowlisted origin, never
                # a wildcard. Vary: Origin keeps caches from replaying a grant
                # (or a refusal) to a different origin.
                cors = cors_origin(origin, self._allowed_origins)
                response_headers: list[tuple[bytes, bytes]] = [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    (b"vary", b"Origin"),
                ]
                if cors is not None:
                    response_headers.append(
                        (b"access-control-allow-origin", cors.encode("latin-1"))
                    )
                response_headers.extend(extra or [])
                await send({
                    "type": "http.response.start",
                    "status": status,
                    "headers": response_headers,
                })
                await send({"type": "http.response.body", "body": body, "more_body": False})

            # Origin check first (MCP spec DNS-rebinding defence): a browser
            # request from a non-allowlisted origin is refused before auth,
            # preflight and health, so a malicious page cannot drive this
            # server or even probe it. No Origin = non-browser client.
            if not origin_allowed(origin, self._allowed_origins):
                await respond(403, _json.dumps({"error": "Origin not allowed"}).encode())
                return

            # CORS preflight, respond without auth check, but only grant
            # CORS to an allowlisted origin (handled inside respond()).
            if method == "OPTIONS":
                await respond(204, b"", [
                    (b"access-control-allow-methods", b"GET, POST, DELETE, OPTIONS"),
                    (b"access-control-allow-headers",
                     b"Content-Type, Authorization, Mcp-Session-Id"),
                    (b"access-control-max-age", b"86400"),
                ])
                return

            # Bearer token auth (health endpoint is exempt)
            if path != "/health":
                auth = headers.get("authorization", "")
                if not bearer_token_matches(auth, mcp_token):
                    await respond(401, _json.dumps({"error": "Unauthorized"}).encode())
                    return

            # Health check endpoint
            if path == "/health":
                tool_count = len(self._get_mcp_tools())
                body = _json.dumps(
                    {"status": "ok", "tools": tool_count, "transport": "http"}
                ).encode()
                await respond(200, body)
                return

            # MCP protocol endpoint, only /mcp and / are valid MCP paths.
            # All other paths get a 404 with a helpful message so that
            # misconfigured clients fail fast rather than silently timing out.
            if path not in ("/mcp", "/"):
                body = _json.dumps({
                    "error": "Not found",
                    "hint": "MCP protocol endpoint is at /mcp",
                }).encode()
                await respond(404, body)
                return

            # Body size cap: buffer the POST body (bounded by the cap) and
            # replay it to the session manager, so a lying or absent
            # Content-Length cannot smuggle an unbounded body past the check.
            if method == "POST":
                declared = headers.get("content-length", "")
                if declared.isdigit() and int(declared) > self._max_body_bytes:
                    await respond(413, _json.dumps({
                        "error": "Request body too large",
                        "max_body_bytes": self._max_body_bytes,
                    }).encode())
                    return
                buffered: list[Any] = []
                total = 0
                while True:
                    message = await receive()
                    buffered.append(message)
                    if message.get("type") != "http.request":
                        break
                    total += len(message.get("body", b""))
                    if total > self._max_body_bytes:
                        await respond(413, _json.dumps({
                            "error": "Request body too large",
                            "max_body_bytes": self._max_body_bytes,
                        }).encode())
                        return
                    if not message.get("more_body", False):
                        break

                async def replay_receive() -> Any:  # noqa: ANN401
                    if buffered:
                        return buffered.pop(0)
                    return await receive()

                await session_manager.handle_request(scope, replay_receive, send)
                return

            # Forward to MCP Streamable HTTP session manager
            await session_manager.handle_request(scope, receive, send)

        config = uvicorn.Config(
            asgi_app,
            host=self._options.host,
            port=self._options.port,
            log_level="info",
            timeout_keep_alive=65,
        )
        uv_server = uvicorn.Server(config)
        self._uv_server = uv_server
        try:
            await uv_server.serve()
        finally:
            self._uv_server = None

    def stop(self) -> None:
        """Ask the HTTP server to shut down gracefully.

        Sets uvicorn's should_exit flag so serve() returns on its own and
        the lifespan shutdown (which closes the MCP session manager's
        anyio cancel scope) runs in the task that entered it. Cancelling
        the start() task instead raises "Attempted to exit cancel scope in
        a different task than it was entered in" during shutdown. No-op
        when the HTTP server is not running. Await the start() task after
        calling stop() to wait for shutdown to finish.
        """
        if self._uv_server is not None:
            self._uv_server.should_exit = True

    def _get_mcp_tools(self) -> list[Any]:
        """Convert Matimo tools to MCP Tool objects, filtering auth parameters."""
        try:
            import mcp.types as mcp_types
        except ImportError:
            return []

        all_tools = self._matimo.list_tools()
        allowed = self._filter_tools(all_tools)

        mcp_tools = []
        for tool in allowed:
            from matimo.mcp.tool_converter import tool_to_mcp_registration
            registration = tool_to_mcp_registration(
                tool,
                client_approval=self._options.trust_client_approval,
                governance_mode=self._matimo.get_governance_mode(),
            )
            mcp_tools.append(
                mcp_types.Tool(
                    name=tool.name,
                    title=registration["title"],
                    description=registration["description"],
                    input_schema=registration["inputSchema"],
                    annotations=mcp_types.ToolAnnotations(**registration["annotations"]),
                )
            )

        return mcp_tools

    async def _call_tool(
        self,
        name: str,
        arguments: dict[str, Any],
        *,
        session: Any | None = None,  # noqa: ANN401, mcp ServerSession
        request_id: str | int | None = None,
    ) -> list[Any] | Any:  # noqa: ANN401, success path returns list[TextContent], error path a CallToolResult
        """Execute a Matimo tool and return MCP TextContent, or a CallToolResult on error.

        A call that needs approval is put to the human behind ``session`` via
        MCP elicitation; mirrors the tool-call handler in mcp-server.ts. Error results carry
        structured `code`/`statusCode`/`retryable` data via
        CallToolResult.structuredContent rather than being flattened into
        a plain-text list, matching the TS side's use of `structuredContent`.
        """
        try:
            import mcp.types as mcp_types
        except ImportError:
            return []

        # `_matimo_approved` is set by the client/model, so it only counts when
        # the operator has said the client confirms calls with its user
        # (trust_client_approval). Otherwise approval is asked via elicitation.
        matimo_approved: bool = arguments.get("_matimo_approved") is True
        clean_args = {k: v for k, v in arguments.items() if k != "_matimo_approved"}

        # Get tool definition once, used for fallback secrets.
        tool_def = self._matimo.get_tool(name)

        # Credentials: prefer pre-resolved secrets from startup (_seed_environment_secrets).
        # Fall back to per-call resolution for backward-compat / direct calls (e.g. tests).
        credentials: dict[str, str] = dict(self._resolved_secrets)
        if not credentials and self._options.secret_resolver is not None and tool_def:
            from matimo.auth.injection import extract_parameter_placeholders
            placeholders = extract_parameter_placeholders(tool_def)
            if placeholders:
                credentials = await self._options.secret_resolver.resolve_all(
                    list(placeholders)
                )

        try:
            result = await self._matimo.execute(
                name,
                clean_args,
                credentials=credentials or None,
                # Internal trusted channel: elicitation asks the human
                # behind this MCP session, and `_matimo_approved` counts
                # only under the operator's trust_client_approval opt-in.
                _trusted_approval=TrustedApproval(
                    approved=self._options.trust_client_approval and matimo_approved,
                    on_approval=create_elicitation_approval_callback(session, request_id),
                ),
                context=self._options.context,
            )
            output = _json.dumps(result, indent=2, default=str)
            return [mcp_types.TextContent(type="text", text=output)]
        except MatimoError as exc:
            return self._build_error_result(mcp_types, exc.code.value, exc.details, str(exc))
        except Exception as exc:  # noqa: BLE001, mirrors TS: any non-MatimoError becomes UNKNOWN_ERROR
            return self._build_error_result(mcp_types, ErrorCode.UNKNOWN_ERROR.value, {}, str(exc))

    @staticmethod
    def _build_error_result(
        mcp_types: Any,  # noqa: ANN401, the MCP Server type is from an optional dependency (mcp)
        code: str,
        details: dict[str, Any],
        message: str,
    ) -> Any:  # noqa: ANN401, return type mirrors mcp_types.CallToolResult, an optional dependency
        """Build an MCP CallToolResult carrying structured error data.

        Mirrors the catch block in mcp-server.ts's registerTool() handler:
        `structuredContent` carries `code`/`statusCode`/`retryable` alongside
        the human-readable text, and `isError=True` is set explicitly (the
        prior implementation never set an isError-equivalent flag at all).

        mcp_types: Any because the MCP Server type is from an optional dependency (mcp).
        """
        return mcp_types.CallToolResult(
            content=[mcp_types.TextContent(type="text", text=f"Error: {message}")],
            isError=True,
            structuredContent={
                "code": code,
                "statusCode": details.get("status_code") or details.get("statusCode"),
                "retryable": bool(details.get("retryable", False)),
                "message": message,
            },
        )

    async def _seed_environment_secrets(self, tools: list[Any]) -> None:
        """Resolve all auth placeholders for the filtered tool list at startup.

        Resolved secrets are stored in ``self._resolved_secrets`` (never in
        process.env) and injected as per-call credentials in _call_tool().

        Mirrors seedEnvironmentSecrets() in mcp-server.ts.
        """
        if self._options.secret_resolver is None:
            return

        from matimo.auth.injection import extract_parameter_placeholders

        all_placeholders: set[str] = set()
        for tool in tools:
            all_placeholders.update(extract_parameter_placeholders(tool))

        if not all_placeholders:
            return

        resolved = await self._options.secret_resolver.resolve_all(list(all_placeholders))
        for key, value in resolved.items():
            self._resolved_secrets[key] = value
            # Also store with MATIMO_ prefix for env-var compatibility
            self._resolved_secrets[f"MATIMO_{key}"] = value

    def _build_skill_resource_handlers(
        self, mcp_types: Any  # noqa: ANN401
    ) -> tuple[Any, Any]:
        """Build on_list_resources/on_read_resource callables (skills://name resources).

        Mirrors registerSkillResources() in mcp-server.ts, letting MCP clients
        (Claude Desktop, Cursor, etc.) attach skill context from the resource
        picker without extra tool calls. mcp 2.x takes these as Server
        constructor callables returning ListResourcesResult/ReadResourceResult;
        Resource.uri/TextResourceContents.uri are plain str.
        """

        async def on_list_resources(ctx: Any, params: Any) -> Any:  # noqa: ANN401, ARG001
            return mcp_types.ListResourcesResult(
                resources=[
                    mcp_types.Resource(
                        uri=f"skills://{s.name}",
                        name=s.name,
                        description=getattr(s, "description", None),
                        mime_type="text/markdown",
                    )
                    for s in self._matimo.list_skills()
                ]
            )

        async def on_read_resource(ctx: Any, params: Any) -> Any:  # noqa: ANN401, ARG001
            skill_name = str(params.uri).removeprefix("skills://")
            content = self._matimo.get_skill_content(skill_name)
            return mcp_types.ReadResourceResult(
                contents=[
                    mcp_types.TextResourceContents(
                        uri=params.uri,
                        mime_type="text/markdown",
                        text=content or f'Skill "{skill_name}" content unavailable',
                    )
                ]
            )

        return on_list_resources, on_read_resource

    def _filter_tools(self, tools: list[Any]) -> list[Any]:
        """
        Filter tools by allowlist and denylist, supporting Unix shell-style wildcard patterns.
        
        Patterns:
        - '*' matches any sequence of characters (e.g., 'slack_*' matches all slack tools)
        - '?' matches any single character
        - '[seq]' matches any character in seq
        - '[!seq]' matches any character not in seq
        
        Examples:
            tools=['slack_*', 'github_create_issue']  # exact names + patterns
            exclude_tools=['*_deprecated', 'test_*']
        """
        opts = self._options
        
        if opts.tools:
            filtered = []
            for t in tools:
                for pattern in opts.tools:
                    if fnmatch.fnmatch(t.name, pattern):
                        filtered.append(t)
                        break
            tools = filtered
        
        if opts.exclude_tools:
            filtered = []
            for t in tools:
                excluded = False
                for pattern in opts.exclude_tools:
                    if fnmatch.fnmatch(t.name, pattern):
                        excluded = True
                        break
                if not excluded:
                    filtered.append(t)
            tools = filtered
        
        return tools


async def create_mcp_server(
    tool_paths: list[str] | None = None,
    options: MCPServerOptions | None = None,
) -> MCPServer:
    """
    Convenience factory: initialise a Matimo instance and wrap it in an MCPServer.

    Usage:
        server = await create_mcp_server(['./tools'])
        await server.start()
    """
    from matimo.instance import Matimo

    opts = options or MCPServerOptions()
    paths = tool_paths or opts.tool_paths or []
    matimo = await Matimo.init(
        paths,
        auto_discover=opts.auto_discover,
        policy_config=opts.policy_config,
        on_hitl=opts.on_hitl,
    )
    return MCPServer(matimo, opts)
