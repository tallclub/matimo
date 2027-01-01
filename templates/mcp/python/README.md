# Matimo + MCP (Python)

A governed MCP server plus a client that drives it. Any MCP client (Claude
Desktop, Cursor, your own agent) can connect to `server.py` over stdio;
Matimo policy and approval apply to every tool call.

```bash
pip install -r requirements.txt
python client.py
```

No API key: the model is a labelled mock (scripted calls). `calculator`
runs unasked; `issue_refund` requires approval via MCP elicitation and this
client has no elicitation handler, so Matimo fails closed — the refund never
runs. Register an elicitation callback that asks your user to approve for
real.
