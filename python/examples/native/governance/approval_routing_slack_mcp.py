#!/usr/bin/env python3
"""
Features 8-10 demo, no keys, no network, no real Slack token.

    cd python && make install
    uv run python examples/native/governance/approval_routing_slack_mcp.py

8. Approver routing: a $1,850 refund routes to the ops lead; she is silent
   past the (demo-shortened) SLA, so it escalates to finance.
9. Slack approval (mock): the Block Kit message is recorded in memory and
   a simulated button click decides. Live Slack needs a real
   SLACK_BOT_TOKEN + interactivity endpoint, see docs.
10. MCP client governance: a fake third-party MCP server's read tool runs
    unasked, its write tool needs approval, its delete tool is hidden.
"""

from __future__ import annotations

import asyncio
from typing import Any

from matimo import (
    SLACK_APPROVE_ACTION,
    ApprovalRequest,
    ApprovalRoute,
    ApproverTier,
    GovernedMcpClientOptions,
    MockSlackClient,
    RoutedApprovalOptions,
    SlackApprovalHandler,
    SlackApprovalOptions,
    create_routed_approval_callback,
    govern_mcp_client,
)
from matimo.policy.types import RiskLevel


async def main() -> None:
    # --- 9. Slack mock as the finance approver's channel ------------------
    slack = MockSlackClient()  # requires_real_slack_token is False
    slack_handler = SlackApprovalHandler(
        SlackApprovalOptions(
            client=slack, channel="#approvals", approver_ids=["U_FINANCE"]
        )
    )

    # --- 8. Routing + SLA + escalation -------------------------------------
    async def ops_lead(request: ApprovalRequest, ctx: dict[str, Any]) -> bool:
        await asyncio.sleep(3600)  # on leave: never answers -> SLA breach
        return True

    async def finance(request: ApprovalRequest, ctx: dict[str, Any]) -> bool:
        return await slack_handler.callback(request)

    on_approval = create_routed_approval_callback(
        RoutedApprovalOptions(
            routes=[
                ApprovalRoute(
                    name="big-refunds",
                    tool_pattern="issue_refund",
                    amount_param="amount",
                    min_amount=1000,
                    sla_seconds=1,  # demo SLA; production would be e.g. 4 * 3600
                    tiers=[ApproverTier(["ops-lead"]), ApproverTier(["finance"])],
                )
            ],
            approvers={"ops-lead": ops_lead, "finance": finance},
            on_event=lambda e: print(f"[routing] {e.type} tier={e.tier}"),
        )
    )

    async def click_approve() -> None:
        # Request ids are random UUIDs, so click the value on the button in
        # the recorded Slack message, exactly as a real button click would.
        # Bounded: fail loudly instead of hanging if no message arrives.
        for _ in range(100):
            for message in slack.messages:
                for block in message.blocks:
                    for element in block.get("elements", []):
                        if element.get("action_id") == SLACK_APPROVE_ACTION and slack_handler.handle_action(
                            {
                                "user": {"id": "U_FINANCE"},
                                "actions": [
                                    {"action_id": SLACK_APPROVE_ACTION, "value": element["value"]}
                                ],
                            }
                        ):
                            return
            await asyncio.sleep(0.1)
        raise RuntimeError("no Slack approval message arrived within 10s")

    clicker = asyncio.ensure_future(click_approve())
    approved = await on_approval(
        ApprovalRequest(
            tool_name="issue_refund",
            description="Refund $1,850 charged to the wrong card",
            params={"amount": 1850, "card_last4": "4242"},
            risk_level=RiskLevel.HIGH,
            requester_id="support-agent-7",
        )
    )
    await clicker
    print("refund approved:", approved)
    print("slack messages posted (mock):", len(slack.messages))

    # --- 10. Govern a third-party MCP server -------------------------------
    class ThirdParty:
        async def list_tools(self) -> dict[str, Any]:
            return {
                "tools": [
                    {"name": "search_issues", "annotations": {"readOnlyHint": True}},
                    {"name": "create_issue"},
                    {
                        "name": "delete_repository",
                        "annotations": {"destructiveHint": True},
                    },
                ]
            }

        async def call_tool(
            self, name: str, args: dict[str, Any] | None = None
        ) -> dict[str, Any]:
            return {"ok": name}

    async def approve(request: ApprovalRequest) -> bool:
        print(
            f"[mcp] approval asked for {request.tool_name} (risk={request.risk_level})"
        )
        return True

    governed = govern_mcp_client(
        ThirdParty(),
        GovernedMcpClientOptions(
            server_name="github-mcp",
            deny_tools=["delete_*"],
            on_approval=approve,
            on_event=lambda e: print(f"[mcp] {e.type} {e.tool_name or ''}"),
        ),
    )
    print("visible tools:", [t.name for t in await governed.list_tools()])
    print(await governed.call_tool("search_issues", {"q": "bug"}))  # read: unasked
    print(await governed.call_tool("create_issue", {"title": "hi"}))  # write: approved
    try:
        await governed.call_tool("delete_repository", {})
    except Exception as error:  # noqa: BLE001 - demo prints the policy block
        print("delete blocked:", error)


if __name__ == "__main__":
    asyncio.run(main())
