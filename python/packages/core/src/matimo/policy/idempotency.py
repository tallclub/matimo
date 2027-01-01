"""
Idempotency keys for tool execution: a retry with the same key and the
same params returns the first call's result instead of executing again;
a concurrent duplicate shares the in-flight call. The same key with
different params is a conflict, never a silent second execution.

    await matimo.execute("charge_card", {"amount": 42}, idempotency_key="order-7")
    await matimo.execute("charge_card", {"amount": 42}, idempotency_key="order-7")
    # second call replays the first result; the tool ran once

Only successful results are cached: a call that raises or reports
``{"success": False}`` frees its key,
so a genuine retry can proceed. A replay skips approval: the first call
already asked. Records are in-memory with a TTL; idempotency does not
survive a restart.

Mirrors policy/idempotency.ts; both assert
conformance/policy/delegation-idempotency.json.
"""

from __future__ import annotations

import asyncio
import hashlib
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.audit_sink import canonical_json


def params_fingerprint(params: dict[str, Any]) -> str:
    """Stable fingerprint of call params: SHA-256 of canonical JSON."""
    return hashlib.sha256(canonical_json(params).encode()).hexdigest()


@dataclass
class _Entry:
    fingerprint: str
    task: asyncio.Task[Any]
    expires_at: float


class IdempotencyStore:
    """
    In-memory idempotency store. ``run()`` executes at most once per
    (tool, key, params) within the TTL; duplicates replay or share.
    Mirrors IdempotencyStore in idempotency.ts.
    """

    def __init__(self, ttl_seconds: float = 3600, max_entries: int = 10000) -> None:
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._entries: dict[str, _Entry] = {}

    @property
    def size(self) -> int:
        return len(self._entries)

    async def run(
        self,
        tool_name: str,
        key: str,
        params: dict[str, Any],
        fn: Callable[[], Awaitable[Any]],
    ) -> tuple[Any, bool]:
        """
        Run ``fn`` once for (tool_name, key). Returns (result, replayed).
        Raises IDEMPOTENCY_CONFLICT when the key was used with other params.
        """
        if not key:
            raise MatimoError(
                "idempotencyKey must be non-empty",
                ErrorCode.INVALID_PARAMETER,
                {"tool_name": tool_name},
            )
        store_key = f"{tool_name}\0{key}"
        fingerprint = params_fingerprint(params)
        now = time.time()
        existing = self._entries.get(store_key)
        if existing is not None and existing.expires_at > now:
            if existing.fingerprint != fingerprint:
                raise MatimoError(
                    f"Idempotency key '{key}' for '{tool_name}' was already used with different params",
                    ErrorCode.IDEMPOTENCY_CONFLICT,
                    {"tool_name": tool_name, "idempotency_key": key},
                )
            # Shield: one waiter cancelling must not cancel the shared call.
            return await asyncio.shield(existing.task), True
        if existing is not None:
            del self._entries[store_key]

        async def guarded() -> Any:  # noqa: ANN401
            try:
                result = await fn()
                if isinstance(result, dict) and result.get("success") is False:
                    # A reported failure frees the key too, like a raised one.
                    if self._entries.get(store_key) is entry:
                        del self._entries[store_key]
                return result
            except BaseException:
                # Failures free the key: a retry is a new attempt.
                if self._entries.get(store_key) is entry:
                    del self._entries[store_key]
                raise

        entry = _Entry(
            fingerprint=fingerprint,
            task=asyncio.ensure_future(guarded()),
            expires_at=now + self._ttl,
        )
        self._entries[store_key] = entry
        self._evict()
        return await asyncio.shield(entry.task), False

    def _evict(self) -> None:
        """FIFO-evict settled entries beyond the cap; in-flight stay."""
        if len(self._entries) <= self._max_entries:
            return
        for store_key in list(self._entries):
            if len(self._entries) <= self._max_entries:
                break
            if self._entries[store_key].task.done():
                del self._entries[store_key]
