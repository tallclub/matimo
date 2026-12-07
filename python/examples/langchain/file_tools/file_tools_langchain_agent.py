#!/usr/bin/env python3
"""
A LangChain agent that works on files with Matimo's file and code tools.

    OPENAI_API_KEY=sk-... uv run python file_tools/file_tools_langchain_agent.py

The agent is confined to a temporary folder, and you approve each call that changes or runs
something. Without a terminal, every such call is refused.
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

TOOLS = {"find_files", "search", "read", "write", "edit", "execute"}

load_dotenv(Path(__file__).parent.parent.parent / ".env")


async def approve(request: ApprovalRequest) -> bool:
    print(f"\nApproval required: {request.tool_name} {request.params}")
    if not sys.stdin.isatty():
        return False
    return input("Approve? [y/N] ").strip().lower() in ("y", "yes")


async def demo(folder: Path) -> None:
    (folder / "config.py").write_text("retries = 1\n", encoding="utf-8")
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    tools = convert_tools_to_langchain(
        [tool for tool in matimo.list_tools() if tool.name in TOOLS], matimo
    )
    by_name = {tool.name: tool for tool in tools}
    model = ChatOpenAI(model="gpt-4o-mini").bind_tools(tools)
    messages: list = [  # type: ignore[type-arg]
        HumanMessage(
            f"In {folder}, find the file that sets retries, change it to 3, "
            "and tell me what you changed."
        )
    ]
    try:
        for _ in range(10):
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
        print("Stopped after 10 steps.")
    finally:
        await matimo.close()


def main() -> None:
    if not os.environ.get("OPENAI_API_KEY"):
        sys.exit("Set OPENAI_API_KEY in .env")
    with tempfile.TemporaryDirectory(prefix="matimo-file-agent-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
