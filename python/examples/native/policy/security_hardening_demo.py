#!/usr/bin/env python3
"""
============================================================================
SECURITY HARDENING — errors never carry credentials, secrets are checked
============================================================================

Three guarantees, demonstrated with no API keys and no network:

  1. A failed HTTP call raises a MatimoError whose message, details,
     cause and traceback contain no Authorization header, API key,
     basic-auth or proxy credentials — the raw httpx exception (which
     carries the request) is never retained.
  2. Approval-manifest HMAC signatures are compared in constant time,
     and a tampered signature is rejected.
  3. In production (or strict mode) a missing, weak, default or short
     MATIMO_APPROVAL_SECRET is rejected instead of silently signing
     approvals with a guessable key. Development still works with a
     weak or ephemeral secret, with a warning.

Mirrors security-hardening-demo.ts.

USAGE:
  uv run python native/policy/security_hardening_demo.py
============================================================================
"""

from __future__ import annotations

import json
import os
import tempfile
import traceback
from pathlib import Path

import httpx

from matimo import (
    ApprovalManifest,
    MatimoError,
    approval_secret_problem,
    from_http_error,
    timing_safe_equal_strings,
)

STRONG_SECRET = "9f2c41aa07b34d5e8f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70"


def demo_error_redaction() -> None:
    print("1. A failed HTTP call leaks no credentials")
    request = httpx.Request(
        "GET",
        "https://svc:basic-pw@api.example.com/v1?api_key=api-key-456",
        headers={"Authorization": "Bearer live-token-123", "X-Api-Key": "api-key-456"},
    )
    response = httpx.Response(
        401,
        text='{"error": "unauthorized", "echoed": "Bearer live-token-123"}',
        request=request,
    )
    raw = httpx.HTTPStatusError("401 Unauthorized", request=request, response=response)
    error = from_http_error(raw)
    surfaces = "\n".join(
        [
            str(error),
            json.dumps(error.to_dict()),
            "".join(traceback.format_exception(error)),
        ]
    )
    for secret in ("live-token-123", "basic-pw", "api-key-456"):
        assert secret not in surfaces, f"leaked {secret}"
    print(f"   code={error.code.value} status={error.details['status_code']}")
    print(f"   cause type kept, request dropped: {error.to_dict()['cause']}")
    print("   no token, password or API key in message/details/cause/traceback ✅\n")


def demo_timing_safe_and_tamper() -> None:
    print("2. HMAC signatures compare in constant time; tampering is rejected")
    assert timing_safe_equal_strings("abc", "abc")
    assert not timing_safe_equal_strings("abc", "abcd")
    assert not timing_safe_equal_strings(12345, "12345")  # tampered JSON type
    with tempfile.TemporaryDirectory() as tmp:
        manifest = ApprovalManifest(approval_dir=tmp, approval_secret=STRONG_SECRET)
        manifest.approve("refund_tool", "hash-of-yaml")
        assert manifest.is_approved("refund_tool", "hash-of-yaml")
        path = Path(tmp) / ".matimo-approvals.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["approvals"][0]["signature"] = "f" * 64
        path.write_text(json.dumps(data), encoding="utf-8")
        reloaded = ApprovalManifest(approval_dir=tmp, approval_secret=STRONG_SECRET)
        assert not reloaded.is_approved("refund_tool", "hash-of-yaml")
    print("   valid approval verifies, forged signature rejected ✅\n")


def demo_secret_guard() -> None:
    print("3. Weak/default/short approval secrets are rejected in production")
    for candidate in ("changeme", "short", "a" * 40):
        print(f"   {candidate[:12]!r:16} -> {approval_secret_problem(candidate)}")
    print(f"   strong secret   -> {approval_secret_problem(STRONG_SECRET)}")
    saved = {k: os.environ.get(k) for k in ("NODE_ENV", "MATIMO_APPROVAL_SECRET")}
    try:
        os.environ["NODE_ENV"] = "production"
        os.environ.pop("MATIMO_APPROVAL_SECRET", None)
        with tempfile.TemporaryDirectory() as tmp:
            try:
                ApprovalManifest(approval_dir=tmp, approval_secret="changeme")
                raise AssertionError("weak secret accepted in production")
            except MatimoError as err:
                print(f"   production + 'changeme' -> {err}")
            ApprovalManifest(approval_dir=tmp, approval_secret=STRONG_SECRET)
            print("   production + strong secret -> accepted ✅")
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


if __name__ == "__main__":
    demo_error_redaction()
    demo_timing_safe_and_tamper()
    demo_secret_guard()
    print("\nAll security-hardening checks passed.")
