#!/usr/bin/env python3
"""
A LangChain agent that writes a chart, a report and a short deck with Matimo's document tools.

    OPENAI_API_KEY=sk-... uv run python langchain/documents/documents_langchain_agent.py

The agent is confined to a temporary folder, and you approve each call, reads included.
Without a terminal, every call is refused.
"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

from dotenv import load_dotenv
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_openai import ChatOpenAI

from matimo import ApprovalRequest, Matimo
from matimo.integrations.langchain import convert_tools_to_langchain

TOOLS = {
    "document_create",
    "document_replace_text",
    "chart_create",
    "presentation_create",
    "presentation_extract",
}

load_dotenv(Path(__file__).parent.parent.parent / ".env")


async def approve(request: ApprovalRequest) -> bool:
    print(f"\nApproval required: {request.tool_name} {request.params}")
    if not sys.stdin.isatty():
        return False
    try:
        return input("Approve? [y/N] ").strip().lower() in ("y", "yes")
    except EOFError:  # Windows reports a null input device as a terminal
        return False


async def demo(folder: Path) -> None:
    task = (
        f"Work in the folder {folder}. Units sold: Pen 12, Ink 3, Pad 7.\n"
        "1. Create a bar chart of them as sales.png.\n"
        "2. Create report.docx with a short summary, the chart and a table of the numbers.\n"
        "3. Create review.pptx with a title slide and one slide showing the chart.\n"
        "4. Read review.pptx back and check its slide titles.\n"
        "Report which files you made."
    )
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    tools = convert_tools_to_langchain(
        [tool for tool in matimo.list_tools() if tool.name in TOOLS], matimo
    )
    by_name = {tool.name: tool for tool in tools}
    model = ChatOpenAI(model="gpt-4o-mini").bind_tools(tools)
    messages: list = [HumanMessage(task)]  # type: ignore[type-arg]
    try:
        for _ in range(20):
            reply = await model.ainvoke(messages)
            messages.append(reply)
            if not reply.tool_calls:
                print(f"\n{reply.content}")
                return
            for call in reply.tool_calls:
                try:
                    result = await by_name[call["name"]].ainvoke(call["args"])
                except Exception as exc:  # a refused or failed call goes back to the model
                    result = f"Error: {exc}"
                messages.append(ToolMessage(content=str(result), tool_call_id=call["id"]))
        print("Stopped after 20 steps.")
    finally:
        await matimo.close()


def main() -> None:
    if not os.environ.get("OPENAI_API_KEY"):
        sys.exit("Set OPENAI_API_KEY in .env")
    with tempfile.TemporaryDirectory(prefix="matimo-documents-agent-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        # Models often send a bare file name, so work inside the allowed folder.
        previous = os.getcwd()
        os.chdir(folder)
        try:
            asyncio.run(demo(Path(folder)))
            files = (f for f in Path(folder).rglob("*") if f.is_file())
            print("\nFiles in the folder:", sorted(f.name for f in files))
        finally:
            os.chdir(previous)  # Windows cannot remove the current folder


if __name__ == "__main__":
    main()
