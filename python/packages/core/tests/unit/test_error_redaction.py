"""Credential-leak regression tests: a MatimoError must never carry the
headers/auth/proxy credentials of the request that failed.

Shared cases: conformance/security/error-redaction.json (also run by
typescript/packages/core/test/unit/errors/error-redaction.test.ts).
"""

from __future__ import annotations

import json
import time
import traceback
from pathlib import Path
from typing import Any

import httpx
import pytest

from matimo.errors import (
    ErrorCode,
    MatimoError,
    SanitizedCauseError,
    from_http_error,
    redact_sensitive_text,
    sanitize_error_cause,
    sanitize_error_value,
)

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "security" / "error-redaction.json").read_text(
        encoding="utf-8"
    )
)

SECRETS = ["live-token-123", "basic-pw", "proxy-pw", "api-key-456", "cookie-val"]


@pytest.mark.parametrize("case", _FIXTURE["text_cases"], ids=lambda c: c["name"])
def test_redact_text_conformance(case: dict[str, str]) -> None:
    assert redact_sensitive_text(case["input"]) == case["expected"]


@pytest.mark.parametrize("case", _FIXTURE["value_cases"], ids=lambda c: c["name"])
def test_sanitize_value_conformance(case: dict[str, Any]) -> None:
    assert sanitize_error_value(case["input"]) == case["expected"]


def _httpx_error() -> httpx.HTTPStatusError:
    request = httpx.Request(
        "GET",
        "https://user:basic-pw@api.example.com/v1?api_key=api-key-456",
        headers={
            "Authorization": "Bearer live-token-123",
            "X-Api-Key": "api-key-456",
            "Cookie": "cookie-val",
        },
    )
    response = httpx.Response(
        401,
        text='{"error": "unauthorized", "echoed": "Bearer live-token-123"}',
        request=request,
        headers={"set-cookie": "cookie-val"},
    )
    return httpx.HTTPStatusError(
        "401 Unauthorized for https://api.example.com?api_key=api-key-456",
        request=request,
        response=response,
    )


def test_from_http_error_drops_request_credentials() -> None:
    error = from_http_error(_httpx_error())
    surfaces = "\n".join(
        [
            str(error),
            json.dumps(error.to_dict()),
            repr(error.details),
            repr(error.__cause__),
            "".join(traceback.format_exception(error)),
        ]
    )
    for secret in SECRETS:
        assert secret not in surfaces
    assert error.code == ErrorCode.AUTH_FAILED
    assert error.details["status_code"] == 401
    assert isinstance(error.__cause__, SanitizedCauseError)
    assert error.__cause__.original_type == "HTTPStatusError"
    assert not hasattr(error.__cause__, "request")


def test_constructor_redacts_message_details_and_cause() -> None:
    error = MatimoError(
        "failed with password=hunter2",
        ErrorCode.EXECUTION_FAILED,
        {"headers": {"Authorization": "Bearer live-token-123"}, "tool": "refund"},
        cause=ValueError("proxy password=proxy-pw refused"),
    )
    assert str(error) == "failed with password=[REDACTED]"
    assert error.details == {"headers": "[REDACTED]", "tool": "refund"}
    assert error.__cause__ is not None
    assert "proxy-pw" not in str(error.__cause__)


def test_nested_cause_sanitised_recursively() -> None:
    inner = _httpx_error()
    outer = RuntimeError("outer password=hunter2")
    outer.__cause__ = inner
    clean = sanitize_error_cause(outer)
    assert isinstance(clean, SanitizedCauseError)
    assert "hunter2" not in str(clean)
    assert isinstance(clean.__cause__, SanitizedCauseError)
    assert "api-key-456" not in str(clean.__cause__)


def test_sanitize_value_adversarial_inputs() -> None:
    cyclic: dict[str, Any] = {"name": "x"}
    cyclic["self"] = cyclic
    assert sanitize_error_value(cyclic) == {"name": "x", "self": "[Circular]"}

    deep: dict[str, Any] = {"leaf": "password=hunter2"}
    for _ in range(20):
        deep = {"next": deep}
    rendered = json.dumps(sanitize_error_value(deep))
    assert "hunter2" not in rendered
    assert "[Truncated]" in rendered

    assert sanitize_error_value({"buf": b"secret"}) == {"buf": "[Binary]"}
    assert sanitize_error_value({"fn": lambda: "secret"}) == {"fn": "[Function]"}

    class Config:
        password = "hunter2"

    assert sanitize_error_value({"cfg": Config()}) == {"cfg": {"type": "Config"}}
    assert sanitize_error_value({"tags": {"password=hunter2"}}) == {"tags": ["password=[REDACTED]"]}


def test_long_strings_truncated() -> None:
    out = redact_sensitive_text("x" * 20_000)
    assert len(out) < 10_100
    assert out.endswith("…[truncated]")


def test_sanitize_value_datetime_and_nested_exception() -> None:
    import datetime

    assert sanitize_error_value({"when": datetime.date(2027, 1, 1)}) == {"when": "2027-01-01"}
    assert sanitize_error_value({"inner": ValueError("password=hunter2")}) == {
        "inner": {"name": "ValueError", "message": "password=[REDACTED]"}
    }


def test_sanitize_value_hostile_mapping_fails_closed() -> None:
    class Hostile(dict):  # type: ignore[type-arg]
        def items(self) -> Any:  # type: ignore[override]
            raise RuntimeError("nope")

    assert sanitize_error_value(Hostile()) == "[Unserializable]"


def test_cause_safe_attributes_kept() -> None:
    raw = RuntimeError("boom password=hunter2")
    raw.code = "ERR_X"  # type: ignore[attr-defined]
    raw.status_code = 503  # type: ignore[attr-defined]
    raw.retryable = True  # type: ignore[attr-defined]
    error = MatimoError("wrapped", ErrorCode.EXECUTION_FAILED, cause=raw)
    assert isinstance(error.__cause__, SanitizedCauseError)
    assert error.__cause__.code == "ERR_X"
    assert error.__cause__.status_code == 503
    assert error.__cause__.retryable is True
    assert error.to_dict()["cause"]["code"] == "ERR_X"
    assert "hunter2" not in str(error.__cause__)


def test_non_exception_cause_sanitised() -> None:
    clean = sanitize_error_cause({"proxy": {"password": "proxy-pw"}, "note": "ok"})
    assert clean == {"proxy": "[REDACTED]", "note": "ok"}


def test_from_http_error_response_text_raising() -> None:
    class BadResponse:
        status_code = 500

        @property
        def text(self) -> str:
            raise RuntimeError("unreadable password=hunter2")

    raw = RuntimeError("500")
    raw.response = BadResponse()  # type: ignore[attr-defined]
    error = from_http_error(raw)  # type: ignore[arg-type]
    assert error.details["status_code"] == 500
    assert "body" not in error.details
    assert "hunter2" not in json.dumps(error.to_dict())


def test_nested_matimo_error_cause_keeps_code_and_details() -> None:
    inner = MatimoError("inner password=hunter2", ErrorCode.TIMEOUT, {"token": "live-token-123"})
    clean = sanitize_error_cause(inner)
    assert isinstance(clean, SanitizedCauseError)
    assert clean.code == "TIMEOUT"
    assert clean.details == {"token": "[REDACTED]"}
    assert "hunter2" not in str(clean)


def test_provider_credential_shapes_redacted_everywhere() -> None:
    stripe_live = "sk_live_" + "A" * 24
    stripe_test = "sk_test_" + "B" * 24
    shopify = "shpat_" + "c" * 32
    inner = RuntimeError(f"inner {shopify}")
    cause = RuntimeError(f"upstream said no to {stripe_test}")
    cause.__cause__ = inner
    error = MatimoError(
        f"charge failed with {stripe_live} for order 1234",
        ErrorCode.EXECUTION_FAILED,
        {
            "nested": {
                "note": f"see https://api.example.com/v1/{stripe_live}/charge",
                "header": f"X-Shopify-Access-Token: {shopify}",
                "bare": shopify,
            },
            "order": "1234",
        },
        cause=cause,
    )
    surfaces = "\n".join(
        [
            str(error),
            json.dumps(error.details),
            json.dumps(error.to_dict()),
            "".join(traceback.format_exception(error)),
        ]
    )
    for secret in (stripe_live, stripe_test, shopify):
        assert secret not in surfaces
    # Non-secret context survives.
    assert "order 1234" in str(error)
    assert error.details["order"] == "1234"


def test_non_secret_text_preserved() -> None:
    publishable = "pk_live_" + "A" * 24
    assert publishable in redact_sensitive_text(f"publishable {publishable} is public")
    assert redact_sensitive_text("sk_live_ mode and shpat_ prefix") == "sk_live_ mode and shpat_ prefix"
    assert redact_sensitive_text("basic training, token count: 5") == "basic training, token count: 5"
    plain = "tool refund failed with status 404 for order 1234"
    assert redact_sensitive_text(plain) == plain


def test_redaction_stays_linear_on_long_scheme_run() -> None:
    text = "a" * 200_000
    started = time.perf_counter()
    # Output is cut at 10,000 characters, after every pattern has run on the full text.
    assert redact_sensitive_text(text) == text[:10_000] + "…[truncated]"
    assert time.perf_counter() - started < 5


def test_redacts_userinfo_after_very_long_scheme() -> None:
    prefix = "a" * 100
    assert redact_sensitive_text(f"{prefix}://alice:pw@host") == f"{prefix}://[REDACTED]@host"


_BEGIN = "-----BEGIN PRIVATE KEY-----"
_END = "-----END PRIVATE KEY-----"


def test_redaction_stays_linear_on_unterminated_key_headers() -> None:
    started = time.perf_counter()
    redact_sensitive_text(_BEGIN * 40_000)
    assert time.perf_counter() - started < 5


def test_redacts_each_key_block_and_nested_headers() -> None:
    two = f"a {_BEGIN}x{_END} b {_BEGIN}y{_END} c"
    assert redact_sensitive_text(two) == "a [REDACTED] b [REDACTED] c"
    assert redact_sensitive_text(f"a {_BEGIN}x{_BEGIN}y{_END} c") == "a [REDACTED] c"
    assert redact_sensitive_text(f"a {_BEGIN}x") == "a [REDACTED]x"
