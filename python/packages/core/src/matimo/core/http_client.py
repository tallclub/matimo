"""httpx client factory that survives malformed NO_PROXY values.

Some environments (CI sandboxes, container runtimes) export NO_PROXY with
bracketed IPv6 literals, for example ``NO_PROXY=localhost,[::1]`` (curl
accepts that form). httpx instead expects bare IPv6 entries (``::1``) and
brackets them itself; given ``[::1]`` it builds the mount pattern
``all://*[::1]`` and raises ``httpx.InvalidURL: Invalid port: ':1]'`` the
moment a client is constructed with ``trust_env=True`` (the default),
before any request is made.

``async_client`` rewrites bracketed IPv6 entries in NO_PROXY/no_proxy to
the bare form httpx expects (same meaning, no proxy behaviour change) and
then builds a
normal ``httpx.AsyncClient``, so proxy configuration from the environment
keeps working instead of crashing every HTTP tool.
"""

from __future__ import annotations

import ipaddress
import os
from typing import Any

import httpx


def _unbracket_ipv6(entry: str) -> str:
    """Return the bare address for a bracketed IPv6 entry, else entry as-is."""
    host, sep, suffix = entry.partition("/")
    if not (host.startswith("[") and host.endswith("]")):
        return entry
    inner = host[1:-1]
    try:
        ipaddress.IPv6Address(inner)
    except ValueError:
        return entry
    return f"{inner}{sep}{suffix}" if sep else inner


def sanitize_no_proxy_env() -> None:
    """Unbracket IPv6 literals in NO_PROXY/no_proxy in place.

    Idempotent. Only bracketed entries that parse as IPv6 addresses are rewritten;
    hostnames, IPv4 addresses, CIDR ranges and bare IPv6 entries are
    left untouched.
    """
    for key in ("NO_PROXY", "no_proxy"):
        value = os.environ.get(key)
        if not value:
            continue
        entries = [part.strip() for part in value.split(",")]
        fixed = ",".join(_unbracket_ipv6(entry) for entry in entries if entry)
        if fixed != value:
            os.environ[key] = fixed


def async_client(**kwargs: Any) -> httpx.AsyncClient:  # noqa: ANN401
    """Build an httpx.AsyncClient, tolerating bracketed-IPv6 NO_PROXY values.

    kwargs are passed through unchanged. When the caller passes
    ``trust_env=False`` the environment is not read, so it is not touched.
    """
    if kwargs.get("trust_env", True):
        sanitize_no_proxy_env()
    return httpx.AsyncClient(**kwargs)
