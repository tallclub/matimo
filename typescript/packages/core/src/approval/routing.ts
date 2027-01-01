/**
 * Approver routing with SLA + escalation (feature 8).
 *
 * Turns one `ApprovalCallback` into a routed decision: a request is matched
 * to the first route whose tool glob / risk / numeric-param threshold fits,
 * that tier's approvers are asked in parallel until `quorum` of them approve
 * (or enough deny that quorum is impossible), and if the tier does not decide
 * within `slaSeconds` the request escalates to the next tier. Exhausting
 * every tier denies — silence is never consent.
 *
 * The requester can never approve their own request: an approver id equal to
 * `request.requesterId` is dropped from every tier (two-person rule).
 *
 * Mirrors python/packages/core/src/matimo/approval/routing.py.
 */

import type { ApprovalCallback, ApprovalRequest } from './approval-handler.js';
import type { RiskLevel } from '../policy/types.js';

export type { RiskLevel };

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/** One approver: an id plus the async channel that asks them (Slack, email, UI…). */
export type ApproverFn = (
  request: ApprovalRequest,
  context: { approverId: string; tier: number; routeName: string; deadlineMs: number }
) => Promise<boolean>;

export interface ApproverTier {
  /** Approver ids asked in parallel at this tier. */
  approvers: string[];
  /** Approvals needed at this tier (default 1). Must be ≤ approvers.length. */
  quorum?: number;
  /** Seconds this tier has to decide before escalating (default: route SLA). */
  slaSeconds?: number;
}

export interface ApprovalRoute {
  name: string;
  /** Glob matched case-insensitively against the tool name (`*` wildcard). Default `*`. */
  toolPattern?: string;
  /** Only match these risk levels (request.riskLevel, default 'medium'). */
  riskLevels?: RiskLevel[];
  /** Only match at/above this risk level. */
  minRiskLevel?: RiskLevel;
  /** Numeric param that must be ≥ `minAmount` (e.g. `amount` for refunds). */
  amountParam?: string;
  minAmount?: number;
  /** Tiers in escalation order: tier 0 first, then escalate. */
  tiers: ApproverTier[];
  /** Default SLA per tier in seconds (default 3600). */
  slaSeconds?: number;
}

export type RoutingEventType =
  | 'routed'
  | 'tier_approved'
  | 'tier_denied'
  | 'tier_timed_out'
  | 'escalated'
  | 'approved'
  | 'denied'
  | 'no_route';

export interface RoutingEvent {
  type: RoutingEventType;
  toolName: string;
  routeName?: string;
  tier?: number;
  approverIds?: string[];
  atMs: number;
  detail?: string;
}

export interface RoutedApprovalOptions {
  routes: ApprovalRoute[];
  /** How to ask each approver id. Every id named in a route must exist here. */
  approvers: Record<string, ApproverFn>;
  /** Used when no route matches. Omit to deny unmatched requests. */
  fallback?: ApprovalCallback;
  onEvent?: (event: RoutingEvent) => void;
  /** Injectable clock (ms) for tests. */
  now?: () => number;
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

/** First route matching this request, or undefined. Pure; exported for tests/hosts. */
export function resolveRoute(
  request: ApprovalRequest,
  routes: ApprovalRoute[]
): ApprovalRoute | undefined {
  const risk: RiskLevel = request.riskLevel ?? 'medium';
  return routes.find((route) => {
    if (!globMatch(route.toolPattern ?? '*', request.toolName)) return false;
    if (route.riskLevels && !route.riskLevels.includes(risk)) return false;
    if (route.minRiskLevel && RISK_RANK[risk] < RISK_RANK[route.minRiskLevel]) return false;
    if (route.amountParam !== undefined) {
      const amount = request.params?.[route.amountParam];
      // NaN/Infinity must not match: NaN comparisons are false, which would
      // otherwise let a non-finite amount into any amount-gated route.
      if (typeof amount !== 'number' || !Number.isFinite(amount)) return false;
      if (amount < (route.minAmount ?? 0)) return false;
    }
    return true;
  });
}

function validate(options: RoutedApprovalOptions): void {
  for (const route of options.routes) {
    if (!route.tiers.length) throw new Error(`Approval route '${route.name}' has no tiers`);
    if (
      route.slaSeconds !== undefined &&
      (!Number.isFinite(route.slaSeconds) || route.slaSeconds <= 0)
    ) {
      throw new Error(`Approval route '${route.name}' slaSeconds must be a finite number > 0`);
    }
    if (route.minAmount !== undefined && !Number.isFinite(route.minAmount)) {
      throw new Error(`Approval route '${route.name}' minAmount must be a finite number`);
    }
    route.tiers.forEach((tier, i) => {
      if (!tier.approvers.length) {
        throw new Error(`Approval route '${route.name}' tier ${i} has no approvers`);
      }
      if (new Set(tier.approvers).size !== tier.approvers.length) {
        throw new Error(`Approval route '${route.name}' tier ${i} lists an approver twice`);
      }
      const quorum = tier.quorum ?? 1;
      if (!Number.isInteger(quorum) || quorum < 1 || quorum > tier.approvers.length) {
        throw new Error(
          `Approval route '${route.name}' tier ${i} quorum must be 1..${tier.approvers.length}`
        );
      }
      if (
        tier.slaSeconds !== undefined &&
        (!Number.isFinite(tier.slaSeconds) || tier.slaSeconds <= 0)
      ) {
        throw new Error(
          `Approval route '${route.name}' tier ${i} slaSeconds must be a finite number > 0`
        );
      }
      for (const id of tier.approvers) {
        if (!options.approvers[id]) {
          throw new Error(`Approval route '${route.name}' names unknown approver '${id}'`);
        }
      }
    });
  }
}

/**
 * Build an `ApprovalCallback` that routes, enforces per-tier SLA, and
 * escalates. Pass it as `onApproval` to `MatimoInstance.init()`.
 */
export function createRoutedApprovalCallback(options: RoutedApprovalOptions): ApprovalCallback {
  validate(options);
  const now = options.now ?? (() => Date.now());
  const emit = (event: Omit<RoutingEvent, 'atMs'>) => options.onEvent?.({ ...event, atMs: now() });

  return async (request) => {
    const route = resolveRoute(request, options.routes);
    if (!route) {
      emit({ type: 'no_route', toolName: request.toolName });
      if (options.fallback) return options.fallback(request);
      emit({ type: 'denied', toolName: request.toolName, detail: 'no matching route' });
      return false;
    }
    emit({ type: 'routed', toolName: request.toolName, routeName: route.name });

    for (let tierIndex = 0; tierIndex < route.tiers.length; tierIndex++) {
      const tier = route.tiers[tierIndex];
      // Two-person rule: the requester never decides their own request.
      const ids = tier.approvers.filter((id) => id !== request.requesterId);
      const quorum = tier.quorum ?? 1;
      if (ids.length < quorum) {
        emit({
          type: 'tier_denied',
          toolName: request.toolName,
          routeName: route.name,
          tier: tierIndex,
          approverIds: ids,
          detail: 'quorum unreachable after requester exclusion',
        });
        continue;
      }
      const slaMs = (tier.slaSeconds ?? route.slaSeconds ?? 3600) * 1000;
      const deadlineMs = now() + slaMs;
      const outcome = await askTier(ids, quorum, slaMs, (id) =>
        options.approvers[id](request, {
          approverId: id,
          tier: tierIndex,
          routeName: route.name,
          deadlineMs,
        })
      );
      if (outcome === 'approved') {
        emit({
          type: 'tier_approved',
          toolName: request.toolName,
          routeName: route.name,
          tier: tierIndex,
          approverIds: ids,
        });
        emit({
          type: 'approved',
          toolName: request.toolName,
          routeName: route.name,
          tier: tierIndex,
        });
        return true;
      }
      if (outcome === 'denied') {
        // An explicit denial is a decision, not silence: do not escalate past it.
        emit({
          type: 'tier_denied',
          toolName: request.toolName,
          routeName: route.name,
          tier: tierIndex,
          approverIds: ids,
        });
        emit({
          type: 'denied',
          toolName: request.toolName,
          routeName: route.name,
          tier: tierIndex,
        });
        return false;
      }
      emit({
        type: 'tier_timed_out',
        toolName: request.toolName,
        routeName: route.name,
        tier: tierIndex,
        approverIds: ids,
      });
      if (tierIndex + 1 < route.tiers.length) {
        emit({
          type: 'escalated',
          toolName: request.toolName,
          routeName: route.name,
          tier: tierIndex + 1,
        });
      }
    }
    emit({
      type: 'denied',
      toolName: request.toolName,
      routeName: route.name,
      detail: 'all tiers timed out (SLA exhausted)',
    });
    return false;
  };
}

type TierOutcome = 'approved' | 'denied' | 'timed_out';

function askTier(
  ids: string[],
  quorum: number,
  slaMs: number,
  ask: (id: string) => Promise<boolean>
): Promise<TierOutcome> {
  return new Promise((resolve) => {
    let approvals = 0;
    let denials = 0;
    let settled = false;
    const finish = (outcome: TierOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish('timed_out'), slaMs);
    // A pending SLA timer must not keep a CLI process alive on its own.
    (timer as unknown as { unref?: () => void }).unref?.();
    for (const id of ids) {
      // A throwing approver channel counts as a denial from that approver,
      // never as an approval and never as a crash of the whole request.
      Promise.resolve()
        .then(() => ask(id))
        .then(
          (ok) => {
            if (ok) approvals++;
            else denials++;
            if (approvals >= quorum) finish('approved');
            else if (ids.length - denials < quorum) finish('denied');
          },
          () => {
            denials++;
            if (ids.length - denials < quorum) finish('denied');
          }
        );
    }
  });
}
