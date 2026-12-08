#!/usr/bin/env python3
"""
A LangChain agent that works on files with Matimo's file and code tools.

    OPENAI_API_KEY=sk-... uv run python langchain/file_tools/file_tools_langchain_agent.py

The agent is confined to a temporary folder, and you approve each call, reads included
(only execute_output needs no approval). Without a terminal, every such call is refused.
"""
import asyncio
import json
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
    "find_files",
    "search",
    "read",
    "write",
    "edit",
    "notebook_edit",
    "execute_start",
    "execute_output",
    "execute_stop",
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
    (folder / "config.py").write_text("retries = 1\n", encoding="utf-8")
    (folder / "server.py").write_text(
        "import time\nprint('ready', flush=True)\ntime.sleep(60)\n", encoding="utf-8"
    )
    notebook = {"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    (folder / "notes.ipynb").write_text(json.dumps(notebook), encoding="utf-8")
    task = (
        f"Work in the folder {folder}.\n"
        "1. Search the file contents for 'retries' and change that setting to 3.\n"
        "2. Add a markdown cell to notes.ipynb saying what you changed.\n"
        f'3. Start server.py in the background with the command "{sys.executable}", '
        "check that it prints ready, then stop it.\n"
        "Report what you did."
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
    with tempfile.TemporaryDirectory(prefix="matimo-file-agent-") as folder:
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
