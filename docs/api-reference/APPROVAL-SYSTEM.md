# Approval System

Some tool calls should not run until a person says yes: deleting data, running a shell command, approving a tool an agent wrote. Matimo's approval system decides **which calls need a human**, and **who answers**. It works the same way in the TypeScript and Python SDKs and for every provider.

> **Approval vs. HITL quarantine.** This page covers per-call approval (`onApproval`). The policy engine's separate, risk-based checkpoint, `enableHITL` + `hitlMinRiskLevel` + `onHITL`, is described in [Policy and Lifecycle](POLICY_AND_LIFECYCLE.md). When both apply, the HITL check runs first, then approval.

## When a call needs approval

A call needs approval when any of these is true:

| Trigger | Example |
|---------|---------|
| The tool's YAML says `requires_approval: true` | `github-delete-repository`, `execute`, `matimo_create_tool` |
| The YAML doesn't set `requires_approval`, and the tool's execution risk is medium or above, an HTTP `POST`/`PUT`/`PATCH`/`DELETE` write, a `type: command` tool, or a function tool declaring `risk: medium` or higher (secure mode, the default) | `slack_send_channel_message`, a `send_email` POST tool you define |
| A destructive keyword appears in the call's `sql` argument, or in `command` for a command tool | `{ sql: 'DROP TABLE users' }` |

`requires_approval: false` opts a tool out of the first two triggers. It does **not** turn off the keyword scan: a call whose `sql` contains `DELETE` still asks.

Check a definition without running it:

```typescript
import { definitionRequiresApproval } from '@matimo/core';
definitionRequiresApproval(tool, 'secure'); // true for medium-risk-or-above tools without requires_approval
definitionRequiresApproval(tool, 'legacy'); // only true when the YAML says requires_approval: true
```

```python
from matimo import definition_requires_approval
definition_requires_approval(tool, "secure")
```

`governanceMode: 'legacy'` (`governance_mode="legacy"`, or `governanceMode: legacy` in `policy.yaml`) restores the earlier default, where tools ask only if their YAML says so. See the [migration guide](POLICY_AND_LIFECYCLE.md).

## Who answers

When a call needs approval, Matimo checks these in order and uses the first that applies:

1. **Pre-approval**, the tool's name matches a pattern in `MATIMO_APPROVED_PATTERNS` (or `MATIMO_AUTO_APPROVE=true`). The call runs without asking. These are operator configuration, set outside the call.
2. **`onApproval` passed to `MatimoInstance.init()`** (or set later with `setApprovalCallback`).
3. **The process-wide handler's callback**, `getGlobalApprovalHandler().setApprovalCallback()`, kept for older code.
4. **Nobody**, the call is rejected.

### Waiver strict mode

Per-call waivers, `execute(tool, params, { approved: true })` (`approved=True`) and an `onApproval`/`on_approval` callback passed to that one `execute()` call, **cannot bypass this gate in the default `secure` governance mode, or in production under any mode**. They are ignored (with a warning log), and the host-configured approver above decides; with none configured, the call is rejected. Production means a policy-context `environment` containing `prod`, or `NODE_ENV`/`MATIMO_ENV` set to `production`/`prod`.

The only escape is explicit: `governanceMode: 'legacy'` (`governance_mode="legacy"`) **outside production** restores the old behaviour, where a per-call callback takes precedence and `approved: true` skips the prompt. Migrating is usually better: move the reviewer to `init({ onApproval })`, where agent-influenced call sites cannot replace it.

Host integrations that obtain confirmation themselves are not waivers and keep working in strict mode: MCP elicitation, MCP `trustClientApproval` (an operator opt-in at server construction), and framework confirmation such as Agno's `requires_confirmation` travel an internal channel that public `execute()` options cannot mint.

`matimo_approve_tool` is never pre-approved, whatever the patterns or `MATIMO_AUTO_APPROVE` say: approving a tool lets agent-written YAML run, so a person always sees it.

An `execute` call that passes a `shell` is held to the same rule, because the command then runs through that shell and pipes, redirection and expansion are live. Nothing skips it: not `MATIMO_AUTO_APPROVE`, not `MATIMO_APPROVED_PATTERNS` (not even `*`), not `approved: true` (including the MCP server's `trustClientApproval`). With no `onApproval` configured the call is rejected. `execute` without a `shell` runs the command directly, with no shell, and is pre-approved like any other tool.

### Per-instance callback (recommended)

```typescript
import { MatimoInstance, type ApprovalRequest } from '@matimo/core';

const matimo = await MatimoInstance.init({
  autoDiscover: true,
  onApproval: async (request: ApprovalRequest) => {
    // request.toolName, request.description, request.params
    return await askReviewer(request); // true = run it, false = refuse
  },
});
```

```python
from matimo import ApprovalRequest, Matimo

async def on_approval(request: ApprovalRequest) -> bool:
    # request.tool_name, request.description, request.params
    return await ask_reviewer(request)

matimo = await Matimo.init(auto_discover=True, on_approval=on_approval)
```

Each instance has its own reviewer, so two tenants in one process never share one. The callback can return `false`/`False` or throw to refuse.

### Per-call callback (legacy mode only)

```typescript
await matimo.execute('delete_post', { id: 1 }, { onApproval: async () => userClickedConfirm });
```

```python
await matimo.execute("delete_post", {"id": 1}, on_approval=confirm_in_ui)
```

Honoured only under `governanceMode: 'legacy'` outside production (see waiver strict mode above). In secure mode or production it is ignored: a caller that can supply its own approver can approve itself. Configure the reviewer on the instance instead.

### Pre-approved patterns

```bash
export MATIMO_APPROVED_PATTERNS="get_*,list_*,calculator"
```

Comma-separated globs (`*` matches anything), case-insensitive. A matching tool runs without asking. The variable is read when the process-wide handler is created, so set it before your app starts; in a running process use `getGlobalApprovalHandler().addApprovedPattern('get_*')` (`add_approved_pattern` in Python).

### `MATIMO_AUTO_APPROVE`

`MATIMO_AUTO_APPROVE=true` approves every request unseen (except `matimo_approve_tool` and `execute` calls that pass a `shell`); each instance logs a warning when it starts with it on. It is meant for throwaway test environments only. For CI, prefer an `onApproval` that encodes the test's intent, or `MATIMO_APPROVED_PATTERNS` listing the tools the test may run.

### Skipping the prompt for one call

`execute(tool, params, { approved: true })` (`approved=True`) skips the approval prompt for that call **only in `legacy` governance outside production**; in secure mode or production it is ignored (waiver strict mode above). Where it applies, it skips **only** the prompt: policy denials, draft gates and HITL quarantine still apply, and an `execute` call that passes a `shell` always asks.

## What the reviewer sees

```typescript
interface ApprovalRequest {
  toolName: string;                 // 'github-delete-repository'
  description?: string;             // the tool's description from its YAML
  params: Record<string, unknown>;  // the arguments of this call
  requesterId?: string;             // PolicyContext.agentId, when supplied
  environment?: string;             // PolicyContext.environment, when supplied
}
```

Python's `ApprovalRequest` dataclass has the same fields in snake_case: `tool_name`, `description`, `params`, `requester_id`, `environment`.

### Naming the approver: requester ≠ approver

The callback may return a bare boolean, or a decision naming who decided, `{ approved: true, approverId: 'alice' }` in TypeScript, `ApprovalDecision(approved=True, approver_id="alice")` (or an equivalent dict) in Python. When both identities are known and the approver is the requester (compared trimmed and case-insensitively), the approval is refused as self-approval and the call does not run. Only an exact `true`/`True` approves; truthy stand-ins fail closed. A granted approval's `tool:approval_granted` event carries `approverId`/`approver_id` when named. A bare boolean carries no approver identity, so there is nothing to compare, wiring the callback to a real, different human remains the host's job.

## Outcomes

| Outcome | Result | Event |
|---------|--------|-------|
| Approved | The call runs | `tool:approval_granted` |
| Callback returns false | `MatimoError`: `Operation rejected by approval handler: <tool>` | `tool:approval_denied` |
| Approver is the requester | `MatimoError`: `Self-approval refused for '<tool>': ...` (`approvalErrorCode: 'self_approval'`) | `tool:approval_denied` |
| No one to ask | `MatimoError`: `Destructive operation requires approval: <tool>`, with a hint naming `onApproval` and `MATIMO_APPROVED_PATTERNS` | `tool:approval_denied` |

Events reach `onEvent` and the audit sink; see [Types](TYPES.md) for their fields.

## Destructive keywords

The keyword scan upper-cases the `sql` argument (or `command`, for command tools) and looks for each keyword as a substring. Set `MATIMO_APPROVAL_SCAN_ALL_PARAMS=true` to scan every string argument instead.

Built-in keywords in both SDKs: `CREATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `UPDATE`, `INSERT`, `UPSERT`, `REPLACE`, `MERGE`, `GRANT`, `REVOKE`, `EDIT`, `WRITE`, `APPEND`, `REMOVE`, `RENAME`, `SHUTDOWN`, `EXECUTE`, `EXEC`. Python's list also has `DESTROY` and `PURGE`.

Because the match is a substring of upper-cased text, a column such as `created_at` contains `CREATE` and makes a `SELECT` ask. Give such a tool its own approval rule rather than relying on the scan.

**TypeScript** reads the list from `destructive-keywords.yaml`, looked up in `./packages/core/`, then `./node_modules/@matimo/core/`, then the working directory, falling back to the built-in list. Write keywords in **upper case**: content is upper-cased before matching, so a lower-case entry never matches. **Python** uses the built-in list; change `matimo.get_global_approval_handler().destructive_keywords` to adjust it.

## In MCP servers

An MCP server asks the person behind the client through an MCP elicitation request. Clients that can't show one get a clear error. See [MCP](../MCP.md#approval-over-mcp) for `trustClientApproval` and the server's `context` option.

## Environment variables

| Variable | Effect |
|----------|--------|
| `MATIMO_APPROVED_PATTERNS` | Comma-separated globs of tools that never ask |
| `MATIMO_AUTO_APPROVE` | `true` approves everything except `matimo_approve_tool` and `execute` calls with a `shell`, with a warning, test environments only |
| `MATIMO_APPROVAL_SCAN_ALL_PARAMS` | `true` scans every string argument for destructive keywords |

| `MATIMO_APPROVAL_SECRET` | HMAC secret that signs approvals. Without it each process makes a temporary one and approvals do not persist. Required, and must be strong (at least 32 characters, not a known weak/default value), when `NODE_ENV` or `MATIMO_ENV` contains `prod` |
| `MATIMO_APPROVAL_SECRET_STRICT` | `true` applies the production secret rules in any environment: missing, weak, default or short secrets are rejected instead of warned about |
| `MATIMO_ENV` | Set to a value containing `prod` (e.g. `production`, `prod-eu`) to make a strong `MATIMO_APPROVAL_SECRET` mandatory (both SDKs also read `NODE_ENV`) |
| `MATIMO_APPROVAL_DIR` | Python only. Directory that holds `.matimo-approvals.json`; defaults to the working directory. In TypeScript use the `approvalDir` option |
| `MATIMO_TOOL_DIR` | Folder `matimo review` reads and writes; defaults to the working directory |

## Reviewing agent-created tools from the terminal

A tool an agent creates starts as a `draft` and waits for a person. `matimo review` is the command-line way to be that person, in both SDKs:

```bash
matimo review list              # tools waiting for approval, and tools already approved
matimo review approve my_tool   # approve one
matimo review reject my_tool    # reject it, or revoke an earlier approval
```

It looks for `.matimo-approvals.json` and for `<tool-name>/definition.yaml` in the working directory, or in `MATIMO_TOOL_DIR` if set. `approve` refuses to run unless you set `MATIMO_APPROVAL_SECRET` yourself, so the signature comes from a person's secret, not a generated one. It then sets `status: approved` in the definition and records the approval for the definition's current content. Edit the file afterwards and the approval no longer matches, so the tool must be approved again.

## Testing approval

```typescript
test('asks before deleting', async () => {
  const asked: string[] = [];
  const matimo = await MatimoInstance.init({
    toolPaths: ['./tools'],
    onApproval: async (request) => {
      asked.push(request.toolName);
      return false;
    },
  });

  await expect(matimo.execute('delete_post', { id: 1 })).rejects.toThrow(
    'Operation rejected by approval handler'
  );
  expect(asked).toEqual(['delete_post']);
});
```

```python
async def test_asks_before_deleting() -> None:
    asked: list[str] = []

    async def decline(request: ApprovalRequest) -> bool:
        asked.append(request.tool_name)
        return False

    matimo = await Matimo.init("./tools", on_approval=decline)
    with pytest.raises(MatimoError, match="rejected by approval handler"):
        await matimo.execute("delete_post", {"id": 1})
    assert asked == ["delete_post"]
```

## Approver routing, SLA and escalation

One `onApproval` callback is enough for a demo; a team needs *who* decides,
*how long they have*, and *who is next*. `createRoutedApprovalCallback`
(TypeScript) / `create_routed_approval_callback` (Python) builds that
callback from routes. A request matches the first route whose tool glob,
risk level and numeric-param threshold (e.g. `amount >= 1000`) fit; that
tier's approvers are asked in parallel until `quorum` approve; silence past
the tier SLA **escalates** to the next tier; exhausting every tier denies.
An explicit denial is a decision and does not escalate. The requester
(`requesterId` / `requester_id`) is dropped from every tier, nobody
approves their own call. `MatimoInstance.execute()` / `Matimo.execute()`
populate both fields for you: risk from the tool definition (raised, never
lowered, by any policy-decision risk) and requester from
`context.agentId` / `context.agent_id`. The Slack handler enforces the
same rule on button clicks: the requester clicking Approve on their own
request changes nothing.

```typescript
import { createRoutedApprovalCallback } from '@matimo/core';

const onApproval = createRoutedApprovalCallback({
  routes: [{
    name: 'big-refunds', toolPattern: 'issue_refund',
    amountParam: 'amount', minAmount: 1000, slaSeconds: 4 * 3600,
    tiers: [{ approvers: ['ops-lead'] }, { approvers: ['finance'], quorum: 1 }],
  }],
  approvers: { 'ops-lead': askOpsLead, finance: askFinance }, // (request, ctx) => Promise<boolean>
  onEvent: (e) => audit(e), // routed | tier_timed_out | escalated | approved | denied | …
});
const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval });
```

Python mirrors it with `ApprovalRoute` / `ApproverTier` /
`RoutedApprovalOptions`. Runnable end-to-end demo (TS, Python, Colab):
`examples/governance/`.

## Slack approvals (mock first, live needs a real token)

`SlackApprovalHandler` posts a Block Kit Approve/Deny message and resolves
from the button click. `MockSlackClient` needs **no token and no network**,
it records messages in memory and tests/examples simulate the click via
`handleAction(payload)`; use it in CI and demos.

> ⚠️ **Live Slack requires a real bot token.** `createSlackWebClient()`
> (Python: `create_slack_web_client()`) posts via `chat.postMessage` and
> requires `SLACK_BOT_TOKEN` with the `chat:write` scope, plus a Slack app
> interactivity endpoint that forwards button payloads to
> `handler.handleAction(...)`. It throws without a token rather than
> silently falling back to the mock. Check `client.requiresRealSlackToken`
> (Python: `requires_real_slack_token`) to see which mode you are in.
> Restrict who can decide with `approverIds` / `approver_ids`; params shown
> in Slack have secrets redacted, and no click within `timeoutSeconds`
> denies. The Slack message also shows the risk level, the requester,
> and the diff preview (summary and changes) when the request carries
> them.
>
> **The host must verify the Slack signature.** `handleAction` /
> `handle_action` trusts the payload it is handed and does **not** verify
> that it came from Slack. Before forwarding a live interactivity
> request, your endpoint must verify the `x-slack-signature` header
> against the **raw request body** (do not parse and re-serialise it
> first) and your Slack app **signing secret** (not the bot token), and
> reject the request when verification fails. Use the built-in helper,
> which also rejects timestamps outside a 5 minute replay window:
>
> ```typescript
> import { verifySlackSignature } from '@matimo/core';
>
> const ok = verifySlackSignature({
>   signingSecret: process.env.SLACK_SIGNING_SECRET,
>   signature: req.headers['x-slack-signature'],
>   timestamp: req.headers['x-slack-request-timestamp'],
>   rawBody, // exact bytes as received
> });
> if (!ok) return res.status(401).end();
> handler.handleAction(payload);
> ```
>
> Python mirrors it with `verify_slack_signature(signing_secret,
> signature, timestamp, raw_body)`. Request ids are random UUIDs, not
> sequential, but unguessable ids are defence in depth only: without
> signature verification, anyone who can reach the endpoint and learn a
> request id can forge an approval.

## Governing a third-party MCP server (client side)

Matimo as MCP *server* is covered in [MCP](../MCP.md). To govern someone
else's MCP server, wrap its client: `governMcpClient(client, options)`
(Python: `govern_mcp_client`). Denied tools are hidden from `listTools`
and blocked on direct call; risk comes from name heuristics first and MCP
annotations last, annotations are the server's own claim, so a
`readOnlyHint` can never downgrade a payment/write/destructive name
(`send_payment` claiming read-only is still `high` and still asks) and
cannot make an unknown tool `low` (unknown tools are `medium`, never
assumed read-only); `destructiveHint` only raises risk. A state-changing
verb anywhere in the name wins over a read word anywhere else in it, so
`disable_user_lookup`, `reset_password_check` and `reboot_server_query`
are `medium` and ask, even though they end in lookup/check/query. Calls at/above
`approvalMinRisk`
(default `medium`, so reads run unasked and writes ask) go through your
`onApproval`, with secrets redacted in the request and audit events.


## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `Destructive operation requires approval: <tool>` | The call needs approval and nothing can answer | Pass `onApproval` to `init()`, or pre-approve the tool with `MATIMO_APPROVED_PATTERNS` |
| A read-only SQL query asks | The text contains a keyword, e.g. `created_at` | Expected with substring matching; approve it, or use a dedicated read-only tool |
| A tool with `requires_approval: false` still asks | The keyword scan found a destructive keyword | Expected: the flag doesn't disable the scan |
| A DELETE tool started asking after upgrading | Secure mode, new in 0.2.0 | Add an `onApproval`, set `requires_approval: false` on the tool, or use `governanceMode: 'legacy'` while migrating |
| A custom keyword in `destructive-keywords.yaml` never triggers | It is lower-case | Write it in upper case |
| `matimo_approve_tool` asks even with `MATIMO_AUTO_APPROVE=true` | By design | A person must approve every tool approval |
| `execute` asks even with `MATIMO_AUTO_APPROVE=true` | By design, when the call passes a `shell` | A person must approve every shell call; drop `shell` to run the command directly |

## Approval Channels (email / Teams / Telegram / mobile push)

`EmailApprovalChannel`, `TeamsApprovalChannel` (Adaptive Card webhook),
`TelegramApprovalChannel` (Bot API `sendMessage` shape), and
`MobilePushApprovalChannel` (FCM/APNs-agnostic) build a provider-shaped
payload and hand it to a **sender you inject**, your SMTP/API client,
webhook POST, bot client, or push service. Matimo never holds provider
credentials and never calls a provider itself: live delivery needs your
credentials (mail account, Teams incoming webhook URL, Telegram bot token
+ chat id, push device tokens) and your sender. Secret-named params are
deep-redacted in every payload, nested objects, arrays and header maps
(`headers.Authorization`, `user.password`) included, case-insensitively,
plus credential-looking string fragments (Bearer tokens, `password=…`), and every channel **fails closed**: sender
error or an unrecognisable response means not approved.
`MultiChannelApprovalChannel` asks several channels (`any` / `all`), and
`createApprovalCallback` / `create_approval_callback` adapts a channel to
the approval handler. Every channel payload carries the request's diff
preview, risk level and requester (structured `preview` / `risk_level` /
`requester_id` fields, plus human-readable lines in the message body),
and the callback adapter forwards all three instead of dropping them, so
the approver decides on what will change, how risky it is, and who is
asking. Preview values on secret-named paths are redacted.

Examples (mock senders, executed): `typescript/examples/tools/policy/approval-channels-demo.ts`,
`python/examples/native/policy/approval_channels_demo.py`, notebook
`docs/notebooks/22_approval_channels.ipynb`.

## See Also

- [Policy and Lifecycle](POLICY_AND_LIFECYCLE.md), risk levels, HITL quarantine, execution gates, migration to 0.2.0
- Runnable demos (no API keys): `typescript/examples/tools/policy/approval-modes-demo.ts`, `python/examples/native/policy/approval_modes_demo.py`
- Provider examples: `typescript/examples/tools/postgres/postgres-with-approval.ts`, `typescript/examples/tools/github/github-with-approval.ts`
