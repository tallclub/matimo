import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonlFileSink } from '../../../src/policy/audit-sink';
import type { AuditLogEntry } from '../../../src/policy/audit-sink';
import {
  buildEvidenceBundle,
  evidenceToCsv,
  exportEvidenceBundle,
  readAuditLog,
  verifyEvidenceBundle,
} from '../../../src/policy/evidence';
import type { EvidenceBundle } from '../../../src/policy/evidence';
import { OtelAuditSink, eventToSpan } from '../../../src/policy/otel';
import type { OtelSpanLike } from '../../../src/policy/otel';

/**
 * Evidence bundle + OpenTelemetry span mapping come from
 * conformance/audit/evidence-otel.json, which the Python SDK asserts too.
 */
const spec = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/audit/evidence-otel.json'),
    'utf8'
  )
) as {
  entries: AuditLogEntry[];
  exportedAt: string;
  metadata: Record<string, unknown>;
  expectedBundle: EvidenceBundle;
  expectedCsv: string;
  spanCases: {
    event: Record<string, unknown>;
    expected: { name: string; attributes: Record<string, unknown>; status: string };
  }[];
};

function bundle(): EvidenceBundle {
  return buildEvidenceBundle(
    structuredClone(spec.entries),
    { valid: true, entries: 3, headHash: '0'.repeat(64), anchored: false },
    {
      exportedAt: spec.exportedAt,
      metadata: structuredClone(spec.metadata),
    }
  );
}

describe('evidence bundle', () => {
  it('matches the conformance fixture', () => {
    expect(bundle()).toEqual(spec.expectedBundle);
    expect(bundle().metadata.apiKey).toBe('[REDACTED]');
    expect(verifyEvidenceBundle(bundle())).toEqual({ valid: true, entries: 3 });
  });

  it('CSV matches the conformance fixture', () => {
    expect(evidenceToCsv(bundle())).toBe(spec.expectedCsv);
  });

  it('exports and verifies a real audit log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-evidence-'));
    const log = path.join(dir, 'audit.jsonl');
    const sink = new JsonlFileSink(log);
    sink.write({
      type: 'tool:executed',
      toolName: 'read',
      traceId: 't-1',
      durationMs: 3,
      success: true,
      riskLevel: 'low',
      timestamp: '2026-09-30T10:00:00.000Z',
    });
    sink.write({
      type: 'tool:approval_denied',
      toolName: 'edit',
      reason: 'no',
      timestamp: '2026-09-30T10:00:01.000Z',
    });
    const out = path.join(dir, 'nested', 'evidence.json');
    const exported = exportEvidenceBundle(log, out, { metadata: { ticket: 'SEC-1' } });
    expect(exported.verification).toMatchObject({ valid: true, entries: 2, anchored: true, anchorEntries: 2 });
    expect(exported.summary.tools).toEqual(['edit', 'read']);
    expect(verifyEvidenceBundle(out)).toEqual({ valid: true, entries: 2 });
    expect(readAuditLog(log)).toEqual(exported.entries);
  });

  it('detects tampering with entries, summary, metadata, seq and prevHash', () => {
    const tamperedEntry = bundle();
    (tamperedEntry.entries[0].event as Record<string, unknown>).toolName = 'other_tool';
    expect(verifyEvidenceBundle(tamperedEntry).reason).toBe('hash does not match the entry');

    const tamperedSummary = bundle();
    tamperedSummary.summary.tools = ['forged'];
    expect(verifyEvidenceBundle(tamperedSummary).reason).toBe('summary does not match the entries');

    const tamperedMetadata = bundle();
    tamperedMetadata.metadata.exporter = 'forged';
    expect(verifyEvidenceBundle(tamperedMetadata).reason).toBe(
      'bundleHash does not match the bundle'
    );

    const tamperedSeq = bundle();
    tamperedSeq.entries[1].seq = 9;
    expect(verifyEvidenceBundle(tamperedSeq).reason).toBe('expected seq 2, got 9');

    const tamperedPrev = bundle();
    tamperedPrev.entries[1].prevHash = 'f'.repeat(64);
    expect(verifyEvidenceBundle(tamperedPrev).reason).toBe(
      'prevHash does not match the previous entry'
    );

    const wrongFormat = bundle();
    (wrongFormat as { format: string }).format = 'other/9';
    expect(verifyEvidenceBundle(wrongFormat).reason).toBe('unknown format other/9');
  });

  it('exports a broken log with the verification recorded', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-evidence-'));
    const log = path.join(dir, 'audit.jsonl');
    new JsonlFileSink(log).write({
      type: 'policy:reloaded',
      timestamp: '2026-09-30T10:00:00.000Z',
    });
    fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace('policy:reloaded', 'tool:executed'));
    const exported = exportEvidenceBundle(log, path.join(dir, 'evidence.json'));
    expect(exported.verification.valid).toBe(false);
    expect(exported.verification.line).toBe(1);
    expect(verifyEvidenceBundle(exported).valid).toBe(false);
  });

  it('fails verification when the recorded verification is invalid, even with a valid chain', () => {
    // Anchor mismatch / truncation case: the bundled entries chain
    // cleanly and bundleHash is recomputed over the whole document,
    // but the exporter recorded that the log did not verify. That
    // recorded result must not be upgraded to valid by recomputation.
    const recordedInvalid = buildEvidenceBundle(structuredClone(spec.entries), {
      valid: false,
      entries: 2,
      headHash: '0'.repeat(64),
      anchored: false,
      anchorEntries: 3,
      reason: 'audit log is shorter than its anchor (tail truncated)',
    });
    const result = verifyEvidenceBundle(recordedInvalid);
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('recorded verification is invalid');
    expect(result.reason).toContain('tail truncated');

    // Tamper variant: flip a valid bundle to invalid and recompute the
    // bundle hash (buildEvidenceBundle does), still must fail.
    const flipped = buildEvidenceBundle(structuredClone(spec.entries), {
      valid: false,
      entries: 3,
      headHash: '0'.repeat(64),
      anchored: false,
    });
    expect(verifyEvidenceBundle(flipped).valid).toBe(false);
  });

  it('handles empty and malformed logs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-evidence-'));
    const log = path.join(dir, 'audit.jsonl');
    fs.writeFileSync(log, '\n');
    const exported = exportEvidenceBundle(log, path.join(dir, 'evidence.json'));
    expect(exported.summary.entries).toBe(0);
    expect(exported.summary.chainHead).toBe('0'.repeat(64));
    expect(exported.summary.firstTimestamp).toBeUndefined();
    expect(verifyEvidenceBundle(exported).valid).toBe(true);

    fs.writeFileSync(log, 'not json\n');
    expect(() => exportEvidenceBundle(log, path.join(dir, 'evidence.json'))).toThrow(
      'line 1 is not valid JSON'
    );

    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{nope');
    expect(verifyEvidenceBundle(bad)).toEqual({
      valid: false,
      entries: 0,
      reason: 'not valid JSON',
    });
  });
});

describe('OpenTelemetry sink', () => {
  it('span mapping matches the conformance fixture', () => {
    for (const spanCase of spec.spanCases) {
      expect(eventToSpan(spanCase.event)).toEqual(spanCase.expected);
    }
  });

  it('emits one span per event with status, and ends it', () => {
    const spans: {
      name: string;
      attributes?: Record<string, unknown>;
      status?: number;
      ended: boolean;
    }[] = [];
    const tracer = {
      startSpan(
        name: string,
        options?: { attributes?: Record<string, string | number | boolean> }
      ): OtelSpanLike {
        const record = {
          name,
          attributes: options?.attributes,
          status: undefined as number | undefined,
          ended: false,
        };
        spans.push(record);
        return {
          setAttribute: () => undefined,
          setStatus: (status) => {
            record.status = status.code;
          },
          end: () => {
            record.ended = true;
          },
        };
      },
    };
    const sink = new OtelAuditSink(tracer);
    sink.write(spec.spanCases[0].event as never);
    sink.write(spec.spanCases[2].event as never);
    expect(spans.map((s) => s.name)).toEqual([
      'matimo.tool:executed',
      'matimo.tool:approval_denied',
    ]);
    expect(spans[0].attributes?.['gen_ai.tool.name']).toBe('slack_send_message');
    expect(spans.map((s) => s.status)).toEqual([1, 2]);
    expect(spans.every((s) => s.ended)).toBe(true);
  });

  it('works with a span that has no setStatus, skips non-scalars, unknown type', () => {
    let ended = false;
    const sink = new OtelAuditSink({
      startSpan: () => ({
        setAttribute: () => undefined,
        end: () => {
          ended = true;
        },
      }),
    });
    sink.write({ type: 'policy:reloaded', timestamp: '2026-09-30T10:00:00.000Z' });
    expect(ended).toBe(true);

    const data = eventToSpan({
      type: 'tool:executed',
      toolName: 'read',
      success: false,
      violations: [{ rule: 'x' }],
      timestamp: '2026-09-30T10:00:00.000Z',
    });
    expect(data.status).toBe('error');
    expect(data.attributes['matimo.violations']).toBeUndefined();
    expect(eventToSpan({ nope: 1 }).name).toBe('matimo.unknown');
  });
});
