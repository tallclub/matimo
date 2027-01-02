# Matimo + OpenAI Agents SDK (Python)

Governed function tools: the Agents SDK orchestrates, Matimo policy decides
whether each call runs.

```bash
pip install -r requirements.txt
python main.py
```

Runs with no API key: the model is a labelled mock (scripted calls through
the SDK's `on_invoke_tool`). `calculator` runs unasked; `issue_refund`
($1,850, `requires_approval: true`) is denied by the scripted approver and
never reaches the payments API. Go live with `Runner.run` as shown in
`main.py`, and swap the approver for a real human channel before production.
