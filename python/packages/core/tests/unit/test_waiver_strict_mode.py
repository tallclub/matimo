"""B4 waiver strict mode — mirrors waiver-strict-mode.test.ts.

In "secure" governance (default) or production, per-call waivers
(``approved=True``, per-call ``on_approval``) cannot bypass the approval
gate; only the host-configured approver decides. The escape is explicit
"legacy" governance outside production. Approval requests carry the
requester identity, and a named approver who is the requester is refused.
The pure helpers run the shared conformance fixture.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from matimo.approval.handler import (
    ApprovalDecision,
    ApprovalHandler,
    ApprovalRequest,
    identities_match,
    is_waiver_strict_mode,
    normalize_approval_decision,
)
from matimo.core.models import (
    HttpExecution,
    PolicyContext,
    ToolDefinition,
)
from matimo.core.registry import ToolRegistry
from matimo.errors import MatimoError
from matimo.instance import Matimo
from matimo.policy.default_policy import DefaultPolicyEngine
from matimo.policy.types import GovernanceMode, PolicyConfig

_FIXTURE = json.loads(
    (
        Path(__file__).resolve().parents[5]
        / "conformance"
        / "approval"
        / "waiver-strict-mode.json"
    ).read_text(encoding="utf-8")
)


@pytest.mark.parametrize(
    "case", _FIXTURE["strictCases"], ids=[c["name"] for c in _FIXTURE["strictCases"]]
)
def test_strict_conformance(case: dict[str, Any]) -> None:
    actual = is_waiver_strict_mode(
        case["mode"], case.get("environment"), case.get("processEnv") or {}
    )
    assert actual is case["expected"]


@pytest.mark.parametrize(
    "case", _FIXTURE["decisionCases"], ids=[c["name"] for c in _FIXTURE["decisionCases"]]
)
def test_decision_conformance(case: dict[str, Any]) -> None:
    decision = normalize_approval_decision(case["decision"])
    expected = case["expected"]
    assert decision.approved is expected["approved"]
    assert decision.approver_id == expected.get("approverId")


@pytest.mark.parametrize(
    "case", _FIXTURE["identityCases"], ids=[c["name"] for c in _FIXTURE["identityCases"]]
)
def test_identity_conformance(case: dict[str, Any]) -> None:
    assert identities_match(case.get("a"), case.get("b")) is case["expected"]


def _handler() -> ApprovalHandler:
    with patch.dict(
        "os.environ", {"MATIMO_AUTO_APPROVE": "", "MATIMO_APPROVED_PATTERNS": ""}
    ):
        return ApprovalHandler()


_REQUEST = ApprovalRequest(
    tool_name="issue_refund",
    description=None,
    params={"amount": 1850},
    requester_id="agent-1",
    environment="prod",
)


@pytest.mark.asyncio
class TestSelfApproval:
    async def test_named_approver_who_is_requester_refused(self) -> None:
        with pytest.raises(MatimoError, match="Self-approval refused"):
            await _handler().request_approval_decision(
                _REQUEST,
                AsyncMock(return_value=ApprovalDecision(True, approver_id="agent-1")),
            )

    async def test_case_whitespace_variant_refused(self) -> None:
        with pytest.raises(MatimoError, match="Self-approval refused"):
            await _handler().request_approval_decision(
                _REQUEST,
                AsyncMock(
                    return_value={"approved": True, "approver_id": "  AGENT-1 "}
                ),
            )

    async def test_different_approver_allowed(self) -> None:
        decision = await _handler().request_approval_decision(
            _REQUEST,
            AsyncMock(return_value=ApprovalDecision(True, approver_id="alice")),
        )
        assert decision.approved is True
        assert decision.approver_id == "alice"
        assert bool(decision) is True

    async def test_bare_bool_allowed(self) -> None:
        decision = await _handler().request_approval_decision(
            _REQUEST, AsyncMock(return_value=True)
        )
        assert decision.approved is True
        assert decision.approver_id is None

    async def test_truthy_non_bool_fails_closed(self) -> None:
        decision = await _handler().request_approval_decision(
            _REQUEST, AsyncMock(return_value="yes")
        )
        assert decision.approved is False

    async def test_denial_by_requester_is_just_denial(self) -> None:
        decision = await _handler().request_approval_decision(
            _REQUEST,
            AsyncMock(return_value=ApprovalDecision(False, approver_id="agent-1")),
        )
        assert decision.approved is False


def _matimo(
    *,
    tool_name: str = "wipe",
    governance_mode: GovernanceMode | None = None,
    on_approval: Any = None,  # noqa: ANN401
    events: list[dict[str, Any]] | None = None,
) -> Matimo:
    reg = ToolRegistry()
    reg.register(
        ToolDefinition(
            name=tool_name,
            description="Guarded tool",
            parameters={},
            execution=HttpExecution(
                type="http", method="DELETE", url="https://api.example.com/x"
            ),
            requires_approval=True,
        )
    )
    matimo = Matimo(
        registry=reg,
        policy_engine=DefaultPolicyEngine(PolicyConfig()),
        loader=MagicMock(),
        tool_paths=[],
        on_event=events.append if events is not None else None,
        on_hitl=None,
        matimo_logger=MagicMock(),
        approval_handler=_handler(),
        on_approval=on_approval,
        governance_mode=governance_mode,
    )
    matimo._dispatch = AsyncMock(return_value={"ok": True})  # type: ignore[method-assign]
    return matimo


@pytest.mark.asyncio
class TestInstanceWaiverStrictMode:
    async def test_secure_approved_true_does_not_bypass_host(self) -> None:
        host = AsyncMock(return_value=False)
        matimo = _matimo(on_approval=host)
        with pytest.raises(MatimoError, match="rejected"):
            await matimo.execute("wipe", {}, approved=True)
        host.assert_awaited_once()

    async def test_secure_approved_true_no_approver_fails_closed(self) -> None:
        matimo = _matimo()
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute("wipe", {}, approved=True)

    async def test_secure_per_call_callback_cannot_approve_itself(self) -> None:
        per_call = AsyncMock(return_value=True)
        matimo = _matimo()
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute("wipe", {}, on_approval=per_call)
        per_call.assert_not_awaited()

    async def test_secure_per_call_does_not_override_host(self) -> None:
        host = AsyncMock(return_value=False)
        per_call = AsyncMock(return_value=True)
        matimo = _matimo(on_approval=host)
        with pytest.raises(MatimoError, match="rejected"):
            await matimo.execute("wipe", {}, approved=True, on_approval=per_call)
        host.assert_awaited_once()
        per_call.assert_not_awaited()

    async def test_legacy_outside_production_waivers_work(self, monkeypatch: Any) -> None:  # noqa: ANN401
        monkeypatch.delenv("NODE_ENV", raising=False)
        monkeypatch.delenv("MATIMO_ENV", raising=False)
        matimo = _matimo(governance_mode="legacy")
        assert await matimo.execute("wipe", {}, approved=True) == {"ok": True}
        per_call = AsyncMock(return_value=True)
        assert await matimo.execute("wipe", {}, on_approval=per_call) == {"ok": True}
        per_call.assert_awaited_once()

    async def test_legacy_in_production_context_waivers_ignored(self) -> None:
        matimo = _matimo(governance_mode="legacy")
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute(
                "wipe",
                {},
                approved=True,
                context=PolicyContext(agent_id="agent-1", environment="production"),
            )

    async def test_legacy_node_env_production_waivers_ignored(
        self, monkeypatch: Any  # noqa: ANN401
    ) -> None:
        monkeypatch.setenv("NODE_ENV", "production")
        matimo = _matimo(governance_mode="legacy")
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute("wipe", {}, approved=True)

    async def test_request_carries_requester_and_self_approval_refused(self) -> None:
        requests: list[ApprovalRequest] = []

        async def echo_requester(request: ApprovalRequest) -> ApprovalDecision:
            requests.append(request)
            return ApprovalDecision(True, approver_id=request.requester_id)

        matimo = _matimo(on_approval=echo_requester)
        with pytest.raises(MatimoError, match="Self-approval refused"):
            await matimo.execute(
                "wipe",
                {},
                context=PolicyContext(agent_id="agent-1", environment="prod", roles=["admin"]),
            )
        assert requests[0].requester_id == "agent-1"
        assert requests[0].environment == "prod"

    async def test_different_approver_event_names_them(self) -> None:
        events: list[dict[str, Any]] = []
        matimo = _matimo(
            on_approval=AsyncMock(
                return_value=ApprovalDecision(True, approver_id="alice")
            ),
            events=events,
        )
        assert await matimo.execute(
            "wipe", {}, context=PolicyContext(agent_id="agent-1")
        ) == {"ok": True}
        granted = [e for e in events if e["type"] == "tool:approval_granted"]
        assert granted and granted[0]["approver_id"] == "alice"
        assert granted[0]["agent_id"] == "agent-1"


    async def test_forged_trusted_channel_via_public_options_refused(self) -> None:
        matimo = _matimo()

        class Duck:
            approved = True
            on_approval = None

        for forged in ({"approved": True}, Duck(), "approved"):
            with pytest.raises(MatimoError, match="requires approval"):
                await matimo.execute("wipe", {}, _trusted_approval=forged)  # type: ignore[arg-type]

    async def test_matimo_approve_tool_mandatory_human_still_prompts(self) -> None:
        from matimo.approval.handler import TrustedApproval

        matimo = _matimo(tool_name="matimo_approve_tool", governance_mode="legacy")
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute("matimo_approve_tool", {}, approved=True)
        with pytest.raises(MatimoError, match="requires approval"):
            await matimo.execute(
                "matimo_approve_tool",
                {},
                _trusted_approval=TrustedApproval(approved=True),
            )
        host = AsyncMock(
            return_value=ApprovalDecision(True, approver_id="alice")
        )
        matimo.set_approval_callback(host)
        assert await matimo.execute("matimo_approve_tool", {}) == {"ok": True}
        host.assert_awaited_once()
