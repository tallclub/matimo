"""
Approval manifest — HMAC-signed on-disk record of approved tools.
Mirrors: packages/core/src/policy/approval-manifest.ts
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import secrets
import tempfile
from dataclasses import asdict, dataclass
from datetime import UTC
from pathlib import Path

from matimo.errors import ErrorCode, MatimoError

logger = logging.getLogger("matimo")

_MANIFEST_FILENAME = ".matimo-approvals.json"


MIN_APPROVAL_SECRET_LENGTH = 32
"""Minimum length for an approval secret outside development."""

# Known weak/default values, compared lower-cased. Mirrors approval-manifest.ts.
_WEAK_APPROVAL_SECRETS = frozenset(
    {
        "secret",
        "password",
        "passwd",
        "changeme",
        "change-me",
        "change_me",
        "default",
        "matimo",
        "matimo-secret",
        "test",
        "test-secret",
        "testing",
        "example",
        "placeholder",
        "letmein",
        "admin",
        "administrator",
        "root",
        "approval",
        "approval-secret",
        "your-secret",
        "your-secret-here",
        "replace-me",
        "replace_me",
        "supersecret",
        "super-secret",
        "secret123",
        "password123",
        "123456",
        "12345678",
        "123456789",
        "1234567890",
        "qwerty",
        "abc123",
        "dev",
        "development",
        "local",
        "demo",
        "sample",
        "none",
        "null",
        "undefined",
        "todo",
        "xxx",
        "secretkey",
        "secret-key",
        "mysecret",
        "my-secret",
        "hmac-secret",
        "signing-secret",
    }
)


def approval_secret_problem(secret: str | None) -> str | None:
    """Why an approval secret is unacceptable, or None when strong enough.

    The returned text never contains the secret itself. Mirrors
    ``approvalSecretProblem`` in approval-manifest.ts; shared cases live
    in conformance/security/approval-secret.json.
    """
    if not secret or secret.strip() == "":
        return "is missing or empty"
    if secret != secret.strip():
        return "has leading or trailing whitespace"
    if secret.lower() in _WEAK_APPROVAL_SECRETS:
        return "is a known weak or default value"
    if len(set(secret)) == 1 and len(secret) > 1:
        return "is a single repeated character"
    codes = [ord(c) for c in secret]
    if len(codes) >= 4 and all(codes[i] == codes[i - 1] + 1 for i in range(1, len(codes))):
        return "is a simple ascending sequence"
    if len(secret) < MIN_APPROVAL_SECRET_LENGTH:
        return f"is shorter than {MIN_APPROVAL_SECRET_LENGTH} characters"
    return None


def timing_safe_equal_strings(a: object, b: object) -> bool:
    """Constant-time string comparison.

    Both sides are hashed first because ``hmac.compare_digest`` timing
    can reveal length for unequal-length inputs. Non-strings (a tampered
    manifest can hold any JSON type) compare unequal instead of raising.
    Mirrors ``timingSafeEqualStrings`` in approval-manifest.ts.
    """
    if not isinstance(a, str) or not isinstance(b, str):
        return False
    digest_a = hashlib.sha256(a.encode("utf-8")).digest()
    digest_b = hashlib.sha256(b.encode("utf-8")).digest()
    return hmac.compare_digest(digest_a, digest_b)


def _is_production_env() -> bool:
    """MATIMO_ENV or NODE_ENV containing ``prod`` (case-insensitive),
    matching the default policy's environment check, so ``prod``,
    ``production`` and ``PRODUCTION-us-east`` all count."""
    return any("prod" in os.environ.get(name, "").lower() for name in ("MATIMO_ENV", "NODE_ENV"))


def _strict_secret_env() -> bool:
    return os.environ.get("MATIMO_APPROVAL_SECRET_STRICT", "").lower() in ("1", "true", "yes")


@dataclass
class ApprovalRecord:
    name: str
    hash: str
    signature: str  # HMAC-SHA256 hex of "{name}:{hash}"
    approved_at: str
    approved_by: str | None = None


class ApprovalManifest:
    """
    Persists HMAC-signed tool approval records to disk.
    Mirrors: ApprovalManifest in approval-manifest.ts

    Uses an ephemeral UUID signing key if MATIMO_APPROVAL_SECRET is not set.
    Ephemeral keys mean approvals do not survive process restarts — which is
    the safe default.

    Security:
    - The signing key is never logged, not even a fingerprint.
    - Atomic write prevents manifest corruption on crash.
    """

    def __init__(
        self,
        approval_dir: str | None = None,
        approval_secret: str | None = None,
        ttl_seconds: int | None = None,
        strict_secret: bool | None = None,
    ) -> None:
        self._dir = Path(approval_dir or os.environ.get("MATIMO_APPROVAL_DIR", "."))
        self._ttl_seconds = ttl_seconds
        provided = approval_secret or os.environ.get("MATIMO_APPROVAL_SECRET")
        strict = _strict_secret_env() if strict_secret is None else strict_secret
        problem = approval_secret_problem(provided)
        if _is_production_env() or strict:
            if not provided:
                raise MatimoError(
                    "MATIMO_APPROVAL_SECRET is required in production environments. "
                    "Set it to a stable, securely generated value of at least "
                    f"{MIN_APPROVAL_SECRET_LENGTH} characters (e.g. from a secrets manager).",
                    ErrorCode.AUTH_FAILED,
                )
            if problem:
                raise MatimoError(
                    f"MATIMO_APPROVAL_SECRET {problem}. "
                    "Set it to a stable, securely generated value of at least "
                    f"{MIN_APPROVAL_SECRET_LENGTH} characters (e.g. from a secrets manager).",
                    ErrorCode.AUTH_FAILED,
                )
            raw_secret = provided
        elif provided:
            raw_secret = provided
            if problem:
                logger.warning(
                    "MATIMO_APPROVAL_SECRET %s. Approvals signed with it are "
                    "forgeable by anyone who guesses it; use a stable, securely "
                    "generated value of at least %d characters. "
                    "This is rejected in production.",
                    problem,
                    MIN_APPROVAL_SECRET_LENGTH,
                )
        else:
            raw_secret = self._generate_ephemeral_secret()
            logger.warning(
                "No MATIMO_APPROVAL_SECRET set. Using an ephemeral secret. "
                "Approvals will not persist across restarts. "
                "Set MATIMO_APPROVAL_SECRET for stable approvals.",
            )
        self._secret = raw_secret.encode("utf-8")
        logger.debug("ApprovalManifest initialised")

        self._manifest_path = self._dir / _MANIFEST_FILENAME
        self._records: dict[str, ApprovalRecord] = {}
        self._load()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def is_approved(self, tool_name: str, content_hash: str) -> bool:
        """Return True if tool_name has a valid approval for content_hash."""
        from datetime import datetime

        record = self._records.get(tool_name)
        if record is None:
            return False
        if not timing_safe_equal_strings(record.hash, content_hash):
            return False
        # TTL check — if configured, reject approvals older than ttl_seconds
        if self._ttl_seconds is not None:
            # Fail closed if timestamp is missing or unparsable
            if not record.approved_at:
                return False
            try:
                approved_at = datetime.fromisoformat(record.approved_at)
                # Ensure aware datetime (fail closed if naive)
                if approved_at.tzinfo is None:
                    return False
                age_s = (datetime.now(UTC) - approved_at).total_seconds()
                if age_s > self._ttl_seconds:
                    return False
            except (ValueError, TypeError):
                # Invalid timestamp format or timezone-aware comparison failed
                return False
        return self._verify_signature(record)

    def approve(
        self,
        tool_name: str,
        content_hash: str,
        approved_by: str | None = None,
    ) -> ApprovalRecord:
        """Record a new approval for a tool."""
        from datetime import datetime

        signature = self._sign(tool_name, content_hash)
        record = ApprovalRecord(
            name=tool_name,
            hash=content_hash,
            signature=signature,
            approved_at=datetime.now(UTC).isoformat(),
            approved_by=approved_by,
        )
        self._records[tool_name] = record
        self._save()
        logger.info("Tool '%s' approved (hash: %s...)", tool_name, content_hash[:8])
        return record

    def revoke(self, tool_name: str) -> bool:
        """Remove the approval for a tool. Returns True if it existed."""
        if tool_name not in self._records:
            return False
        del self._records[tool_name]
        self._save()
        logger.info("Approval revoked for tool '%s'", tool_name)
        return True

    def get_all(self) -> list[ApprovalRecord]:
        return list(self._records.values())

    def refresh(self) -> None:
        """
        Re-read the manifest file from disk into the in-memory cache.

        Approvals are normally granted by a separately-constructed
        ApprovalManifest instance (matimo_approve_tool creates its own per
        call), so a long-lived instance (e.g. the one Matimo holds for its
        whole lifetime) would otherwise never see approvals written after it
        was constructed. Called by `reload()` before checking approval state.
        """
        self._records.clear()
        self._load()

    # ------------------------------------------------------------------
    # Internal
    # ------------------------------------------------------------------

    def _sign(self, tool_name: str, content_hash: str) -> str:
        message = f"{tool_name}:{content_hash}".encode()
        return hmac.new(self._secret, message, hashlib.sha256).hexdigest()

    def _verify_signature(self, record: ApprovalRecord) -> bool:
        expected = self._sign(record.name, record.hash)
        return timing_safe_equal_strings(record.signature, expected)

    def _load(self) -> None:
        if not self._manifest_path.exists():
            return
        try:
            raw = self._manifest_path.read_text(encoding="utf-8")
            data = json.loads(raw)
            for entry in data.get("approvals", []):
                if not all(isinstance(entry.get(field), str) for field in ("name", "hash", "signature")):
                    logger.warning("Approval record with non-string fields — discarding")
                    continue
                record = ApprovalRecord(**entry)
                if self._verify_signature(record):
                    self._records[record.name] = record
                else:
                    logger.warning(
                        "Approval record for '%s' has invalid signature — discarding",
                        entry.get("name", "?"),
                    )
        except Exception as exc:
            logger.warning("Failed to load approval manifest: %s", exc)

    def _save(self) -> None:
        """Atomic write to prevent manifest corruption on crash."""
        self._dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": "1",
            "approvals": [asdict(r) for r in self._records.values()],
        }
        tmp_fd, tmp_path = tempfile.mkstemp(dir=self._dir, prefix=".matimo-approvals-tmp-")
        try:
            with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp_path, self._manifest_path)
        except Exception as exc:
            # Clean up temp file on failure
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            logger.error("Failed to save approval manifest: %s", exc)

    @staticmethod
    def _generate_ephemeral_secret() -> str:
        """Generate a random ephemeral signing key (not persistent across restarts)."""
        return secrets.token_hex(32)
