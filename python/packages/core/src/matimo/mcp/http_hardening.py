"""
MCP HTTP transport hardening + HITL misconfiguration checks.

Mirrors: packages/core/src/mcp/http-hardening.ts
Shared decisions: conformance/mcp/http-hardening.json

Rules (identical in both SDKs):
- No wildcard CORS, ever. ``allowed_origins`` defaults to empty: browser
  requests (which always carry an ``Origin`` header) are refused with 403
  until the operator lists the exact origins allowed. Non-browser clients
  send no ``Origin`` and are unaffected (the bearer token still applies).
  This is the MCP spec's DNS-rebinding defence: a malicious web page in the
  operator's browser must not be able to drive a loopback MCP server.
- An origin matches only exactly: scheme + host + port (scheme/host
  case-insensitive, one trailing slash ignored). Subdomains, suffix tricks
  (``app.example.com.evil.com``), paths and userinfo never match.
- Request bodies are capped (default 1 MiB) so a client cannot exhaust
  memory with an unbounded POST.
- ``enable_hitl=True`` with no ``on_hitl`` handler is a startup error, not a
  silent deny: quarantined calls would otherwise be rejected without a human
  ever being asked, and MCP elicitation does not decide HITL quarantine.
"""

from __future__ import annotations

import re

from matimo.errors import ErrorCode, MatimoError

DEFAULT_MAX_BODY_BYTES = 1_048_576  # 1 MiB

_ORIGIN_RE = re.compile(r"^(https?)://([^/\s@?#]+)$", re.IGNORECASE)


def normalize_origin(origin: str) -> str | None:
    """Canonical ``scheme://host[:port]`` form, or None if not a valid origin."""
    candidate = origin.strip()
    if candidate.endswith("/"):
        candidate = candidate[:-1]
    match = _ORIGIN_RE.match(candidate)
    if match is None:
        return None
    scheme, authority = match.group(1).lower(), match.group(2).lower()
    if "*" in authority:
        return None
    return f"{scheme}://{authority}"


def validate_allowed_origins(allowed_origins: list[str] | None) -> list[str]:
    """Normalise the operator allowlist; refuse wildcards and malformed entries."""
    normalized: list[str] = []
    for entry in allowed_origins or []:
        if not isinstance(entry, str) or entry.strip() == "*":
            raise MatimoError(
                "MCP server: wildcard allowed_origins ('*') is not permitted — "
                "list each exact browser origin allowed to call this server, "
                "e.g. allowed_origins=['https://app.example.com']. "
                "Non-browser clients need no entry.",
                ErrorCode.INVALID_PARAMETER,
            )
        origin = normalize_origin(entry)
        if origin is None:
            raise MatimoError(
                f"MCP server: invalid allowed_origins entry {entry!r} — expected an "
                "exact origin like 'https://app.example.com' or 'http://localhost:5173' "
                "(scheme + host + optional port, no path).",
                ErrorCode.INVALID_PARAMETER,
            )
        if origin not in normalized:
            normalized.append(origin)
    return normalized


def validate_max_body_bytes(max_body_bytes: int | None) -> int:
    """Resolve the body cap; refuse non-positive or non-integer values."""
    if max_body_bytes is None:
        return DEFAULT_MAX_BODY_BYTES
    if isinstance(max_body_bytes, bool) or not isinstance(max_body_bytes, int) or max_body_bytes <= 0:
        raise MatimoError(
            f"MCP server: max_body_bytes must be a positive integer, got {max_body_bytes!r}.",
            ErrorCode.INVALID_PARAMETER,
        )
    return max_body_bytes


def origin_allowed(origin: str | None, allowed_origins: list[str]) -> bool:
    """No Origin header (non-browser client) is allowed; otherwise exact match only."""
    if origin is None or origin.strip() == "":
        return True
    normalized = normalize_origin(origin)
    return normalized is not None and normalized in allowed_origins


def cors_origin(origin: str | None, allowed_origins: list[str]) -> str | None:
    """The Access-Control-Allow-Origin value to echo, or None to send no CORS grant."""
    if origin is None or origin.strip() == "":
        return None
    normalized = normalize_origin(origin)
    if normalized is not None and normalized in allowed_origins:
        return normalized
    return None


def assert_hitl_handler(enable_hitl: bool, has_handler: bool) -> None:
    """Fail loud at startup when HITL quarantine has nobody to ask (B6)."""
    if enable_hitl and not has_handler:
        raise MatimoError(
            "MCP server: policy enable_hitl=True but no on_hitl handler is set — "
            "quarantined calls would be denied without a human ever being asked "
            "(MCP elicitation decides per-call approval, not HITL quarantine). "
            "Pass on_hitl=<async callback> to MCPServerOptions (or on_hitl= to "
            "Matimo.init), or set enable_hitl=False.",
            ErrorCode.INVALID_PARAMETER,
        )
