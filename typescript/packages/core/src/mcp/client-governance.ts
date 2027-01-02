/**
 * MCP *client* governance (feature 10).
 *
 * Matimo already ships an MCP server (its own tools, governed). This is the
 * other direction: wrap a third-party MCP server's client so every tool it
 * exposes passes Matimo policy before the agent can see or call it,
 * allow/deny globs, risk classification from MCP annotations + name
 * heuristics, human approval at/above a risk threshold, and an audit event
 * per decision with secrets redacted.
 *
 * The wrapped client is structural (`listTools`/`callTool`), so the official
 * MCP SDK client, a test fake, or any adapter fits without a new dependency.
 *
 * Mirrors python/packages/core/src/matimo/mcp/client_governance.py.
 */

import {
  identitiesMatch,
  normalizeApprovalDecision,
  type ApprovalCallback,
} from '../approval/approval-handler.js';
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
  /** Who/what is asking; forwarded as `requesterId` so routing can enforce
   * the two-person rule (requester never approves their own call). */
  requesterId?: string;
  /** Per-tool risk overrides (glob → risk), checked before heuristics. */
  riskOverrides?: Record<string, RiskLevel>;
  /** Deny calls to tools never seen via listTools (default false). */
  requireKnownTool?: boolean;
  onEvent?: (event: McpGovernanceEvent) => void;
  now?: () => number;
}

const DESTRUCTIVE_TOKENS = new Set([
  'delete',
  'drop',
  'destroy',
  'remove',
  'purge',
  'revoke',
  'terminate',
  'wipe',
  'erase',
  'truncate',
]);
/** Money movement is high risk, whatever the server claims about itself. */
const PAYMENT_TOKENS = new Set([
  'pay',
  'payment',
  'payments',
  'charge',
  'refund',
  'transfer',
  'payout',
  'wire',
  'disburse',
  'withdraw',
  'debit',
  'chargeback',
]);
const WRITE_TOKENS = new Set([
  'create',
  'update',
  'insert',
  'write',
  'send',
  'post',
  'put',
  'patch',
  'edit',
  'set',
  'add',
  'upload',
  'execute',
  'run',
  'approve',
  'issue',
  'grant',
  'invite',
  'publish',
  'deploy',
  'merge',
  'cancel',
  'book',
  'purchase',
  'buy',
  'sell',
  'deposit',
  'credit',
  'submit',
  'move',
  'rename',
  'archive',
  'close',
  'start',
  'stop',
  'restart',
  'trigger',
  'invoke',
]);
/**
 * State-changing verbs that are not plain writes. These win over a read
 * word anywhere else in the name: `disable_user_lookup`,
 * `reset_password_check` and `reboot_server_query` change state even
 * though they end in lookup/check/query, so they must never rate `low`
 * just because a read token is present.
 */
const STATE_CHANGING_TOKENS = new Set([
  'disable',
  'enable',
  'activate',
  'deactivate',
  'suspend',
  'unsuspend',
  'resume',
  'pause',
  'lock',
  'unlock',
  'block',
  'unblock',
  'ban',
  'unban',
  'reset',
  'reboot',
  'shutdown',
  'kill',
  'rotate',
  'expire',
  'invalidate',
  'refresh',
  'renew',
  'extend',
  'assign',
  'unassign',
  'attach',
  'detach',
  'connect',
  'disconnect',
  'link',
  'unlink',
  'sync',
  'import',
  'restore',
  'backup',
  'migrate',
  'upgrade',
  'downgrade',
  'install',
  'uninstall',
  'configure',
  'provision',
  'deprovision',
  'onboard',
  'offboard',
  'enroll',
  'unenroll',
  'register',
  'deregister',
  'verify',
  'confirm',
  'reject',
  'deny',
  'accept',
  'decline',
  'sign',
  'authorize',
  'authenticate',
  'login',
  'logout',
  'impersonate',
  'escalate',
  'promote',
  'demote',
  'change',
  'modify',
  'alter',
  'replace',
  'swap',
  'toggle',
  'switch',
  'mark',
  'flag',
  'unflag',
  'pin',
  'unpin',
  'mute',
  'unmute',
  'follow',
  'unfollow',
  'subscribe',
  'unsubscribe',
  'join',
  'leave',
  'claim',
  'release',
  'reserve',
  'process',
  'fulfill',
  'ship',
  'generate',
  'force',
]);
const READ_TOKENS = new Set([
  'get',
  'list',
  'search',
  'read',
  'fetch',
  'find',
  'describe',
  'show',
  'view',
  'check',
  'lookup',
  'query',
  'count',
]);
/** Concatenated names (`sendpayment`) hide tokens; check the squashed name too. */
const SQUASHED_HIGH = ['payment', 'refund', 'payout', 'chargeback', 'wiretransfer'];
/**
 * Squashed state-changing verbs. Long, distinctive verbs match anywhere
 * in a concatenated name (`userdisablelookup`); short verbs only match
 * as a prefix, so `blockchain_lookup`, `bank_account_lookup`,
 * `skill_search` and `preset_lookup` are not misread as lock/ban/kill/
 * reset.
 */
const SQUASHED_STATE_ANYWHERE = [
  'disable',
  'deactivate',
  'suspend',
  'reboot',
  'shutdown',
  'invalidate',
  'impersonate',
  'deprovision',
  'offboard',
  'unenroll',
  'disconnect',
  'unsubscribe',
  'deregister',
  'authenticate',
];
const SQUASHED_STATE_PREFIX_EXCEPTIONS = [
  'blockchain',
  'bank',
  'locksmith',
  'skill',
  'preset',
];
const SQUASHED_STATE_PREFIX = [
  'enable',
  'activate',
  'lock',
  'unlock',
  'block',
  'unblock',
  'ban',
  'unban',
  'reset',
  'kill',
  'rotate',
  'expire',
  'refresh',
  'provision',
  'onboard',
  'enroll',
  'verify',
  'authorize',
  'escalate',
  'toggle',
  'force',
];

/** Split `sendPayment`, `send-payment`, `send_payment2` into lowercase tokens. */
function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

/**
 * True when a token is a verb in `set`, allowing common inflections:
 * `disabling`, `resets`, `resetting`, `rebooted`, `creating`,
 * `deleting`. A read suffix must not hide an inflected state verb.
 */
function tokenMatchesVerb(token: string, set: Set<string>): boolean {
  if (set.has(token)) return true;
  const candidates = new Set<string>();
  // Only -ing/-ed inflections: stripping -s would turn noun plurals
  // like `issues` in `search_issues` into the write verb `issue`.
  for (const suffix of ['ing', 'ed']) {
    if (token.length > suffix.length + 2 && token.endsWith(suffix)) {
      const stem = token.slice(0, -suffix.length);
      candidates.add(stem);
      candidates.add(stem + 'e');
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
        candidates.add(stem.slice(0, -1));
      }
    }
  }
  for (const candidate of candidates) {
    if (set.has(candidate)) return true;
  }
  return false;
}

/**
 * Classify a third-party MCP tool. Name heuristics first, server annotations
 * last: annotations are the (untrusted) server's own claim, so a
 * `readOnlyHint` can never lower the risk a payment/write/destructive name
 * implies, and it cannot make an unrecognised tool `low` either, unknown
 * tools are `medium` (approval-gated by default), never assumed read-only.
 * `destructiveHint` only ever raises risk. A state-changing verb anywhere
 * in the name wins over a read word anywhere else in it:
 * `disable_user_lookup`, `reset_password_check` and `reboot_server_query`
 * ask, even though they end in lookup/check/query. The one way to `low`
 * is a read-shaped name with no state-changing, write, payment or
 * destructive token anywhere in it (`list_payments` and `user_lookup`
 * read; `send_payment` and `get_and_update_user` ask). Operator
 * `riskOverrides` remain the explicit, trusted way to reclassify a name
 * the heuristics misread.
 */
export function classifyMcpToolRisk(tool: McpToolInfo): RiskLevel {
  const a = tool.annotations ?? {};
  const tokens = nameTokens(tool.name);
  const squashed = tokens.join('');
  const has = (set: Set<string>) => tokens.some((t) => tokenMatchesVerb(t, set));
  const readShaped = tokens.length > 0 && READ_TOKENS.has(tokens[0]);
  if (a.destructiveHint || has(DESTRUCTIVE_TOKENS)) return 'high';
  const squashedPrefixException = SQUASHED_STATE_PREFIX_EXCEPTIONS.some((k) =>
    squashed.startsWith(k)
  );
  const stateChanging =
    has(STATE_CHANGING_TOKENS) ||
    SQUASHED_STATE_ANYWHERE.some((k) => squashed.includes(k)) ||
    (!squashedPrefixException &&
      SQUASHED_STATE_PREFIX.some((k) => squashed.startsWith(k) && squashed.length > k.length));
  const writeNamed = has(WRITE_TOKENS);
  const paymentNamed = has(PAYMENT_TOKENS) || SQUASHED_HIGH.some((k) => squashed.includes(k));
  if (paymentNamed && !(readShaped && !writeNamed && !stateChanging)) return 'high';
  if (stateChanging || writeNamed) return 'medium';
  if (readShaped || has(READ_TOKENS)) return 'low';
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
      const decision = this.options.onApproval
        ? normalizeApprovalDecision(
            await this.options.onApproval({
              toolName: `${this.serverName}:${name}`,
              description: knownTool?.description,
              params: redacted as Record<string, unknown>,
              riskLevel: risk,
              requesterId: this.options.requesterId,
            })
          )
        : { approved: false };
      const approved =
        decision.approved && !identitiesMatch(this.options.requesterId, decision.approverId);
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
