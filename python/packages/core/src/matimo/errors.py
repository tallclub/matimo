"""
Matimo error types.
Mirrors: packages/core/src/errors/matimo-error.ts

Security invariant: a MatimoError never carries credential material.
The constructor sanitises its message, ``details`` and ``cause``, because
errors are routinely logged, serialised and shown to models. Before this,
``from_http_error`` stored the raw httpx exception as ``__cause__``, and an
httpx exception's ``request`` holds the request headers (Authorization,
X-Api-Key…), URL and body, so a traceback, a structured logger or
``error.__cause__.request.headers`` leaked every credential the request
used. The TypeScript SDK mirrors this in matimo-error.ts (AxiosError
carries ``config`` the same way).
"""

from __future__ import annotations

import datetime
import re
from enum import StrEnum
from typing import Any

ERROR_REDACTED = "[REDACTED]"

_MAX_DEPTH = 8
_MAX_STRING_LENGTH = 10_000

# Mirrors SECRET_KEY_PARTS / SECRET_KEY_SEGMENTS in matimo-error.ts.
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
    "client_secret",
    "refresh_token",
    "session_key",
    "signing_key",
    "encryption_key",
    "api_secret",
)
_SECRET_KEY_SEGMENTS = frozenset(
    {"auth", "bearer", "proxy", "header", "headers", "username", "signature", "pwd", "otp", "session"}
)


def _is_secret_error_key(key: str) -> bool:
    normalised = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).replace("-", "_").lower()
    if any(part in normalised for part in _SECRET_KEY_PARTS):
        return True
    return any(segment in _SECRET_KEY_SEGMENTS for segment in normalised.split("_"))


_PEM_BEGIN = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
_PEM_END = re.compile(r"-----END [A-Z0-9 ]*PRIVATE KEY-----")


def _redact_pem_blocks(text: str) -> str:
    """Replace each BEGIN...END private-key block, in one forward pass.

    A single lazy regex rescans to the end of the text from every unmatched
    header, which is quadratic.
    """
    parts: list[str] = []
    copied = 0
    while header := _PEM_BEGIN.search(text, copied):
        end = _PEM_END.search(text, header.end())
        # No END after this header means none after any later header either.
        if end is None:
            break
        parts.append(text[copied : header.start()] + ERROR_REDACTED)
        copied = end.end()
    parts.append(text[copied:])
    return "".join(parts)


# Mirrors the pattern list in redactSensitiveText(), keep in sync
# (conformance/security/error-redaction.json runs in both suites).
_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # PEM private-key blocks (and a lone header line with no END marker)
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"), ERROR_REDACTED),
    # scheme://user:password@host
    # Only the last scheme character is matched: a ``[a-z][a-z0-9+.-]*`` prefix
    # makes this quadratic on a long run of letters.
    (re.compile(r"([a-z0-9+.-]://)[^/@\s]+@", re.IGNORECASE), rf"\1{ERROR_REDACTED}@"),
    # ?api_key=…&token=… (and #fragment equivalents)
    (
        re.compile(
            r"([?&#](?:access_token|refresh_token|id_token|auth_token|api[_-]?key|apikey|api[_-]?secret|access[_-]?key|private[_-]?key|session[_-]?key|client_secret|token|secret|password|passwd|auth|credential|signature|key)=)[^&#\s]*",
            re.IGNORECASE,
        ),
        rf"\1{ERROR_REDACTED}",
    ),
    # Authorization schemes. The header form is case-insensitive
    # (``Authorization: bearer …`` must not slip past a capital-B check);
    # standalone ``Bearer`` is too, while standalone ``Basic`` stays
    # capitalised so ordinary prose ("basic training") is preserved.
    (
        re.compile(r"(authorization\s*[:=]\s*(?:Bearer|Basic)\s+)\S+", re.IGNORECASE),
        rf"\1{ERROR_REDACTED}",
    ),
    (re.compile(r"\b(Bearer)\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE), rf"\1 {ERROR_REDACTED}"),
    (re.compile(r"\b(Basic)\s+[A-Za-z0-9._~+/=-]+"), rf"\1 {ERROR_REDACTED}"),
    # "password": "…" / password=… / token: … / X-Api-Key: … /
    # X-Shopify-Access-Token: … (header-like names included)
    (
        re.compile(
            r"("
            r'"?(?:password|passwd|pwd|client[_\s-]?secret|access[_\s-]?token|refresh[_\s-]?token|auth[_\s-]?token|bearer[_\s-]?token|api[_\s-]?key|api[_\s-]?secret|access[_\s-]?key|private[_\s-]?key|session[_\s-]?key|signing[_\s-]?key|encryption[_\s-]?key|app[_\s-]?secret|shared[_\s-]?secret|webhook[_\s-]?secret|secret|token|authorization|credential|set[_\s-]?cookie|cookie)"?\s*[:=]\s*)'
            r"(?!(?:Bearer|Basic)\s|\[REDACTED\])"
            r"(\"[^\"]*\"|'[^']*'|[^\s,;}\]]+)",
            re.IGNORECASE,
        ),
        rf"\1{ERROR_REDACTED}",
    ),
    # JWTs
    (
        re.compile(r"(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"),
        ERROR_REDACTED,
    ),
    # Well-known API-key shapes: Stripe secret/restricted/webhook
    # (sk_live_/sk_test_/rk_live_/whsec_), Shopify (shpat_/shpca_/shppa_/
    # shpss_), OpenAI/Anthropic, GitHub/GitLab, Slack, AWS access key
    # ids, Google API/OAuth, npm, PyPI, SendGrid, Hugging Face. The
    # lookbehind keeps identifiers that merely contain a shape as a
    # substring (``task_live_…``) intact, while a key after ``=``, ``(``,
    # ``/`` or quotes is still caught. Publishable keys (pk_live_…) are
    # public by design and deliberately not redacted.
    (
        re.compile(
            r"(?<![A-Za-z0-9])(?:(?:sk|rk)[_-](?:live|test|proj)[_-][A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|shp(?:at|ca|pa|ss)_[A-Za-z0-9]{8,}|sk-ant-(?:api03-)?[A-Za-z0-9_-]{8,}|sk-(?:live|test|proj)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,})"
        ),
        ERROR_REDACTED,
    ),
)


def redact_sensitive_text(text: str) -> str:
    """Redact credential material embedded in free text.

    Covers PEM private keys, URL userinfo and sensitive query
    parameters, Bearer/Basic credentials, ``key=value`` and header-like
    pairs, JWTs and well-known API-key shapes (Stripe ``sk_live_`` /
    ``sk_test_`` / ``rk_live_`` / ``whsec_``, Shopify ``shpat_`` and
    siblings, OpenAI/Anthropic, GitHub/GitLab, Slack, AWS, Google, npm,
    PyPI, SendGrid, Hugging Face).
    Mirrors ``redactSensitiveText`` in matimo-error.ts.
    """
    out = _redact_pem_blocks(text)
    for pattern, replacement in _REDACT_PATTERNS:
        out = pattern.sub(replacement, out)
    if len(out) > _MAX_STRING_LENGTH:
        out = out[:_MAX_STRING_LENGTH] + "…[truncated]"
    return out


def sanitize_error_value(value: Any) -> Any:  # noqa: ANN401
    """Deep-copy ``value`` with secret-named keys and credential-shaped
    strings redacted. Cycles, excessive depth, binary data and objects
    whose accessors raise are replaced with markers, so sanitising an
    adversarial error object can neither leak nor crash.
    Mirrors ``sanitizeErrorValue`` in matimo-error.ts.
    """
    return _sanitize_value(value, 0, set())


def _sanitize_value(value: Any, depth: int, seen: set[int]) -> Any:  # noqa: ANN401
    if isinstance(value, str):
        return redact_sensitive_text(value)
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth >= _MAX_DEPTH:
        return "[Truncated]"
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return "[Binary]"
    if isinstance(value, BaseException):
        return {
            "name": type(value).__name__,
            "message": redact_sensitive_text(str(value)),
        }
    if isinstance(value, (dict, list, tuple, set, frozenset)):
        marker = id(value)
        if marker in seen:
            return "[Circular]"
        seen.add(marker)
        try:
            if isinstance(value, dict):
                # Keys are redacted too: a credential used as a key must
                # not leak through the key side of the mapping.
                return {
                    redact_sensitive_text(str(k)): (
                        ERROR_REDACTED if _is_secret_error_key(str(k)) else _sanitize_value(v, depth + 1, seen)
                    )
                    for k, v in value.items()
                }
            return [_sanitize_value(item, depth + 1, seen) for item in value]
        except Exception:  # noqa: BLE001, hostile mapping/iterable: fail closed
            return "[Unserializable]"
        finally:
            seen.discard(marker)
    if callable(value):
        return "[Function]"
    # Arbitrary class instances (httpx Request, transports…) are never
    # copied field-by-field: only the type name survives.
    return {"type": type(value).__name__}


class SanitizedCauseError(Exception):
    """Log-safe stand-in for an original exception used as a cause.

    Carries only the original type name and redacted message (plus
    allowlisted scalar attributes), never the original object, an httpx
    exception's ``request``/``response`` would otherwise leak headers and
    credentials into tracebacks and logs. Mirrors the plain ``Error``
    produced by ``sanitizeErrorCause`` in matimo-error.ts.
    """

    def __init__(self, original_type: str, message: str) -> None:
        super().__init__(message)
        self.original_type = original_type
        self.code: str | int | None = None
        self.status_code: int | None = None
        self.retryable: bool | None = None
        self.details: dict[str, Any] | None = None


_SAFE_CAUSE_ATTRS = ("code", "status", "status_code", "retryable")


def sanitize_error_cause(cause: Any) -> Any:  # noqa: ANN401
    """Replace an arbitrary raised value with a log-safe equivalent.

    An exception cause becomes a :class:`SanitizedCauseError` with a
    redacted message and allowlisted scalar attributes; its nested
    ``__cause__`` is sanitised recursively. Non-exception causes are
    deep-sanitised copies. Mirrors ``sanitizeErrorCause``.
    """
    return _sanitize_cause(cause, 0)


def _sanitize_cause(cause: Any, depth: int) -> Any:  # noqa: ANN401
    if cause is None:
        return None
    if isinstance(cause, BaseException):
        clean = SanitizedCauseError(type(cause).__name__, redact_sensitive_text(str(cause)))
        for attr in _SAFE_CAUSE_ATTRS:
            value = getattr(cause, attr, None)
            if isinstance(value, str):
                setattr(clean, "code" if attr == "code" else attr, redact_sensitive_text(value))
            elif isinstance(value, (int, bool)):
                setattr(clean, attr if attr != "status" else "status_code", value)
        if isinstance(cause, MatimoError):
            clean.code = cause.code.value
            clean.details = sanitize_error_value(cause.details)
        nested = cause.__cause__
        if depth < _MAX_DEPTH and nested is not None:
            clean.__cause__ = _sanitize_cause(nested, depth + 1)
            clean.__suppress_context__ = True
        return clean
    return sanitize_error_value(cause)


class ErrorCode(StrEnum):
    """Structured error codes, mirrors TypeScript ErrorCode enum."""

    INVALID_SCHEMA = "INVALID_SCHEMA"
    EXECUTION_FAILED = "EXECUTION_FAILED"
    AUTH_FAILED = "AUTH_FAILED"
    TOOL_NOT_FOUND = "TOOL_NOT_FOUND"
    FILE_NOT_FOUND = "FILE_NOT_FOUND"
    VALIDATION_FAILED = "VALIDATION_FAILED"
    RATE_LIMIT_EXCEEDED = "RATE_LIMIT_EXCEEDED"
    TIMEOUT = "TIMEOUT"
    NETWORK_ERROR = "NETWORK_ERROR"
    INVALID_PARAMETER = "INVALID_PARAMETER"
    UNKNOWN_ERROR = "UNKNOWN_ERROR"
    POLICY_DENIED = "POLICY_DENIED"
    POLICY_TIER_BLOCKED = "POLICY_TIER_BLOCKED"
    UNDO_NOT_AVAILABLE = "UNDO_NOT_AVAILABLE"
    IDEMPOTENCY_CONFLICT = "IDEMPOTENCY_CONFLICT"


class MatimoError(Exception):
    """
    Structured Matimo error with code and optional details.
    Mirrors: MatimoError class in matimo-error.ts

    ``message``, ``details`` and ``cause`` are sanitised in the
    constructor: ``__cause__``/``cause`` is therefore never the original
    exception object, and ``details`` is a redacted copy. Callers must
    not re-attach the raw exception with ``raise … from exc``, that
    overwrites the sanitised cause; set ``__suppress_context__`` and
    raise the MatimoError itself instead.
    """

    def __init__(
        self,
        message: str,
        code: ErrorCode,
        details: dict[str, Any] | None = None,
        cause: Exception | None = None,
    ) -> None:
        super().__init__(redact_sensitive_text(message))
        self.code = code
        self.details: dict[str, Any] = sanitize_error_value(details) if details else {}
        self.cause = sanitize_error_cause(cause)
        self.__cause__ = self.cause if isinstance(self.cause, BaseException) else None
        if cause is not None:
            # The raw exception may still be __context__ when raised inside
            # an except block; never print it in a traceback.
            self.__suppress_context__ = True

    def to_dict(self) -> dict[str, Any]:
        """Serialise to a plain dict, safe for logging (never contains secrets)."""
        result: dict[str, Any] = {
            "name": "MatimoError",
            "message": str(self),
            "code": self.code.value,
            "details": self.details,
        }
        if self.__cause__ is not None:
            cause_dict: dict[str, Any] = {
                "message": str(self.__cause__),
                "type": getattr(self.__cause__, "original_type", type(self.__cause__).__name__),
            }
            code = getattr(self.__cause__, "code", None)
            if code is not None:
                cause_dict["code"] = code
            result["cause"] = cause_dict
        return result

    def __repr__(self) -> str:
        return f"MatimoError(code={self.code.value!r}, message={str(self)!r})"


# ---------------------------------------------------------------------------
# Convenience constructors, mirror TypeScript helpers
# ---------------------------------------------------------------------------


def create_validation_error(message: str, details: dict[str, Any] | None = None) -> MatimoError:
    """Create a VALIDATION_FAILED MatimoError."""
    return MatimoError(message, ErrorCode.VALIDATION_FAILED, details)


def create_execution_error(message: str, details: dict[str, Any] | None = None) -> MatimoError:
    """Create an EXECUTION_FAILED MatimoError."""
    return MatimoError(message, ErrorCode.EXECUTION_FAILED, details)


def from_http_error(error: Exception, message: str = "HTTP request failed") -> MatimoError:
    """Wrap an httpx / requests exception into a structured MatimoError.

    Maps HTTP status codes to specific ErrorCodes (401/403 -> AUTH_FAILED,
    429 -> RATE_LIMIT_EXCEEDED) rather than always collapsing to
    EXECUTION_FAILED, and records ``retryable`` so callers, including the
    MCP boundary, can tell a caller whether a failure is worth retrying.
    Mirrors the status-code branch of fromHttpError() in matimo-error.ts
    (TIMEOUT / NETWORK_ERROR are handled upstream in http_executor.py,
    which only ever calls this function for actual HTTPStatusError).

    The raw exception is never retained: the constructor sanitises the
    cause (dropping the httpx ``request``/``response``, which carry
    headers and credentials) and redacts the response body in details.
    """
    details: dict[str, Any] = {"original_error": str(error)}
    code = ErrorCode.EXECUTION_FAILED
    # httpx exposes .response on HTTPStatusError
    response = getattr(error, "response", None)
    if response is not None:
        status_code = getattr(response, "status_code", None)
        details["status_code"] = status_code
        try:
            details["body"] = response.text[:500]  # truncate, never log full body
        except Exception:  # noqa: BLE001, S110
            pass  # response.text access failed, continue without body

        if status_code in (401, 403):
            code = ErrorCode.AUTH_FAILED
        elif status_code == 429:
            code = ErrorCode.RATE_LIMIT_EXCEEDED
        details["retryable"] = status_code == 429 or (isinstance(status_code, int) and status_code >= 500)
    return MatimoError(message, code, details, cause=error)
