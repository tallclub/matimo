---
name: zendesk
description: "Governed Zendesk write tools, every call is risk-classified and approval-gated before it runs."
version: "1.0.0"
license: "MIT"
metadata:
  category: "Provider"
  difficulty: "intermediate"
  apply-to: "zendesk_create_ticket zendesk_update_ticket zendesk_add_ticket_comment zendesk_delete_ticket zendesk_create_user zendesk_update_user"
  author: "Matimo"
  tags: "zendesk,governed-writes,approval"
---

# Zendesk

Zendesk governed write tools for Matimo, tickets and users, each approval-gated.

## Authentication

Set `MATIMO_ZENDESK_ACCESS_TOKEN` to a Zendesk OAuth access token with write scope. Pass `subdomain` (the part before `.zendesk.com`) on every call.

## Tools

| Tool | Method | Risk | Approval |
|---|---|---|---|
| `zendesk_create_ticket` | POST | medium | yes |
| `zendesk_update_ticket` | PUT | medium | yes |
| `zendesk_add_ticket_comment` | PUT | medium | yes |
| `zendesk_delete_ticket` | DELETE | critical | yes |
| `zendesk_create_user` | POST | medium | yes |
| `zendesk_update_user` | PUT | high | yes |

## Governance

Every tool declares `requires_approval: true`. With no `onApproval`
callback wired, calls fail closed. Money-moving and destructive tools
are `high`/`critical` risk; routine record writes are `medium`.
