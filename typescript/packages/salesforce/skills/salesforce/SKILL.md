---
name: salesforce
description: "Governed Salesforce write tools, every call is risk-classified and approval-gated before it runs."
version: "1.0.0"
license: "MIT"
metadata:
  category: "Provider"
  difficulty: "intermediate"
  apply-to: "salesforce_create_record salesforce_update_record salesforce_upsert_record salesforce_delete_record salesforce_create_task salesforce_update_opportunity"
  author: "Matimo"
  tags: "salesforce,governed-writes,approval"
---

# Salesforce

Salesforce governed write tools for Matimo, records, tasks and opportunities, each approval-gated.

## Authentication

Set `MATIMO_SALESFORCE_ACCESS_TOKEN` to a Salesforce OAuth access token. Pass `instance`, your My Domain host without `.salesforce.com` (e.g. `acme.my` for acme.my.salesforce.com, or `acme--uat.sandbox.my` for a sandbox), on every call. Generic record tools take `fields_json`: a JSON object string of field API names to values.

## Tools

| Tool | Method | Risk | Approval |
|---|---|---|---|
| `salesforce_create_record` | POST | medium | yes |
| `salesforce_update_record` | PATCH | medium | yes |
| `salesforce_upsert_record` | PATCH | high | yes |
| `salesforce_delete_record` | DELETE | critical | yes |
| `salesforce_create_task` | POST | medium | yes |
| `salesforce_update_opportunity` | PATCH | high | yes |

## Governance

Every tool declares `requires_approval: true`. With no `onApproval`
callback wired, calls fail closed. Money-moving and destructive tools
are `high`/`critical` risk; routine record writes are `medium`.
