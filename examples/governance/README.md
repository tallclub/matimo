# Governance examples: approver routing, Slack approval, MCP client governance

One scenario, three ways to run it — all with **no API keys and no real
Slack token** (Slack is an in-memory mock; live mode is flagged below).

| Run it | Where |
|---|---|
| TypeScript | [`typescript/examples/governance/approval-routing-slack-mcp.ts`](../../typescript/examples/governance/approval-routing-slack-mcp.ts) — `cd typescript && pnpm install && pnpm build && npx tsx examples/governance/approval-routing-slack-mcp.ts` |
| Python | [`python/examples/native/governance/approval_routing_slack_mcp.py`](../../python/examples/native/governance/approval_routing_slack_mcp.py) — `cd python && make install && uv run python examples/native/governance/approval_routing_slack_mcp.py` |
| Colab | [`approval-routing-slack-mcp.ipynb`](./approval-routing-slack-mcp.ipynb) — open in Google Colab; the first cell installs `matimo-core` from this branch |

What happens: a $1,850 refund routes to the ops lead, who is silent past
the SLA, so it **escalates** to finance, who approves via a (mock) Slack
button. Then a third-party MCP server is governed: reads run unasked,
writes need approval, `delete_*` tools are hidden from the agent.

> ⚠️ **Slack live mode needs a real token.** `MockSlackClient`
> (`requiresRealSlackToken === false`) records messages in memory for
> demos/CI. `createSlackWebClient` / `create_slack_web_client` posts to
> real Slack and requires `SLACK_BOT_TOKEN` (`chat:write` scope) plus a
> Slack app interactivity endpoint that forwards button payloads to
> `SlackApprovalHandler.handleAction` / `handle_action`. It throws
> without a token rather than faking delivery.
