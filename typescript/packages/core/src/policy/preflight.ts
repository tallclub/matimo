/**
 * Agent Preflight API — "can I do this?" without doing it.
 *
 * `evaluatePreflight` is the pure decision core behind
 * `MatimoInstance.preflight()` / `canI()`. It mirrors the gate order of
 * `execute()` (tool lookup → policy → parameter sanity → quarantine /
 * approval) but never executes the tool and never asks an approver, so an
 * agent can check a call, show a human the diff, or pick the safe
 * alternative before committing to anything.
 *
 * The result is a plain JSON object with a stable, machine-readable shape —
 * identical on the wire in the TypeScript and Python SDKs (Python's
 * `PreflightResult.to_dict()` emits exactly these keys). Secret-named
 * parameter values are redacted in `diff` and `safeAlternative.params`.
 *
 * Mirrors: matimo/policy/preflight.py
 */

import type { ToolDefinition } from '../core/schema.js';
import type { PolicyDecision, RiskLevel } from './types.js';
import { isSecretKey, redactSecrets, REDACTED } from './audit-sink.js';

export type PreflightDecision = 'allow' | 'require_approval' | 'deny';

/**
 * Stable machine-readable outcome codes. Denial codes are shared with the
 * structured-denial vocabulary (`policy/denial.ts`); agents should branch
 * on `code`, never on the human-readable `reason`.
 */
export type PreflightCode =
  | 'allowed'
  | 'approval_required'
  | 'quarantine_approval_required'
  | 'limit_exceeded_requires_approval'
  | 'tool_not_found'
  | 'invalid_parameters'
  | 'tool_deprecated'
  | 'draft_tool_not_available'
  | 'insufficient_role'
  | 'policy_denied';

export interface PreflightDiffEntry {
  field: string;
  /** Current value (from `current`, or null when not supplied / absent). */
  from: unknown;
  /** Proposed value, redacted when the field names a secret. */
  to: unknown;
}

export interface PreflightSafeAlternative {
  kind: 'call' | 'approval' | 'action';
  description: string;
  /** For kind 'call': the tool to call instead. */
  tool?: string;
  /** For kind 'call': parameters for that call (secrets redacted). */
  params?: Record<string, unknown>;
  /** For kind 'call': whether that alternative still needs a human. */
  requiresApproval?: boolean;
  /** For kind 'action' / 'approval': stable action identifier. */
  action?: string;
}

export interface PreflightParameterError {
  field: string;
  code: 'missing_required' | 'invalid_type' | 'invalid_enum';
  message: string;
  expectedType?: string;
  receivedType?: string;
}

export interface PreflightLimitExceeded {
  field: string;
  proposed: number;
  limit: number;
}

export interface PreflightResult {
  tool: string;
  decision: PreflightDecision;
  code: PreflightCode;
  reason: string;
  riskLevel: RiskLevel;
  /** Who would decide, when decision is 'require_approval'; else null. */
  approver: string | null;
  requiresApproval: boolean;
  /** Always false: preflight never executes. */
  executed: false;
  diff: PreflightDiffEntry[];
  safeAlternative: PreflightSafeAlternative | null;
  parameterErrors: PreflightParameterError[];
  limitsExceeded: PreflightLimitExceeded[];
}

export interface PreflightOptions {
  /** Policy context for this call (agentId, environment, roles, metadata). */
  context?: import('./types.js').PolicyContext;
  /**
   * Human-readable label for whoever would approve (e.g. 'ops-lead').
   * Defaults to 'onApproval callback' / 'onHITL callback' by gate.
   */
  approver?: string;
  /**
   * Host-supplied maximums for numeric parameters (e.g. `{ amount_usd: 100 }`).
   * A proposed value above its limit needs a human even when the tool would
   * otherwise run unasked, and the safe alternative caps it at the limit.
   */
  limits?: Record<string, number>;
  /**
   * Current state the proposed params would change (e.g. the record being
   * updated). `diff` is computed against this; without it, every proposed
   * field diffs from null.
   */
  current?: Record<string, unknown>;
}

/** Facts the instance gathers from its live gates; the decision is pure. */
export interface PreflightInput {
  toolName: string;
  tool: ToolDefinition | null;
  availableTools: string[];
  params: Record<string, unknown>;
  /** Policy decision for this call; null only when the tool is unknown. */
  policyDecision: PolicyDecision | null;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  approvalBypassed: boolean;
  quarantinePreApproved: boolean;
  approver?: string;
  limits?: Record<string, number>;
  current?: Record<string, unknown>;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return true;
  }
}

/**
 * Top-level parameter sanity: required presence, primitive type, enum.
 * This is a preflight check, not a replacement for execute-time validation;
 * nested object/array contents are not inspected.
 */
export function checkPreflightParameters(
  tool: ToolDefinition,
  params: Record<string, unknown>
): PreflightParameterError[] {
  const errors: PreflightParameterError[] = [];
  for (const [field, spec] of Object.entries(tool.parameters ?? {})) {
    const value = params[field];
    if (value === undefined || value === null) {
      if (spec.required === true && spec.default === undefined) {
        errors.push({
          field,
          code: 'missing_required',
          message: `${field}: missing required parameter`,
          expectedType: spec.type,
        });
      }
      continue;
    }
    if (!matchesType(spec.type, value)) {
      errors.push({
        field,
        code: 'invalid_type',
        message: `${field}: expected ${spec.type}, received ${typeName(value)}`,
        expectedType: spec.type,
        receivedType: typeName(value),
      });
      continue;
    }
    if (spec.enum !== undefined && !spec.enum.some((allowed) => allowed === value)) {
      errors.push({
        field,
        code: 'invalid_enum',
        message: `${field}: value is not one of the allowed values`,
        expectedType: spec.type,
        receivedType: typeName(value),
      });
    }
  }
  return errors.sort((a, b) => (a.field < b.field ? -1 : 1));
}

function buildDiff(
  params: Record<string, unknown>,
  current: Record<string, unknown> | undefined
): PreflightDiffEntry[] {
  const diff: PreflightDiffEntry[] = [];
  for (const field of Object.keys(params).sort()) {
    const from = current?.[field] ?? null;
    const to = params[field] ?? null;
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    const secret = isSecretKey(field);
    diff.push({
      field,
      from: secret && from !== null ? REDACTED : redactSecrets(from),
      to: secret && to !== null ? REDACTED : redactSecrets(to),
    });
  }
  return diff;
}

function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return rows[a.length][b.length];
}

/** Closest registered tool name, when one is plausibly what was meant. */
export function closestToolName(toolName: string, availableTools: string[]): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of [...availableTools].sort()) {
    const distance = editDistance(toolName.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  if (best === null) return null;
  const threshold = Math.max(2, Math.floor(toolName.length / 3));
  return bestDistance <= threshold ? best : null;
}

/** Map a policy denial reason to a stable code + safe alternative. */
export function classifyPolicyDenial(
  toolName: string,
  reason: string
): { code: PreflightCode; safeAlternative: PreflightSafeAlternative } {
  const lower = reason.toLowerCase();
  if (lower.includes('deprecated')) {
    return {
      code: 'tool_deprecated',
      safeAlternative: {
        kind: 'action',
        action: 'choose_another_tool',
        description: `Tool '${toolName}' is deprecated; choose a supported tool instead.`,
      },
    };
  }
  if (lower.includes('draft') && lower.includes('production')) {
    return {
      code: 'draft_tool_not_available',
      safeAlternative: {
        kind: 'action',
        action: 'use_non_production_environment',
        description: `Tool '${toolName}' is a draft; run it outside production or get it approved first.`,
      },
    };
  }
  if (lower.includes('requires admin') || lower.includes('lacks admin')) {
    return {
      code: 'insufficient_role',
      safeAlternative: {
        kind: 'action',
        action: 'request_role',
        description: `Ask a human with the required role to run '${toolName}', or request that role.`,
      },
    };
  }
  return {
    code: 'policy_denied',
    safeAlternative: {
      kind: 'action',
      action: 'contact_policy_owner',
      description: `Policy blocks '${toolName}'; ask the policy owner before retrying.`,
    },
  };
}

function baseResult(input: PreflightInput): Omit<PreflightResult, 'decision' | 'code' | 'reason'> {
  return {
    tool: input.toolName,
    riskLevel: input.riskLevel,
    approver: null,
    requiresApproval: input.requiresApproval,
    executed: false,
    diff: buildDiff(input.params, input.current),
    safeAlternative: null,
    parameterErrors: [],
    limitsExceeded: [],
  };
}

export function evaluatePreflight(input: PreflightInput): PreflightResult {
  const base = baseResult(input);

  if (input.tool === null) {
    const closest = closestToolName(input.toolName, input.availableTools);
    return {
      ...base,
      decision: 'deny',
      code: 'tool_not_found',
      reason: `Tool '${input.toolName}' not found in registry`,
      safeAlternative:
        closest !== null
          ? {
              kind: 'call',
              tool: closest,
              params: {},
              description: `Did you mean '${closest}'? Preflight that tool before calling it.`,
            }
          : {
              kind: 'action',
              action: 'list_tools',
              description: 'List the available tools and choose one that exists.',
            },
    };
  }

  const policy = input.policyDecision;
  if (policy !== null && policy.allowed === false) {
    const { code, safeAlternative } = classifyPolicyDenial(input.toolName, policy.reason);
    return {
      ...base,
      decision: 'deny',
      code,
      reason: policy.reason,
      riskLevel: policy.riskLevel ?? input.riskLevel,
      safeAlternative,
    };
  }

  const parameterErrors = checkPreflightParameters(input.tool, input.params);
  if (parameterErrors.length > 0) {
    const corrected: Record<string, unknown> = {};
    const badFields = new Set(parameterErrors.map((e) => e.field));
    for (const [field, value] of Object.entries(input.params)) {
      if (!badFields.has(field)) corrected[field] = value;
    }
    for (const [field, spec] of Object.entries(input.tool.parameters ?? {})) {
      if (corrected[field] === undefined && spec.default !== undefined) {
        corrected[field] = spec.default;
      }
    }
    return {
      ...base,
      decision: 'deny',
      code: 'invalid_parameters',
      reason: `Invalid parameters for tool '${input.toolName}': ${parameterErrors
        .map((e) => e.message)
        .join('; ')}`,
      parameterErrors,
      safeAlternative: {
        kind: 'call',
        tool: input.toolName,
        params: redactSecrets(corrected) as Record<string, unknown>,
        requiresApproval: input.requiresApproval && !input.approvalBypassed,
        description: 'Fix the listed fields, then preflight again before calling.',
      },
    };
  }

  const limitsExceeded: PreflightLimitExceeded[] = [];
  for (const [field, limit] of Object.entries(input.limits ?? {})) {
    const proposed = input.params[field];
    if (typeof proposed === 'number' && proposed > limit) {
      limitsExceeded.push({ field, proposed, limit });
    }
  }
  limitsExceeded.sort((a, b) => (a.field < b.field ? -1 : 1));

  const quarantined =
    policy !== null && policy.allowed === 'pending_approval' && !input.quarantinePreApproved;
  const approvalNeeded = input.requiresApproval && !input.approvalBypassed;

  if (quarantined || approvalNeeded || limitsExceeded.length > 0) {
    const capped: Record<string, unknown> = { ...input.params };
    for (const exceeded of limitsExceeded) capped[exceeded.field] = exceeded.limit;
    const code: PreflightCode = quarantined
      ? 'quarantine_approval_required'
      : limitsExceeded.length > 0 && !approvalNeeded
        ? 'limit_exceeded_requires_approval'
        : 'approval_required';
    const reason = quarantined
      ? (policy as { reason: string }).reason
      : limitsExceeded.length > 0
        ? limitsExceeded
            .map((e) => `${e.field}=${e.proposed} exceeds the limit of ${e.limit}`)
            .join('; ')
        : `Tool '${input.toolName}' requires human approval before it runs`;
    return {
      ...base,
      decision: 'require_approval',
      code,
      reason,
      approver: input.approver ?? (quarantined ? 'onHITL callback' : 'onApproval callback'),
      requiresApproval: true,
      limitsExceeded,
      safeAlternative:
        limitsExceeded.length > 0
          ? {
              kind: 'call',
              tool: input.toolName,
              params: redactSecrets(capped) as Record<string, unknown>,
              requiresApproval: approvalNeeded || quarantined,
              description:
                'Call with the capped value(s) to stay within the limit, or submit the original call for approval.',
            }
          : {
              kind: 'approval',
              action: 'request_approval',
              description:
                'Submit this exact call for human approval instead of executing it directly.',
            },
    };
  }

  return {
    ...base,
    decision: 'allow',
    code: 'allowed',
    reason: input.approvalBypassed
      ? `Tool '${input.toolName}' may run; approval is pre-approved for this call`
      : `Tool '${input.toolName}' may run without approval`,
    requiresApproval: false,
  };
}
