"""Salesforce governed write tools: schema, risk/approval, credentials, parity.

Every YAML must validate against the core ``ToolDefinition`` model,
declare the expected risk, require approval, reference credentials only
by env-var placeholder, and match the TypeScript copy byte for byte.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

from matimo import ToolDefinition

EXPECTED_RISK = {
    "salesforce_create_record": "medium",
    "salesforce_update_record": "medium",
    "salesforce_upsert_record": "high",
    "salesforce_delete_record": "critical",
    "salesforce_create_task": "medium",
    "salesforce_update_opportunity": "high",
}
ENV_VAR = "MATIMO_SALESFORCE_ACCESS_TOKEN"
PACKAGE_ROOT = Path(__file__).resolve().parent.parent.parent
TOOLS_ROOT = PACKAGE_ROOT / "src" / "matimo_salesforce" / "tools"
TS_TOOLS_ROOT = (
    PACKAGE_ROOT.parent.parent.parent
    / "typescript"
    / "packages"
    / "salesforce"
    / "tools"
)


def _tool_names() -> list[str]:
    return sorted(d.name for d in TOOLS_ROOT.iterdir() if d.is_dir())


@pytest.fixture(params=_tool_names())
def tool_name(request: pytest.FixtureRequest) -> str:
    return str(request.param)


@pytest.fixture
def tool_definition(tool_name: str) -> dict[str, Any]:
    with open(TOOLS_ROOT / tool_name / "definition.yaml") as f:
        return yaml.safe_load(f)  # type: ignore[return-value]


def test_ships_exactly_the_expected_tools() -> None:
    assert _tool_names() == sorted(EXPECTED_RISK)


def test_validates_against_core_schema(
    tool_name: str, tool_definition: dict[str, Any]
) -> None:
    parsed = ToolDefinition.model_validate(tool_definition)
    assert parsed.name == tool_name


def test_governed_write_risk_and_approval(
    tool_name: str, tool_definition: dict[str, Any]
) -> None:
    assert tool_definition["risk"] == EXPECTED_RISK[tool_name]
    assert tool_definition["requires_approval"] is True
    assert tool_definition["execution"]["method"] in ("POST", "PUT", "PATCH", "DELETE")
    # Writes are not retried automatically (no idempotency key).
    assert tool_definition["error_handling"]["retry"] == 0


def test_credentials_only_by_env_placeholder(
    tool_name: str, tool_definition: dict[str, Any]
) -> None:
    raw = (TOOLS_ROOT / tool_name / "definition.yaml").read_text()
    assert tool_definition["authentication"]["notes"] == {"env": ENV_VAR}
    assert "{" + ENV_VAR + "}" in raw
    assert not re.search(r"sk_(live|test)_|shpat_|xox[bap]-", raw)


def test_matches_typescript_copy_byte_for_byte(tool_name: str) -> None:
    py_raw = (TOOLS_ROOT / tool_name / "definition.yaml").read_bytes()
    ts_raw = (TS_TOOLS_ROOT / tool_name / "definition.yaml").read_bytes()
    assert py_raw == ts_raw


def test_get_tools_path_points_at_tools() -> None:
    from matimo_salesforce import get_tools_path

    assert Path(get_tools_path()).name == "tools"
    assert _tool_names() == sorted(
        d.name for d in Path(get_tools_path()).iterdir() if d.is_dir()
    )


def test_pins_agent_supplied_host(
    tool_name: str, tool_definition: dict[str, Any]
) -> None:
    """Host param pattern + execution allowed_hosts keep credentials on-provider."""
    assert tool_definition["execution"]["allowed_hosts"] == ["*.salesforce.com"]
    pattern = re.compile(tool_definition["parameters"]["instance"]["pattern"])
    example = tool_definition["examples"][0]["params"]["instance"]
    assert pattern.fullmatch(example)
    for bad in (
        "attacker.example/?x=",
        "attacker.example",
        "a@attacker.example",
        "a/b",
        "a:443",
    ):
        assert pattern.fullmatch(bad) is None, bad
