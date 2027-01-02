"""
Audit sinks — durable destinations for Matimo's audit events.

``on_event`` hands events to host code; an ``AuditSink`` is the same stream
with a storage contract. ``JsonlFileSink`` appends one hash-chained JSON line
per event, so deleting, reordering or editing any line breaks
``verify_audit_log``.

A hash chain alone cannot detect *tail truncation*: deleting the last lines
leaves a shorter chain that still verifies. ``JsonlFileSink`` therefore also
maintains a chain-head anchor — a small commitment to ``{entries, headHash}``
— after every write, by default in a sidecar file (``<log>.anchor.json``).
``verify_audit_log`` checks the log against the anchor, so a truncated tail,
a rewritten chain, or a deleted log is reported invalid instead of passing
as a shorter valid log.

The anchor is only as trustworthy as where it lives. An attacker who can
rewrite both the log and its sidecar can forge a matching pair, so for
tamper evidence against the host itself either sign the anchor
(``anchor_secret`` / ``MATIMO_AUDIT_ANCHOR_SECRET``, HMAC-SHA256) or keep it
somewhere the log writer cannot rewrite: pass ``anchor_path`` on another
volume, an ``AuditAnchorStore`` backed by append-only storage, or publish
``sink.anchor()`` to an external system and verify with ``anchor=...``.

The line format, hashing and anchor rules are shared with the TypeScript SDK
(conformance/audit/hash-chain.json): a log written by either SDK verifies in
the other.

Mirrors: typescript/packages/core/src/policy/audit-sink.ts
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable

AUDIT_GENESIS_HASH = "0" * 64
"""``prevHash`` of the first entry in a log."""

REDACTED = "[REDACTED]"

AUDIT_ANCHOR_SECRET_ENV = "MATIMO_AUDIT_ANCHOR_SECRET"  # noqa: S105 - env var name, not a secret
"""Environment variable holding the anchor HMAC secret, when not passed in code."""

_SECRET_KEY_PARTS = (
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "api_key",
    "authorization",
    "credential",
    "cookie",
    "private_key",
    "access_key",
)

_HEX_64 = re.compile(r"^[0-9a-f]{64}$")

_ANCHOR_UNSET: Any = object()  # distinguishes "read the sidecar" from anchor=None


@runtime_checkable
class AuditSink(Protocol):
    """A destination for audit events. Errors it raises never reach tool execution."""

    def write(self, event: dict[str, Any]) -> None: ...


@dataclass(frozen=True)
class AuditAnchor:
    """A commitment to a log's chain head: how many entries it had and the
    hash of the last one. ``signature`` is present when the anchor was signed
    with an anchor secret (HMAC-SHA256 over the entries/headHash pair)."""

    entries: int
    head_hash: str
    signature: str | None = None
    version: int = 1

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "version": self.version,
            "entries": self.entries,
            "headHash": self.head_hash,
        }
        if self.signature is not None:
            data["signature"] = self.signature
        return data

    @classmethod
    def from_dict(cls, data: Any) -> AuditAnchor:  # noqa: ANN401
        if not isinstance(data, dict):
            raise ValueError("audit anchor is not an anchor object")
        return cls(
            entries=data.get("entries"),  # type: ignore[arg-type]
            head_hash=data.get("headHash"),  # type: ignore[arg-type]
            signature=data.get("signature"),
            version=data.get("version"),  # type: ignore[arg-type]
        )


@runtime_checkable
class AuditAnchorStore(Protocol):
    """Where a chain-head anchor is kept. ``write`` must be durable before
    returning if truncation after a crash is to be detected;
    ``FileAuditAnchorStore`` writes atomically (temp file + rename + fsync)."""

    def read(self) -> AuditAnchor | None:
        """The stored anchor, or None when none has been written yet."""
        ...

    def write(self, anchor: AuditAnchor) -> None: ...


@dataclass(frozen=True)
class AuditLogVerification:
    valid: bool
    entries: int
    """Entries read before verification stopped."""
    head_hash: str = AUDIT_GENESIS_HASH
    """Hash of the last valid entry (the genesis hash for an empty log)."""
    anchored: bool = False
    """True only when an anchor was checked and commits to exactly this head:
    same entry count, same head hash, valid signature when signed. A valid
    but unanchored log (legacy, or ahead of its anchor after a crash) has
    ``anchored=False`` — its tail could have been truncated undetectably."""
    anchor_entries: int | None = None
    """Entry count the anchor commits to, when an anchor was read."""
    line: int | None = None
    """1-based line number of the first bad entry, when invalid."""
    reason: str | None = None


def is_secret_key(key: str) -> bool:
    """True for keys that name a secret (``apiKey``, ``client_secret``, ``X-Auth-Token``…).

    CamelCase and dashes are normalised to snake_case before matching.
    """
    normalised = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).replace("-", "_").lower()
    return any(part in normalised for part in _SECRET_KEY_PARTS)


def redact_secrets(value: Any) -> Any:  # noqa: ANN401
    """Deep copy of ``value`` with every secret-named key's value replaced by ``[REDACTED]``."""
    if isinstance(value, dict):
        return {k: REDACTED if is_secret_key(k) else redact_secrets(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact_secrets(v) for v in value]
    return value


def _normalise_numbers(value: Any) -> Any:  # noqa: ANN401
    # JSON.stringify writes 2.0 as "2"; match it so both SDKs hash the same bytes.
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {k: _normalise_numbers(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalise_numbers(v) for v in value]
    return value


def canonical_json(value: Any) -> str:  # noqa: ANN401
    """JSON with object keys sorted at every level and no whitespace."""
    return json.dumps(
        _normalise_numbers(value),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )


def hash_audit_entry(seq: int, prev_hash: str, event: Any) -> str:  # noqa: ANN401
    """sha256(prev_hash + canonical_json({"seq": seq, "event": event})), hex."""
    payload = prev_hash + canonical_json({"seq": seq, "event": event})
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def default_audit_anchor_path(log_file_path: str | Path) -> Path:
    """Default sidecar anchor path for a log file: ``<log file>.anchor.json``."""
    return Path(f"{Path(log_file_path).resolve()}.anchor.json")


def _anchor_signature(entries: int, head_hash: str, secret: str) -> str:
    message = f"matimo-audit-anchor:v1:{entries}:{head_hash}".encode()
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def create_audit_anchor(entries: int, head_hash: str, secret: str | None = None) -> AuditAnchor:
    """Build an anchor for a chain head, signed when ``secret`` is given."""
    signature = _anchor_signature(entries, head_hash, secret) if secret else None
    return AuditAnchor(entries=entries, head_hash=head_hash, signature=signature)


def _anchor_problem(anchor: AuditAnchor, secret: str | None) -> str | None:
    """Why ``anchor`` cannot be trusted, or None when it is well-formed and —
    relative to ``secret`` — correctly signed. A signed anchor needs the
    secret to check; a configured secret requires anchors to be signed."""
    if (
        anchor.version != 1
        or not isinstance(anchor.entries, int)
        or isinstance(anchor.entries, bool)
        or anchor.entries < 0
        or not isinstance(anchor.head_hash, str)
        or not _HEX_64.match(anchor.head_hash)
        or (
            anchor.signature is not None
            and (not isinstance(anchor.signature, str) or not _HEX_64.match(anchor.signature))
        )
    ):
        return "audit anchor is malformed"
    if anchor.entries == 0 and anchor.head_hash != AUDIT_GENESIS_HASH:
        return "audit anchor is malformed"
    if anchor.signature is not None and not secret:
        return (
            "audit anchor is signed but no anchor secret is available "
            f"(pass anchor_secret or set {AUDIT_ANCHOR_SECRET_ENV})"
        )
    if anchor.signature is None and secret:
        return "audit anchor is unsigned but an anchor secret is configured"
    if anchor.signature is not None and secret:
        expected = _anchor_signature(anchor.entries, anchor.head_hash, secret)
        if not hmac.compare_digest(expected, anchor.signature):
            return "audit anchor signature does not verify"
    return None


class FileAuditAnchorStore:
    """Anchor store backed by a JSON file, written atomically."""

    def __init__(self, file_path: str | Path) -> None:
        self.file_path = Path(file_path).resolve()

    def read(self) -> AuditAnchor | None:
        if not self.file_path.exists():
            return None
        try:
            parsed = json.loads(self.file_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"Audit anchor {self.file_path} is not valid JSON") from exc
        try:
            return AuditAnchor.from_dict(parsed)
        except ValueError as exc:
            raise ValueError(f"Audit anchor {self.file_path} is not an anchor object") from exc

    def write(self, anchor: AuditAnchor) -> None:
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.file_path.with_name(f"{self.file_path.name}.{os.getpid()}.{uuid.uuid4()}.tmp")
        with tmp_path.open("w", encoding="utf-8") as f:
            f.write(canonical_json(anchor.to_dict()) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, self.file_path)
        _fsync_dir(self.file_path.parent)


def _fsync_dir(directory: Path) -> None:
    # Best effort: directory fsync is unsupported on some platforms (Windows).
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass  # the rename already happened; directory-entry durability is best-effort
    finally:
        os.close(fd)


def _resolve_anchor_store(
    log_file_path: Path,
    anchor_store: AuditAnchorStore | Literal[False] | None,
    anchor_path: str | Path | None,
) -> AuditAnchorStore | None:
    if anchor_store is not None and anchor_path is not None:
        raise TypeError("Pass either anchor_store or anchor_path, not both")
    if anchor_store is False:
        return None
    if anchor_store is not None:
        return anchor_store
    return FileAuditAnchorStore(anchor_path or default_audit_anchor_path(log_file_path))


def _resolve_anchor_secret(explicit: str | None) -> str | None:
    secret = explicit if explicit is not None else os.environ.get(AUDIT_ANCHOR_SECRET_ENV)
    return secret or None


class JsonlFileSink:
    """Append-only JSONL sink; each line chains to the previous by hash."""

    def __init__(
        self,
        file_path: str | Path,
        *,
        anchor_store: AuditAnchorStore | Literal[False] | None = None,
        anchor_path: str | Path | None = None,
        anchor_secret: str | None = None,
    ) -> None:
        """
        Args:
            file_path: Log file. Created on first write; an existing log is
                continued from its last entry.
            anchor_store: Anchor storage. Defaults to a
                ``FileAuditAnchorStore`` at ``<file_path>.anchor.json`` (or
                ``anchor_path``). Pass ``False`` to disable anchoring — tail
                truncation then goes undetected again.
            anchor_path: Sidecar anchor location. Mutually exclusive with
                ``anchor_store``.
            anchor_secret: HMAC secret used to sign anchors. Defaults to the
                ``MATIMO_AUDIT_ANCHOR_SECRET`` environment variable. Without
                a secret the anchor is unsigned and only detects truncation
                by someone who cannot (or does not) also rewrite the anchor.

        Raises ValueError when the existing log does not verify against its
        anchor (tail truncated, chain rewritten, anchor forged): continuing
        such a log would re-anchor the tampered head and launder the
        truncation. A legacy log with no anchor is adopted as-is — its
        pre-anchor history cannot be proven, but every entry from the first
        new write on is anchored.
        """
        self.file_path = Path(file_path).resolve()
        self._lock = threading.Lock()
        self.anchor_store: AuditAnchorStore | None = _resolve_anchor_store(self.file_path, anchor_store, anchor_path)
        self._anchor_secret = _resolve_anchor_secret(anchor_secret)

        anchor = self.anchor_store.read() if self.anchor_store else None
        if anchor is not None or self.file_path.exists():
            check = verify_audit_log(self.file_path, anchor=anchor, anchor_secret=self._anchor_secret)
            if not check.valid:
                raise ValueError(
                    f"Refusing to continue audit log {self.file_path}: {check.reason or 'verification failed'}"
                )
            self._seq = check.entries
            self._prev_hash = check.head_hash
        else:
            self._seq = 0
            self._prev_hash = AUDIT_GENESIS_HASH

    @property
    def head(self) -> tuple[int, str]:
        """Current chain head: (entry count, last entry's hash)."""
        return (self._seq, self._prev_hash)

    def anchor(self) -> AuditAnchor:
        """The anchor committing to the current head, for publishing somewhere
        the log writer cannot rewrite. Verify later with
        ``verify_audit_log(path, anchor=...)``."""
        return create_audit_anchor(self._seq, self._prev_hash, self._anchor_secret)

    def write(self, event: dict[str, Any]) -> None:
        with self._lock:
            seq = self._seq + 1
            redacted = redact_secrets(event)
            entry_hash = hash_audit_entry(seq, self._prev_hash, redacted)
            entry = {"seq": seq, "prevHash": self._prev_hash, "event": redacted, "hash": entry_hash}
            self.file_path.parent.mkdir(parents=True, exist_ok=True)
            with self.file_path.open("a", encoding="utf-8") as f:
                f.write(canonical_json(entry) + "\n")
                f.flush()
                os.fsync(f.fileno())
            self._seq = seq
            self._prev_hash = entry_hash
            # Anchor after the line is durable. A crash in between leaves the
            # anchor one entry behind, which verification reports as
            # valid-but-unanchored rather than as truncation.
            if self.anchor_store is not None:
                self.anchor_store.write(self.anchor())


def verify_audit_log(
    file_path: str | Path,
    *,
    anchor: AuditAnchor | None = _ANCHOR_UNSET,
    anchor_store: AuditAnchorStore | Literal[False] | None = None,
    anchor_path: str | Path | None = None,
    anchor_secret: str | None = None,
    require_anchor: bool = False,
    strict_anchor: bool = False,
) -> AuditLogVerification:
    """Check a JSONL audit log: sequence numbers run 1..n, every ``prevHash``
    is the previous line's ``hash``, every ``hash`` matches its entry, and —
    when an anchor exists (sidecar by default) — the log still reaches the
    anchored head. A log shorter than its anchor is tail truncation and is
    invalid, as is a same-length log whose head hash differs from the
    anchor's.

    Args:
        anchor: Anchor to check against, e.g. one published externally.
            Wins over stores. When omitted, the sidecar anchor is read.
        anchor_store: Anchor storage to read. Pass ``False`` to check the
            chain only.
        anchor_path: Sidecar anchor location.
        anchor_secret: Secret a signed anchor must verify against. Defaults
            to ``MATIMO_AUDIT_ANCHOR_SECRET``. A signed anchor with no secret
            available, or an unsigned anchor when a secret is configured, is
            invalid.
        require_anchor: Fail when no anchor exists (a legacy log).
        strict_anchor: Fail when the log has entries beyond the anchor.
            Default False: a crash between appending a line and updating the
            anchor leaves the anchor one entry behind a good log, reported
            as valid but ``anchored=False``.
    """
    resolved = Path(file_path).resolve()
    secret = _resolve_anchor_secret(anchor_secret)

    if anchor is _ANCHOR_UNSET:
        store = _resolve_anchor_store(resolved, anchor_store, anchor_path)
        anchor = store.read() if store else None

    def fail(entries: int, head_hash: str, reason: str, line: int | None = None) -> AuditLogVerification:
        return AuditLogVerification(
            valid=False,
            entries=entries,
            head_hash=head_hash,
            anchored=False,
            anchor_entries=(
                anchor.entries
                if anchor is not None and isinstance(anchor.entries, int) and not isinstance(anchor.entries, bool)
                else None
            ),
            line=line,
            reason=reason,
        )

    if anchor is not None:
        problem = _anchor_problem(anchor, secret)
        if problem:
            return fail(0, AUDIT_GENESIS_HASH, problem)
    elif require_anchor:
        return fail(0, AUDIT_GENESIS_HASH, "audit log has no chain-head anchor")

    if not resolved.exists():
        if anchor is not None and anchor.entries > 0:
            return fail(
                0,
                AUDIT_GENESIS_HASH,
                f"audit log is missing but its anchor commits to {anchor.entries} entries (tail truncation)",
            )
        if anchor is not None:
            return AuditLogVerification(
                valid=True,
                entries=0,
                head_hash=AUDIT_GENESIS_HASH,
                anchored=True,
                anchor_entries=0,
            )
        # No log and no anchor: preserve the historical FileNotFoundError.
        raise FileNotFoundError(f"Audit log {resolved} does not exist")

    prev_hash = AUDIT_GENESIS_HASH
    entries = 0
    anchored_head_hash: str | None = AUDIT_GENESIS_HASH if anchor and anchor.entries == 0 else None
    lines = resolved.read_text(encoding="utf-8").split("\n")
    for index, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            return fail(entries, prev_hash, "not valid JSON", index)
        if not isinstance(entry, dict):
            entry = {}
        seq = entry.get("seq")
        if seq != entries + 1:
            return fail(entries, prev_hash, f"expected seq {entries + 1}, got {seq}", index)
        if entry.get("prevHash") != prev_hash:
            return fail(entries, prev_hash, "prevHash does not match the previous entry", index)
        if hash_audit_entry(seq, prev_hash, entry.get("event")) != entry.get("hash"):
            return fail(entries, prev_hash, "hash does not match the entry", index)
        prev_hash = entry["hash"]
        entries += 1
        if anchor is not None and entries == anchor.entries:
            anchored_head_hash = prev_hash

    if anchor is None:
        return AuditLogVerification(valid=True, entries=entries, head_hash=prev_hash, anchored=False)
    if entries < anchor.entries:
        return fail(
            entries,
            prev_hash,
            f"audit log tail truncated: anchor commits to {anchor.entries} entries but log has {entries}",
        )
    if anchored_head_hash != anchor.head_hash:
        return fail(
            entries,
            prev_hash,
            f"anchor headHash does not match entry {anchor.entries} (chain rewritten)",
        )
    if entries > anchor.entries:
        if strict_anchor:
            return fail(
                entries,
                prev_hash,
                f"audit log has {entries - anchor.entries} unanchored entries beyond its anchor ({anchor.entries})",
            )
        return AuditLogVerification(
            valid=True,
            entries=entries,
            head_hash=prev_hash,
            anchored=False,
            anchor_entries=anchor.entries,
        )
    return AuditLogVerification(
        valid=True,
        entries=entries,
        head_hash=prev_hash,
        anchored=True,
        anchor_entries=anchor.entries,
    )
