#!/usr/bin/env python3
"""Matimo + OpenAI Agents SDK template (Python).

Each Matimo tool is wrapped in an Agents SDK `function_tool` that routes
through `matimo.execute`, so policy and approval apply to every call the
agent makes. There is no Matimo OpenAI integration package to install —
the wrapper below is the whole integration, and it works for any tool name.

MOCK LLM (labelled): no model is invoked. The tool calls are scripted
through the SDK's own `on_invoke_tool`, exactly as the Runner would invoke
them. To go live (needs OPENAI_API_KEY):

    from agents import Runner
    result = await Runner.run(agent, "Refund customer cus_123 $42")
    print(result.final_output)

Run: pip install -r requirements.txt && python main.py
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from agents import Agent, function_tool
from agents.tool_context import ToolContext
from matimo import ApprovalRequest, Matimo

TOOLS_DIR = Path(__file__).parent / "tools"


async def approve(request: ApprovalRequest) -> bool:
    """Scripted approver (labelled): denies refunds over $100, approves the rest.

    Replace with a real human channel (Slack, email, your review UI) in
    production — see the Slack approval handler in the Matimo docs.
    """
    amount = float(request.params.get("amount_usd", 0))
    approved = amount <= 100
    print(
        f"   approval: {request.tool_name} ${amount:.2f} -> {'approved' if approved else 'DENIED'}"
    )
    return approved


async def build_matimo() -> Matimo:
    return await Matimo.init(
        str(TOOLS_DIR), auto_discover=True, log_level="silent", on_approval=approve
    )


def governed_tools(matimo: Matimo) -> list[Any]:
    """Wrap the template's Matimo tools as Agents SDK function tools."""

    # Surface Matimo's denial reason to the model instead of a generic error.
    def denial_reason(ctx: Any, exc: Exception) -> str:
        return f"Blocked by Matimo policy: {exc}"

    @function_tool(failure_error_function=denial_reason)
    async def calculator(operation: str, a: float, b: float) -> str:
        """Perform arithmetic, e.g. operation='add', a=40, b=2."""
        result = await matimo.execute(
            "calculator", {"operation": operation, "a": a, "b": b}
        )
        return json.dumps(result, default=str)

    @function_tool(failure_error_function=denial_reason)
    async def issue_refund(customer_id: str, amount_usd: float) -> str:
        """Issue a customer refund. A human must approve every call."""
        result = await matimo.execute(
            "issue_refund", {"customer_id": customer_id, "amount_usd": amount_usd}
        )
        return json.dumps(result, default=str)

    return [calculator, issue_refund]


async def main() -> None:
    matimo = await build_matimo()
    tools = governed_tools(matimo)
    agent = Agent(
        name="Support agent",
        instructions="Resolve support tickets. Refunds need human approval.",
        tools=tools,
    )
    print(f"Agent '{agent.name}' tools: {[t.name for t in agent.tools]}")
    by_name = {t.name: t for t in tools}

    def ctx(tool_name: str, args: dict[str, Any]) -> ToolContext:
        return ToolContext(
            context=None,
            tool_name=tool_name,
            tool_call_id="mock-call",
            tool_arguments=json.dumps(args),
        )

    print("Mock LLM call 1: calculator (low risk, runs unasked)")
    print(
        f"   -> {await by_name['calculator'].on_invoke_tool(ctx('calculator', {'operation': 'add', 'a': 40, 'b': 2}), json.dumps({'operation': 'add', 'a': 40, 'b': 2}))}"
    )

    print("Mock LLM call 2: issue_refund $1,850 (high risk, needs approval)")
    try:
        result = await by_name["issue_refund"].on_invoke_tool(
            ctx("issue_refund", {"customer_id": "cus_123", "amount_usd": 1850}),
            json.dumps({"customer_id": "cus_123", "amount_usd": 1850}),
        )
        print(f"   -> {result}")
    except Exception as exc:  # noqa: BLE001 — approval denied surfaces as an error to the agent
        print(f"   -> blocked: {exc}")


if __name__ == "__main__":
    asyncio.run(main())
