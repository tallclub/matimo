"""
Async approval: submit a call now, a human decides later, resume once.

The synchronous ``on_approval`` callback blocks the agent while a human
decides. This store decouples the three moments::

    ticket = matimo.request_async_approval("refund_create", params, ttl_seconds=3600)
    # ... agent parks, human is notified out-of-band ...
    matimo.approve_async_approval(ticket.approval_id, ticket.token, approver="ops-lead")
    result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)

Security properties:
- The token is returned once; only its SHA-256 hash is stored, so a
  leaked snapshot does not leak usable tokens.
- The approval is bound to the exact params (canonical-JSON hash);
  resuming with different params is refused.
- Single-use: resume consumes the approval before executing, so a
  failed execution cannot be replayed with the same token.
- Expiry bounds both the decision and the resume.
- Self-approval is refused when the requester (``context.agent_id``) and
  the approver are the same identity.

The store is in-memory per instance. Hosts that need approvals to
survive a restart can persist ``export_snapshot()`` and restore it with
``import_snapshot()`` — snapshots contain params, so store them like the
call itself; tokens are hashes only.

Mirrors: typescript/packages/core/src/approval/async-approval.ts
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import math
import secrets
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from matimo.core.models import PolicyContext
from matimo.errors import ErrorCode, MatimoError
from matimo.policy.audit_sink import canonical_json, redact_secrets

AsyncApprovalStatus = Literal["pending", "approved", "denied", "expired", "consumed"]

DEFAULT_ASYNC_APPROVAL_TTL_SECONDS = 3600
MAX_ASYNC_APPROVAL_TTL_SECONDS = 604800


def hash_approval_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def hash_approval_params(tool: str, params: dict[str, Any]) -> str:
    payload = canonical_json({"tool": tool, "params": params})
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _approval_error(code: str, message: str, approval_id: str | None = None) -> MatimoError:
    details: dict[str, Any] = {"approvalErrorCode": code}
    if approval_id:
        details["approvalId"] = approval_id
    return MatimoError(message, ErrorCode.EXECUTION_FAILED, details)


def _iso(epoch_ms: float) -> str:
    return datetime.fromtimestamp(epoch_ms / 1000, tz=UTC).isoformat().replace("+00:00", "Z")


@dataclass
class AsyncApprovalTicket:
    approval_id: str
    # Returned once. Only its hash is stored.
    token: str
    tool: str
    status: Literal["pending"] = "pending"
    approver: str | None = None
    created_at: str = ""
    expires_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        """Wire format — identical keys to the TypeScript ticket."""
        return {
            "approvalId": self.approval_id,
            "token": self.token,
            "tool": self.tool,
            "status": self.status,
            "approver": self.approver,
            "createdAt": self.created_at,
            "expiresAt": self.expires_at,
        }


@dataclass
class AsyncApprovalView:
    approval_id: str
    tool: str
    status: AsyncApprovalStatus
    # Proposed params with secret-named values redacted.
    params: dict[str, Any]
    approver: str | None = None
    reason: str | None = None
    requested_by: str | None = None
    decided_by: str | None = None
    decision_reason: str | None = None
    created_at: str = ""
    expires_at: str = ""
    decided_at: str | None = None
    consumed_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Wire format — identical keys to the TypeScript view."""
        return {
            "approvalId": self.approval_id,
            "tool": self.tool,
            "status": self.status,
            "params": self.params,
            "approver": self.approver,
            "reason": self.reason,
            "requestedBy": self.requested_by,
            "decidedBy": self.decided_by,
            "decisionReason": self.decision_reason,
            "createdAt": self.created_at,
            "expiresAt": self.expires_at,
            "decidedAt": self.decided_at,
            "consumedAt": self.consumed_at,
        }


@dataclass
class AsyncApprovalRecord:
    approval_id: str
    token_hash: str
    tool: str
    params: dict[str, Any]
    params_hash: str
    context: PolicyContext = field(default_factory=PolicyContext)
    approver: str | None = None
    reason: str | None = None
    status: AsyncApprovalStatus = "pending"
    created_at: str = ""
    expires_at: str = ""
    decided_by: str | None = None
    decision_reason: str | None = None
    decided_at: str | None = None
    consumed_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Snapshot record — camelCase wire keys, token as hash only."""
        return {
            "approvalId": self.approval_id,
            "tokenHash": self.token_hash,
            "tool": self.tool,
            "params": copy.deepcopy(self.params),
            "paramsHash": self.params_hash,
            "context": {
                "agentId": self.context.agent_id,
                "environment": self.context.environment,
                "roles": self.context.roles,
                "metadata": self.context.metadata,
            },
            "approver": self.approver,
            "reason": self.reason,
            "status": self.status,
            "createdAt": self.created_at,
            "expiresAt": self.expires_at,
            "decidedBy": self.decided_by,
            "decisionReason": self.decision_reason,
            "decidedAt": self.decided_at,
            "consumedAt": self.consumed_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> AsyncApprovalRecord:
        context = data.get("context") or {}
        return cls(
            approval_id=data["approvalId"],
            token_hash=data["tokenHash"],
            tool=data["tool"],
            params=copy.deepcopy(data["params"]),
            params_hash=data["paramsHash"],
            context=PolicyContext(
                agent_id=context.get("agentId"),
                environment=context.get("environment"),
                roles=context.get("roles"),
                metadata=context.get("metadata"),
            ),
            approver=data.get("approver"),
            reason=data.get("reason"),
            status=data.get("status", "pending"),
            created_at=data.get("createdAt", ""),
            expires_at=data.get("expiresAt", ""),
            decided_by=data.get("decidedBy"),
            decision_reason=data.get("decisionReason"),
            decided_at=data.get("decidedAt"),
            consumed_at=data.get("consumedAt"),
        )


class AsyncApprovalStore:
    def __init__(
        self,
        *,
        now: Callable[[], float] | None = None,
        generate_id: Callable[[], str] | None = None,
        generate_token: Callable[[], str] | None = None,
    ) -> None:
        # Injectable clock/id/token generators for tests. now() is epoch ms.
        self._now = now or (lambda: time.time() * 1000)
        self._generate_id = generate_id or (lambda: str(uuid.uuid4()))
        self._generate_token = generate_token or (lambda: secrets.token_hex(32))
        self._records: dict[str, AsyncApprovalRecord] = {}

    def create(
        self,
        tool: str,
        params: dict[str, Any],
        *,
        context: PolicyContext | None = None,
        ttl_seconds: float = DEFAULT_ASYNC_APPROVAL_TTL_SECONDS,
        approver: str | None = None,
        reason: str | None = None,
    ) -> AsyncApprovalTicket:
        if not math.isfinite(ttl_seconds) or ttl_seconds <= 0 or ttl_seconds > MAX_ASYNC_APPROVAL_TTL_SECONDS:
            raise _approval_error(
                "approval_invalid_ttl",
                f"ttlSeconds must be between 1 and {MAX_ASYNC_APPROVAL_TTL_SECONDS}, got {ttl_seconds}",
            )
        created = self._now()
        token = self._generate_token()
        record = AsyncApprovalRecord(
            approval_id=self._generate_id(),
            token_hash=hash_approval_token(token),
            tool=tool,
            params=copy.deepcopy(params),
            params_hash=hash_approval_params(tool, params),
            context=copy.deepcopy(context or PolicyContext()),
            approver=approver,
            reason=reason,
            created_at=_iso(created),
            expires_at=_iso(created + ttl_seconds * 1000),
        )
        self._records[record.approval_id] = record
        return AsyncApprovalTicket(
            approval_id=record.approval_id,
            token=token,
            tool=tool,
            approver=record.approver,
            created_at=record.created_at,
            expires_at=record.expires_at,
        )

    def status(self, approval_id: str) -> AsyncApprovalView | None:
        """Current view (lazily expiring), or None when unknown. Never raises."""
        record = self._records.get(approval_id)
        if record is None:
            return None
        self._expire_if_needed(record)
        return self._view(record)

    def approve(self, approval_id: str, token: str, *, approver: str, reason: str | None = None) -> AsyncApprovalView:
        return self._decide(approval_id, token, approved=True, approver=approver, reason=reason)

    def deny(self, approval_id: str, token: str, *, approver: str, reason: str | None = None) -> AsyncApprovalView:
        return self._decide(approval_id, token, approved=False, approver=approver, reason=reason)

    def consume(
        self,
        approval_id: str,
        token: str,
        params: dict[str, Any] | None = None,
    ) -> AsyncApprovalRecord:
        """
        Verify and consume an approved approval for resume. Consumes
        before the caller executes, so the token can never be replayed.
        """
        record = self._verified(approval_id, token)
        if record.status == "consumed":
            raise _approval_error(
                "approval_consumed",
                f"Approval {approval_id} was already used to resume '{record.tool}'",
                approval_id,
            )
        if record.status != "approved":
            raise _approval_error(
                "approval_not_approved",
                f"Approval {approval_id} is {record.status}, not approved",
                approval_id,
            )
        if params is not None and hash_approval_params(record.tool, params) != record.params_hash:
            raise _approval_error(
                "approval_params_mismatch",
                f"Resume params do not match the approved params for '{record.tool}'",
                approval_id,
            )
        record.status = "consumed"
        record.consumed_at = _iso(self._now())
        return copy.deepcopy(record)

    def export_snapshot(self) -> dict[str, Any]:
        return {
            "version": 1,
            "records": [record.to_dict() for record in self._records.values()],
        }

    def import_snapshot(self, snapshot: dict[str, Any]) -> int:
        if (
            not isinstance(snapshot, dict)
            or snapshot.get("version") != 1
            or not isinstance(snapshot.get("records"), list)
        ):
            raise _approval_error("approval_invalid_snapshot", "Invalid async approval snapshot")
        imported = 0
        for data in snapshot["records"]:
            if (
                not isinstance(data, dict)
                or not isinstance(data.get("approvalId"), str)
                or not isinstance(data.get("tokenHash"), str)
                or not isinstance(data.get("tool"), str)
                or not isinstance(data.get("paramsHash"), str)
                or not isinstance(data.get("params"), dict)
            ):
                raise _approval_error("approval_invalid_snapshot", "Invalid async approval record")
            record = AsyncApprovalRecord.from_dict(data)
            self._records[record.approval_id] = record
            imported += 1
        return imported

    # -- internals ---------------------------------------------------------

    def _decide(
        self,
        approval_id: str,
        token: str,
        *,
        approved: bool,
        approver: str,
        reason: str | None,
    ) -> AsyncApprovalView:
        record = self._verified(approval_id, token)
        if record.status != "pending":
            raise _approval_error(
                "approval_already_decided",
                f"Approval {approval_id} is already {record.status}",
                approval_id,
            )
        if record.context.agent_id and approver == record.context.agent_id:
            raise _approval_error(
                "approval_self_approval_forbidden",
                f"Requester '{approver}' cannot decide their own approval",
                approval_id,
            )
        record.status = "approved" if approved else "denied"
        record.decided_by = approver
        record.decision_reason = reason
        record.decided_at = _iso(self._now())
        return self._view(record)

    def _verified(self, approval_id: str, token: str) -> AsyncApprovalRecord:
        record = self._records.get(approval_id)
        if record is None:
            raise _approval_error("approval_not_found", f"Approval {approval_id} not found", approval_id)
        if not hmac.compare_digest(hash_approval_token(token), record.token_hash):
            raise _approval_error(
                "approval_token_invalid",
                f"Invalid token for approval {approval_id}",
                approval_id,
            )
        self._expire_if_needed(record)
        if record.status == "expired":
            raise _approval_error(
                "approval_expired",
                f"Approval {approval_id} expired at {record.expires_at}",
                approval_id,
            )
        return record

    def _expire_if_needed(self, record: AsyncApprovalRecord) -> None:
        if record.status in ("pending", "approved"):
            expires = datetime.fromisoformat(record.expires_at.replace("Z", "+00:00"))
            if self._now() >= expires.timestamp() * 1000:
                record.status = "expired"

    @staticmethod
    def _view(record: AsyncApprovalRecord) -> AsyncApprovalView:
        return AsyncApprovalView(
            approval_id=record.approval_id,
            tool=record.tool,
            status=record.status,
            params=redact_secrets(record.params),
            approver=record.approver,
            reason=record.reason,
            requested_by=record.context.agent_id,
            decided_by=record.decided_by,
            decision_reason=record.decision_reason,
            created_at=record.created_at,
            expires_at=record.expires_at,
            decided_at=record.decided_at,
            consumed_at=record.consumed_at,
        )


__all__ = [
    "AsyncApprovalRecord",
    "AsyncApprovalStatus",
    "AsyncApprovalStore",
    "AsyncApprovalTicket",
    "AsyncApprovalView",
    "DEFAULT_ASYNC_APPROVAL_TTL_SECONDS",
    "MAX_ASYNC_APPROVAL_TTL_SECONDS",
    "hash_approval_params",
    "hash_approval_token",
]
