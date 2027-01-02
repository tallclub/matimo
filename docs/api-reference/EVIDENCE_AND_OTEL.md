# Evidence export and OpenTelemetry

Matimo's audit log is a hash-chained JSONL file (`JsonlFileSink`). Two
features build on it, in both SDKs with the same format
(`conformance/audit/evidence-otel.json`):

- **Evidence export**, package the log into one JSON bundle an auditor can
  check without Matimo installed. Not tamper-proof on its own: see the
  anchoring/signing note below.
- **OpenTelemetry sink**, emit every governance event as a span, so
  approvals, denials and executions land in your existing trace backend.

## Evidence bundle

```typescript
import { exportEvidenceBundle, verifyEvidenceBundle, evidenceToCsv } from '@matimo/core';

const bundle = exportEvidenceBundle('audit.jsonl', 'evidence.json', {
  metadata: { exporter: 'ops', ticket: 'SEC-1' }, // secret-named keys are redacted
});
verifyEvidenceBundle('evidence.json'); // { valid: true, entries: 128 }
evidenceToCsv(bundle); // seq,timestamp,type,tool,risk,success,hash
```

```python
from matimo import export_evidence_bundle, verify_evidence_bundle, evidence_to_csv

bundle = export_evidence_bundle("audit.jsonl", "evidence.json",
                                metadata={"exporter": "ops", "ticket": "SEC-1"})
verify_evidence_bundle("evidence.json")  # EvidenceBundleVerification(valid=True, entries=128)
evidence_to_csv(bundle)
```

The bundle (`format: "matimo-evidence/1"`) contains the entries, the chain
verification result at export time, a summary (entry count, chain head,
event-type counts, tools, first/last timestamp) and `bundleHash`, a SHA-256
over the canonical JSON of everything else. Verification recomputes the
hash chain, the summary and the bundle hash, so an edit that does not
recompute the hashes is detected. A bundle exported by either SDK
verifies in the other.

A log whose chain is already broken still exports, with
`verification.valid: false` and the first bad line recorded, evidence of
tampering is still evidence. A line that is not JSON cannot be bundled and
throws/raises. Verifying such a bundle fails with
`recorded verification is invalid`: recomputing the chain never upgrades a
recorded invalid result (for example an anchor mismatch or tail
truncation, where the bundled entries chain cleanly) to valid.

**Not tamper-proof.** The chain and `bundleHash` are unkeyed SHA-256:
anyone who can edit the bundle can recompute the entry hashes, the summary
and `bundleHash`, and verification will pass. The bundle is tamper-evident
only against a hash anchored or signed outside the bundle. To get evidence
against the bundle holder, sign `bundleHash` (or the chain head) with a key
they do not control and/or anchor it externally, a timestamping service,
WORM/object-lock storage, or a transparency log, at export time, and
verify against that anchor. Without an external anchor, verification only
catches edits that did not recompute the hashes. It also cannot show
entries were not deleted from the *end* of the log before export (tail
truncation); an externally anchored chain head is what covers that too.

## OpenTelemetry

`OtelAuditSink` is an audit sink: pass it where you would pass
`JsonlFileSink`, or fan out to both from `onEvent`/`on_event`.

```typescript
import { trace } from '@opentelemetry/api';
import { MatimoInstance, OtelAuditSink } from '@matimo/core';

const matimo = await MatimoInstance.init({
  auditSink: new OtelAuditSink(trace.getTracer('matimo')),
});
```

```python
from opentelemetry import trace
from matimo import Matimo, OtelAuditSink

matimo = await Matimo.init(audit_sink=OtelAuditSink(trace.get_tracer("matimo")))
```

No OpenTelemetry package is added as a dependency: the sink is typed
structurally (TypeScript) / duck-typed (Python) against the OpenTelemetry
API, so your tracer works as-is. In Python, span status is set when
`opentelemetry-api` is installed; otherwise the outcome is still in the
attributes.

One span per event, named `matimo.<event type>` (for example
`matimo.tool:executed`, `matimo.tool:approval_denied`). Status is `error`
for failed, denied, rejected and revoked events and for executions with
`success: false`. Attributes use the GenAI semantic conventions where one
exists, `matimo.*` otherwise:

| Attribute | Source |
|---|---|
| `matimo.event.type` | event type |
| `gen_ai.tool.name` | tool name |
| `matimo.agent.id`, `matimo.trace_id` | agent / trace correlation |
| `matimo.duration_ms`, `matimo.success`, `matimo.risk_level` | execution outcome |
| `error.type` | Matimo error code on failures |
| `matimo.approved_by`, `matimo.skill.name`, `matimo.source`, `matimo.environment` | lifecycle events |
| `matimo.tools.loaded`, `matimo.tools.removed` | reload events |

Only scalar fields become attributes, and secret-named keys are redacted
before anything reaches a span. Spans are instantaneous (created and ended
per event); they mark that a governance decision happened, not its duration,
`matimo.duration_ms` carries the tool's own runtime.

Runnable examples (in-memory fake tracer, labelled; no collector or keys):
`python/examples/native/policy/evidence_otel_demo.py` (`make evidence-otel`)
and `typescript/examples/tools/policy/evidence-otel-demo.ts`
(`pnpm policy:evidence`). Colab: `docs/notebooks/24_evidence_and_otel.ipynb`.
