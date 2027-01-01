/**
 * Policy simulator / replay.
 *
 * Replays recorded tool calls against a candidate policy and reports, per
 * call, what the candidate policy *would* have done — allow it, require a
 * human approval, or block it — plus the diff against the decision that was
 * recorded at the time. It NEVER executes a tool, never asks a human, and
 * reads no environment variables: the same input always produces the same
 * report, in this SDK and in the Python SDK
 * (conformance/policy/policy-simulator.json).
 *
 * The gate order mirrors MatimoInstance.execute():
 *   1. unknown tool            → would_block (gate: unknown_tool)
 *   2. policy canExecute deny  → would_block (gate: policy)
 *   3. HITL quarantine         → would_require_approval (gate: hitl)
 *   4. per-call approval       → would_require_approval (gate: approval)
 *      (mandatory human approval, requires_approval / secure-mode default,
 *      or a destructive keyword in the scanned command/SQL content)
 *   5. otherwise               → would_allow (gate: none)
 *
 * Deliberately not modelled, because they are runtime state rather than
 * policy: MATIMO_AUTO_APPROVE / MATIMO_APPROVED_PATTERNS pre-approvals, the
 * approval manifest, HITL/approval callbacks and their answers, and
 * MATIMO_APPROVAL_SCAN_ALL_PARAMS (pass `scanAllParams: true` instead).
 * "would_require_approval" therefore means "a human decision or a
 * pre-approval would be needed", not "a human would say no".
 *
 * Input formats (parseRecordedCalls):
 *   - recorded calls, as a JSON array, a `{"calls": [...]}` object, one
 *     object, or JSONL (one object per line). Each call embeds its tool
 *     definition (`tool`) or names one (`toolName` / `tool_name`) to resolve
 *     against the `tools` option, and may carry `params`, `context`
 *     ({agentId, environment, roles}), `timestamp` and `recordedDecision`
 *     (would_allow | would_require_approval | would_block).
 *   - audit logs: JsonlFileSink lines (`{seq, prevHash, event, hash}`) or
 *     bare audit events, camelCase (TypeScript) or snake_case (Python).
 *     Audit events carry no params or tool definition, so tools must be
 *     supplied via `tools`, and keyword scanning cannot run for them.
 *     Approval/quarantine marker events annotate the next terminal event
 *     for the same tool instead of becoming calls of their own.
 */

import { ToolDefinitionSchema, type ToolDefinition } from '../core/schema.js';
import {
  DEFAULT_DESTRUCTIVE_KEYWORDS,
  definitionRequiresApproval,
  requiresMandatoryHumanApproval,
} from '../approval/approval-handler.js';
import { DefaultPolicyEngine } from './default-policy.js';
import { classifyExecutionRisk } from './risk-classifier.js';
import type {
  GovernanceMode,
  PolicyConfig,
  PolicyContext,
  PolicyEngine,
  RiskLevel,
} from './types.js';

/** What the candidate policy would have done with a recorded call. */
export type SimulationOutcome = 'would_allow' | 'would_require_approval' | 'would_block';

/** Which gate produced the outcome, in execute() order. */
export type SimulationGate = 'none' | 'policy' | 'hitl' | 'approval' | 'unknown_tool';

/** One recorded tool call to replay. */
export interface RecordedCall {
  /** Embedded tool definition. Takes precedence over `toolName` lookup. */
  tool?: ToolDefinition;
  /** Tool name, resolved against the `tools` option when `tool` is absent. */
  toolName?: string;
  /** Recorded call parameters (scanned for destructive keywords). */
  params?: Record<string, unknown>;
  /** Recorded caller context (environment, roles, agentId). */
  context?: PolicyContext;
  /** The decision recorded when the call originally ran, if known. */
  recordedDecision?: SimulationOutcome;
  /** When the call was recorded (carried through, never interpreted). */
  timestamp?: string;
}

export interface SimulationOptions {
  /** Candidate policy configuration. Ignored when `engine` is given. */
  policy?: PolicyConfig;
  /** Candidate policy engine, for custom PolicyEngine implementations. */
  engine?: PolicyEngine;
  /** Tool definitions recorded calls may reference by name. */
  tools?: ToolDefinition[] | Record<string, ToolDefinition>;
  /**
   * Governance mode for the approval default. Defaults to the candidate
   * policy's `governanceMode`, else 'secure' — as in execute().
   */
  governanceMode?: GovernanceMode;
  /**
   * Scan every string param for destructive keywords, as
   * MATIMO_APPROVAL_SCAN_ALL_PARAMS=true does at runtime. Default false:
   * only a command tool's `command` param and any `sql` param are scanned.
   */
  scanAllParams?: boolean;
}

export interface SimulationResult {
  /** 0-based position of the call in the input. */
  index: number;
  toolName: string;
  outcome: SimulationOutcome;
  gate: SimulationGate;
  reason: string;
  /** Execution risk of the tool, or null when the tool is unknown. */
  riskLevel: RiskLevel | null;
  recordedDecision: SimulationOutcome | null;
  /** True/false when a recorded decision exists, else null. */
  changed: boolean | null;
}

export interface SimulationSummary {
  total: number;
  wouldAllow: number;
  wouldRequireApproval: number;
  wouldBlock: number;
  changed: number;
  unchanged: number;
  withoutRecordedDecision: number;
}

export interface SimulationReport {
  results: SimulationResult[];
  summary: SimulationSummary;
}

/**
 * Replay recorded calls against a candidate policy. Pure: executes nothing,
 * asks nobody, reads no environment.
 */
export function simulatePolicy(
  calls: RecordedCall[],
  options: SimulationOptions = {}
): SimulationReport {
  const engine = options.engine ?? new DefaultPolicyEngine(options.policy);
  const governanceMode =
    options.governanceMode ??
    options.policy?.governanceMode ??
    (engine instanceof DefaultPolicyEngine ? engine.getConfig().governanceMode : undefined) ??
    'secure';
  const toolsByName = indexTools(options.tools);
  const scanAllParams = options.scanAllParams === true;

  const results = calls.map((call, index) =>
    simulateCall(call, index, engine, toolsByName, governanceMode, scanAllParams)
  );
  const summary: SimulationSummary = {
    total: results.length,
    wouldAllow: results.filter((r) => r.outcome === 'would_allow').length,
    wouldRequireApproval: results.filter((r) => r.outcome === 'would_require_approval').length,
    wouldBlock: results.filter((r) => r.outcome === 'would_block').length,
    changed: results.filter((r) => r.changed === true).length,
    unchanged: results.filter((r) => r.changed === false).length,
    withoutRecordedDecision: results.filter((r) => r.changed === null).length,
  };
  return { results, summary };
}

function simulateCall(
  call: RecordedCall,
  index: number,
  engine: PolicyEngine,
  toolsByName: Map<string, ToolDefinition>,
  governanceMode: GovernanceMode,
  scanAllParams: boolean
): SimulationResult {
  const toolName = call.tool?.name ?? call.toolName ?? '';
  const recordedDecision = call.recordedDecision ?? null;
  const finish = (
    outcome: SimulationOutcome,
    gate: SimulationGate,
    reason: string,
    riskLevel: RiskLevel | null
  ): SimulationResult => ({
    index,
    toolName,
    outcome,
    gate,
    reason,
    riskLevel,
    recordedDecision,
    changed: recordedDecision === null ? null : recordedDecision !== outcome,
  });

  const tool = call.tool ?? toolsByName.get(toolName);
  if (!tool) {
    return finish(
      'would_block',
      'unknown_tool',
      `Tool "${toolName}" not found in the supplied tool definitions`,
      null
    );
  }
  const riskLevel = classifyExecutionRisk(tool);
  const params = call.params ?? {};
  const decision = engine.canExecute(call.context ?? {}, tool);
  if (decision.allowed === false) {
    return finish('would_block', 'policy', decision.reason, decision.riskLevel ?? riskLevel);
  }
  if (decision.allowed === 'pending_approval') {
    return finish('would_require_approval', 'hitl', decision.reason, decision.riskLevel);
  }
  if (requiresMandatoryHumanApproval(tool.name, params)) {
    return finish(
      'would_require_approval',
      'approval',
      'Mandatory human approval: execute with a shell always needs a human decision',
      riskLevel
    );
  }
  if (definitionRequiresApproval(tool, governanceMode)) {
    return finish(
      'would_require_approval',
      'approval',
      'Tool definition requires approval (requires_approval or secure-mode default)',
      riskLevel
    );
  }
  const scanContent = approvalScanContent(tool, params, scanAllParams);
  if (scanContent !== undefined && containsDestructiveKeyword(scanContent)) {
    return finish(
      'would_require_approval',
      'approval',
      'Scanned content contains a destructive keyword',
      riskLevel
    );
  }
  return finish(
    'would_allow',
    'none',
    'Allowed by the candidate policy; no approval required',
    riskLevel
  );
}

/** The text scanned for destructive keywords, mirroring execute(). */
function approvalScanContent(
  tool: ToolDefinition,
  params: Record<string, unknown>,
  scanAllParams: boolean
): string | undefined {
  if (tool.execution.type === 'command' && typeof params.command === 'string') {
    return params.command;
  }
  if (typeof params.sql === 'string') {
    return params.sql;
  }
  if (scanAllParams) {
    const parts = Object.values(params).filter(
      (value): value is string => typeof value === 'string'
    );
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
  return undefined;
}

function containsDestructiveKeyword(content: string): boolean {
  const upper = content.toUpperCase();
  return DEFAULT_DESTRUCTIVE_KEYWORDS.some((keyword) => upper.includes(keyword));
}

function indexTools(
  tools: ToolDefinition[] | Record<string, ToolDefinition> | undefined
): Map<string, ToolDefinition> {
  const byName = new Map<string, ToolDefinition>();
  if (!tools) return byName;
  const list = Array.isArray(tools) ? tools : Object.values(tools);
  for (const tool of list) {
    if (byName.has(tool.name)) {
      throw new Error(`Duplicate tool definition for "${tool.name}"`);
    }
    byName.set(tool.name, tool);
  }
  return byName;
}

/**
 * The report as a plain object with snake_case keys — the canonical JSON
 * shape shared with the Python SDK (CLI `--json` output).
 */
export function serializeSimulationReport(report: SimulationReport): Record<string, unknown> {
  return {
    results: report.results.map((r) => ({
      index: r.index,
      tool_name: r.toolName,
      outcome: r.outcome,
      gate: r.gate,
      reason: r.reason,
      risk_level: r.riskLevel,
      recorded_decision: r.recordedDecision,
      changed: r.changed,
    })),
    summary: {
      total: report.summary.total,
      would_allow: report.summary.wouldAllow,
      would_require_approval: report.summary.wouldRequireApproval,
      would_block: report.summary.wouldBlock,
      changed: report.summary.changed,
      unchanged: report.summary.unchanged,
      without_recorded_decision: report.summary.withoutRecordedDecision,
    },
  };
}

/** Human-readable report. Byte-identical to the Python SDK's formatter. */
export function formatSimulationReport(report: SimulationReport): string {
  const s = report.summary;
  const lines = [
    `Policy simulation: ${s.total} call(s) — would_allow ${s.wouldAllow}, ` +
      `would_require_approval ${s.wouldRequireApproval}, would_block ${s.wouldBlock}; ` +
      `changed ${s.changed}, unchanged ${s.unchanged}, ` +
      `no recorded decision ${s.withoutRecordedDecision}`,
  ];
  for (const r of report.results) {
    const recorded =
      r.recordedDecision === null
        ? 'no recorded decision'
        : `recorded ${r.recordedDecision}${r.changed ? ', changed' : ''}`;
    lines.push(
      `#${r.index + 1} ${r.toolName}: ${r.outcome} (${recorded}, gate ${r.gate}) — ${r.reason}`
    );
  }
  return lines.join('\n');
}

// ─── Parsing ────────────────────────────────────────────────────────────────

const RECORDED_DECISION_ALIASES: Record<string, SimulationOutcome> = {
  would_allow: 'would_allow',
  allowed: 'would_allow',
  allow: 'would_allow',
  would_require_approval: 'would_require_approval',
  pending_approval: 'would_require_approval',
  approval_required: 'would_require_approval',
  would_block: 'would_block',
  blocked: 'would_block',
  denied: 'would_block',
  deny: 'would_block',
};

/**
 * Parse recorded calls (or an audit log) from text: a JSON array, a
 * `{"calls": [...]}` object, a single call/event object, or JSONL.
 * Throws an Error naming the offending entry on malformed input.
 */
export function parseRecordedCalls(text: string): RecordedCall[] {
  const items = parseItems(text, 'recorded calls');
  return itemsToCalls(items);
}

/**
 * Parse tool definitions from text: a JSON array of definitions, or an
 * object mapping tool name to definition.
 */
export function parseToolDefinitions(text: string): ToolDefinition[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid JSON in tool definitions: ${(err as Error).message}`);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed)
      ? Object.values(parsed)
      : undefined;
  if (!list) {
    throw new Error(
      'Tool definitions must be a JSON array or an object mapping name to definition'
    );
  }
  const tools = list.map((item, i) => parseToolDefinition(item, `Tool definition ${i + 1}`));
  indexTools(tools); // duplicate-name check, same error as simulatePolicy
  return tools;
}

function parseItems(text: string, label: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
    if (isRecord(parsed) && Array.isArray(parsed.calls)) return parsed.calls;
    if (isRecord(parsed)) return [parsed];
    throw new Error(`${label} must be a JSON array, object, or JSONL`);
  } catch (err) {
    if (err instanceof SyntaxError) {
      // Not one JSON document — try JSONL, one object per line.
      return trimmed
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line, i) => {
          try {
            return JSON.parse(line) as unknown;
          } catch (lineErr) {
            throw new Error(
              `Invalid JSON on line ${i + 1} of ${label}: ${(lineErr as Error).message}`
            );
          }
        });
    }
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseToolDefinition(value: unknown, label: string): ToolDefinition {
  const result = ToolDefinitionSchema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`${label} is not a valid tool definition: ${issues}`);
  }
  return result.data;
}

interface PendingAuditMarker {
  approval: boolean;
  environment?: string;
}

function itemsToCalls(items: unknown[]): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const pending = new Map<string, PendingAuditMarker>();
  items.forEach((item, i) => {
    const event = auditEventOf(item);
    if (event) {
      const call = auditEventToCall(event, pending);
      if (call) calls.push(call);
      return;
    }
    calls.push(parseRecordedCall(item, i));
  });
  return calls;
}

/** The audit event inside an item, or null when the item is a recorded call. */
function auditEventOf(item: unknown): Record<string, unknown> | null {
  if (!isRecord(item)) return null;
  if (
    isRecord(item.event) &&
    typeof item.event.type === 'string' &&
    item.event.type.includes(':')
  ) {
    return item.event;
  }
  if (typeof item.type === 'string' && item.type.includes(':')) {
    return item;
  }
  return null;
}

function auditEventToCall(
  event: Record<string, unknown>,
  pending: Map<string, PendingAuditMarker>
): RecordedCall | null {
  const toolName = stringField(event, 'toolName', 'tool_name');
  const type = event.type as string;
  if (!toolName) return null;
  const marker = pending.get(toolName);
  const context: PolicyContext = {};
  const agentId = stringField(event, 'agentId', 'agent_id');
  if (agentId) context.agentId = agentId;
  const environment =
    typeof event.environment === 'string' ? event.environment : marker?.environment;
  if (environment) context.environment = environment;
  const timestamp = typeof event.timestamp === 'string' ? event.timestamp : undefined;
  const terminal = (recordedDecision: SimulationOutcome): RecordedCall => {
    pending.delete(toolName);
    return { toolName, context, recordedDecision, timestamp };
  };

  switch (type) {
    case 'tool:approval_granted':
    case 'tool:quarantine_approved':
      pending.set(toolName, { approval: true, environment });
      return null;
    case 'tool:quarantined':
      pending.set(toolName, { approval: true, environment });
      return null;
    case 'tool:executed':
    case 'tool:execution_failed':
      // The call ran. A preceding approval/quarantine marker for the same
      // tool means a human decision was needed first.
      return terminal(marker?.approval ? 'would_require_approval' : 'would_allow');
    case 'tool:execution_denied':
      return terminal('would_block');
    case 'tool:approval_denied':
    case 'tool:quarantine_rejected':
      return terminal('would_require_approval');
    default:
      return null;
  }
}

function stringField(
  record: Record<string, unknown>,
  camel: string,
  snake: string
): string | undefined {
  const value = record[camel] ?? record[snake];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function parseRecordedCall(item: unknown, index: number): RecordedCall {
  const label = `Recorded call ${index + 1}`;
  if (!isRecord(item)) {
    throw new Error(`${label} must be an object`);
  }
  const call: RecordedCall = {};
  if (item.tool !== undefined) {
    call.tool = parseToolDefinition(item.tool, `${label} tool`);
  }
  const toolName = stringField(item, 'toolName', 'tool_name');
  if (toolName) call.toolName = toolName;
  if (!call.tool && !call.toolName) {
    throw new Error(`${label} needs a "tool" definition or a "toolName"`);
  }
  if (call.tool && call.toolName && call.tool.name !== call.toolName) {
    throw new Error(
      `${label} tool name "${call.tool.name}" does not match toolName "${call.toolName}"`
    );
  }
  if (item.params !== undefined) {
    if (!isRecord(item.params)) throw new Error(`${label} "params" must be an object`);
    call.params = item.params;
  }
  if (item.context !== undefined) {
    call.context = parseContext(item.context, label);
  }
  const recorded = item.recordedDecision ?? item.recorded_decision;
  if (recorded !== undefined && recorded !== null) {
    const outcome = typeof recorded === 'string' ? RECORDED_DECISION_ALIASES[recorded] : undefined;
    if (!outcome) {
      throw new Error(
        `${label} recordedDecision must be would_allow, would_require_approval, or would_block`
      );
    }
    call.recordedDecision = outcome;
  }
  if (typeof item.timestamp === 'string') call.timestamp = item.timestamp;
  return call;
}

function parseContext(value: unknown, label: string): PolicyContext {
  if (!isRecord(value)) throw new Error(`${label} "context" must be an object`);
  const context: PolicyContext = {};
  const agentId = stringField(value, 'agentId', 'agent_id');
  if (agentId) context.agentId = agentId;
  if (value.environment !== undefined) {
    if (typeof value.environment !== 'string') {
      throw new Error(`${label} context.environment must be a string`);
    }
    context.environment = value.environment;
  }
  if (value.roles !== undefined) {
    if (!Array.isArray(value.roles) || value.roles.some((r) => typeof r !== 'string')) {
      throw new Error(`${label} context.roles must be an array of strings`);
    }
    context.roles = value.roles as string[];
  }
  if (value.metadata !== undefined) {
    if (!isRecord(value.metadata)) throw new Error(`${label} context.metadata must be an object`);
    context.metadata = value.metadata;
  }
  return context;
}
