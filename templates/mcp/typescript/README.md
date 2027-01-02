# Matimo + MCP (TypeScript)

A governed MCP server plus a client that drives it. Any MCP client (Claude
Desktop, Cursor, your own agent) can connect to `server.ts` over stdio;
Matimo policy and approval apply to every tool call.

```bash
npm install
npm start
```

No API key: the model is a labelled mock (scripted calls). `calculator`
runs unasked; `issue_refund` requires approval via MCP elicitation and this
client has no elicitation handler, so Matimo fails closed — the refund never
runs. Register an elicitation handler that asks your user to approve for
real.
