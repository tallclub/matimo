# @matimo/shopify - Shopify Governed Write Tools for Matimo

Shopify governed write tools for Matimo — products, orders, inventory and discounts, each approval-gated.

Every tool in this package is a **write** with an explicit `risk:` level
and `requires_approval: true`: the policy engine holds each call for your
`onApproval` callback before anything reaches Shopify. Hosts that want
routine writes to flow can pre-approve trusted patterns
(`MATIMO_APPROVED_PATTERNS`) — the default here is ask-first.

## Installation

```bash
npm install @matimo/shopify
# or
pip install matimo-shopify
```

## Setup

Set `MATIMO_SHOPIFY_ACCESS_TOKEN` to a custom-app Admin API access token with write scopes for products, orders, inventory and price rules. Pass `shop_domain` (e.g. `my-store.myshopify.com`) on every call.

Host pinning: `shop_domain` must be a `*.myshopify.com` host and every request is pinned to `*.myshopify.com` (`pattern` + `allowed_hosts` in each tool YAML), so an agent-supplied value cannot redirect the access token to another host.

No credentials are stored in this package; the token is read from the
environment at call time.

## Tools (6)

| Tool | Method | Risk | Approval | What it does |
|---|---|---|---|---|
| `shopify_update_product` | PUT | medium | yes | Update a product title, status or tags. |
| `shopify_delete_product` | DELETE | critical | yes | Permanently delete a product from the store. |
| `shopify_cancel_order` | POST | high | yes | Cancel an order. |
| `shopify_update_order` | PUT | medium | yes | Update an order note or tags. |
| `shopify_adjust_inventory` | POST | high | yes | Adjust available inventory for an item at a location by a signed amount. |
| `shopify_create_price_rule` | POST | high | yes | Create a discount price rule. |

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

API reference: https://shopify.dev/docs/api/admin-rest
