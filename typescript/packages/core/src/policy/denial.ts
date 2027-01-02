/**
 * Machine-readable denial + safe alternative.
 *
 * When a gate refuses a call, the thrown `MatimoError` keeps its existing
 * `code` and detail keys (back-compatible) and gains a structured denial:
 *
 *   error.details.denial = {
 *     code: 'approval_denied',        // stable, branch on this
 *     reason: '...',                  // human-readable
 *     tool: 'refund_create',
 *     retryable: false,
 *     safeAlternative: { kind: 'approval', action: 'request_approval', ... },
 *   }
 *   error.details.denialCode === 'approval_denied'
 *   error.details.safeAlternative === error.details.denial.safeAlternative
 *
 * Agents must branch on `denial.code`, never parse `reason`. The shape is
 * identical on the wire in the Python SDK (`matimo/policy/denial.py`), and
 * the codes are shared with the Agent Preflight API.
 */

import { redactSecrets } from './audit-sink.js';

export type DenialCode =
  | 'tool_not_found'
  | 'invalid_parameters'
  | 'tool_deprecated'
  | 'draft_tool_not_available'
  | 'insufficient_role'
  | 'policy_denied'
  | 'quarantine_denied'
  | 'approval_denied'
  | 'approval_unavailable';

export const DENIAL_CODES: readonly DenialCode[] = [
  'tool_not_found',
  'invalid_parameters',
  'tool_deprecated',
  'draft_tool_not_available',
  'insufficient_role',
  'policy_denied',
  'quarantine_denied',
  'approval_denied',
  'approval_unavailable',
];

export interface SafeAlternative {
  kind: 'call' | 'approval' | 'action';
  description: string;
  tool?: string;
  params?: Record<string, unknown>;
  requiresApproval?: boolean;
  action?: string;
}

export interface StructuredDenial {
  code: DenialCode;
  reason: string;
  tool: string;
  /** True when retrying the same call could succeed without changing it. */
  retryable: boolean;
  safeAlternative: SafeAlternative;
}

export interface DenialInput {
  code: DenialCode;
  tool: string;
  reason: string;
  /** Registered tool names, for tool_not_found suggestions. */
  availableTools?: string[];
  /** Proposed params, used (redacted) for call alternatives. */
  params?: Record<string, unknown>;
  /** Override the default safe alternative for this code. */
  safeAlternative?: SafeAlternative;
  /** Override the default retryable flag for this code. */
  retryable?: boolean;
}

const RETRYABLE: Record<DenialCode, boolean> = {
  tool_not_found: false,
  invalid_parameters: false,
  tool_deprecated: false,
  draft_tool_not_available: false,
  insufficient_role: false,
  policy_denied: false,
  quarantine_denied: false,
  approval_denied: false,
  // No approver was reachable; wiring one (or waiting for one) can succeed.
  approval_unavailable: true,
};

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

/** Map a policy denial reason to a stable denial code. */
export function denialCodeForPolicyReason(reason: string): DenialCode {
  const lower = reason.toLowerCase();
  if (lower.includes('deprecated')) return 'tool_deprecated';
  if (lower.includes('draft') && lower.includes('production')) {
    return 'draft_tool_not_available';
  }
  if (lower.includes('requires admin') || lower.includes('lacks admin')) {
    return 'insufficient_role';
  }
  return 'policy_denied';
}

export function defaultSafeAlternative(input: DenialInput): SafeAlternative {
  const { code, tool } = input;
  switch (code) {
    case 'tool_not_found': {
      const closest = closestToolName(tool, input.availableTools ?? []);
      return closest !== null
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
          };
    }
    case 'invalid_parameters':
      return {
        kind: 'call',
        tool,
        params: redactSecrets(input.params ?? {}) as Record<string, unknown>,
        description: 'Fix the listed fields, then preflight again before calling.',
      };
    case 'tool_deprecated':
      return {
        kind: 'action',
        action: 'choose_another_tool',
        description: `Tool '${tool}' is deprecated; choose a supported tool instead.`,
      };
    case 'draft_tool_not_available':
      return {
        kind: 'action',
        action: 'use_non_production_environment',
        description: `Tool '${tool}' is a draft; run it outside production or get it approved first.`,
      };
    case 'insufficient_role':
      return {
        kind: 'action',
        action: 'request_role',
        description: `Ask a human with the required role to run '${tool}', or request that role.`,
      };
    case 'quarantine_denied':
      return {
        kind: 'approval',
        action: 'request_approval',
        description: `Tool '${tool}' is quarantined; submit it for human approval instead of executing it directly.`,
      };
    case 'approval_denied':
      return {
        kind: 'approval',
        action: 'revise_and_request_approval',
        description:
          'A human declined this exact call. Revise it (smaller scope or amount) and submit the revised call for approval; do not retry it unchanged.',
      };
    case 'approval_unavailable':
      return {
        kind: 'action',
        action: 'configure_approver',
        description:
          'No approval callback is configured. Wire an approval callback (onApproval / on_approval), or submit the call through the async approval flow, so a human can decide.',
      };
    case 'policy_denied':
      return {
        kind: 'action',
        action: 'contact_policy_owner',
        description: `Policy blocks '${tool}'; ask the policy owner before retrying.`,
      };
  }
}

export function buildDenial(input: DenialInput): StructuredDenial {
  return {
    code: input.code,
    reason: input.reason,
    tool: input.tool,
    retryable: input.retryable ?? RETRYABLE[input.code],
    safeAlternative: input.safeAlternative ?? defaultSafeAlternative(input),
  };
}

/**
 * Detail keys to merge into a MatimoError's `details` alongside the
 * existing keys, so older callers keep working and agents get the
 * structured denial.
 */
export function denialDetails(input: DenialInput): {
  denial: StructuredDenial;
  denialCode: DenialCode;
  safeAlternative: SafeAlternative;
} {
  const denial = buildDenial(input);
  return { denial, denialCode: denial.code, safeAlternative: denial.safeAlternative };
}

/**
 * Extract a structured denial from a thrown error (or a plain object that
 * crossed a JSON boundary, e.g. MCP). Returns null when there is none.
 */
export function getDenial(error: unknown): StructuredDenial | null {
  if (error === null || typeof error !== 'object') return null;
  const details = (error as { details?: unknown }).details;
  if (details === null || typeof details !== 'object') return null;
  const denial = (details as { denial?: unknown }).denial;
  if (denial === null || typeof denial !== 'object') return null;
  const candidate = denial as Partial<StructuredDenial>;
  if (
    typeof candidate.code !== 'string' ||
    !DENIAL_CODES.includes(candidate.code as DenialCode) ||
    typeof candidate.reason !== 'string' ||
    typeof candidate.tool !== 'string' ||
    typeof candidate.retryable !== 'boolean' ||
    candidate.safeAlternative === null ||
    typeof candidate.safeAlternative !== 'object'
  ) {
    return null;
  }
  return candidate as StructuredDenial;
}

/** True when `error` carries a structured denial (optionally of `code`). */
export function isDenial(error: unknown, code?: DenialCode): boolean {
  const denial = getDenial(error);
  return denial !== null && (code === undefined || denial.code === code);
}
