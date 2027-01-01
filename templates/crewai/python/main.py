#!/usr/bin/env python3
"""Matimo + CrewAI template.

Matimo tools are converted to CrewAI BaseTools; every call still passes
Matimo policy (risk, approval) before it runs. CrewAI is Python-only, so
there is no TypeScript twin of this template.

MOCK LLM (labelled): no model is invoked and no Crew is kicked off. The two
tool calls below are scripted exactly as an agent would emit them, so the
template runs with no API key. To go live, hand `tools` to a CrewAI Agent:

    from crewai import Agent, Crew, Task
    agent = Agent(role="Support", goal="Resolve tickets", backstory="...",
                  tools=list(tools.values()))
    Crew(agents=[agent], tasks=[Task(description="...", agent=agent)]).kickoff()

Run: pip install -r requirements.txt && python main.py
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from matimo import ApprovalRequest, Matimo
from matimo.integrations.crewai import convert_tools_to_crewai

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
    tools = {t.name: t for t in convert_tools_to_crewai(matimo.list_tools(), matimo)}
    print(f"CrewAI tools: {sorted(tools)}")

    print("Mock LLM call 1: calculator (low risk, runs unasked)")
    print(f"   -> {tools['calculator'].run(operation='add', a=40, b=2)}")

    print("Mock LLM call 2: issue_refund $1,850 (high risk, needs approval)")
    try:
        print(
            f"   -> {tools['issue_refund'].run(customer_id='cus_123', amount_usd=1850)}"
        )
    except Exception as exc:  # noqa: BLE001 — approval denied surfaces as an error to the agent
        print(f"   -> blocked: {exc}")


if __name__ == "__main__":
    asyncio.run(main())
