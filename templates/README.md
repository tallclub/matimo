# Matimo framework templates

Copy-paste starters that put Matimo policy in front of your agent framework.
Every template runs the same governed scenario with **no API key**: the model
is a labelled mock (scripted tool calls), `calculator` runs unasked, and a
$1,850 `issue_refund` (`requires_approval: true`, high risk) is denied by a
scripted approver before it can reach the payments API.

| Framework | Python | TypeScript |
|---|---|---|
| LangChain | [`langchain/python`](langchain/python) | [`langchain/typescript`](langchain/typescript) |
| CrewAI | [`crewai/python`](crewai/python) | — (CrewAI is Python-only) |
| OpenAI Agents SDK | [`openai-agents/python`](openai-agents/python) | [`openai-agents/typescript`](openai-agents/typescript) |
| MCP | [`mcp/python`](mcp/python) | [`mcp/typescript`](mcp/typescript) |

Each template is self-contained: copy the folder out of this repo, install
its `requirements.txt` / `package.json`, and run it. The `tools/` folder
holds the example `issue_refund` YAML tool — replace it with your own tools,
swap the mock model for your real agent (each `main` shows how), and swap
the scripted approver for a real human channel before production.

Python: `pip install -r requirements.txt && python main.py`
(MCP: `python client.py`). TypeScript: `npm install && npm start`.
