"""
Hash-chain and redaction rules come from conformance/audit/hash-chain.json,
which the TS SDK's audit-sink.test.ts asserts too.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from matimo import (
    AUDIT_GENESIS_HASH,
    AuditAnchor,
    AuditAnchorStore,
    AuditLogVerification,
    AuditSink,
    FileAuditAnchorStore,
    JsonlFileSink,
    Matimo,
    create_audit_anchor,
    default_audit_anchor_path,
    hash_audit_entry,
    redact_secrets,
    verify_audit_log,
)
from matimo.policy import audit_sink as audit_sink_module
from matimo.policy.audit_sink import canonical_json, is_secret_key

_SPEC: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[5] / "conformance" / "audit" / "hash-chain.json").read_text(encoding="utf-8")
)


def _event(tool_name: str) -> dict[str, Any]:
    return {
        "type": "tool:execution_denied",
        "tool_name": tool_name,
        "reason": "denied",
        "timestamp": "2026-09-30T00:00:00.000Z",
    }


def _lines(path: Path) -> list[str]:
    return path.read_text(encoding="utf-8").strip().split("\n")


@pytest.fixture(autouse=True)
def _no_anchor_secret_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MATIMO_AUDIT_ANCHOR_SECRET", raising=False)


@pytest.fixture
def log_file(tmp_path: Path) -> Path:
    return tmp_path / "logs" / "audit.jsonl"


# ── conformance ──────────────────────────────────────────────────────────────


def test_genesis_hash_matches_spec() -> None:
    assert _SPEC["genesisPrevHash"] == AUDIT_GENESIS_HASH


def test_canonical_json_matches_spec() -> None:
    example = _SPEC["canonicalJsonExample"]
    assert canonical_json(example["value"]) == example["expected"]


@pytest.mark.parametrize(("key", "secret"), list(_SPEC["secretKeys"].items()))
def test_is_secret_key_matches_spec(key: str, secret: bool) -> None:
    assert is_secret_key(key) is secret


def test_writes_the_specified_entries(log_file: Path) -> None:
    sink = JsonlFileSink(log_file)
    for entry in _SPEC["entries"]:
        sink.write(entry["event"])
    assert [json.loads(ln) for ln in _lines(log_file)] == [e["expected"] for e in _SPEC["entries"]]


def test_integral_floats_hash_like_javascript() -> None:
    assert hash_audit_entry(1, AUDIT_GENESIS_HASH, {"n": 2.0}) == hash_audit_entry(1, AUDIT_GENESIS_HASH, {"n": 2})


# ── sink behaviour ───────────────────────────────────────────────────────────


def test_redacts_nested_secret_keys() -> None:
    assert redact_secrets({"a": [{"password": "p", "keep": 1}], "c": None, "token": {"x": 1}}) == {
        "a": [{"password": "[REDACTED]", "keep": 1}],
        "c": None,
        "token": "[REDACTED]",
    }


def test_continues_the_chain_of_an_existing_log(log_file: Path) -> None:
    JsonlFileSink(log_file).write(_event("a"))
    JsonlFileSink(log_file).write(_event("b"))
    first, second = (json.loads(ln) for ln in _lines(log_file))
    assert second["seq"] == 2
    assert second["prevHash"] == first["hash"]
    result = verify_audit_log(log_file)
    assert result.valid and result.entries == 2 and result.anchored


def test_starts_a_fresh_chain_for_an_empty_file(log_file: Path) -> None:
    log_file.parent.mkdir(parents=True)
    log_file.write_text("\n")
    JsonlFileSink(log_file).write(_event("a"))
    result = verify_audit_log(log_file)
    assert result.valid and result.entries == 1 and result.anchored


def test_refuses_to_continue_a_log_whose_last_line_is_not_an_entry(log_file: Path) -> None:
    log_file.parent.mkdir(parents=True)
    log_file.write_text('{"hello":"world"}\n')
    with pytest.raises(ValueError, match="Refusing to continue audit log"):
        JsonlFileSink(log_file)


def test_json_file_sink_is_an_audit_sink(log_file: Path) -> None:
    assert isinstance(JsonlFileSink(log_file), AuditSink)


# ── verify_audit_log ─────────────────────────────────────────────────────────


def _write_three(log_file: Path) -> list[str]:
    sink = JsonlFileSink(log_file)
    for name in ("a", "b", "c"):
        sink.write(_event(name))
    return _lines(log_file)


def test_verify_detects_an_edited_event(log_file: Path) -> None:
    lines = _write_three(log_file)
    lines[1] = lines[1].replace('"tool_name":"b"', '"tool_name":"z"')
    log_file.write_text("\n".join(lines))
    result = verify_audit_log(log_file)
    assert not result.valid and result.entries == 1 and result.line == 2
    assert result.reason == "hash does not match the entry"
    assert not result.anchored and result.anchor_entries == 3


def test_verify_detects_a_deleted_line(log_file: Path) -> None:
    lines = _write_three(log_file)
    log_file.write_text("\n".join([lines[0], lines[2]]))
    result = verify_audit_log(log_file)
    assert not result.valid and result.entries == 1 and result.line == 2
    assert result.reason == "expected seq 2, got 3"


def test_verify_detects_a_rehashed_line_that_breaks_the_chain(log_file: Path) -> None:
    lines = _write_three(log_file)
    forged = json.loads(lines[1])
    forged["prevHash"] = AUDIT_GENESIS_HASH
    forged["hash"] = hash_audit_entry(forged["seq"], forged["prevHash"], forged["event"])
    lines[1] = json.dumps(forged)
    log_file.write_text("\n".join(lines))
    result = verify_audit_log(log_file)
    assert not result.valid and result.entries == 1 and result.line == 2
    assert result.reason == "prevHash does not match the previous entry"


def test_verify_detects_a_line_that_is_not_json(log_file: Path) -> None:
    lines = _write_three(log_file)
    lines[2] = "garbage"
    log_file.write_text("\n".join(lines))
    result = verify_audit_log(log_file)
    assert not result.valid and result.entries == 2 and result.line == 3
    assert result.reason == "not valid JSON"


def test_verify_rejects_a_line_that_is_not_an_object(log_file: Path) -> None:
    lines = _write_three(log_file)
    lines[0] = "5"
    log_file.write_text("\n".join(lines))
    result = verify_audit_log(log_file)
    assert not result.valid and result.entries == 0 and result.line == 1
    assert result.reason == "expected seq 1, got None"


# ── Matimo(audit_sink=) ──────────────────────────────────────────────────────


def _write_ok_tool(root: Path) -> Path:
    tool_dir = root / "tools" / "ok"
    tool_dir.mkdir(parents=True)
    (tool_dir / "definition.yaml").write_text(
        "name: ok\nversion: '1.0.0'\nrisk: low\ndescription: d\nexecution:\n  type: function\n  code: './ok.py'\n"
    )
    (tool_dir / "ok.py").write_text("async def run(params):\n    return {'success': True}\n")
    return tool_dir.parent


@pytest.mark.asyncio
async def test_matimo_records_events_alongside_on_event(tmp_path: Path, log_file: Path) -> None:
    seen: list[dict[str, Any]] = []
    matimo = await Matimo.init(
        str(_write_ok_tool(tmp_path)),
        on_event=seen.append,
        audit_sink=JsonlFileSink(log_file),
        log_level="silent",
    )
    await matimo.execute("ok", {})
    logged = [json.loads(ln)["event"] for ln in _lines(log_file)]
    assert [e["type"] for e in logged] == [e["type"] for e in seen]
    assert any(e["type"] == "tool:executed" for e in logged)
    assert verify_audit_log(log_file).valid


@pytest.mark.asyncio
async def test_matimo_keeps_executing_when_the_sink_raises(tmp_path: Path) -> None:
    class BrokenSink:
        def write(self, event: dict[str, Any]) -> None:
            raise OSError("disk full")

    matimo = await Matimo.init(str(_write_ok_tool(tmp_path)), audit_sink=BrokenSink(), log_level="silent")
    assert await matimo.execute("ok", {}) == {"success": True}


# ── chain-head anchoring (tail truncation) ───────────────────────────────────


def _write_n(log_file: Path, n: int, **kwargs: Any) -> JsonlFileSink:
    sink = JsonlFileSink(log_file, **kwargs)
    for i in range(n):
        sink.write(_event(f"t{i}"))
    return sink


def test_anchor_matches_spec(log_file: Path) -> None:
    sink = JsonlFileSink(log_file)
    for entry in _SPEC["entries"]:
        sink.write(entry["event"])
    spec_anchor = _SPEC["anchor"]
    assert sink.head == (spec_anchor["entries"], spec_anchor["headHash"])
    assert sink.anchor().to_dict() == spec_anchor["unsigned"]
    sidecar = json.loads(default_audit_anchor_path(log_file).read_text())
    assert sidecar == spec_anchor["unsigned"]
    signed = create_audit_anchor(spec_anchor["entries"], spec_anchor["headHash"], spec_anchor["secret"])
    assert signed.signature == spec_anchor["signature"]
    result = verify_audit_log(log_file)
    assert result.valid and result.anchored
    assert result.entries == spec_anchor["entries"]
    assert result.head_hash == spec_anchor["headHash"]
    assert result.anchor_entries == spec_anchor["entries"]
    # The specified truncation is detected.
    lines = _lines(log_file)
    log_file.write_text("\n".join(lines[: spec_anchor["truncation"]["keepEntries"]]) + "\n")
    truncated = verify_audit_log(log_file)
    assert truncated.valid is spec_anchor["truncation"]["valid"]
    assert spec_anchor["truncation"]["reasonContains"] in (truncated.reason or "")


def test_detects_removing_last_two_of_fourteen(log_file: Path) -> None:
    """B5: removing the last 2 of 14 entries verified as valid before anchoring."""
    _write_n(log_file, 14)
    assert verify_audit_log(log_file).anchored
    log_file.write_text("\n".join(_lines(log_file)[:12]) + "\n")
    result = verify_audit_log(log_file)
    assert not result.valid
    assert result.entries == 12
    assert result.anchor_entries == 14
    assert result.reason == ("audit log tail truncated: anchor commits to 14 entries but log has 12")


def test_detects_truncating_to_empty_and_deleting_log(log_file: Path) -> None:
    _write_n(log_file, 3)
    log_file.write_text("")
    result = verify_audit_log(log_file)
    assert not result.valid and "tail truncated" in (result.reason or "")
    log_file.unlink()
    result = verify_audit_log(log_file)
    assert not result.valid and "audit log is missing" in (result.reason or "")


def test_detects_whole_chain_rewritten_same_length(log_file: Path, tmp_path: Path) -> None:
    _write_n(log_file, 3)
    other = tmp_path / "other.jsonl"
    forged = JsonlFileSink(other, anchor_store=False)
    for name in ("x", "y", "z"):
        forged.write(_event(name))
    log_file.write_text(other.read_text())
    result = verify_audit_log(log_file)
    assert not result.valid
    assert "anchor headHash does not match entry 3" in (result.reason or "")


def test_refuses_to_reopen_truncated_log(log_file: Path) -> None:
    _write_n(log_file, 3)
    log_file.write_text("\n".join(_lines(log_file)[:1]) + "\n")
    with pytest.raises(ValueError, match="tail truncated"):
        JsonlFileSink(log_file)
    # The anchor still commits to 3: the truncation was not laundered.
    assert json.loads(default_audit_anchor_path(log_file).read_text())["entries"] == 3


def test_legacy_unanchored_log_is_valid_but_not_anchored(log_file: Path) -> None:
    _write_n(log_file, 2, anchor_store=False)
    assert not default_audit_anchor_path(log_file).exists()
    result = verify_audit_log(log_file)
    assert result.valid and not result.anchored and result.anchor_entries is None
    required = verify_audit_log(log_file, require_anchor=True)
    assert not required.valid
    assert required.reason == "audit log has no chain-head anchor"
    # Adopting it with an anchored sink anchors from the next write on.
    JsonlFileSink(log_file).write(_event("c"))
    assert verify_audit_log(log_file).anchored
    log_file.write_text("\n".join(_lines(log_file)[:2]) + "\n")
    assert not verify_audit_log(log_file).valid


def test_anchoring_disabled_truncation_undetected(log_file: Path) -> None:
    _write_n(log_file, 3, anchor_store=False)
    log_file.write_text("\n".join(_lines(log_file)[:1]) + "\n")
    result = verify_audit_log(log_file, anchor_store=False)
    assert result.valid and result.entries == 1 and not result.anchored


def test_custom_anchor_path(log_file: Path, tmp_path: Path) -> None:
    anchor_path = tmp_path / "elsewhere" / "anchor.json"
    _write_n(log_file, 2, anchor_path=anchor_path)
    assert not default_audit_anchor_path(log_file).exists()
    assert verify_audit_log(log_file, anchor_path=anchor_path).anchored
    log_file.write_text("\n".join(_lines(log_file)[:1]) + "\n")
    assert not verify_audit_log(log_file, anchor_path=anchor_path).valid
    with pytest.raises(TypeError, match="either anchor_store or anchor_path"):
        JsonlFileSink(log_file, anchor_path=anchor_path, anchor_store=False)
    with pytest.raises(TypeError, match="either anchor_store or anchor_path"):
        verify_audit_log(log_file, anchor_path=anchor_path, anchor_store=False)


def test_custom_anchor_store_and_external_anchor(log_file: Path) -> None:
    stored: list[AuditAnchor] = []

    class MemoryStore:
        def read(self) -> AuditAnchor | None:
            return stored[-1] if stored else None

        def write(self, anchor: AuditAnchor) -> None:
            stored.append(anchor)

    sink = _write_n(log_file, 3, anchor_store=MemoryStore())
    assert stored[-1] == sink.anchor()
    published = sink.anchor()
    log_file.write_text("\n".join(_lines(log_file)[:2]) + "\n")
    assert not verify_audit_log(log_file, anchor_store=MemoryStore()).valid
    assert not verify_audit_log(log_file, anchor=published).valid
    explicit_none = verify_audit_log(log_file, anchor=None)
    assert explicit_none.valid and not explicit_none.anchored


def test_signed_anchors(log_file: Path) -> None:
    sink = _write_n(log_file, 3, anchor_secret="anchor-secret-1")
    assert sink.anchor().signature is not None
    assert verify_audit_log(log_file, anchor_secret="anchor-secret-1").anchored
    wrong = verify_audit_log(log_file, anchor_secret="wrong")
    assert not wrong.valid
    assert wrong.reason == "audit anchor signature does not verify"
    no_secret = verify_audit_log(log_file)
    assert not no_secret.valid
    assert "signed but no anchor secret" in (no_secret.reason or "")
    # Forge a shorter anchor reusing the signature: it no longer verifies.
    first_hash = json.loads(_lines(log_file)[0])["hash"]
    forged = AuditAnchor(entries=1, head_hash=first_hash, signature=sink.anchor().signature)
    result = verify_audit_log(log_file, anchor=forged, anchor_secret="anchor-secret-1")
    assert not result.valid
    assert result.reason == "audit anchor signature does not verify"
    with pytest.raises(ValueError, match="signed but no anchor secret"):
        JsonlFileSink(log_file)
    JsonlFileSink(log_file, anchor_secret="anchor-secret-1")  # does not raise


def test_anchor_secret_from_environment(log_file: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MATIMO_AUDIT_ANCHOR_SECRET", "env-secret")
    sink = _write_n(log_file, 1)
    assert sink.anchor().signature is not None
    assert verify_audit_log(log_file).anchored


def test_unsigned_anchor_rejected_when_secret_configured(log_file: Path) -> None:
    _write_n(log_file, 2)
    result = verify_audit_log(log_file, anchor_secret="s")
    assert not result.valid
    assert result.reason == "audit anchor is unsigned but an anchor secret is configured"


@pytest.mark.parametrize(
    "bad",
    [
        "not json",
        '"a string"',
        json.dumps({"version": 2, "entries": 2, "headHash": "a" * 64}),
        json.dumps({"version": 1, "entries": -1, "headHash": "a" * 64}),
        json.dumps({"version": 1, "entries": True, "headHash": "a" * 64}),
        json.dumps({"version": 1, "entries": 2, "headHash": "xyz"}),
        json.dumps({"version": 1, "entries": 0, "headHash": "a" * 64}),
        json.dumps({"version": 1, "entries": 2, "headHash": "a" * 64, "signature": "no"}),
    ],
)
def test_malformed_anchors_rejected(log_file: Path, bad: str) -> None:
    _write_n(log_file, 2)
    default_audit_anchor_path(log_file).write_text(bad)
    try:
        result = verify_audit_log(log_file)
        assert not result.valid
        assert "malformed" in (result.reason or "")
    except ValueError as exc:
        assert "not valid JSON" in str(exc) or "not an anchor object" in str(exc)


def test_log_ahead_of_anchor_after_crash(log_file: Path) -> None:
    _write_n(log_file, 2)
    # Simulate a crash after appending entry 3 but before anchoring it.
    JsonlFileSink(log_file, anchor_store=False).write(_event("c"))
    result = verify_audit_log(log_file)
    assert result.valid and not result.anchored
    assert result.entries == 3 and result.anchor_entries == 2
    strict = verify_audit_log(log_file, strict_anchor=True)
    assert not strict.valid
    assert "unanchored entries beyond its anchor" in (strict.reason or "")
    # Reopening accepts it and the next write re-anchors the whole head.
    JsonlFileSink(log_file).write(_event("d"))
    assert verify_audit_log(log_file).anchored


def test_rewritten_prefix_detected_when_ahead_of_anchor(log_file: Path, tmp_path: Path) -> None:
    _write_n(log_file, 2)
    other = tmp_path / "other.jsonl"
    forged = JsonlFileSink(other, anchor_store=False)
    for name in ("x", "y", "z"):
        forged.write(_event(name))
    log_file.write_text(other.read_text())
    result = verify_audit_log(log_file)
    assert not result.valid
    assert "anchor headHash does not match entry 2" in (result.reason or "")


def test_empty_log_against_genesis_anchor(log_file: Path) -> None:
    log_file.parent.mkdir(parents=True)
    log_file.write_text("")
    genesis = create_audit_anchor(0, AUDIT_GENESIS_HASH)
    result = verify_audit_log(log_file, anchor=genesis)
    assert result == AuditLogVerification(
        valid=True,
        entries=0,
        head_hash=AUDIT_GENESIS_HASH,
        anchored=True,
        anchor_entries=0,
    )
    log_file.unlink()
    assert verify_audit_log(log_file, anchor=genesis).anchored


def test_missing_log_without_anchor_raises(log_file: Path) -> None:
    with pytest.raises(FileNotFoundError):
        verify_audit_log(log_file)


def test_file_anchor_store_round_trip(tmp_path: Path) -> None:
    store = FileAuditAnchorStore(tmp_path / "a" / "anchor.json")
    assert store.read() is None
    anchor = create_audit_anchor(5, "b" * 64)
    store.write(anchor)
    assert store.read() == anchor
    store.write(create_audit_anchor(6, "c" * 64))
    read_back = store.read()
    assert read_back is not None and read_back.entries == 6
    assert isinstance(store, AuditAnchorStore)


def test_fsync_dir_is_best_effort(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def _raise_oserror(*args: Any, **kwargs: Any) -> int:
        raise OSError("unsupported")

    monkeypatch.setattr(audit_sink_module.os, "open", _raise_oserror)
    audit_sink_module._fsync_dir(tmp_path)  # must not raise
    monkeypatch.undo()
    monkeypatch.setattr(audit_sink_module.os, "fsync", _raise_oserror)
    audit_sink_module._fsync_dir(tmp_path)  # must not raise
