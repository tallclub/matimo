"""Parameter ``pattern`` validation and HTTP ``allowed_hosts`` enforcement.

Mirrors: typescript/packages/core/src/core/parameter-pattern.ts

A tool parameter may declare ``pattern:`` (a regular expression). When it
does, the supplied value must be a string matching the whole pattern
before policy/approval/execution. Provider tools use it to pin
agent-supplied host parts to a single DNS label / provider domain so URL
injection characters can never move the request, and its credential
header, to an attacker-chosen host.

Independently, an HTTP execution may declare ``allowed_hosts:`` (exact
hostnames, or ``*.example.com`` for any subdomain of example.com, at any
depth, but not example.com itself). The HTTP executor checks the
fully-resolved URL against it before any header is templated or sent.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlparse

from matimo.core.models import ToolDefinition
from matimo.errors import ErrorCode, MatimoError


def validate_parameter_patterns(tool: ToolDefinition, params: dict[str, Any]) -> None:
    """Raise INVALID_PARAMETER if a patterned parameter violates its pattern."""
    for name, definition in (tool.parameters or {}).items():
        pattern = getattr(definition, "pattern", None)
        if not pattern:
            continue
        value = params.get(name)
        if value is None:
            continue
        try:
            regex = re.compile(pattern)
        except re.error as exc:
            raise MatimoError(
                f"Tool '{tool.name}' parameter '{name}' declares an invalid pattern",
                ErrorCode.INVALID_SCHEMA,
                {"tool_name": tool.name, "parameter": name},
            ) from exc
        if not isinstance(value, str) or regex.fullmatch(value) is None:
            raise MatimoError(
                f"Parameter '{name}' for tool '{tool.name}' does not match the required pattern",
                ErrorCode.INVALID_PARAMETER,
                {"tool_name": tool.name, "parameter": name},
            )


def host_matches_allowlist(hostname: str, allowed_hosts: list[str]) -> bool:
    """True when ``hostname`` matches an exact or ``*.suffix`` allowlist entry."""
    host = hostname.lower().rstrip(".")
    for entry in allowed_hosts:
        allowed = entry.lower().rstrip(".")
        if allowed.startswith("*."):
            suffix = allowed[2:]
            if len(host) > len(suffix) + 1 and host.endswith(f".{suffix}"):
                return True
        elif host == allowed:
            return True
    return False


def assert_allowed_host(tool_name: str, url: str, allowed_hosts: list[str] | None) -> None:
    """Raise POLICY_DENIED unless ``url`` is https, has no userinfo, and its
    hostname matches ``allowed_hosts``. No-op with no allowlist."""
    if not allowed_hosts:
        return
    parsed = urlparse(url)
    hostname = parsed.hostname or ""
    if (
        parsed.scheme != "https"
        or parsed.username
        or parsed.password
        or not hostname
        or not host_matches_allowlist(hostname, allowed_hosts)
    ):
        raise MatimoError(
            f"Execution blocked: tool '{tool_name}' may only call "
            f"{', '.join(allowed_hosts)}; refusing host '{hostname}'",
            ErrorCode.POLICY_DENIED,
            {
                "tool_name": tool_name,
                "hostname": hostname,
                "allowed_hosts": allowed_hosts,
            },
        )
