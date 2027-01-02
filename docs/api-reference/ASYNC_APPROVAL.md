# Async Approval

The synchronous `onApproval` / `on_approval` callback blocks the agent
while a human decides. Async approval decouples the three moments,
submit, decide, resume, so an agent can park, a human can decide from
Slack/email/a queue minutes or hours later, and the call then executes
exactly once.

> ## ⚠️ Limits, read before wiring this up
>
> **1. The approver is a caller-supplied name; Matimo does not
> authenticate it.** `approver: 'ops-lead'` and the `approver` passed to
> approve/deny are plain strings. Named-approver enforcement and the
> self-approval refusal are string comparisons only, and the token is
> returned to the requester, so anyone holding `approvalId + token`
> who supplies the named approver string can decide. Your application
> **must** verify the approver's authenticated identity itself (session,
> signed webhook, IdP principal, and check it equals the named
> approver), and must never expose approve/deny to the requesting
> agent. Without that, async approval is a speed bump, not a control.
>
> **2. Restoring an older snapshot after a restart can replay a used
> approval.** Snapshot import merges monotonically, but only within an
> instance that already knows the consumed/denied/expired state. If
> you persist an *approved* snapshot, resume (the call executes), then
> restart and restore that older snapshot without the consumed state
> ever having been persisted, the fresh instance will resume the call
> **again**. A signed snapshot proves integrity, not freshness. To be
> safe: persist the snapshot after every decision **and after every
> resume**, in a single-writer durable store; discard superseded
> snapshots; keep TTLs short. A crash between execution and persisting
> the consumed state is a replay window, if that is unacceptable, do
> not restore snapshots across restarts for that workflow.
>
> **3. Mandatory-human calls still prompt at resume.** `execute` with a
> shell and `matimo_approve_tool` are not waived by an async decision:
> the host-configured approver is asked synchronously during resume.
> With no host approver configured, resume is refused
> (`approval_mandatory_human_required`) *without* consuming the
> approval; a host rejection does consume it.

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
- **Single-use (within an instance that knows the state).** Resume
  consumes the approval *before* executing, so a failed execution
  cannot be replayed with the same token. Snapshot import merges
  monotonically: re-importing an older snapshot can never revive a
  consumed, denied, or expired approval *in an instance that already
  recorded that state*, see Limit 2 above for the restart-rollback
  replay this does not prevent.
- **No self-approval, named approver enforced.** When `context.agentId`
  is set, the same identity cannot approve or deny the request
  (`approval_self_approval_forbidden`). When `approver` names who must
  decide, only that exact identity may approve or deny
  (`approval_approver_mismatch`).
- **Waiver strict mode composition.** Resume presents the recorded
  decision over the internal trusted channel, not as the public
  `approved: true` / `approved=True` waiver, in secure governance (or
  production) that waiver is ignored, and an approved async request
  still executes. Public options cannot mint the trusted channel.
- **Policy still applies.** A policy-denied call gets no token at
  request time, and `execute()` re-checks policy at resume. The
  approval is bound to the exact params, so resuming a quarantined
  tool waives quarantine for that one call only: no approval-manifest
  record is written, and the tool stays quarantined for other params
  and later calls (unlike a HITL approval, which approves the tool
  definition).
- **Status views redact secrets** in params.

Errors are `MatimoError`s with a machine-readable
`details.approvalErrorCode`: `approval_not_found`,
`approval_token_invalid`, `approval_expired`,
`approval_already_decided`, `approval_not_approved`,
`approval_consumed`, `approval_params_mismatch`,
`approval_self_approval_forbidden`, `approval_approver_mismatch`,
`approval_invalid_ttl`,
`approval_invalid_snapshot`,
`approval_mandatory_human_required`.

## Persistence

The store is in-memory per instance. To survive restarts, persist
`exportAsyncApprovals()` / `export_async_approvals()` and restore with
`importAsyncApprovals()` / `import_async_approvals()` on the new
instance. Snapshots are version 2 and **HMAC-SHA256 signed** with the
approval secret (`approvalSecret` / `approval_secret`, or
`MATIMO_APPROVAL_SECRET`): unsigned, legacy (v1), tampered, or
wrong-secret snapshots are rejected on import, as are records whose
params were edited or whose decision was not made by the named
approver. Set a stable secret to restore after a restart, without one
an ephemeral per-instance secret is generated and snapshots verify only
within that instance. Snapshots contain the approved params (store them
like the call itself) but only token hashes. Hashes and signatures are
identical across the TypeScript and Python SDKs, so a signed snapshot
written by one (same secret) can be resumed by the other. Persist
after every decision and every resume, single-writer, and discard
superseded snapshots, restoring a pre-resume snapshot into a fresh
instance replays the call (Limit 2).

## Events

`tool:async_approval_requested` on request (with `approvalId` and
`expiresAt`), then the existing `tool:approval_granted` /
`tool:approval_denied` on decision, and the usual execution events on
resume.
