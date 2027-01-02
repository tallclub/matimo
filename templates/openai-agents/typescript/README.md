# Matimo + OpenAI Agents SDK (TypeScript)

Governed function tools: the Agents SDK orchestrates, Matimo policy decides
whether each call runs.

```bash
npm install
npm start
```

Runs with no API key: the model is a labelled mock (scripted calls through
each tool's `invoke`). `calculator` runs unasked; `issue_refund` ($1,850,
`requires_approval: true`) is denied by the scripted approver and never
reaches the payments API. Go live with `run(agent, ...)` as shown in
`main.ts`, and swap the approver for a real human channel before production.
