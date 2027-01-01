#!/usr/bin/env python3
"""Matimo + LangChain template.

Matimo tools are converted to LangChain StructuredTools; every call still
passes Matimo policy (risk, approval) before it runs.

MOCK LLM (labelled): no model is invoked. The two tool calls below are
scripted exactly as a model would emit them, so the template runs with no
API key. To go live, hand `tools` to your LangChain agent instead:

    from langchain.agents import create_agent  # or your LangGraph setup
    agent = create_agent(model="openai:gpt-4o-mini", tools=tools)
    await agent.ainvoke({"messages": [{"role": "user", "content": "..."}]})

Run: pip install -r requirements.txt && python main.py
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from matimo import ApprovalRequest, Matimo
from matimo.integrations.langchain import convert_tools_to_langchain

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


async def main() -> None:
    matimo = await build_matimo()
    tools = {t.name: t for t in convert_tools_to_langchain(matimo.list_tools(), matimo)}
    print(f"LangChain tools: {sorted(tools)}")

    print("Mock LLM call 1: calculator (low risk, runs unasked)")
    result = await tools["calculator"].ainvoke({"operation": "add", "a": 40, "b": 2})
    print(f"   -> {result}")

    print("Mock LLM call 2: issue_refund $1,850 (high risk, needs approval)")
    try:
        result = await tools["issue_refund"].ainvoke(
            {"customer_id": "cus_123", "amount_usd": 1850}
        )
        print(f"   -> {result}")
    except Exception as exc:  # noqa: BLE001 — approval denied surfaces as an error to the agent
        print(f"   -> blocked: {exc}")


if __name__ == "__main__":
    asyncio.run(main())
