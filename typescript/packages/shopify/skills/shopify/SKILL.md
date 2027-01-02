---
name: shopify
description: "Governed Shopify write tools — every call is risk-classified and approval-gated before it runs."
version: "1.0.0"
license: "MIT"
metadata:
  category: "Provider"
  difficulty: "intermediate"
  apply-to: "shopify_update_product shopify_delete_product shopify_cancel_order shopify_update_order shopify_adjust_inventory shopify_create_price_rule"
  author: "Matimo"
  tags: "shopify,governed-writes,approval"
---

# Shopify

Shopify governed write tools for Matimo — products, orders, inventory and discounts, each approval-gated.

## Authentication

Set `MATIMO_SHOPIFY_ACCESS_TOKEN` to a custom-app Admin API access token with write scopes for products, orders, inventory and price rules. Pass `shop_domain` (e.g. `my-store.myshopify.com`) on every call.

## Tools

| Tool | Method | Risk | Approval |
|---|---|---|---|
| `shopify_update_product` | PUT | medium | yes |
| `shopify_delete_product` | DELETE | critical | yes |
| `shopify_cancel_order` | POST | high | yes |
| `shopify_update_order` | PUT | medium | yes |
| `shopify_adjust_inventory` | POST | high | yes |
| `shopify_create_price_rule` | POST | high | yes |

## Governance

Every tool declares `requires_approval: true`. With no `onApproval`
callback wired, calls fail closed. Money-moving and destructive tools
are `high`/`critical` risk; routine record writes are `medium`.
