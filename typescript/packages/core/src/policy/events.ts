/**
 * Typed audit events for Matimo.
 *
 * Host applications subscribe via `onEvent` in InitOptions and route
 * events to their own logging/audit system.
 */

import type { RiskLevel } from './types.js';
import type { Violation } from './types.js';
import type { ShadowDecisionKind, ShadowGate } from './shadow.js';

export type MatimoEvent =
  | {
      type: 'tool:created';
      toolName: string;
      source: 'trusted' | 'untrusted';
      riskLevel: RiskLevel;
      timestamp: string;
    }
  | {
      type: 'tool:approved';
      toolName: string;
      approvedBy?: string;
      hash: string;
      timestamp: string;
    }
  | {
      type: 'tool:rejected';
      toolName: string;
      violations: Violation[];
      timestamp: string;
    }
  | {
      type: 'tool:revoked';
      toolName: string;
      reason: string;
      timestamp: string;
    }
  | {
      /** A tool ran to completion. `success` is false when it returned `{ success: false }`. */
      type: 'tool:executed';
      toolName: string;
      agentId?: string;
      /** Correlates this event with the call's logs. */
      traceId: string;
      /** Time spent in the tool itself, after every gate passed (excludes approval waits). */
      durationMs: number;
      success: boolean;
      /** Execution risk (classifyExecutionRisk) of the tool that ran. */
      riskLevel: RiskLevel;
      timestamp: string;
    }
  | {
      /** A tool that passed every gate threw instead of returning. */
      type: 'tool:execution_failed';
      toolName: string;
      agentId?: string;
      traceId: string;
      durationMs: number;
      riskLevel: RiskLevel;
      /** MatimoError code, or UNKNOWN_ERROR for any other error. */
      errorCode: string;
      error: string;
      timestamp: string;
    }
  | {
      type: 'tool:execution_denied';
      toolName: string;
      reason: string;
      agentId?: string;
      timestamp: string;
    }
  | {
      type: 'tool:quarantined';
      toolName: string;
      riskLevel: RiskLevel;
      reason: string;
      environment?: string;
      timestamp: string;
    }
  | {
      type: 'tool:quarantine_approved';
      toolName: string;
      approvedBy?: string;
      timestamp: string;
    }
  | {
      type: 'tool:quarantine_rejected';
      toolName: string;
      timestamp: string;
    }
  | {
      /** An async approval was requested; a human decides out-of-band. */
      type: 'tool:async_approval_requested';
      toolName: string;
      approvalId: string;
      agentId?: string;
      expiresAt: string;
      timestamp: string;
    }
  | {
      type: 'tool:approval_granted';
      toolName: string;
      agentId?: string;
      /** Who approved, when the approval callback named an approver. */
      approverId?: string;
      timestamp: string;
    }
  | {
      type: 'tool:approval_denied';
      toolName: string;
      reason: string;
      agentId?: string;
      timestamp: string;
    }
  | {
      /**
       * One call observed under `enforcement: 'shadow'`. Emitted for every
       * shadow call, allowed ones included; `executed` means "not withheld"
       * (the run itself still ends in `tool:executed`/`tool:execution_failed`).
       * `redactedParams` never contains secret-named values.
       */
      type: 'tool:shadow_decision';
      toolName: string;
      agentId?: string;
      decision: ShadowDecisionKind;
      gate: ShadowGate;
      executed: boolean;
      riskLevel: RiskLevel;
      reason: string;
      redactedParams: Record<string, unknown>;
      timestamp: string;
    }
  | {
      /** A diff preview was computed for a call (see policy/preview.ts). */
      type: 'tool:previewed';
      toolName: string;
      agentId?: string;
      summary: string;
      changeCount: number;
      reversible: boolean;
      timestamp: string;
    }
  | {
      /** A compensating action undid an earlier execution. */
      type: 'tool:undone';
      toolName: string;
      agentId?: string;
      /** traceId of the original execution that was undone. */
      executionId: string;
      /** Compensating tool that ran, when undo declared one. */
      undoTool?: string;
      timestamp: string;
    }
  | {
      type: 'tool:undo_failed';
      toolName: string;
      agentId?: string;
      executionId: string;
      error: string;
      timestamp: string;
    }
  | {
      /** A sub-agent grant was created (see policy/delegation.ts). */
      type: 'delegation:created';
      agentId: string;
      parentAgentId?: string;
      tools: string[];
      maxRisk: RiskLevel;
      timestamp: string;
    }
  | {
      type: 'delegation:revoked';
      agentId: string;
      timestamp: string;
    }
  | {
      /** A delegated call was refused by the grant itself, before policy. */
      type: 'tool:delegation_denied';
      toolName: string;
      agentId: string;
      reason: string;
      timestamp: string;
    }
  | {
      /** An idempotency-key retry replayed the first call's result. */
      type: 'tool:idempotent_replay';
      toolName: string;
      agentId?: string;
      idempotencyKey: string;
      timestamp: string;
    }
  | {
      type: 'policy:reloaded';
      timestamp: string;
    }
  | {
      type: 'tools:reloaded';
      loaded: number;
      removed: number;
      rejected: string[];
      timestamp: string;
    }
  | {
      type: 'skills:reloaded';
      loaded: number;
      removed: number;
      timestamp: string;
    }
  | {
      type: 'skill:created';
      skillName: string;
      source: 'user' | 'catalog';
      timestamp: string;
    };

export type MatimoEventHandler = (event: MatimoEvent) => void;
