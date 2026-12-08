#!/usr/bin/env python3
"""
A CrewAI agent that writes a chart, a report and a short deck with Matimo's document tools.

    OPENAI_API_KEY=sk-... uv run python crewai/documents/documents_crewai.py

The agent is confined to a temporary folder, and you approve each call, reads included.
Without a terminal, every call is refused.
"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

from crewai import Agent, Crew, Process, Task
from dotenv import load_dotenv

from matimo import ApprovalRequest, Matimo
from matimo.integrations.crewai import convert_tools_to_crewai

TOOLS = {
    "document_create",
    "document_replace_text",
    "chart_create",
    "presentation_create",
}

load_dotenv(Path(__file__).parent.parent.parent / ".env")


async def approve(request: ApprovalRequest) -> bool:
    print(f"\nApproval required: {request.tool_name} {request.params}")
    if not sys.stdin.isatty():
        return False
    return input("Approve? [y/N] ").strip().lower() in ("y", "yes")


async def demo(folder: Path) -> None:
    task = (
        f"Work in the folder {folder}. Units sold: Pen 12, Ink 3, Pad 7.\n"
        "1. Create a bar chart of them as sales.png.\n"
        "2. Create report.docx with a short summary, the chart and a table of the numbers.\n"
        "3. Create review.pptx with a title slide and one slide showing the chart.\n"
        "Report which files you made."
    )
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    try:
        tools = convert_tools_to_crewai(
            [tool for tool in matimo.list_tools() if tool.name in TOOLS], matimo
        )
        agent = Agent(
            role="Report writer",
            goal="Write short, accurate reports from the numbers given.",
            backstory="You never add figures you were not given.",
            llm="gpt-4o-mini",
            tools=tools,
            verbose=True,
        )
        crew = Crew(
            agents=[agent],
            tasks=[Task(description=task, agent=agent, expected_output="A short report.")],
            process=Process.sequential,
        )
        # kickoff is synchronous, so run it off the event loop.
        print(await asyncio.get_running_loop().run_in_executor(None, crew.kickoff))
    finally:
        await matimo.close()


def main() -> None:
    if not os.environ.get("OPENAI_API_KEY"):
        sys.exit("Set OPENAI_API_KEY in .env")
    with tempfile.TemporaryDirectory(prefix="matimo-documents-agent-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
