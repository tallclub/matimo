#!/usr/bin/env python3
"""
A LangChain agent that works on a spreadsheet with Matimo's spreadsheet tools.

    OPENAI_API_KEY=sk-... uv run python langchain/spreadsheet/spreadsheet_langchain_agent.py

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
    "spreadsheet_list_sheets",
    "spreadsheet_read_range",
    "spreadsheet_write_range",
    "spreadsheet_append_rows",
    "spreadsheet_format",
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


async def prepare(folder: Path) -> None:
    """Make the starting workbook. Every later call goes to a person."""

    async def yes(request: ApprovalRequest) -> bool:
        return True

    setup = await Matimo.init(auto_discover=True, on_approval=yes)
    await setup.execute(
        "spreadsheet_write_range",
        {
            "filePath": str(folder / "sales.xlsx"),
            "sheet": "Sales",
            "values": [["Item", "Units"], ["Pen", "12"], ["Ink", "3"], ["Pad", "7"]],
        },
    )
    await setup.close()


async def demo(folder: Path) -> None:
    await prepare(folder)
    task = (
        f"The workbook is {folder / 'sales.xlsx'}.\n"
        "1. Find which item sold the most units.\n"
        "2. Add one row for a new item, 'Clip', with 5 units.\n"
        "3. In the row below the data, write 'Total' and a formula that adds up the units.\n"
        "4. Give the heading row a colour, keep it in view and fit the column widths.\n"
        "Report what you found and changed, with the total the tool calculated."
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
    with tempfile.TemporaryDirectory(prefix="matimo-spreadsheet-agent-") as folder:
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
