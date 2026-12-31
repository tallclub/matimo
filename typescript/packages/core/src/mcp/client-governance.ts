/**
 * MCP *client* governance (feature 10).
 *
 * Matimo already ships an MCP server (its own tools, governed). This is the
 * other direction: wrap a third-party MCP server's client so every tool it
 * exposes passes Matimo policy before the agent can see or call it —
 * allow/deny globs, risk classification from MCP annotations + name
 * heuristics, human approval at/above a risk threshold, and an audit event
 * per decision with secrets redacted.
 *
 * The wrapped client is structural (`listTools`/`callTool`), so the official
 * MCP SDK client, a test fake, or any adapter fits without a new dependency.
 *
 * Mirrors python/packages/core/src/matimo/mcp/client_governance.py.
 */

import type { ApprovalCallback } from '../approval/approval-handler.js';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import { redactSecrets } from '../policy/audit-sink.js';
import { meetsRiskThreshold } from '../policy/risk-classifier.js';
import type { RiskLevel } from '../policy/types.js';

export interface McpToolInfo {
  name: string;
  description?: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  [key: string]: unknown;
}

/** Minimal surface of an MCP client (official SDK or a fake). */
export interface McpClientLike {
  listTools(): Promise<{ tools: McpToolInfo[] } | McpToolInfo[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

export type McpGovernanceEventType =
  'listed' | 'allowed' | 'approval_requested' | 'approved' | 'denied' | 'blocked' | 'error';

export interface McpGovernanceEvent {
  type: McpGovernanceEventType;
  serverName: string;
  toolName?: string;
  riskLevel?: RiskLevel;
  /** Redacted arguments (never raw secrets). */
  params?: unknown;
  detail?: string;
  atMs: number;
}

export interface GovernedMcpClientOptions {
  /** Label for audit/approval text, e.g. 'github-mcp'. */
  serverName?: string;
  /** Glob allowlist. When set, tools matching none of these are hidden + blocked. */
  allowTools?: string[];
  /** Glob denylist. Wins over the allowlist. */
  denyTools?: string[];
  /** Risk at/above which approval is required (default 'medium': writes ask, reads don't). */
  approvalMinRisk?: RiskLevel;
  /** Who decides. Required in practice: without it, gated calls are denied. */
  onApproval?: ApprovalCallback;
  /** Per-tool risk overrides (glob → risk), checked before heuristics. */
  riskOverrides?: Record<string, RiskLevel>;
  /** Deny calls to tools never seen via listTools (default false). */
  requireKnownTool?: boolean;
  onEvent?: (event: McpGovernanceEvent) => void;
  now?: () => number;
}

const DESTRUCTIVE = /(^|[_-])(delete|drop|destroy|remove|purge|revoke|terminate|wipe)([_-]|$)/i;
const WRITE =
  /(^|[_-])(create|update|insert|write|send|post|put|patch|edit|set|add|upload|execute|run|pay|refund|transfer|approve)([_-]|$)/i;
const READ = /(^|[_-])(get|list|search|read|fetch|find|describe|show|view|check)([_-]|$)/i;

/**
 * Classify a third-party MCP tool. Annotations first (the server's own
 * claim), then name heuristics; unknown tools are `medium`, never `low` —
 * an unrecognised tool from someone else's server is not assumed read-only.
 * A `readOnlyHint` cannot override a destructive name: claims don't beat evidence.
 */
export function classifyMcpToolRisk(tool: McpToolInfo): RiskLevel {
  const a = tool.annotations ?? {};
  if (a.destructiveHint || DESTRUCTIVE.test(tool.name)) return 'high';
  if (a.readOnlyHint) return 'low';
  if (WRITE.test(tool.name)) return 'medium';
  if (READ.test(tool.name)) return 'low';
  return 'medium';
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

export class GovernedMcpClient {
  private readonly known = new Map<string, McpToolInfo>();
  private readonly serverName: string;
  private readonly now: () => number;

  constructor(
    private readonly client: McpClientLike,
    private readonly options: GovernedMcpClientOptions = {}
  ) {
    this.serverName = options.serverName ?? 'mcp-server';
    this.now = options.now ?? (() => Date.now());
  }

  private emit(event: Omit<McpGovernanceEvent, 'serverName' | 'atMs'>): void {
    this.options.onEvent?.({ ...event, serverName: this.serverName, atMs: this.now() });
  }

  private isPermitted(name: string): boolean {
    if ((this.options.denyTools ?? []).some((p) => globMatch(p, name))) return false;
    const allow = this.options.allowTools;
    return !allow || allow.some((p) => globMatch(p, name));
  }

  riskOf(tool: McpToolInfo): RiskLevel {
    for (const [pattern, risk] of Object.entries(this.options.riskOverrides ?? {})) {
      if (globMatch(pattern, tool.name)) return risk;
    }
    return classifyMcpToolRisk(tool);
  }

  /** Tools the agent may see: denied/unlisted tools are hidden, not just blocked. */
  async listTools(): Promise<McpToolInfo[]> {
    const raw = await this.client.listTools();
    const tools = Array.isArray(raw) ? raw : raw.tools;
    this.known.clear();
    for (const tool of tools) this.known.set(tool.name, tool);
    const visible = tools.filter((tool) => this.isPermitted(tool.name));
    this.emit({
      type: 'listed',
      detail: `${visible.length}/${tools.length} tools visible`,
    });
    return visible;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const redacted = redactSecrets(args);
    if (!this.isPermitted(name)) {
      this.emit({ type: 'blocked', toolName: name, params: redacted, detail: 'allow/deny list' });
      throw new MatimoError(
        `MCP tool '${name}' on ${this.serverName} is not permitted by policy`,
        ErrorCode.EXECUTION_FAILED,
        { toolName: name }
      );
    }
    const knownTool = this.known.get(name);
    if (!knownTool && this.options.requireKnownTool) {
      this.emit({ type: 'blocked', toolName: name, params: redacted, detail: 'unknown tool' });
      throw new MatimoError(
        `MCP tool '${name}' on ${this.serverName} was not listed; refusing unknown tool`,
        ErrorCode.EXECUTION_FAILED,
        { toolName: name }
      );
    }
    const risk = this.riskOf(knownTool ?? { name });
    const threshold = this.options.approvalMinRisk ?? 'medium';
    if (meetsRiskThreshold(risk, threshold)) {
      this.emit({ type: 'approval_requested', toolName: name, riskLevel: risk, params: redacted });
      const approved = this.options.onApproval
        ? await this.options.onApproval({
            toolName: `${this.serverName}:${name}`,
            description: knownTool?.description,
            params: redacted as Record<string, unknown>,
            riskLevel: risk,
          })
        : false;
      if (!approved) {
        this.emit({ type: 'denied', toolName: name, riskLevel: risk, params: redacted });
        throw new MatimoError(
          `MCP tool '${name}' on ${this.serverName} was denied at approval (risk: ${risk})`,
          ErrorCode.EXECUTION_FAILED,
          { toolName: name }
        );
      }
      this.emit({ type: 'approved', toolName: name, riskLevel: risk, params: redacted });
    } else {
      this.emit({ type: 'allowed', toolName: name, riskLevel: risk, params: redacted });
    }
    try {
      return await this.client.callTool(name, args);
    } catch (error) {
      this.emit({
        type: 'error',
        toolName: name,
        riskLevel: risk,
        params: redacted,
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}

/** Convenience wrapper: `governMcpClient(client, { onApproval })`. */
export function governMcpClient(
  client: McpClientLike,
  options: GovernedMcpClientOptions = {}
): GovernedMcpClient {
  return new GovernedMcpClient(client, options);
}
