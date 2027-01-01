/**
 * OpenTelemetry audit sink — Matimo events as spans.
 *
 * `OtelAuditSink` is an `AuditSink` (see audit-sink.ts) that turns every
 * governance event into one span on a tracer you supply, so approvals,
 * denials, quarantines and executions show up in the same trace backend as
 * the rest of the agent. It depends on no OpenTelemetry package: the tracer
 * and span are structural interfaces matching `@opentelemetry/api`, so the
 * real API tracer works as-is and tests can pass a fake.
 *
 * ```typescript
 * import { trace } from '@opentelemetry/api';
 * const matimo = await MatimoInstance.init({
 *   auditSink: new OtelAuditSink(trace.getTracer('matimo')),
 * });
 * ```
 *
 * Span names are `matimo.<event type>` (e.g. `matimo.tool:executed`).
 * Attributes follow the OpenTelemetry GenAI semantic conventions where one
 * exists (`gen_ai.tool.name`, `error.type`) and `matimo.*` otherwise.
 * Only scalar fields become attributes, and secret-named keys are redacted
 * before anything reaches the span.
 *
 * The event→span mapping is shared with the Python SDK
 * (conformance/audit/evidence-otel.json).
 */

import { isSecretKey, REDACTED } from './audit-sink.js';
import type { AuditSink } from './audit-sink.js';
import type { MatimoEvent } from './events.js';

/** The slice of an OpenTelemetry span this sink uses. */
export interface OtelSpanLike {
  setAttribute(key: string, value: string | number | boolean): void;
  setStatus?(status: { code: number; message?: string }): void;
  end(): void;
}

/** The slice of an OpenTelemetry tracer this sink uses. */
export interface OtelTracerLike {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> }
  ): OtelSpanLike;
}

export interface OtelSpanData {
  name: string;
  attributes: Record<string, string | number | boolean>;
  /** 'error' for failed, denied, rejected and revoked events. */
  status: 'ok' | 'error';
}

/** Event field → span attribute. Both camelCase (TS) and snake_case (Python) keys map. */
const ATTRIBUTE_MAP: ReadonlyArray<readonly [string, string, string]> = [
  // [camelCase field, snake_case field, attribute]
  ['toolName', 'tool_name', 'gen_ai.tool.name'],
  ['skillName', 'skill_name', 'matimo.skill.name'],
  ['agentId', 'agent_id', 'matimo.agent.id'],
  ['traceId', 'trace_id', 'matimo.trace_id'],
  ['durationMs', 'duration_ms', 'matimo.duration_ms'],
  ['success', 'success', 'matimo.success'],
  ['riskLevel', 'risk_level', 'matimo.risk_level'],
  ['errorCode', 'error_code', 'error.type'],
  ['approvedBy', 'approved_by', 'matimo.approved_by'],
  ['source', 'source', 'matimo.source'],
  ['environment', 'environment', 'matimo.environment'],
  ['loaded', 'loaded', 'matimo.tools.loaded'],
  ['removed', 'removed', 'matimo.tools.removed'],
];

const ERROR_EVENT_TYPES = new Set([
  'tool:execution_failed',
  'tool:execution_denied',
  'tool:approval_denied',
  'tool:quarantine_rejected',
  'tool:rejected',
  'tool:revoked',
]);

/** Map one audit event to span name, attributes and status (pure). */
export function eventToSpan(event: MatimoEvent | Record<string, unknown>): OtelSpanData {
  const record = event as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : 'unknown';
  const attributes: Record<string, string | number | boolean> = {
    'matimo.event.type': type,
  };
  for (const [camel, snake, attribute] of ATTRIBUTE_MAP) {
    const value = record[camel] ?? record[snake];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      attributes[attribute] = typeof value === 'string' && isSecretKey(camel) ? REDACTED : value;
    }
  }
  const failed = ERROR_EVENT_TYPES.has(type) || record.success === false;
  return { name: `matimo.${type}`, attributes, status: failed ? 'error' : 'ok' };
}

/** Audit sink emitting one OpenTelemetry span per Matimo event. */
export class OtelAuditSink implements AuditSink {
  readonly #tracer: OtelTracerLike;

  constructor(tracer: OtelTracerLike) {
    this.#tracer = tracer;
  }

  write(event: MatimoEvent): void {
    const { name, attributes, status } = eventToSpan(event);
    const span = this.#tracer.startSpan(name, { attributes });
    try {
      // SpanStatusCode: OK = 1, ERROR = 2 (@opentelemetry/api).
      span.setStatus?.({ code: status === 'error' ? 2 : 1 });
    } finally {
      span.end();
    }
  }
}
