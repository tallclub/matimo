/**
 * Attenuated delegation: a parent agent hands a sub-agent strictly
 * narrower permissions — fewer tools, lower max risk, subset of roles,
 * no later expiry, no larger call budget. Widening is refused at
 * delegation time, and every delegated call is re-checked at execute
 * time (revocation, expiry, budget, tool pattern, risk).
 *
 * ```ts
 * const child = matimo.delegate({
 *   agentId: 'researcher-1',
 *   tools: ['search_*', 'calculator'],
 *   maxRisk: 'low',
 *   roles: ['reader'],
 *   expiresInSeconds: 600,
 *   maxCalls: 50,
 * });
 * await child.execute('search_web', { query: 'matimo' });
 * const grandchild = child.delegate({ agentId: 'researcher-1a', maxCalls: 5 });
 * child.revoke(); // also revokes grandchildren
 * ```
 *
 * The host creates root delegations and is the authority for them; only
 * child delegations are attenuation-checked against their parent. The
 * delegated identity (agentId/roles/environment) always wins over any
 * context passed to a delegated execute() — a sub-agent cannot escalate
 * by supplying its own context. Caller-supplied `approved` / `onApproval`
 * options are stripped for the same reason: a sub-agent cannot approve
 * its own call.
 *
 * A `maxCalls` budget caps the whole subtree under that grant, wherever
 * in the chain it was set: every admitted call reserves one unit from
 * every finite ancestor budget (and its own) synchronously, before any
 * await, so descendants and concurrent calls cannot collectively exceed
 * any grant in the chain.
 *
 * Pure attenuation logic lives here; the instance supplies execution.
 * Mirrors policy/delegation.py; both assert
 * conformance/policy/delegation-idempotency.json.
 */

import { randomUUID } from 'crypto';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import type { ExecuteOptions } from '../core/types.js';
import { TRUSTED_APPROVAL_OPTION } from '../approval/approval-handler.js';
import type { PolicyContext, RiskLevel } from './types.js';

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export function riskRank(risk: RiskLevel): number {
  return RISK_RANK[risk];
}

/** What a caller asks for when delegating. All fields optional except agentId. */
export interface DelegationRequest {
  agentId: string;
  /** Tool name patterns: exact, `prefix*`, or `*`. Default: inherit parent. */
  tools?: string[];
  /** Highest execution risk the sub-agent may run. Default: inherit parent. */
  maxRisk?: RiskLevel;
  /** Roles for the sub-agent; must be a subset of the parent's. */
  roles?: string[];
  /** Environment; a child cannot change its parent's. */
  environment?: string;
  /** Lifetime from now, seconds. A child cannot outlive its parent. */
  expiresInSeconds?: number;
  /** Call budget. A child cannot exceed its parent's remaining budget. */
  maxCalls?: number;
}

/** A resolved grant: every limit concrete. */
export interface DelegationGrant {
  id: string;
  agentId: string;
  parentAgentId?: string;
  tools: string[];
  maxRisk: RiskLevel;
  roles: string[];
  environment?: string;
  /** Epoch milliseconds; undefined means no expiry (root grants only). */
  expiresAt?: number;
  maxCalls?: number;
}

/** True when a tool name matches a delegation pattern. */
export function toolPatternMatches(pattern: string, toolName: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return toolName.startsWith(pattern.slice(0, -1));
  return pattern === toolName;
}

/**
 * True when every tool the child pattern allows is also allowed by the
 * parent pattern. Patterns are exact names, `prefix*`, or `*` — the only
 * shapes whose subset relation is decidable without enumerating tools.
 */
export function toolPatternIsSubset(child: string, parent: string): boolean {
  if (parent === '*') return true;
  if (child === '*') return false;
  const childIsPrefix = child.endsWith('*');
  const parentIsPrefix = parent.endsWith('*');
  if (parentIsPrefix) {
    const parentPrefix = parent.slice(0, -1);
    return childIsPrefix
      ? child.slice(0, -1).startsWith(parentPrefix)
      : child.startsWith(parentPrefix);
  }
  return !childIsPrefix && child === parent;
}

/**
 * Resolve a delegation request against its parent grant (undefined for a
 * root grant, where the host is the authority). Returns the concrete
 * grant, or throws DELEGATION_DENIED naming every widening attempt.
 * `parentRemainingCalls` is the parent's budget left right now.
 */
export function resolveDelegation(
  parent: DelegationGrant | undefined,
  request: DelegationRequest,
  parentRemainingCalls: number | undefined,
  now: number = Date.now()
): DelegationGrant {
  if (!request.agentId) {
    throw new MatimoError('delegation needs an agentId', ErrorCode.INVALID_PARAMETER, {});
  }
  if (
    request.maxCalls !== undefined &&
    (!Number.isInteger(request.maxCalls) || request.maxCalls < 0)
  ) {
    throw new MatimoError('maxCalls must be a non-negative integer', ErrorCode.INVALID_PARAMETER, {
      maxCalls: request.maxCalls,
    });
  }
  if (request.expiresInSeconds !== undefined && request.expiresInSeconds <= 0) {
    throw new MatimoError('expiresInSeconds must be positive', ErrorCode.INVALID_PARAMETER, {
      expiresInSeconds: request.expiresInSeconds,
    });
  }

  const grant: DelegationGrant = {
    id: randomUUID(),
    agentId: request.agentId,
    ...(parent ? { parentAgentId: parent.agentId } : {}),
    tools: request.tools ?? parent?.tools ?? ['*'],
    maxRisk: request.maxRisk ?? parent?.maxRisk ?? 'critical',
    roles: request.roles ?? parent?.roles ?? [],
    environment: request.environment ?? parent?.environment,
    expiresAt:
      request.expiresInSeconds !== undefined
        ? now + request.expiresInSeconds * 1000
        : parent?.expiresAt,
    maxCalls: request.maxCalls ?? parentRemainingCalls,
  };

  if (parent) {
    const problems = attenuationProblems(parent, grant, parentRemainingCalls);
    if (problems.length > 0) {
      throw new MatimoError(
        `Delegation to '${request.agentId}' would widen permissions: ${problems.join('; ')}`,
        ErrorCode.DELEGATION_DENIED,
        { agentId: request.agentId, parentAgentId: parent.agentId, problems }
      );
    }
    // A child never outlives its parent, even if it asked for longer —
    // attenuationProblems already refused that; clamp the inherited case.
    if (parent.expiresAt !== undefined) {
      grant.expiresAt = Math.min(grant.expiresAt ?? parent.expiresAt, parent.expiresAt);
    }
  }
  return grant;
}

/** Every way `child` widens `parent`; empty means properly attenuated. */
export function attenuationProblems(
  parent: DelegationGrant,
  child: DelegationGrant,
  parentRemainingCalls: number | undefined
): string[] {
  const problems: string[] = [];
  for (const pattern of child.tools) {
    if (!parent.tools.some((parentPattern) => toolPatternIsSubset(pattern, parentPattern))) {
      problems.push(`tool pattern '${pattern}' is outside the parent grant`);
    }
  }
  if (RISK_RANK[child.maxRisk] > RISK_RANK[parent.maxRisk]) {
    problems.push(`maxRisk '${child.maxRisk}' exceeds parent '${parent.maxRisk}'`);
  }
  for (const role of child.roles) {
    if (!parent.roles.includes(role)) {
      problems.push(`role '${role}' is not held by the parent`);
    }
  }
  if (
    parent.environment !== undefined &&
    child.environment !== undefined &&
    child.environment !== parent.environment
  ) {
    problems.push(`environment '${child.environment}' differs from parent '${parent.environment}'`);
  }
  if (
    parent.expiresAt !== undefined &&
    child.expiresAt !== undefined &&
    child.expiresAt > parent.expiresAt
  ) {
    problems.push('expiry is later than the parent grant');
  }
  if (
    parentRemainingCalls !== undefined &&
    child.maxCalls !== undefined &&
    child.maxCalls > parentRemainingCalls
  ) {
    problems.push(
      `maxCalls ${child.maxCalls} exceeds parent remaining budget ${parentRemainingCalls}`
    );
  }
  return problems;
}

/**
 * Shared mutable state along a delegation chain. Budgets live on each
 * agent node (a grant caps its whole subtree); `budget` is retained as
 * an additional chain-wide cap for hosts that construct agents directly.
 */
export interface DelegationChainState {
  /** Additional shared call budget across the chain; undefined = none. */
  budget?: { remaining: number };
}

export interface DelegatedExecutor {
  execute(
    toolName: string,
    params: Record<string, unknown>,
    options: ExecuteOptions
  ): Promise<unknown>;
  /** Execution risk of a registered tool, or undefined when unknown. */
  toolRisk(toolName: string): RiskLevel | undefined;
  listToolNames(): string[];
  onCreated(grant: DelegationGrant): void;
  onRevoked(grant: DelegationGrant): void;
  onDenied(grant: DelegationGrant, toolName: string, reason: string): void;
}

/**
 * A sub-agent handle with attenuated permissions. Created by
 * `matimo.delegate(...)` or `parent.delegate(...)`; never constructed
 * directly by hosts.
 */
export class DelegatedAgent {
  readonly #grant: DelegationGrant;
  readonly #executor: DelegatedExecutor;
  readonly #chain: DelegationChainState;
  readonly #parent: DelegatedAgent | undefined;
  #callsUsed = 0;
  #revoked = false;
  /** Units left under this grant for this agent AND all descendants. */
  #subtreeRemaining: number | undefined;

  constructor(
    grant: DelegationGrant,
    executor: DelegatedExecutor,
    chain: DelegationChainState,
    parent?: DelegatedAgent
  ) {
    // Snapshot + freeze: mutating the object a caller holds must not
    // widen the grant this agent actually enforces.
    this.#grant = Object.freeze({
      ...grant,
      tools: Object.freeze([...grant.tools]) as unknown as string[],
      roles: Object.freeze([...grant.roles]) as unknown as string[],
    });
    this.#executor = executor;
    this.#chain = chain;
    this.#parent = parent;
    this.#subtreeRemaining = grant.maxCalls;
  }

  /** The frozen grant snapshot this agent enforces. */
  get grant(): DelegationGrant {
    return this.#grant;
  }

  get agentId(): string {
    return this.grant.agentId;
  }

  /** Calls this agent itself has made (admitted calls, success or failure). */
  get callsUsed(): number {
    return this.#callsUsed;
  }

  /**
   * Budget left for this agent's subtree: the tightest finite budget on
   * the path to the root (each grant caps all its descendants), or
   * undefined when no grant in the chain is capped.
   */
  get remainingCalls(): number | undefined {
    let remaining = this.#chain.budget?.remaining;
    for (let node: DelegatedAgent | undefined = this; node; node = node.#parent) {
      if (node.#subtreeRemaining !== undefined) {
        remaining =
          remaining === undefined
            ? node.#subtreeRemaining
            : Math.min(remaining, node.#subtreeRemaining);
      }
    }
    return remaining;
  }

  /** True when this grant or any ancestor grant has expired. */
  get #expired(): boolean {
    const now = Date.now();
    for (let node: DelegatedAgent | undefined = this; node; node = node.#parent) {
      if (node.#grant.expiresAt !== undefined && now >= node.#grant.expiresAt) return true;
    }
    return false;
  }

  /**
   * Atomically reserve one call against every finite budget in the
   * chain. Synchronous check-then-decrement with no await in between:
   * concurrent calls and sibling subtrees cannot overrun any grant.
   * Returns false (reserving nothing) when any budget is exhausted.
   */
  #reserveCall(): boolean {
    if (this.#chain.budget && this.#chain.budget.remaining <= 0) return false;
    for (let node: DelegatedAgent | undefined = this; node; node = node.#parent) {
      if (node.#subtreeRemaining !== undefined && node.#subtreeRemaining <= 0) return false;
    }
    if (this.#chain.budget) this.#chain.budget.remaining -= 1;
    for (let node: DelegatedAgent | undefined = this; node; node = node.#parent) {
      if (node.#subtreeRemaining !== undefined) node.#subtreeRemaining -= 1;
    }
    this.#callsUsed += 1;
    return true;
  }

  /** True when this grant or any ancestor grant was revoked. */
  get revoked(): boolean {
    return this.#revoked || (this.#parent?.revoked ?? false);
  }

  /** The policy context this agent's calls carry. Identity always wins. */
  get context(): PolicyContext {
    return {
      agentId: this.grant.agentId,
      roles: [...this.grant.roles],
      ...(this.grant.environment !== undefined ? { environment: this.grant.environment } : {}),
      metadata: {
        delegationId: this.grant.id,
        ...(this.grant.parentAgentId !== undefined
          ? { parentAgentId: this.grant.parentAgentId }
          : {}),
      },
    };
  }

  /** Tools this agent may call, by pattern and risk ceiling. */
  listTools(): string[] {
    return this.#executor
      .listToolNames()
      .filter((name) => this.grant.tools.some((p) => toolPatternMatches(p, name)))
      .filter((name) => {
        const risk = this.#executor.toolRisk(name);
        return risk !== undefined && RISK_RANK[risk] <= RISK_RANK[this.grant.maxRisk];
      });
  }

  /** Delegate further — narrower only. Widening throws DELEGATION_DENIED. */
  delegate(request: DelegationRequest): DelegatedAgent {
    const grant = resolveDelegation(this.grant, request, this.remainingCalls);
    const child = new DelegatedAgent(grant, this.#executor, this.#chain, this);
    this.#executor.onCreated(grant);
    return child;
  }

  /** Revoke this agent; descendants are revoked through the parent chain. */
  revoke(): void {
    if (this.#revoked) return;
    this.#revoked = true;
    this.#executor.onRevoked(this.grant);
  }

  /**
   * Execute a tool under this grant. Delegation checks (revoked, expiry,
   * budget, tool pattern, risk ceiling) run before the instance's own
   * policy/approval gates. An admitted call consumes budget whether the
   * tool then succeeds or fails.
   */
  async execute(
    toolName: string,
    params: Record<string, unknown>,
    options?: ExecuteOptions
  ): Promise<unknown> {
    const deny = (reason: string): never => {
      this.#executor.onDenied(this.grant, toolName, reason);
      throw new MatimoError(
        `Delegation denied '${toolName}' for agent '${this.grant.agentId}': ${reason}`,
        ErrorCode.DELEGATION_DENIED,
        { agentId: this.grant.agentId, toolName, reason }
      );
    };
    if (this.revoked) deny('grant revoked');
    if (this.#expired) {
      deny('grant expired');
    }
    if (!this.grant.tools.some((p) => toolPatternMatches(p, toolName))) {
      deny('tool is outside the delegated tool patterns');
    }
    const risk = this.#executor.toolRisk(toolName);
    if (risk !== undefined && RISK_RANK[risk] > RISK_RANK[this.grant.maxRisk]) {
      deny(`tool risk '${risk}' exceeds delegated maxRisk '${this.grant.maxRisk}'`);
    }
    // Reserve before executing (and before any await): an admitted call
    // consumes budget from every capped ancestor whether it then
    // succeeds, fails, or is refused by a later gate.
    if (!this.#reserveCall()) {
      deny('call budget exhausted');
    }
    // Strip self-approval: `approved` / `onApproval` supplied by the
    // sub-agent must never skip or decide the human approval gate.
    const safeOptions = { ...(options ?? {}) };
    delete safeOptions.approved;
    delete safeOptions.onApproval;
    // The internal trusted-approval channel (async resume) is host-only;
    // a sub-agent must not smuggle it through delegated options.
    delete safeOptions[TRUSTED_APPROVAL_OPTION];
    return this.#executor.execute(toolName, params, {
      ...safeOptions,
      context: this.context,
    });
  }
}
