# Matimo + LangChain (Python)

Governed LangChain tools: Matimo policy decides, LangChain orchestrates.

```bash
pip install -r requirements.txt
python main.py
```

Runs with no API key: the model is a labelled mock (scripted tool calls).
`calculator` runs unasked; `issue_refund` ($1,850, `requires_approval: true`)
is denied by the scripted approver and never reaches the payments API.
Swap the mock for a real agent as shown in `main.py`, and the approver for a
real human channel before production.
