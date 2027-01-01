/**
 * Budgets, spend caps, rate limits, and a kill switch for agent tool calls.
 *
 * `BudgetGuard` is an in-memory, single-process guard you consult before a
 * call runs:
 *
 *   const guard = new BudgetGuard({ spendCap: 1000, rateLimitCalls: 100,
 *                                   rateLimitWindowSeconds: 3600 });
 *   const decision = guard.checkAndRecord('stripe_create_refund', 750);
 *   if (!decision.allowed) throw new Error(decision.reason);
 *   // ... run the tool ...
 *
 * `check` never counts a call; `record`/`checkAndRecord` only count calls
 * that were allowed. Caps apply over a fixed window that starts at the
 * first recorded call and resets after `windowSeconds` (no window =
 * lifetime of the guard). The kill switch blocks everything until
 * released, and can be shared between guards or tripped at startup with
 * `MATIMO_KILL_SWITCH=1`.
 *
 * This is deliberately not a distributed limiter: multi-process
 * deployments need their own shared store in front of the same decision
 * shape.
 *
 * Mirrors: python/packages/core/src/matimo/policy/budgets.py
 */

export type BudgetCode =
  'ok' | 'kill_switch' | 'spend_cap' | 'tool_spend_cap' | 'rate_limit' | 'tool_rate_limit';

/** A shareable on/off switch that blocks every guarded call. */
export class KillSwitch {
  private _engaged: boolean;
  private _reason: string | null;

  constructor(engaged = false, reason?: string) {
    this._engaged = engaged;
    this._reason = engaged ? (reason ?? null) : null;
  }

  get engaged(): boolean {
    return this._engaged;
  }

  get reason(): string | null {
    return this._reason;
  }

  engage(reason = 'Kill switch engaged'): void {
    this._engaged = true;
    this._reason = reason;
  }

  release(): void {
    this._engaged = false;
    this._reason = null;
  }
}

/** Result of a budget check. Mirrors BudgetDecision in budgets.py. */
export interface BudgetDecision {
  allowed: boolean;
  code: BudgetCode;
  reason: string;
  toolName: string;
  amount: number;
  spent: number;
  remaining: number | null;
  calls: number;
}

export interface BudgetGuardOptions {
  spendCap?: number;
  perToolSpendCaps?: Record<string, number>;
  rateLimitCalls?: number;
  rateLimitWindowSeconds?: number;
  perToolRateLimits?: Record<string, number>;
  windowSeconds?: number;
  killSwitch?: KillSwitch;
  /** Seconds since epoch; injectable for tests. */
  clock?: () => number;
}

/** Spend caps + rate limits + kill switch. Mirrors budgets.py. */
export class BudgetGuard {
  readonly spendCap?: number;
  readonly perToolSpendCaps: Record<string, number>;
  readonly rateLimitCalls?: number;
  readonly rateLimitWindowSeconds?: number;
  readonly perToolRateLimits: Record<string, number>;
  readonly windowSeconds?: number;
  readonly killSwitch: KillSwitch;
  private readonly clock: () => number;
  private spentTotal = 0;
  private callCount = 0;
  private toolSpent: Record<string, number> = {};
  private toolCalls: Record<string, number[]> = {};
  private callTimes: number[] = [];
  private windowStart: number | null = null;

  constructor(options: BudgetGuardOptions = {}) {
    if (options.spendCap !== undefined && options.spendCap <= 0) {
      throw new Error('spendCap must be positive');
    }
    for (const [tool, cap] of Object.entries(options.perToolSpendCaps ?? {})) {
      if (cap <= 0) {
        throw new Error(`per-tool spend cap for '${tool}' must be positive`);
      }
    }
    if (options.rateLimitCalls !== undefined) {
      if (options.rateLimitCalls < 1) {
        throw new Error('rateLimitCalls must be at least 1');
      }
      if (!options.rateLimitWindowSeconds || options.rateLimitWindowSeconds <= 0) {
        throw new Error('rateLimitWindowSeconds must be positive with rateLimitCalls');
      }
    }
    for (const [tool, limit] of Object.entries(options.perToolRateLimits ?? {})) {
      if (limit < 1) {
        throw new Error(`per-tool rate limit for '${tool}' must be at least 1`);
      }
    }
    if (
      options.perToolRateLimits &&
      Object.keys(options.perToolRateLimits).length &&
      !(options.rateLimitWindowSeconds && options.rateLimitWindowSeconds > 0)
    ) {
      throw new Error('rateLimitWindowSeconds must be positive with perToolRateLimits');
    }
    if (options.windowSeconds !== undefined && options.windowSeconds <= 0) {
      throw new Error('windowSeconds must be positive');
    }

    this.spendCap = options.spendCap;
    this.perToolSpendCaps = { ...(options.perToolSpendCaps ?? {}) };
    this.rateLimitCalls = options.rateLimitCalls;
    this.rateLimitWindowSeconds = options.rateLimitWindowSeconds;
    this.perToolRateLimits = { ...(options.perToolRateLimits ?? {}) };
    this.windowSeconds = options.windowSeconds;
    const envKill = (process.env.MATIMO_KILL_SWITCH ?? '').toLowerCase();
    this.killSwitch =
      options.killSwitch ??
      new KillSwitch(envKill === '1' || envKill === 'true', 'MATIMO_KILL_SWITCH is set');
    this.clock = options.clock ?? (() => Date.now() / 1000);
  }

  engageKillSwitch(reason = 'Kill switch engaged'): void {
    this.killSwitch.engage(reason);
  }

  releaseKillSwitch(): void {
    this.killSwitch.release();
  }

  private now(now?: number): number {
    return now ?? this.clock();
  }

  private maybeResetWindow(now: number): void {
    if (this.windowSeconds === undefined) {
      return;
    }
    if (this.windowStart === null) {
      this.windowStart = now;
      return;
    }
    if (now >= this.windowStart + this.windowSeconds) {
      this.spentTotal = 0;
      this.callCount = 0;
      this.toolSpent = {};
      this.windowStart = now;
    }
  }

  private recent(times: number[], now: number): number[] {
    const window = this.rateLimitWindowSeconds ?? 0;
    return times.filter((t) => t > now - window);
  }

  private decision(
    allowed: boolean,
    code: BudgetCode,
    reason: string,
    toolName: string,
    amount: number
  ): BudgetDecision {
    return {
      allowed,
      code,
      reason,
      toolName,
      amount,
      spent: this.spentTotal,
      remaining: this.spendCap === undefined ? null : Math.max(this.spendCap - this.spentTotal, 0),
      calls: this.callCount,
    };
  }

  /** Would this call be allowed? Never counts a call. */
  check(toolName: string, amount = 0, now?: number): BudgetDecision {
    if (amount < 0) {
      throw new Error('amount must not be negative');
    }
    const moment = this.now(now);
    this.maybeResetWindow(moment);
    if (this.killSwitch.engaged) {
      return this.decision(
        false,
        'kill_switch',
        this.killSwitch.reason ?? 'Kill switch engaged',
        toolName,
        amount
      );
    }
    if (this.spendCap !== undefined && this.spentTotal + amount > this.spendCap) {
      return this.decision(
        false,
        'spend_cap',
        `Spend cap ${this.spendCap} would be exceeded (spent ${this.spentTotal}, requested ${amount})`,
        toolName,
        amount
      );
    }
    const toolCap = this.perToolSpendCaps[toolName];
    if (toolCap !== undefined && (this.toolSpent[toolName] ?? 0) + amount > toolCap) {
      return this.decision(
        false,
        'tool_spend_cap',
        `Spend cap ${toolCap} for ${toolName} would be exceeded`,
        toolName,
        amount
      );
    }
    if (this.rateLimitCalls !== undefined) {
      if (this.recent(this.callTimes, moment).length >= this.rateLimitCalls) {
        return this.decision(
          false,
          'rate_limit',
          `Rate limit ${this.rateLimitCalls} calls per ${this.rateLimitWindowSeconds}s reached`,
          toolName,
          amount
        );
      }
    }
    const toolLimit = this.perToolRateLimits[toolName];
    if (toolLimit !== undefined) {
      if (this.recent(this.toolCalls[toolName] ?? [], moment).length >= toolLimit) {
        return this.decision(
          false,
          'tool_rate_limit',
          `Rate limit ${toolLimit} calls per ${this.rateLimitWindowSeconds}s reached for ${toolName}`,
          toolName,
          amount
        );
      }
    }
    return this.decision(true, 'ok', 'Within budget', toolName, amount);
  }

  /**
   * Check, and count the call only when allowed. Returns the decision;
   * `spent`/`calls` reflect the state after recording.
   */
  record(toolName: string, amount = 0, now?: number): BudgetDecision {
    const moment = this.now(now);
    const decision = this.check(toolName, amount, moment);
    if (!decision.allowed) {
      return decision;
    }
    this.spentTotal += amount;
    this.callCount += 1;
    this.toolSpent[toolName] = (this.toolSpent[toolName] ?? 0) + amount;
    this.callTimes = [...this.recent(this.callTimes, moment), moment];
    this.toolCalls[toolName] = [...this.recent(this.toolCalls[toolName] ?? [], moment), moment];
    return this.decision(true, 'ok', 'Within budget', toolName, amount);
  }

  /** Alias that reads better at call sites. */
  checkAndRecord(toolName: string, amount = 0, now?: number): BudgetDecision {
    return this.record(toolName, amount, now);
  }

  /** Current counters, for dashboards and audit logs. */
  snapshot(now?: number): Record<string, unknown> {
    const moment = this.now(now);
    this.maybeResetWindow(moment);
    return {
      spent: this.spentTotal,
      spend_cap: this.spendCap ?? null,
      remaining: this.spendCap === undefined ? null : Math.max(this.spendCap - this.spentTotal, 0),
      calls: this.callCount,
      per_tool_spent: { ...this.toolSpent },
      kill_switch_engaged: this.killSwitch.engaged,
      kill_switch_reason: this.killSwitch.reason,
      window_start: this.windowStart,
    };
  }

  /** Clear counters (kill switch state is left untouched). */
  reset(): void {
    this.spentTotal = 0;
    this.callCount = 0;
    this.toolSpent = {};
    this.toolCalls = {};
    this.callTimes = [];
    this.windowStart = null;
  }
}
