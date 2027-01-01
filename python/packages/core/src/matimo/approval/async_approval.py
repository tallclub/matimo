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
  resuming with different params is refused, and the stored params
  are re-hashed on consume/import so edited params never execute.
- Single-use: resume consumes the approval before executing, so a
  failed execution cannot be replayed with the same token. Snapshot
  import merges monotonically — re-importing an older snapshot can
  never revive a consumed/denied/expired approval.
- Expiry bounds both the decision and the resume.
- Self-approval is refused when the requester (``context.agent_id``) and
  the approver are the same identity. When a named approver was
  requested, only that exact identity may decide.
- Snapshots are tamper-evident: version 2, HMAC-SHA256 signed with
  the store's snapshot secret. Unsigned, legacy (v1), or tampered
  snapshots are rejected on import.

The store is in-memory per instance. Hosts that need approvals to
survive a restart can persist ``export_snapshot()`` and restore it with
``import_snapshot()`` — snapshots contain params, so store them like the
call itself; tokens are hashes only. Restart restore requires a
stable secret: set ``approval_secret`` (or ``MATIMO_APPROVAL_SECRET``)
on the instance, otherwise an ephemeral per-store secret is generated
and snapshots only verify within that store's lifetime.

LIMITS (host responsibilities, not enforced here):
- The approver is a caller-supplied name string. Matimo does NOT
  authenticate it: named-approver and self-approval checks are string
  comparisons only, and the token is returned to the requester. The
  host must verify the approver's authenticated identity itself and
  must never expose approve/deny to the requesting agent.
- Snapshot monotonicity protects only an instance that already knows
  the consumed/denied/expired state. A fresh instance importing an
  older (pre-resume) approved snapshot WILL replay the call if the
  consumed state was never persisted. Persist the snapshot after
  every decision and after every resume, in a single-writer durable
  store, and discard superseded snapshots.

Mirrors: typescript/packages/core/src/approval/async-approval.ts
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import math
import re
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


def sign_approval_snapshot(secret: str, records: list[dict[str, Any]]) -> str:
    """HMAC-SHA256 (hex) over canonical JSON of {version, records}.

    Exported for cross-SDK conformance vectors; mirrors
    signApprovalSnapshot() in TypeScript.
    """
    payload = canonical_json({"version": 2, "records": records})
    return hmac.new(secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()


_TERMINAL_STATUSES = {"denied", "expired", "consumed"}


def _is_forward_transition(existing: str, incoming: str) -> bool:
    """True when importing ``incoming`` over ``existing`` moves forward.

    pending -> decided/expired/consumed, approved -> consumed/expired.
    Terminal states never move; nothing revives.
    """
    if existing == incoming or existing in _TERMINAL_STATUSES:
        return False
    if existing == "pending":
        return True
    return incoming in ("consumed", "expired")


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
        snapshot_secret: str | None = None,
        generate_token: Callable[[], str] | None = None,
    ) -> None:
        # Injectable clock/id/token generators for tests. now() is epoch ms.
        self._now = now or (lambda: time.time() * 1000)
        self._generate_id = generate_id or (lambda: str(uuid.uuid4()))
        self._generate_token = generate_token or (lambda: secrets.token_hex(32))
        # Stable secret => snapshots restore after restart; ephemeral
        # secret => snapshots verify only within this store.
        self._snapshot_secret = snapshot_secret or secrets.token_hex(32)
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
        if approver is not None and not approver:
            raise _approval_error(
                "approval_approver_mismatch",
                "approver, when set, must be a non-empty identity",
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

    def peek_approved(
        self,
        approval_id: str,
        token: str,
        params: dict[str, Any] | None = None,
    ) -> AsyncApprovalRecord:
        """
        Validate that an approval is resumable (token, status, expiry,
        params, named approver) WITHOUT consuming it. Lets the instance
        refuse a resume it cannot execute (e.g. a mandatory-human call
        with no host approver configured) without burning the token.
        Callers must still consume() before executing; peek alone
        grants nothing.
        """
        return copy.deepcopy(self._verified_approved(approval_id, token, params))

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
        record = self._verified_approved(approval_id, token, params)
        record.status = "consumed"
        record.consumed_at = _iso(self._now())
        return copy.deepcopy(record)

    def _verified_approved(
        self,
        approval_id: str,
        token: str,
        params: dict[str, Any] | None = None,
    ) -> AsyncApprovalRecord:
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
        # Stored params must still hash to the approved fingerprint —
        # edited snapshot params never execute.
        if hash_approval_params(record.tool, record.params) != record.params_hash:
            raise _approval_error(
                "approval_params_mismatch",
                f"Stored params do not match the approved params for '{record.tool}'",
                approval_id,
            )
        if record.approver is not None and record.decided_by != record.approver:
            raise _approval_error(
                "approval_approver_mismatch",
                f"Approval {approval_id} was not decided by its named approver '{record.approver}'",
                approval_id,
            )
        if params is not None and hash_approval_params(record.tool, params) != record.params_hash:
            raise _approval_error(
                "approval_params_mismatch",
                f"Resume params do not match the approved params for '{record.tool}'",
                approval_id,
            )
        return record

    def export_snapshot(self) -> dict[str, Any]:
        records = [record.to_dict() for record in self._records.values()]
        return {
            "version": 2,
            "records": records,
            "signature": sign_approval_snapshot(self._snapshot_secret, records),
        }

    def import_snapshot(self, snapshot: dict[str, Any]) -> int:
        """
        Restore a signed snapshot. Unsigned/legacy/tampered snapshots
        are rejected, as are records whose params no longer hash to
        the approved fingerprint or whose decision was not made by the
        named approver. Merging is monotonic: an older snapshot can
        never revive a consumed/denied/expired approval, and a
        conflicting record for a known approvalId rejects the whole
        import (nothing is applied). Returns records applied.
        """
        if (
            not isinstance(snapshot, dict)
            or snapshot.get("version") != 2
            or not isinstance(snapshot.get("records"), list)
            or not isinstance(snapshot.get("signature"), str)
        ):
            raise _approval_error(
                "approval_invalid_snapshot",
                "Invalid async approval snapshot: expected a signed version 2 snapshot",
            )
        expected = sign_approval_snapshot(self._snapshot_secret, snapshot["records"])
        if not hmac.compare_digest(expected, snapshot["signature"]):
            raise _approval_error(
                "approval_invalid_snapshot",
                "Async approval snapshot signature verification failed",
            )
        # Validate everything before applying anything (atomic import).
        validated = [self._validate_record(data) for data in snapshot["records"]]
        seen: dict[str, AsyncApprovalRecord] = {}
        for record in validated:
            prior = seen.get(record.approval_id) or self._records.get(record.approval_id)
            if prior is not None and not self._same_identity(prior, record):
                raise _approval_error(
                    "approval_invalid_snapshot",
                    f"Conflicting record for approval {record.approval_id} in snapshot",
                )
            seen[record.approval_id] = record
        imported = 0
        for record in validated:
            existing = self._records.get(record.approval_id)
            if existing is None or _is_forward_transition(existing.status, record.status):
                restored = copy.deepcopy(record)
                self._expire_if_needed(restored)
                self._records[restored.approval_id] = restored
                imported += 1
            # Otherwise the existing (further-along) state wins: no revival.
        return imported

    def _validate_record(self, data: Any) -> AsyncApprovalRecord:  # noqa: ANN401
        def invalid(why: str) -> MatimoError:
            return _approval_error("approval_invalid_snapshot", f"Invalid async approval record: {why}")

        if not isinstance(data, dict):
            raise invalid("not an object")
        if not isinstance(data.get("approvalId"), str) or not data["approvalId"]:
            raise invalid("approvalId")
        if not isinstance(data.get("tokenHash"), str) or not re.fullmatch(r"[0-9a-f]{64}", data["tokenHash"]):
            raise invalid("tokenHash")
        if not isinstance(data.get("tool"), str) or not data["tool"]:
            raise invalid("tool")
        if not isinstance(data.get("params"), dict):
            raise invalid("params")
        if not isinstance(data.get("paramsHash"), str):
            raise invalid("paramsHash")
        if hash_approval_params(data["tool"], data["params"]) != data["paramsHash"]:
            raise invalid("params do not match paramsHash (edited params)")
        if data.get("status") not in ("pending", "approved", "denied", "expired", "consumed"):
            raise invalid("status")
        if not isinstance(data.get("context"), dict):
            raise invalid("context")
        try:
            created = datetime.fromisoformat(str(data.get("createdAt")).replace("Z", "+00:00"))
            expires = datetime.fromisoformat(str(data.get("expiresAt")).replace("Z", "+00:00"))
        except ValueError:
            raise invalid("createdAt/expiresAt") from None
        if expires <= created:
            raise invalid("createdAt/expiresAt")
        if (expires - created).total_seconds() > MAX_ASYNC_APPROVAL_TTL_SECONDS:
            raise invalid("expiry beyond max TTL")
        approver = data.get("approver")
        if approver is not None and not isinstance(approver, str):
            raise invalid("approver")
        if data["status"] in ("approved", "denied", "consumed"):
            decided_by = data.get("decidedBy")
            if not isinstance(decided_by, str) or not decided_by:
                raise invalid("decidedBy")
            if approver is not None and decided_by != approver:
                raise invalid("decidedBy is not the named approver")
        if data["status"] == "consumed" and not isinstance(data.get("consumedAt"), str):
            raise invalid("consumedAt")
        return AsyncApprovalRecord.from_dict(data)

    @staticmethod
    def _same_identity(a: AsyncApprovalRecord, b: AsyncApprovalRecord) -> bool:
        """Identity fields that must agree for two records of one approval."""
        return (
            a.token_hash == b.token_hash
            and a.tool == b.tool
            and a.params_hash == b.params_hash
            and a.approver == b.approver
            and a.created_at == b.created_at
            and a.expires_at == b.expires_at
            and a.context.agent_id == b.context.agent_id
        )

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
        if not approver:
            raise _approval_error(
                "approval_approver_mismatch",
                "A decision must name its approver",
                approval_id,
            )
        if record.approver is not None and approver != record.approver:
            raise _approval_error(
                "approval_approver_mismatch",
                f"Approval {approval_id} must be decided by '{record.approver}', not '{approver}'",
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
    "sign_approval_snapshot",
]
