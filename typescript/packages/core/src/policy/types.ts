/**
 * Policy Engine types for Matimo Agent-Native SDK.
 *
 * The policy engine governs what tools agents can create, execute, and discover.
 * Agents cannot mutate policy at runtime; the host configures it and may hot-reload via `updateConfig()`.
 */

import type { ToolDefinition } from '../core/schema.js';

// ─── Risk Levels ────────────────────────────────────────────────────────

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

// ─── Governance Mode ────────────────────────────────────────────────────

/**
 * Which set of defaults governs tools that don't say otherwise.
 *
 * - `secure` (default): tools whose execution risk is medium or above (HTTP
 *   POST/PUT/PATCH/DELETE writes, `type: command` tools, function tools
 *   declaring `risk: medium` or higher) need per-call approval unless their
 *   YAML sets `requires_approval: false`.
 * - `legacy`: the earlier defaults — only tools that declare
 *   `requires_approval: true` (or hit a destructive keyword) need approval.
 *
 * Security fixes made in 0.2.0 apply in both modes.
 */
export type GovernanceMode = 'secure' | 'legacy';

// ─── Enforcement Mode ───────────────────────────────────────────────────

/**
 * Whether gate decisions are enforced or only observed.
 *
 * - `enforce` (default): policy denials block, quarantined tools ask the
 *   HITL callback and approval-required calls ask the approval callback.
 * - `shadow`: every gate is still evaluated, but no real approver is ever
 *   asked. Allowed calls execute for real (shadow is not a dry run);
 *   calls that would require approval or would be blocked are withheld and
 *   `execute()` returns a structured shadow decision instead of throwing.
 *   Every decision is emitted as a `tool:shadow_decision` audit event with
 *   redacted params. See `policy/shadow.ts`.
 *
 * This is the open-source SDK behaviour only, not the hosted Matimo
 * platform's Shadow Mode.
 */
export type EnforcementMode = 'enforce' | 'shadow';

// ─── Policy Tiers ────────────────────────────────────────────────────────

/**
 * Three-tier classification for agent-created tool proposals.
 *
 * - `auto`: Can be created and used immediately (low-risk GET tools, no auth).
 * - `approval-required`: Allowed but must be approved before execution
 *   (tools with auth, POST/PUT/DELETE, external data writes).
 * - `blocked`: Can never be created regardless of policy config
 *   (reserved namespaces, function/command execution, SSRF targets,
 *   tools referencing policy internals).
 */
export type PolicyTier = 'auto' | 'approval-required' | 'blocked';

// ─── Policy Context ─────────────────────────────────────────────────────

/**
 * Identity and environment context passed by the host application.
 * Matimo does not authenticate — this is whatever the caller provides.
 */
export interface PolicyContext {
  /** Identifier for the calling agent (optional — SDK doesn't mandate identity) */
  agentId?: string;
  /** Deployment environment (e.g. 'dev', 'staging', 'prod') */
  environment?: string;
  /** Roles assigned to the caller (e.g. ['reader', 'writer', 'admin']) */
  roles?: string[];
  /** Extensible metadata for custom policy rules */
  metadata?: Record<string, unknown>;
}

// ─── Policy Decision ────────────────────────────────────────────────────

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string; riskLevel?: RiskLevel }
  | {
      allowed: 'pending_approval';
      reason: string;
      riskLevel: RiskLevel;
      /** Tool name for the approval flow to reference */
      toolName?: string;
    };

/**
 * Async callback invoked when a tool enters the quarantine/HITL state.
 * Returns `true` if the admin approves, `false` if rejected.
 * Integrators wire this to a UI, Slack message, or approval queue.
 */
export type HITLCallback = (request: HITLRequest) => Promise<boolean>;

export interface HITLRequest {
  toolName: string;
  riskLevel: RiskLevel;
  reason: string;
  environment?: string;
  agentId?: string;
  /** Full tool definition for admin review */
  toolDefinition?: unknown;
}

// ─── Validation ─────────────────────────────────────────────────────────

export interface Violation {
  /** Machine-readable rule identifier (e.g. 'no-ssrf', 'reserved-namespace') */
  rule: string;
  /** Severity of the violation */
  severity: RiskLevel;
  /** Human-readable explanation */
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  violations: Violation[];
}

export interface ValidationContext {
  /** Whether the tool comes from a trusted or untrusted path */
  source: 'trusted' | 'untrusted';
  /** Active policy configuration (defaults to empty/permissive) */
  policy?: PolicyConfig;
  /**
   * Rule ids to skip during validation (e.g. 'forced-approval', 'forced-draft-status').
   * Used when re-validating a tool that has already been legitimately approved via
   * matimo_approve_tool — its `requires_approval`/`status` fields are expected to have
   * changed from their forced-draft values, so those two rules no longer apply. All
   * other rules (SSRF, credentials, reserved namespace, HTTP method/domain) still run.
   */
  skipRules?: string[];
}

// ─── Policy Configuration ───────────────────────────────────────────────

/**
 * Developer-configurable policy rules. All fields optional with conservative defaults.
 */
export interface PolicyConfig {
  /** HTTP tool URL domain allowlist. If set, only these domains are permitted. */
  allowedDomains?: string[];
  /** Env var names that agent-created tools may reference for auth. */
  allowedCredentials?: string[];
  /** HTTP methods allowed for agent-created tools (default: ['GET', 'POST']). */
  allowedHttpMethods?: string[];
  /** Allow agent-created tools with execution type 'command' (default: false). */
  allowCommandTools?: boolean;
  /** Allow agent-created tools with execution type 'function' (default: false — always false for untrusted). */
  allowFunctionTools?: boolean;
  /** Tool name prefixes reserved for built-in tools (default: ['matimo_']). */
  protectedNamespaces?: string[];
  /**
   * Enable quarantine/HITL.
   * - At creation (`canCreate()`), agent-proposed tools whose risk is listed in
   *   `quarantineRiskLevels` return `pending_approval` instead of `allowed: false`.
   * - At execution (`canExecute()`), any tool whose execution risk is at or above
   *   `hitlMinRiskLevel` returns `pending_approval` and must be approved (once per
   *   tool definition) via the HITL callback or approval manifest.
   * Default: false.
   */
  enableHITL?: boolean;
  /**
   * Risk levels eligible for HITL quarantine instead of outright rejection when
   * an agent *creates* a tool. Also sets the execution threshold (its least
   * severe entry) when `hitlMinRiskLevel` is not given.
   * Default: ['medium'].
   */
  quarantineRiskLevels?: RiskLevel[];
  /**
   * Execution-time quarantine threshold: with `enableHITL`, every tool whose
   * execution risk is at or above this level is quarantined. Defaults to the
   * least severe entry of `quarantineRiskLevels` ('medium' by default), so
   * listing a level never lets a *more* severe tool through.
   */
  hitlMinRiskLevel?: RiskLevel;
  /**
   * Number of seconds after which an approval expires and the tool must be re-approved.
   * If not set, approvals never expire.
   */
  approvalTtlSeconds?: number;
  /**
   * Default approval behaviour for tools that don't declare `requires_approval`
   * (see `GovernanceMode`). `InitOptions.governanceMode` overrides it.
   * Default: 'secure'.
   */
  governanceMode?: GovernanceMode;
  /**
   * Whether gate decisions are enforced or only observed (see
   * `EnforcementMode`). `InitOptions.enforcement` overrides it.
   * Default: 'enforce'.
   */
  enforcement?: EnforcementMode;
}

// ─── Policy Engine Interface ────────────────────────────────────────────

/**
 * The PolicyEngine interface. Implementations are frozen at boot time and
 * cannot be mutated by agents at runtime.
 */
export interface PolicyEngine {
  /** Check whether this agent is allowed to execute a given tool. */
  canExecute(context: PolicyContext, tool: ToolDefinition): PolicyDecision;

  /** Check whether this agent is allowed to create/propose a tool definition. */
  canCreate(context: PolicyContext, toolDef: ToolDefinition): PolicyDecision;

  /**
   * Check whether an already-legitimately-approved tool may be reloaded.
   * Unlike `canCreate`, this skips the "cannot self-declare approval/status"
   * rules (since a real approval already changed those fields), while still
   * enforcing all other content rules (SSRF, credentials, namespace, etc.).
   * Optional so third-party PolicyEngine implementations aren't broken;
   * callers should fall back to `canCreate` when this is not implemented.
   */
  canReload?(context: PolicyContext, toolDef: ToolDefinition): PolicyDecision;

  /**
   * Update the policy configuration at runtime (hot-reload).
   * Implementations should validate the new config before applying.
   */
  updateConfig?(config: PolicyConfig): void;

  /** Filter a list of tools to only those this agent is allowed to see/use. */
  filterForAgent(context: PolicyContext, tools: ToolDefinition[]): ToolDefinition[];
}
