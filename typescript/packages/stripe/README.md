# @matimo/stripe - Stripe Governed Write Tools for Matimo

Stripe governed write tools for Matimo — refunds, invoices, subscriptions and customers, each approval-gated.

Every tool in this package is a **write** with an explicit `risk:` level
and `requires_approval: true`: the policy engine holds each call for your
`onApproval` callback before anything reaches Stripe. Hosts that want
routine writes to flow can pre-approve trusted patterns
(`MATIMO_APPROVED_PATTERNS`) — the default here is ask-first.

## Installation

```bash
npm install @matimo/stripe
# or
pip install matimo-stripe
```

## Setup

Set `MATIMO_STRIPE_API_KEY` to a Stripe secret key (use a restricted key with only the permissions these tools need, and a test-mode key while evaluating). Amounts are in the smallest currency unit (cents for USD).

Host pinning: every request is pinned to `api.stripe.com` (`allowed_hosts` in each tool YAML), so the API key is never sent to another host.

No credentials are stored in this package; the token is read from the
environment at call time.

## Tools (6)

| Tool | Method | Risk | Approval | What it does |
|---|---|---|---|---|
| `stripe_create_refund` | POST | critical | yes | Refund a charge or payment intent. |
| `stripe_cancel_subscription` | DELETE | high | yes | Cancel a subscription immediately. |
| `stripe_void_invoice` | POST | high | yes | Void a finalized invoice so it can no longer be paid. |
| `stripe_create_invoice` | POST | high | yes | Create a draft invoice for a customer. |
| `stripe_update_customer` | POST | medium | yes | Update a customer record (email, name, description, invoice prefix). |
| `stripe_delete_customer` | DELETE | critical | yes | Permanently delete a customer and cancel their subscriptions. |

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

API reference: https://docs.stripe.com/api
