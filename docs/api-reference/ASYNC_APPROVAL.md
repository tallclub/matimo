# Async Approval

The synchronous `onApproval` / `on_approval` callback blocks the agent
while a human decides. Async approval decouples the three moments —
submit, decide, resume — so an agent can park, a human can decide from
Slack/email/a queue minutes or hours later, and the call then executes
exactly once.

```typescript
const ticket = matimo.requestAsyncApproval(
  'refund_create',
  { customer_id: 'cus_1', amount_usd: 1850 },
  { context: { agentId: 'agent-7' }, approver: 'ops-lead', ttlSeconds: 3600 }
);
// ticket: { approvalId, token, tool, status: 'pending', approver, createdAt, expiresAt }

// ... notify ops-lead out-of-band with approvalId + token ...

matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'ops-lead' });
const status = matimo.getAsyncApprovalStatus(ticket.approvalId); // pollable, params redacted
const result = await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token);
```

```python
ticket = matimo.request_async_approval(
    "refund_create", {"customer_id": "cus_1", "amount_usd": 1850},
    context=PolicyContext(agent_id="agent-7"), approver="ops-lead", ttl_seconds=3600,
)
matimo.approve_async_approval(ticket.approval_id, ticket.token, approver="ops-lead")
result = await matimo.resume_async_approval(ticket.approval_id, ticket.token)
```

## Lifecycle

`pending → approved → consumed`, or `pending → denied`, or
`pending|approved → expired`. Expiry (default 1 hour, max 7 days)
bounds both the decision and the resume.

## Security properties

- **Token hashed at rest.** The token is returned once; only its
  SHA-256 hash is stored, so a leaked snapshot holds no usable tokens.
  Token comparison is constant-time.
- **Bound to exact params.** The approval records a canonical-JSON hash
  of `{tool, params}`; resuming with different params is refused
  (`approval_params_mismatch`), and the stored params are re-hashed on
  consume/import so edited snapshot params never execute. Resume always
  executes the approved params, never caller-supplied substitutes.
- **Single-use.** Resume consumes the approval *before* executing, so a
  failed execution cannot be replayed with the same token. Snapshot
  import merges monotonically: re-importing an older snapshot can never
  revive a consumed, denied, or expired approval.
- **No self-approval, named approver enforced.** When `context.agentId`
  is set, the same identity cannot approve or deny the request
  (`approval_self_approval_forbidden`). When `approver` names who must
  decide, only that exact identity may approve or deny
  (`approval_approver_mismatch`).
- **Policy still applies.** A policy-denied call gets no token at
  request time, and `execute()` re-checks policy at resume. A
  quarantined tool's async approval is recorded in the approval
  manifest, exactly like a HITL approval.
- **Status views redact secrets** in params.

Errors are `MatimoError`s with a machine-readable
`details.approvalErrorCode`: `approval_not_found`,
`approval_token_invalid`, `approval_expired`,
`approval_already_decided`, `approval_not_approved`,
`approval_consumed`, `approval_params_mismatch`,
`approval_self_approval_forbidden`, `approval_approver_mismatch`,
`approval_invalid_ttl`,
`approval_invalid_snapshot`.

## Persistence

The store is in-memory per instance. To survive restarts, persist
`exportAsyncApprovals()` / `export_async_approvals()` and restore with
`importAsyncApprovals()` / `import_async_approvals()` on the new
instance. Snapshots are version 2 and **HMAC-SHA256 signed** with the
approval secret (`approvalSecret` / `approval_secret`, or
`MATIMO_APPROVAL_SECRET`): unsigned, legacy (v1), tampered, or
wrong-secret snapshots are rejected on import, as are records whose
params were edited or whose decision was not made by the named
approver. Set a stable secret to restore after a restart — without one
an ephemeral per-instance secret is generated and snapshots verify only
within that instance. Snapshots contain the approved params (store them
like the call itself) but only token hashes. Hashes and signatures are
identical across the TypeScript and Python SDKs, so a signed snapshot
written by one (same secret) can be resumed by the other.

## Events

`tool:async_approval_requested` on request (with `approvalId` and
`expiresAt`), then the existing `tool:approval_granted` /
`tool:approval_denied` on decision, and the usual execution events on
resume.
