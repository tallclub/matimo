/**
 * ============================================================================
 * EVIDENCE EXPORT + OPENTELEMETRY — hand an auditor a bundle they can verify
 * ============================================================================
 *
 * 1. Governance events go to two sinks at once: the hash-chained JSONL audit
 *    log (durable record) and OtelAuditSink (one span per event).
 * 2. exportEvidenceBundle packages the log into one JSON document:
 *    entries, chain verification, summary, bundle hash.
 * 3. verifyEvidenceBundle recomputes everything — edit one entry in the
 *    exported file without recomputing the hashes and verification fails,
 *    no Matimo install needed to check. Not tamper-proof: the hashes are
 *    unkeyed, so anyone can edit and recompute them; it is tamper-evident
 *    only against a bundleHash signed/anchored outside the bundle.
 * 4. evidenceToCsv gives the same entries as a spreadsheet-ready table.
 *
 * The tracer here is a tiny in-memory fake (labelled) so the example runs
 * with no collector. In production pass the real one:
 *
 *   import { trace } from '@opentelemetry/api';
 *   auditSink: new OtelAuditSink(trace.getTracer('matimo'))
 *
 * No API keys, no network. Mirrors evidence_otel_demo.py.
 *
 * Run: pnpm policy:evidence
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  JsonlFileSink,
  OtelAuditSink,
  evidenceToCsv,
  exportEvidenceBundle,
  verifyEvidenceBundle,
  type MatimoEvent,
  type OtelSpanLike,
} from '@matimo/core';

/** In-memory tracer stand-in — NOT OpenTelemetry, just records the calls. */
class FakeTracer {
  spans: { name: string; attributes: Record<string, unknown>; status?: number }[] = [];

  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> }
  ): OtelSpanLike {
    const record = {
      name,
      attributes: options?.attributes ?? {},
      status: undefined as number | undefined,
    };
    this.spans.push(record);
    return {
      setAttribute: () => undefined,
      setStatus: (status) => {
        record.status = status.code;
      },
      end: () => undefined,
    };
  }
}

const events: MatimoEvent[] = [
  {
    type: 'tool:approval_granted',
    toolName: 'stripe_create_refund',
    agentId: 'support-agent',
    timestamp: '2026-09-30T10:00:00.000Z',
  },
  {
    type: 'tool:executed',
    toolName: 'stripe_create_refund',
    agentId: 'support-agent',
    traceId: 'trace-1',
    durationMs: 42,
    success: true,
    riskLevel: 'high',
    timestamp: '2026-09-30T10:00:01.000Z',
  },
  {
    type: 'tool:approval_denied',
    toolName: 'github_delete_repo',
    agentId: 'support-agent',
    reason: 'approver declined',
    timestamp: '2026-09-30T10:00:02.000Z',
  },
];

function main(): void {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-evidence-'));
  try {
    const logFile = path.join(workDir, 'audit.jsonl');
    const fileSink = new JsonlFileSink(logFile);
    const tracer = new FakeTracer();
    const otelSink = new OtelAuditSink(tracer);

    console.log('1. Events → audit log + OpenTelemetry spans');
    for (const event of events) {
      fileSink.write(event);
      otelSink.write(event);
    }
    for (const span of tracer.spans) {
      console.log(
        `   span ${span.name.padEnd(28)} status=${span.status} ${JSON.stringify(span.attributes)}`
      );
    }

    console.log('\n2. Export the evidence bundle');
    const bundleFile = path.join(workDir, 'evidence.json');
    const bundle = exportEvidenceBundle(logFile, bundleFile, {
      metadata: { exporter: 'demo', ticket: 'SEC-1' },
    });
    console.log(`   summary: ${JSON.stringify(bundle.summary)}`);
    console.log(`   bundleHash: ${bundle.bundleHash}`);

    console.log('\n3. Verify it (as an auditor would, from the file alone)');
    console.log(`   ${JSON.stringify(verifyEvidenceBundle(bundleFile))}`);

    console.log('\n4. Edit one entry (hashes not recomputed) and verify again');
    const tampered = JSON.parse(fs.readFileSync(bundleFile, 'utf8')) as typeof bundle;
    (tampered.entries[1].event as Record<string, unknown>).toolName = 'stripe_create_payout';
    const tamperedFile = path.join(workDir, 'tampered.json');
    fs.writeFileSync(tamperedFile, JSON.stringify(tampered));
    console.log(`   ${JSON.stringify(verifyEvidenceBundle(tamperedFile))}`);

    console.log('\n5. The same entries as CSV');
    console.log(evidenceToCsv(bundle));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main();
