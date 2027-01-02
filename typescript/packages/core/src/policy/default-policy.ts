/**
 * Default Policy Engine for Matimo.
 *
 * Conservative defaults that protect against malicious agent-created tools.
 * Frozen at boot time — agents cannot modify policy at runtime.
 */

import type { ToolDefinition } from '../core/schema.js';
import type {
  PolicyEngine,
  PolicyContext,
  PolicyDecision,
  PolicyConfig,
  PolicyTier,
  RiskLevel,
} from './types.js';
import { validateToolContent } from './content-validator.js';
import { isBlockedUrl } from './ssrf.js';
import {
  classifyExecutionRisk,
  classifyRisk,
  lowestRisk,
  meetsRiskThreshold,
} from './risk-classifier.js';
import { extractAuthPlaceholders } from '../mcp/tool-converter.js';

type ResolvedPolicyConfig = Required<
  Omit<PolicyConfig, 'approvalTtlSeconds' | 'hitlMinRiskLevel' | 'governanceMode' | 'enforcement'>
> &
  Pick<PolicyConfig, 'approvalTtlSeconds' | 'hitlMinRiskLevel' | 'governanceMode' | 'enforcement'>;

const DEFAULT_CONFIG: ResolvedPolicyConfig = {
  allowedDomains: [],
  allowedCredentials: [],
  allowedHttpMethods: ['GET', 'POST'],
  allowCommandTools: false,
  allowFunctionTools: false,
  protectedNamespaces: ['matimo_'],
  enableHITL: false,
  quarantineRiskLevels: ['medium'],
};

export class DefaultPolicyEngine implements PolicyEngine {
  private config: ResolvedPolicyConfig;

  constructor(config?: PolicyConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Check whether a tool definition may be created/proposed.
   * First applies the tier gate (fast early-return for TIER 3 blocked tools),
   * then runs ContentValidator rules.
   */
  canCreate(context: PolicyContext, toolDef: ToolDefinition): PolicyDecision {
    return this.evaluateUntrustedTool(context, toolDef, []);
  }

  /**
   * Check whether an already-legitimately-approved tool may be reloaded.
   * Same evaluation as `canCreate`, except the two rules whose sole purpose is
   * "a *new proposal* cannot self-declare approval/non-draft status" are skipped —
   * a real approval via matimo_approve_tool legitimately changes those fields.
   * All other content rules (SSRF, credentials, namespace, HTTP method/domain,
   * production risk gate) still apply in full.
   */
  canReload(context: PolicyContext, toolDef: ToolDefinition): PolicyDecision {
    return this.evaluateUntrustedTool(context, toolDef, ['forced-approval', 'forced-draft-status']);
  }

  private evaluateUntrustedTool(
    context: PolicyContext,
    toolDef: ToolDefinition,
    skipRules: string[]
  ): PolicyDecision {
    // Hard TIER 3 gate — blocked regardless of content validator.
    // Each check uses a reason string that the policy tests assert (.toContain).
    const protectedNamespaces = this.config.protectedNamespaces;
    if (protectedNamespaces.some((ns) => toolDef.name.startsWith(ns))) {
      return {
        allowed: false,
        reason: `reserved-namespace: Tool "${toolDef.name}" uses a protected namespace (${protectedNamespaces.join(', ')})`,
        riskLevel: 'critical',
      };
    }
    if (toolDef.execution.type === 'function') {
      return {
        allowed: false,
        reason: `no-function-execution: Agent-created tools may not use execution type "function"`,
        riskLevel: 'critical',
      };
    }
    if (toolDef.execution.type === 'command') {
      return {
        allowed: false,
        reason: `no-command-execution: Agent-created tools may not use execution type "command"`,
        riskLevel: 'critical',
      };
    }
    if (toolDef.execution.type === 'http') {
      const url = toolDef.execution.url ?? '';
      if (isBlockedUrl(url)) {
        return {
          allowed: false,
          reason: `no-ssrf: URL "${url}" targets a blocked internal/metadata address`,
          riskLevel: 'critical',
        };
      }
    }

    const result = validateToolContent(toolDef, {
      source: 'untrusted',
      policy: this.config,
      skipRules,
    });

    if (!result.valid) {
      const critical = result.violations.filter(
        (v) => v.severity === 'critical' || v.severity === 'high'
      );
      if (critical.length > 0) {
        return {
          allowed: false,
          reason: critical.map((v) => `[${v.rule}] ${v.message}`).join('; '),
          riskLevel: critical[0].severity,
        };
      }
      // No high/critical violations, but the content is still invalid.
      // A "forced-draft-status" violation means the tool claims a non-draft
      // status (e.g. `status: approved`) without a legitimate approval —
      // canReload() skips that rule only when the on-disk YAML hash matches a
      // signed approval record. Such a tool is either forged or was edited
      // after approval, which voids that approval. Reject it outright, never
      // quarantine it: quarantine registers the tool and a generic HITL
      // approval at execution time would then re-sign the edited definition
      // without the admin/creator checks matimo_approve_tool enforces.
      // Other remaining violations may still quarantine when HITL is on.
      if (result.violations.length > 0) {
        const orderedSeverities: RiskLevel[] = ['low', 'medium', 'high', 'critical'];
        const mostSevere = result.violations
          .map((v) => v.severity as RiskLevel)
          .sort(
            (a, b) => orderedSeverities.indexOf(b) - orderedSeverities.indexOf(a)
          )[0] as RiskLevel;
        const reason = result.violations.map((v) => `[${v.rule}] ${v.message}`).join('; ');
        // Gate pending_approval behind quarantineRiskLevels: only quarantine if this risk level
        // is explicitly configured for HITL. High/critical violations block unless explicitly allowed.
        const claimsApproval = result.violations.some((v) => v.rule === 'forced-draft-status');
        if (
          !claimsApproval &&
          this.config.enableHITL &&
          this.config.quarantineRiskLevels.includes(mostSevere)
        ) {
          return {
            allowed: 'pending_approval',
            reason,
            riskLevel: mostSevere,
            toolName: toolDef.name,
          };
        }
        return {
          allowed: false,
          reason,
          riskLevel: mostSevere,
        };
      }
    }

    // In production, block anything above low risk — unless HITL is enabled
    // for the tool's risk level, in which case quarantine it for human review
    const risk = classifyRisk(toolDef);
    if (isProductionEnvironment(context.environment) && risk !== 'low') {
      if (this.config.enableHITL && this.config.quarantineRiskLevels.includes(risk)) {
        return {
          allowed: 'pending_approval',
          reason: `Tool risk level "${risk}" requires human approval in production`,
          riskLevel: risk,
          toolName: toolDef.name,
        };
      }
      return {
        allowed: false,
        reason: `Tool risk level "${risk}" is too high for production environment`,
        riskLevel: risk,
      };
    }

    return { allowed: true };
  }

  /**
   * Check whether the caller is allowed to execute a given tool.
   */
  canExecute(context: PolicyContext, tool: ToolDefinition): PolicyDecision {
    const status = tool.status;

    // Block deprecated tools
    if (status === 'deprecated' || tool.deprecated === true) {
      return {
        allowed: false,
        reason: tool.deprecation_message ?? `Tool "${tool.name}" is deprecated`,
      };
    }

    // Draft tools in prod: deny
    if (status === 'draft' && isProductionEnvironment(context.environment)) {
      return {
        allowed: false,
        reason: `Draft tool "${tool.name}" is not available in production`,
        riskLevel: 'medium',
      };
    }

    // Draft tools without admin role: deny
    if (status === 'draft' && !context.roles?.includes('admin')) {
      return {
        allowed: false,
        reason: `Draft tool "${tool.name}" requires admin role`,
        riskLevel: 'medium',
      };
    }

    // In prod, tools requiring approval need admin or operator role
    if (
      isProductionEnvironment(context.environment) &&
      tool.requires_approval === true &&
      !context.roles?.includes('admin') &&
      !context.roles?.includes('operator')
    ) {
      return {
        allowed: false,
        reason: `Tool "${tool.name}" requires approval and caller lacks admin/operator role in production`,
        riskLevel: 'high',
      };
    }

    // Quarantine tools at or above the HITL threshold. Opt-in via enableHITL.
    // A threshold (not list membership) so that quarantining medium-risk
    // writes can never let a high-risk DELETE or critical tool straight through.
    if (this.config.enableHITL) {
      const risk = classifyExecutionRisk(tool);
      const threshold =
        this.config.hitlMinRiskLevel ?? lowestRisk(this.config.quarantineRiskLevels);
      if (threshold !== undefined && meetsRiskThreshold(risk, threshold)) {
        return {
          allowed: 'pending_approval',
          reason: `Tool "${tool.name}" risk level "${risk}" requires human approval`,
          riskLevel: risk,
          toolName: tool.name,
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Filter tools to only those the caller is allowed to see and use.
   */
  filterForAgent(context: PolicyContext, tools: ToolDefinition[]): ToolDefinition[] {
    return tools.filter((tool) => {
      const decision = this.canExecute(context, tool);
      return decision.allowed;
    });
  }

  /** Expose the resolved config (read-only snapshot). */
  getConfig(): Readonly<ResolvedPolicyConfig> {
    return { ...this.config };
  }

  /**
   * Hot-reload policy configuration at runtime.
   * Merges the new config with DEFAULT_CONFIG (preserving conservative defaults
   * for any unset fields), then replaces the active config atomically.
   */
  updateConfig(config: PolicyConfig): void {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }
}

/**
 * Pure utility: classify an agent-proposed tool into a policy tier.
 *
 * - `blocked`: reserved namespace, function/command execution type, SSRF URL
 * - `approval-required`: any auth credential, non-GET HTTP method, any data write
 * - `auto`: low-risk read-only HTTP GET with no auth
 *
 * This runs BEFORE content validation and is a hard gate — `blocked` tools
 * are rejected immediately without running the full content-validator.
 */
export function getTierForTool(tool: ToolDefinition, config?: PolicyConfig): PolicyTier {
  const protectedNamespaces = config?.protectedNamespaces ?? ['matimo_'];

  // TIER 3 — ALWAYS BLOCKED
  if (protectedNamespaces.some((ns) => tool.name.startsWith(ns))) return 'blocked';
  if (tool.execution.type === 'function') return 'blocked';
  if (tool.execution.type === 'command') return 'blocked';
  if (tool.execution.type === 'http') {
    const url = tool.execution.url ?? '';
    if (isBlockedUrl(url)) return 'blocked';
  }

  // TIER 2 — APPROVAL REQUIRED
  if (tool.execution.type === 'http') {
    const method = (tool.execution.method ?? 'GET').toUpperCase();
    if (method !== 'GET') return 'approval-required';
    const authVars = extractAuthPlaceholders(tool);
    if (authVars.length > 0) return 'approval-required';
  }

  // TIER 1 — AUTO (low-risk read-only)
  return 'auto';
}

/**
 * Substring/case-insensitive match on the environment string — mirrors Python's
 * `_is_production()` (`"prod" in environment`). An exact `=== 'prod'` match would
 * silently miss values like 'production' or 'PRODUCTION-us-east' that Matimo's own
 * docs/examples use.
 */
function isProductionEnvironment(environment?: string): boolean {
  return (environment ?? '').toLowerCase().includes('prod');
}
