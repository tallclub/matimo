# @matimo/zendesk - Zendesk Governed Write Tools for Matimo

Zendesk governed write tools for Matimo, tickets and users, each approval-gated.

Every tool in this package is a **write** with an explicit `risk:` level
and `requires_approval: true`: the policy engine holds each call for your
`onApproval` callback before anything reaches Zendesk. Hosts that want
routine writes to flow can pre-approve trusted patterns
(`MATIMO_APPROVED_PATTERNS`), the default here is ask-first.

## Installation

```bash
npm install @matimo/zendesk
# or
pip install matimo-zendesk
```

## Setup

Set `MATIMO_ZENDESK_ACCESS_TOKEN` to a Zendesk OAuth access token with write scope. Pass `subdomain` (the part before `.zendesk.com`) on every call.

Host pinning: `subdomain` must be a single DNS label and every request is pinned to `*.zendesk.com` (`pattern` + `allowed_hosts` in each tool YAML), so an agent-supplied value cannot redirect the API token to another host.

No credentials are stored in this package; the token is read from the
environment at call time.

## Tools (6)

| Tool | Method | Risk | Approval | What it does |
|---|---|---|---|---|
| `zendesk_create_ticket` | POST | medium | yes | Create a support ticket. |
| `zendesk_update_ticket` | PUT | medium | yes | Update a ticket status or priority. |
| `zendesk_add_ticket_comment` | PUT | medium | yes | Add a comment to a ticket. |
| `zendesk_delete_ticket` | DELETE | critical | yes | Delete a ticket. |
| `zendesk_create_user` | POST | medium | yes | Create an end user. |
| `zendesk_update_user` | PUT | high | yes | Update a user (name, email, role, suspension). |

## Usage

```typescript
import { MatimoInstance } from '@matimo/core';

const matimo = await MatimoInstance.init({
  autoDiscover: true,
  onApproval: async (request) => {
    // Ask a human (Slack, email, admin UI). Return false to block.
    console.log('Approve?', request.toolName, request.params);
    return false;
  },
});
```

```python
from matimo import Matimo

async def approve(request):
    print("Approve?", request.tool_name, request.params)
    return False  # ask a human here

matimo = await Matimo.init(auto_discover=True, on_approval=approve)
```

API reference: https://developer.zendesk.com/api-reference/
