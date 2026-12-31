---
name: stripe
description: "Governed Stripe write tools — every call is risk-classified and approval-gated before it runs."
version: "1.0.0"
license: "MIT"
metadata:
  category: "Provider"
  difficulty: "intermediate"
  apply-to: "stripe_create_refund stripe_cancel_subscription stripe_void_invoice stripe_create_invoice stripe_update_customer stripe_delete_customer"
  author: "Matimo"
  tags: "stripe,governed-writes,approval"
---

# Stripe

Stripe governed write tools for Matimo — refunds, invoices, subscriptions and customers, each approval-gated.

## Authentication

Set `MATIMO_STRIPE_API_KEY` to a Stripe secret key (use a restricted key with only the permissions these tools need, and a test-mode key while evaluating). Amounts are in the smallest currency unit (cents for USD).

## Tools

| Tool | Method | Risk | Approval |
|---|---|---|---|
| `stripe_create_refund` | POST | critical | yes |
| `stripe_cancel_subscription` | DELETE | high | yes |
| `stripe_void_invoice` | POST | high | yes |
| `stripe_create_invoice` | POST | high | yes |
| `stripe_update_customer` | POST | medium | yes |
| `stripe_delete_customer` | DELETE | critical | yes |

## Governance

Every tool declares `requires_approval: true`. With no `onApproval`
callback wired, calls fail closed. Money-moving and destructive tools
are `high`/`critical` risk; routine record writes are `medium`.
