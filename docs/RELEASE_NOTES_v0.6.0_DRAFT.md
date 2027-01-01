# v0.6.0 release notes (draft)

Fold this into `docs/RELEASES.md` and `website/src/content/docs/docs/releases.md` when the release is cut; delete this draft file in the same change.

## v0.6.0 (TypeScript and Python) - Governed Writes, Shadow Mode and Policy Simulation (DRAFT - UNRELEASED)

> **Release**: Draft notes for the `release/v0.6.0` branch. Nothing here is published yet; each item lands only when its pull request merges, and the release waits for the dependency audit gate, including the Python `pillow` finding (CVE-2026-137940), which is being waited out for its fixed release rather than ignored.

**Released**: Not yet
**Scope**: `typescript/` - every package `0.5.0` → `0.6.0`. `python/` - every package `0.5.0` → `0.6.0`; provider packages require `matimo-core>=0.6.0,<0.7.0`. There is no 0.5.1: the queued 0.5.1 work ships as 0.6.0 because it includes behaviour changes.
**Severity**: 🔴 **Minor bump with behaviour changes** - medium writes are gated by default and arguments are validated before approval.

---

### ⚠️ **Behaviour changes**

- Medium-or-above risk writes require approval by default in secure mode; medium writes previously ran unasked (#249, draft)
- Editing an agent-created tool after approval voids that approval on reload (#249, draft)
- Tool arguments are validated before approval and execution (#253)

### ✨ **New**

- Shadow/observe enforcement mode with redacted decision records (#257)
- Policy simulator replay for recorded calls, never executing (#256)
- Refunds/support/finance/exports policy packs (#258); diff preview and undo compensating actions (#259); agent preflight can-I API (#260)
- Approver routing/SLA/escalation, Slack approval handler (mock-verified, not live-tested) and MCP client governance (#252)
- Stripe, Shopify, Zendesk and Salesforce governed write tools (mock-verified, not live-tested) (#254)
- `matimo demo` zero-credential command (#250) and `matimo doctor` checks (#255, draft)
- Audit chain head anchoring against tail truncation (#251, draft)
- Runnable examples and Colab notebooks (#247); real-run README demo GIFs (#245)

### 🐛 **Fixes**

- Web tool response size reported in bytes (#243, thanks @5hivanshu); Slack provider definition tests (#244, thanks @sws168)
- Dependency audit gate cleared except the `pillow` wait above (#246)

---
