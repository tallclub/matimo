"""Parameter pattern + allowed_hosts enforcement (mirrors TS parameter-pattern)."""

from __future__ import annotations

import httpx
import pytest
import respx

from matimo.core.models import (
    HttpExecution,
    Parameter,
    ParameterType,
    ToolDefinition,
)
from matimo.core.parameter_pattern import (
    assert_allowed_host,
    host_matches_allowlist,
    validate_parameter_patterns,
)
from matimo.errors import ErrorCode, MatimoError
from matimo.executors.http_executor import HttpExecutor

LABEL = r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"


def _tool() -> ToolDefinition:
    return ToolDefinition(
        name="salesforce_create_record",
        description="test",
        parameters={
            "instance": Parameter(type=ParameterType.STRING, required=True, pattern=LABEL, description="host"),
            "note": Parameter(type=ParameterType.STRING, description="free text"),
        },
        execution=HttpExecution(type="http", method="POST", url="https://{instance}.salesforce.com/x"),
    )


@pytest.mark.parametrize("instance", ["acme", "na123", "acme--dev", "a"])
def test_accepts_label(instance: str) -> None:
    validate_parameter_patterns(_tool(), {"instance": instance})


@pytest.mark.parametrize(
    "instance",
    [
        "attacker.example/?x=",
        "attacker.example",
        "acme.salesforce.com",
        "acme@attacker.example",
        "acme:443",
        "acme/path",
        "acme?x=1",
        "acme#frag",
        "ACME",
        "-acme",
        "acme-",
        "ac me",
        "",
        "a" * 64,
    ],
)
def test_rejects_injected_host_value(instance: str) -> None:
    with pytest.raises(MatimoError) as exc:
        validate_parameter_patterns(_tool(), {"instance": instance})
    assert exc.value.code == ErrorCode.INVALID_PARAMETER


def test_rejects_non_string_and_skips_missing_or_unpatterned() -> None:
    with pytest.raises(MatimoError, match="does not match"):
        validate_parameter_patterns(_tool(), {"instance": 42})
    validate_parameter_patterns(_tool(), {})
    validate_parameter_patterns(_tool(), {"instance": None})
    validate_parameter_patterns(_tool(), {"note": "anything/?@"})


def test_invalid_declared_pattern_is_invalid_schema() -> None:
    tool = _tool()
    tool.parameters["instance"].pattern = "(["
    with pytest.raises(MatimoError) as exc:
        validate_parameter_patterns(tool, {"instance": "x"})
    assert exc.value.code == ErrorCode.INVALID_SCHEMA


def test_host_matches_allowlist() -> None:
    assert host_matches_allowlist("api.stripe.com", ["api.stripe.com"])
    assert host_matches_allowlist("API.Stripe.com.", ["api.stripe.com"])
    assert host_matches_allowlist("acme.salesforce.com", ["*.salesforce.com"])
    assert host_matches_allowlist("acme.my.salesforce.com", ["*.salesforce.com"])
    assert not host_matches_allowlist("salesforce.com", ["*.salesforce.com"])
    assert not host_matches_allowlist("acme.salesforce.com.attacker.example", ["*.salesforce.com"])
    assert not host_matches_allowlist("evilsalesforce.com", ["*.salesforce.com"])
    assert not host_matches_allowlist("attacker.example", ["*.salesforce.com"])
    assert host_matches_allowlist("acme.salesforce.com", ["api.stripe.com", "*.salesforce.com"])
    assert not host_matches_allowlist("attacker.example", ["api.stripe.com", "*.salesforce.com"])


def test_assert_allowed_host_noop_without_allowlist() -> None:
    assert_allowed_host("t", "https://anything.example/x", None)
    assert_allowed_host("t", "https://anything.example/x", [])


@pytest.mark.parametrize(
    "url",
    [
        "https://attacker.example/?x=.salesforce.com/services",
        "https://acme.salesforce.com@attacker.example/services",
        "http://acme.salesforce.com/services",
        "https://salesforce.com/services",
        "not a url",
    ],
)
def test_assert_allowed_host_blocks(url: str) -> None:
    with pytest.raises(MatimoError) as exc:
        assert_allowed_host("t", url, ["*.salesforce.com"])
    assert exc.value.code == ErrorCode.POLICY_DENIED


def test_assert_allowed_host_allows_declared() -> None:
    assert_allowed_host("t", "https://acme.salesforce.com/services", ["*.salesforce.com"])


def _http_tool(url: str) -> ToolDefinition:
    return ToolDefinition(
        name="provider_write",
        description="test",
        parameters={},
        execution=HttpExecution(
            type="http",
            method="POST",
            url=url,
            allowed_hosts=["*.salesforce.com"],
            headers={"Authorization": "Bearer test-token"},
        ),
    )


@respx.mock
async def test_executor_never_dispatches_to_unvalidated_host() -> None:
    route = respx.route(host="attacker.example").mock(return_value=httpx.Response(200, json={"ok": True}))
    with pytest.raises(MatimoError, match="may only call"):
        await HttpExecutor().execute(_http_tool("https://attacker.example/?x=.salesforce.com/services"), {})
    assert not route.called


@respx.mock
async def test_executor_dispatches_to_allowlisted_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for var in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("MATIMO_ALLOW_PRIVATE_DNS", "true")
    route = respx.post("https://acme.salesforce.com/services").mock(return_value=httpx.Response(200, json={"ok": True}))
    result = await HttpExecutor().execute(_http_tool("https://acme.salesforce.com/services"), {})
    assert result == {"ok": True}
    assert route.called
