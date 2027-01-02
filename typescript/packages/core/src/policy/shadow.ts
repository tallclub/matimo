/**
 * Shadow (observe) enforcement.
 *
 * With `enforcement: 'shadow'` the SDK still evaluates every gate a call
 * would face under normal enforcement — policy, HITL quarantine and per-call
 * approval — but it never asks a real approver. A call that is allowed runs
 * for real and returns its normal result. A call that would require approval
 * or would be blocked is withheld (not executed) and `execute()` returns the
 * structured {@link ShadowDecision} instead of throwing, so a host can audit
 * what governance *would* have done before turning enforcement on.
 *
 * This is the open-source SDK behaviour only. It is not the hosted Matimo
 * platform's Shadow Mode, and it is not a dry run: allowed calls have real
 * side effects.
 *
 * The decision shape is identical in the Python SDK
 * (`matimo.policy.shadow.classify_shadow_decision`); both test suites assert
 * `conformance/policy/shadow-mode.json`.
 */

import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import { redactSecrets } from './audit-sink.js';
import type { EnforcementMode, RiskLevel } from './types.js';

/** What normal enforcement would have done with a call, observed in shadow mode. */
export type ShadowDecisionKind = 'allowed' | 'would_require_approval' | 'would_block';

/** The gate that decided a shadow outcome (`none` when the call was allowed). */
export type ShadowGate = 'none' | 'policy' | 'quarantine' | 'approval';

/**
 * One shadow decision. Returned by `execute()` (with `success: false` added)
 * when a call is withheld, and emitted as a `tool:shadow_decision` audit
 * event for every call in shadow mode, allowed ones included.
 *
 * `executed` means "not withheld": an allowed call is then run, and the
 * usual `tool:executed` / `tool:execution_failed` event reports how it ended.
 * `redactedParams` is the call's params with secret-named values replaced by
 * `[REDACTED]` (see `redactSecrets`); the original params are never recorded.
 */
export interface ShadowDecision {
  shadow: true;
  executed: boolean;
  decision: ShadowDecisionKind;
  gate: ShadowGate;
  toolName: string;
  riskLevel: RiskLevel;
  reason: string;
  redactedParams: Record<string, unknown>;
  timestamp: string;
}

/** Gate outcomes for one call, as evaluated by `MatimoInstance.execute()`. */
export interface ShadowDecisionInput {
  toolName: string;
  riskLevel: RiskLevel;
  params: Record<string, unknown>;
  /** The policy engine's verdict for this call. */
  policyDecision: 'allowed' | 'denied' | 'pending_approval';
  /** The policy engine's reason, when it denied or quarantined the call. */
  policyReason?: string;
  /**
   * A quarantined tool whose current definition already has a signed
   * approval in the manifest passes quarantine without a human being asked,
   * in shadow mode exactly as under enforcement.
   */
  quarantinePreApproved?: boolean;
  /** Whether per-call approval would be required (mandatory-human calls included). */
  requiresApproval?: boolean;
  /**
   * Whether that approval would be bypassed without asking anyone:
   * pre-approved pattern / auto-approve, or the caller's `approved` flag.
   * Never true for a mandatory-human call.
   */
  approvalBypassed?: boolean;
  /** Decision time; defaults to now. Injectable for tests. */
  timestamp?: string;
}

/** Throw unless `value` is a known enforcement mode. Fails loud, never guesses. */
export function assertEnforcementMode(value: unknown): EnforcementMode {
  if (value === 'enforce' || value === 'shadow') return value;
  throw new MatimoError(
    `Invalid enforcement mode: ${JSON.stringify(value)} (expected 'enforce' or 'shadow')`,
    ErrorCode.INVALID_SCHEMA,
    { enforcement: value }
  );
}

/**
 * Classify one call's gate outcomes into a shadow decision. Pure: it asks no
 * approver, writes no manifest and executes nothing. Gate precedence matches
 * enforcement order — policy denial first, then quarantine, then per-call
 * approval — so the reported gate is the first one that would have stopped
 * the call.
 */
export function classifyShadowDecision(input: ShadowDecisionInput): ShadowDecision {
  const base = {
    shadow: true as const,
    toolName: input.toolName,
    riskLevel: input.riskLevel,
    redactedParams: redactSecrets(input.params) as Record<string, unknown>,
    timestamp: input.timestamp ?? new Date().toISOString(),
  };

  if (input.policyDecision === 'denied') {
    return {
      ...base,
      executed: false,
      decision: 'would_block',
      gate: 'policy',
      reason: input.policyReason ?? `Policy denied execution of '${input.toolName}'`,
    };
  }

  if (input.policyDecision === 'pending_approval' && !input.quarantinePreApproved) {
    return {
      ...base,
      executed: false,
      decision: 'would_require_approval',
      gate: 'quarantine',
      reason:
        input.policyReason ?? `Tool '${input.toolName}' is quarantined and requires human approval`,
    };
  }

  if (input.requiresApproval && !input.approvalBypassed) {
    return {
      ...base,
      executed: false,
      decision: 'would_require_approval',
      gate: 'approval',
      reason: `Tool '${input.toolName}' requires approval before execution`,
    };
  }

  return {
    ...base,
    executed: true,
    decision: 'allowed',
    gate: 'none',
    reason: 'Allowed under current policy',
  };
}
