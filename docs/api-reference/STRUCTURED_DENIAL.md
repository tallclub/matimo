# Machine-Readable Denial + Safe Alternative

When a gate refuses a call, agents should not have to parse prose to
decide what to do next. Every gate refusal — policy denial, HITL
quarantine rejection, approval denied, approval unavailable, tool not
found — carries a structured denial on the thrown error:

```json
{
  "code": "approval_denied",
  "reason": "Operation rejected by approval handler: refund_create",
  "tool": "refund_create",
  "retryable": false,
  "safeAlternative": {
    "kind": "approval",
    "action": "revise_and_request_approval",
    "description": "A human declined this exact call. Revise it ..."
  }
}
```

It lives at `error.details.denial`, with `error.details.denialCode` and
`error.details.safeAlternative` as shortcuts. Existing `MatimoError`
codes (`POLICY_DENIED`, `TOOL_NOT_FOUND`, `EXECUTION_FAILED`) and detail
keys are unchanged — this is additive.

```typescript
import { getDenial, isDenial } from '@matimo/core';

try {
  await matimo.execute('refund_create', { customer_id: 'cus_1', amount_usd: 1850 });
} catch (error) {
  if (isDenial(error, 'approval_denied')) {
    // revise the call and submit it for approval; do not retry unchanged
  }
  const denial = getDenial(error); // null when the error is not a gate refusal
}
```

```python
from matimo import get_denial, is_denial

try:
    await matimo.execute("refund_create", {"customer_id": "cus_1", "amount_usd": 1850})
except MatimoError as error:
    if is_denial(error, "approval_denied"):
        ...  # revise and resubmit
    denial = get_denial(error)  # wire-format dict, identical to TypeScript
```

## Codes

| Code | Meaning | Retryable | Safe alternative |
|---|---|---|---|
| `tool_not_found` | No such registered tool | no | Closest tool name as a `call`, else `list_tools` |
| `invalid_parameters` | Parameters failed sanity checks | no | Corrected `call` params (secrets redacted) |
| `tool_deprecated` | Tool is deprecated | no | `choose_another_tool` |
| `draft_tool_not_available` | Draft tool in production | no | `use_non_production_environment` |
| `insufficient_role` | Caller lacks the required role | no | `request_role` |
| `policy_denied` | Policy blocks the call | no | `contact_policy_owner` |
| `quarantine_denied` | HITL quarantine was not approved | no | Submit for approval |
| `approval_denied` | A human declined this exact call | no | Revise, then submit for approval |
| `approval_unavailable` | No approver configured/reachable | **yes** | `configure_approver` |

`retryable` means retrying the *same* call could succeed without
changing it. Only `approval_unavailable` qualifies: a human's "no" is
final for that exact call.

The codes are shared with the Agent Preflight API, so an agent sees the
same vocabulary whether it checks first (`preflight()`) or handles the
refusal after the fact.
