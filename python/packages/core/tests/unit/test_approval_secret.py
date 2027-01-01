"""Approval-secret guard + constant-time HMAC verification.

Shared cases: conformance/security/approval-secret.json (also run by
typescript/packages/core/test/unit/policy/approval-secret.test.ts).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo.errors import MatimoError
from matimo.policy.approval_manifest import (
    ApprovalManifest,
    approval_secret_problem,
    timing_safe_equal_strings,
)

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "security" / "approval-secret.json").read_text(
        encoding="utf-8"
    )
)

STRONG = "9f2c41aa07b34d5e8f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70"
ENV_KEYS = ("NODE_ENV", "MATIMO_ENV", "MATIMO_APPROVAL_SECRET", "MATIMO_APPROVAL_SECRET_STRICT")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ENV_KEYS:
        monkeypatch.delenv(key, raising=False)


@pytest.mark.parametrize("case", _FIXTURE["cases"], ids=lambda c: c["name"])
def test_approval_secret_problem_conformance(case: dict[str, Any]) -> None:
    assert approval_secret_problem(case["secret"]) == case["expected"]


def test_problem_text_never_echoes_secret() -> None:
    problem = approval_secret_problem("hunter2")
    assert problem is not None
    assert "hunter2" not in problem


def test_timing_safe_equal_strings() -> None:
    assert timing_safe_equal_strings("abc", "abc") is True
    assert timing_safe_equal_strings("abc", "abd") is False
    assert timing_safe_equal_strings("abc", "abcd") is False
    assert timing_safe_equal_strings("", "") is True
    # Tampered manifest values compare unequal instead of raising.
    assert timing_safe_equal_strings(123, "123") is False
    assert timing_safe_equal_strings(None, "x") is False
    assert timing_safe_equal_strings("x", None) is False


@pytest.mark.parametrize("env", ["production", "prod", "PRODUCTION-us-east", "Prod"])
def test_missing_secret_rejected_in_production(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, env: str) -> None:
    monkeypatch.setenv("NODE_ENV", env)
    with pytest.raises(MatimoError, match="required in production"):
        ApprovalManifest(approval_dir=str(tmp_path))


def test_missing_secret_rejected_when_matimo_env_is_production(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MATIMO_ENV", "prod-eu")
    with pytest.raises(MatimoError, match="required in production"):
        ApprovalManifest(approval_dir=str(tmp_path))


@pytest.mark.parametrize("secret", ["changeme", "short-secret", "a" * 40, f" {STRONG}"])
def test_weak_secret_rejected_in_production_without_echo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, secret: str
) -> None:
    monkeypatch.setenv("NODE_ENV", "production")
    with pytest.raises(MatimoError) as excinfo:
        ApprovalManifest(approval_dir=str(tmp_path), approval_secret=secret)
    assert "MATIMO_APPROVAL_SECRET" in str(excinfo.value)
    assert secret.strip() not in str(excinfo.value)


def test_strong_secret_accepted_in_production(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NODE_ENV", "production")
    manifest = ApprovalManifest(approval_dir=str(tmp_path), approval_secret=STRONG)
    manifest.approve("tool", "abc123hash")
    assert manifest.is_approved("tool", "abc123hash") is True
    assert manifest.is_approved("tool", "otherhash") is False


def test_strict_secret_option(tmp_path: Path) -> None:
    with pytest.raises(MatimoError, match="required in production"):
        ApprovalManifest(approval_dir=str(tmp_path), strict_secret=True)
    with pytest.raises(MatimoError, match="weak or default"):
        ApprovalManifest(approval_dir=str(tmp_path), approval_secret="changeme", strict_secret=True)
    ApprovalManifest(approval_dir=str(tmp_path), approval_secret=STRONG, strict_secret=True)


def test_strict_secret_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MATIMO_APPROVAL_SECRET_STRICT", "true")
    with pytest.raises(MatimoError, match="required in production"):
        ApprovalManifest(approval_dir=str(tmp_path))
    monkeypatch.setenv("MATIMO_APPROVAL_SECRET", STRONG)
    ApprovalManifest(approval_dir=str(tmp_path))


def test_development_weak_and_ephemeral_still_work(tmp_path: Path) -> None:
    weak = ApprovalManifest(approval_dir=str(tmp_path), approval_secret="test-secret")
    weak.approve("tool", "hash1")
    assert weak.is_approved("tool", "hash1") is True

    ephemeral = ApprovalManifest(approval_dir=str(tmp_path))
    ephemeral.approve("tool2", "hash2")
    assert ephemeral.is_approved("tool2", "hash2") is True


@pytest.mark.parametrize("signature", ["x", "a" * 64, 12345, None, {"evil": True}])
def test_tampered_signature_rejected(tmp_path: Path, signature: Any) -> None:  # noqa: ANN401
    manifest = ApprovalManifest(approval_dir=str(tmp_path), approval_secret=STRONG)
    manifest.approve("tool", "hash1")
    manifest_path = tmp_path / ".matimo-approvals.json"
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    # Python manifest stores snake_case fields.
    data["approvals"][0]["signature"] = signature
    manifest_path.write_text(json.dumps(data), encoding="utf-8")
    reloaded = ApprovalManifest(approval_dir=str(tmp_path), approval_secret=STRONG)
    assert reloaded.is_approved("tool", "hash1") is False


def test_refresh_reloads_approvals(tmp_path: Path) -> None:
    manifest = ApprovalManifest(approval_dir=str(tmp_path), approval_secret=STRONG)
    other = ApprovalManifest(approval_dir=str(tmp_path), approval_secret=STRONG)
    other.approve("tool", "hash1")
    assert manifest.is_approved("tool", "hash1") is False
    manifest.refresh()
    assert manifest.is_approved("tool", "hash1") is True
