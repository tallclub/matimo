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

from matimo.core.models import PolicyContext
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.audit_sink import canonical_json


def params_fingerprint(params: dict[str, Any]) -> str:
    """Stable fingerprint of call params: SHA-256 of canonical JSON."""
    return hashlib.sha256(canonical_json(params).encode()).hexdigest()


# Metadata keys that identify a principal (stable across retries).
_PRINCIPAL_METADATA_KEYS = (
    "delegationId",
    "delegation_id",
    "userId",
    "user_id",
    "tenantId",
    "tenant_id",
    "principalId",
    "principal_id",
    "accountId",
    "account_id",
    "subjectId",
    "subject_id",
)


def idempotency_principal(
    context: PolicyContext | None = None,
    credentials: dict[str, str] | None = None,
) -> str:
    """
    Opaque scope for an idempotency key: SHA-256 over the caller's
    identity (agent, roles, environment, identity metadata such as the
    delegation id) and a hash of any per-call credentials. Two callers
    that differ in any of these never share a record; credential values
    themselves are never stored, only their hash inside this scope.
    A context-less host call scopes to a fixed anonymous principal,
    distinct from every named caller. Mirrors idempotencyPrincipal().
    """
    metadata: dict[str, Any] = {}
    if context is not None and context.metadata:
        for key in _PRINCIPAL_METADATA_KEYS:
            if key in context.metadata and context.metadata[key] is not None:
                metadata[key] = context.metadata[key]
    identity = {
        "agentId": context.agent_id if context is not None else None,
        "roles": sorted(context.roles or []) if context is not None else [],
        "environment": context.environment if context is not None else None,
        "metadata": metadata,
        "credentialsHash": (hashlib.sha256(canonical_json(credentials).encode()).hexdigest() if credentials else None),
    }
    return hashlib.sha256(canonical_json(identity).encode()).hexdigest()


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
        principal: str | None = None,
    ) -> tuple[Any, bool]:
        """
        Run ``fn`` once for (principal, tool_name, key). Returns
        (result, replayed) — replayed only for the SAME principal.
        Raises IDEMPOTENCY_CONFLICT when that principal used the key
        with other params (params-hash mismatch).
        """
        if not key:
            raise MatimoError(
                "idempotencyKey must be non-empty",
                ErrorCode.INVALID_PARAMETER,
                {"tool_name": tool_name},
            )
        store_key = f"{principal or idempotency_principal()}\0{tool_name}\0{key}"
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
