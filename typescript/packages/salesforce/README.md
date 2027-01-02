# @matimo/salesforce - Salesforce Governed Write Tools for Matimo

Salesforce governed write tools for Matimo, records, tasks and opportunities, each approval-gated.

Every tool in this package is a **write** with an explicit `risk:` level
and `requires_approval: true`: the policy engine holds each call for your
`onApproval` callback before anything reaches Salesforce. Hosts that want
routine writes to flow can pre-approve trusted patterns
(`MATIMO_APPROVED_PATTERNS`), the default here is ask-first.

## Installation

```bash
npm install @matimo/salesforce
# or
pip install matimo-salesforce
```

## Setup

Set `MATIMO_SALESFORCE_ACCESS_TOKEN` to a Salesforce OAuth access token. Pass `instance`, your My Domain host without `.salesforce.com` (e.g. `acme.my` for acme.my.salesforce.com, or `acme--uat.sandbox.my` for a sandbox), on every call. Generic record tools take `fields_json`: a JSON object string of field API names to values.

Host pinning: `instance` must be a single DNS label, optionally followed by a My Domain suffix (`.my`, `.sandbox.my`), and every request is pinned to `*.salesforce.com` (`pattern` + `allowed_hosts` in each tool YAML), so an agent-supplied value cannot redirect the access token to another host.

No credentials are stored in this package; the token is read from the
environment at call time.

## Tools (6)

| Tool | Method | Risk | Approval | What it does |
|---|---|---|---|---|
| `salesforce_create_record` | POST | medium | yes | Create a record of any sObject type from a JSON fields object. |
| `salesforce_update_record` | PATCH | medium | yes | Update fields on an existing record. |
| `salesforce_upsert_record` | PATCH | high | yes | Create or update a record by external id. |
| `salesforce_delete_record` | DELETE | critical | yes | Delete a record (moves it to the recycle bin). |
| `salesforce_create_task` | POST | medium | yes | Create a follow-up Task, optionally linked to a record. |
| `salesforce_update_opportunity` | PATCH | high | yes | Update an opportunity stage, amount or close date. |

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

API reference: https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/
