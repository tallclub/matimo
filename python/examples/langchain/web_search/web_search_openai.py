#!/usr/bin/env python3
"""
OpenAI's built-in web search next to Matimo tools.

    OPENAI_API_KEY=sk-... uv run python langchain/web_search/web_search_openai.py

The search runs on OpenAI's side: it does NOT go through Matimo, so there is no approval,
policy check or Matimo log for it. The file the agent writes does go through Matimo, and you
approve it. Without a terminal, it is refused. OpenAI bills web searches separately.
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

load_dotenv(Path(__file__).parent.parent.parent / ".env")


async def approve(request: ApprovalRequest) -> bool:
    print(f"\nApproval required: {request.tool_name} {request.params}")
    if not sys.stdin.isatty():
        return False
    return input("Approve? [y/N] ").strip().lower() in ("y", "yes")


async def demo(folder: Path) -> None:
    note = folder / "note.md"
    task = (
        "Search the web for the latest Node.js LTS release line. "
        f"Save a two-line note with the source link to {note}."
    )
    matimo = await Matimo.init(auto_discover=True, on_approval=approve)
    tools = convert_tools_to_langchain(
        [tool for tool in matimo.list_tools() if tool.name == "write"], matimo
    )
    by_name = {tool.name: tool for tool in tools}
    # The second entry is the provider's own tool; the rest are Matimo's.
    model = ChatOpenAI(model="gpt-4o-mini", use_responses_api=True).bind_tools(
        [*tools, {"type": "web_search"}]
    )
    messages: list = [HumanMessage(task)]  # type: ignore[type-arg]
    # OpenAI asks that sources are shown to users as clickable links.
    sources: set[str] = set()
    try:
        for _ in range(10):
            reply = await model.ainvoke(messages)
            messages.append(reply)
            for block in reply.content if isinstance(reply.content, list) else []:
                if isinstance(block, dict):
                    sources.update(a["url"] for a in block.get("annotations", []) if "url" in a)
            if not reply.tool_calls:
                # text is a property in current LangChain, and a method in older releases.
                print(f"\n{reply.text}")
                break
            for call in reply.tool_calls:
                try:
                    result = await by_name[call["name"]].ainvoke(call["args"])
                except Exception as exc:  # a refused or failed call goes back to the model
                    result = f"Error: {exc}"
                messages.append(ToolMessage(content=str(result), tool_call_id=call["id"]))
        if sources:
            print("\nSources:\n" + "\n".join(sorted(sources)))
        if note.exists():
            print(f"\nnote.md:\n{note.read_text(encoding='utf-8')}")
    finally:
        await matimo.close()


def main() -> None:
    if not os.environ.get("OPENAI_API_KEY"):
        sys.exit("Set OPENAI_API_KEY in .env")
    with tempfile.TemporaryDirectory(prefix="matimo-web-search-") as folder:
        os.environ["MATIMO_FILE_ROOTS"] = folder
        asyncio.run(demo(Path(folder)))


if __name__ == "__main__":
    main()
