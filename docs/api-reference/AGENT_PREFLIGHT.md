# Agent Preflight API

"Can I do this?" — answered before anything runs.

`preflight()` evaluates every gate `execute()` would apply (tool lookup,
policy, parameter sanity, HITL quarantine, per-call approval, host limits)
**without executing the tool and without asking an approver**. Denial is
data, not an exception, so an agent can branch on it, show a human the
diff, or take the safe alternative.

```typescript
const check = matimo.canI(
  'refund_create',
  { customer_id: 'cus_1', amount_usd: 1850 },
  { approver: 'ops-lead', limits: { amount_usd: 100 }, current: { amount_usd: 0 } }
);
// check.decision === 'require_approval'
// check.approver === 'ops-lead'
// check.diff === [{ field: 'amount_usd', from: 0, to: 1850 }, ...]
// check.safeAlternative.params.amount_usd === 100
```

```python
check = matimo.can_i(
    "refund_create",
    {"customer_id": "cus_1", "amount_usd": 1850},
    PreflightOptions(approver="ops-lead", limits={"amount_usd": 100},
                     current={"amount_usd": 0}),
)
wire = check.to_dict()  # identical JSON keys to the TypeScript result
```

## Result

| Field | Meaning |
|---|---|
| `decision` | `allow`, `require_approval`, or `deny` |
| `code` | Stable machine-readable outcome (below). Branch on this, never on `reason`. |
| `reason` | Human-readable explanation |
| `riskLevel` | Execution risk of the tool (`low`–`critical`) |
| `approver` | Who would decide when approval is required (host label, else `onApproval callback` / `onHITL callback`); `null` otherwise |
| `requiresApproval` | Whether a human must decide before this call runs |
| `executed` | Always `false` |
| `diff` | Proposed change vs `current` (or from `null`), secret-named values redacted |
| `safeAlternative` | A safer call (`kind: "call"` with `tool`/`params`), an approval submission (`kind: "approval"`), or a next action (`kind: "action"` with a stable `action` id); `null` when allowed |
| `parameterErrors` | `field` / `code` / `message` per bad parameter (never the received value) |
| `limitsExceeded` | Numeric parameters above their host-supplied `limits` |

## Codes

`allowed`, `approval_required`, `quarantine_approval_required`,
`limit_exceeded_requires_approval`, `tool_not_found`,
`invalid_parameters`, `tool_deprecated`, `draft_tool_not_available`,
`insufficient_role`, `policy_denied`.

## Options

- `context` — policy context (agentId, environment, roles). A string
  `context.metadata.approver` is used as the approver label when
  `approver` is not given.
- `approver` — label for whoever would approve (a person, role, or queue).
- `limits` — host maximums for numeric parameters. Above the limit, a
  human must decide even if the tool would otherwise run unasked, and the
  safe alternative caps the value at the limit.
- `current` — current state the params would change; `diff` is computed
  against it.

## Limits of preflight

Preflight mirrors the gates, it does not reserve anything: policy,
quarantine manifest, and pre-approvals are read at check time and can
change before `execute()`. Parameter checking is top-level sanity
(required, primitive type, enum); execute-time validation still applies.
A preflight `allow` is not an approval token — use the async approval
flow when a human's decision must be carried across time.
