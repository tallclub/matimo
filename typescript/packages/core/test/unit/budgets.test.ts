import fs from 'fs';
import path from 'path';
import { BudgetGuard, KillSwitch, type BudgetGuardOptions } from '../../src/policy/budgets';

/**
 * Budgets/kill switch — mirrors python test_budgets.py.
 * Step sequences are the shared conformance fixture both suites assert.
 */

interface Step {
  op: string;
  tool?: string;
  amount?: number;
  now?: number;
  reason?: string;
  expected?: Record<string, unknown>;
}
interface Case {
  name: string;
  config: Record<string, unknown>;
  steps: Step[];
}

const fixture = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../../../conformance/policy/budgets.json'), 'utf8')
) as { cases: Case[] };

function toOptions(config: Record<string, unknown>): BudgetGuardOptions {
  return {
    spendCap: config.spend_cap as number | undefined,
    perToolSpendCaps: config.per_tool_spend_caps as Record<string, number> | undefined,
    rateLimitCalls: config.rate_limit_calls as number | undefined,
    rateLimitWindowSeconds: config.rate_limit_window_seconds as number | undefined,
    perToolRateLimits: config.per_tool_rate_limits as Record<string, number> | undefined,
    windowSeconds: config.window_seconds as number | undefined,
  };
}

describe('budgets conformance', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, testCase) => {
    const guard = new BudgetGuard(toOptions(testCase.config));
    for (const step of testCase.steps) {
      if (step.op === 'engage') {
        guard.engageKillSwitch(step.reason ?? 'Kill switch engaged');
        continue;
      }
      if (step.op === 'release') {
        guard.releaseKillSwitch();
        continue;
      }
      const decision =
        step.op === 'record'
          ? guard.record(step.tool as string, step.amount, step.now)
          : guard.check(step.tool as string, step.amount, step.now);
      for (const [key, value] of Object.entries(step.expected ?? {})) {
        expect((decision as unknown as Record<string, unknown>)[key]).toBe(value);
      }
    }
  });
});

describe('budgets', () => {
  it('snapshot and reset', () => {
    const guard = new BudgetGuard({ spendCap: 500, windowSeconds: 60 });
    guard.record('refund', 125, 10);
    const snap = guard.snapshot(11);
    expect(snap.spent).toBe(125);
    expect(snap.remaining).toBe(375);
    expect(snap.calls).toBe(1);
    expect(snap.per_tool_spent).toEqual({ refund: 125 });
    expect(snap.kill_switch_engaged).toBe(false);
    expect(snap.window_start).toBe(10);
    guard.engageKillSwitch('incident');
    guard.reset();
    const after = guard.snapshot(12);
    expect(after.spent).toBe(0);
    expect(after.kill_switch_engaged).toBe(true);
    expect(after.kill_switch_reason).toBe('incident');
  });

  it('shared kill switch and env', () => {
    const killSwitch = new KillSwitch();
    const a = new BudgetGuard({ killSwitch });
    const b = new BudgetGuard({ killSwitch });
    killSwitch.engage();
    expect(a.check('x', 0, 0).code).toBe('kill_switch');
    expect(b.check('x', 0, 0).reason).toBe('Kill switch engaged');
    killSwitch.release();
    expect(a.check('x', 0, 0).allowed).toBe(true);

    process.env.MATIMO_KILL_SWITCH = '1';
    try {
      const envGuard = new BudgetGuard();
      expect(envGuard.killSwitch.engaged).toBe(true);
      expect(envGuard.check('x', 0, 0).reason).toBe('MATIMO_KILL_SWITCH is set');
    } finally {
      process.env.MATIMO_KILL_SWITCH = '0';
    }
    expect(new BudgetGuard().killSwitch.engaged).toBe(false);
    delete process.env.MATIMO_KILL_SWITCH;
  });

  it('clock injection and alias', () => {
    const ticks = [100, 101];
    const guard = new BudgetGuard({
      rateLimitCalls: 1,
      rateLimitWindowSeconds: 60,
      clock: () => ticks.shift() as number,
    });
    expect(guard.checkAndRecord('a').allowed).toBe(true);
    expect(guard.checkAndRecord('a').code).toBe('rate_limit');
  });

  it('no cap means remaining is null; defaults work', () => {
    const decision = new BudgetGuard().record('x', 10, 0);
    expect(decision.remaining).toBeNull();
    expect(new BudgetGuard().snapshot(0).spend_cap).toBeNull();
    expect(new BudgetGuard().check('x').allowed).toBe(true);
  });

  it('engaged without reason, empty per-tool limits, default amount', () => {
    const guard = new BudgetGuard({ killSwitch: new KillSwitch(true) });
    expect(guard.check('x', 0, 0).reason).toBe('Kill switch engaged');
    const empty = new BudgetGuard({ perToolRateLimits: {} });
    expect(empty.record('x', undefined, 0).allowed).toBe(true);
    expect(empty.checkAndRecord('x', undefined, 1).allowed).toBe(true);
    empty.engageKillSwitch();
    expect(empty.check('x', 0, 2).reason).toBe('Kill switch engaged');
  });

  it('validation', () => {
    expect(() => new BudgetGuard({ spendCap: 0 })).toThrow(/spendCap must be positive/);
    expect(() => new BudgetGuard({ perToolSpendCaps: { x: 0 } })).toThrow(/per-tool spend cap/);
    expect(() => new BudgetGuard({ rateLimitCalls: 0, rateLimitWindowSeconds: 60 })).toThrow(
      /rateLimitCalls must be at least 1/
    );
    expect(() => new BudgetGuard({ rateLimitCalls: 5 })).toThrow(/rateLimitWindowSeconds/);
    expect(
      () => new BudgetGuard({ perToolRateLimits: { x: 0 }, rateLimitWindowSeconds: 60 })
    ).toThrow(/per-tool rate limit/);
    expect(() => new BudgetGuard({ perToolRateLimits: { x: 1 } })).toThrow(/perToolRateLimits/);
    expect(() => new BudgetGuard({ windowSeconds: 0 })).toThrow(/windowSeconds must be positive/);
    expect(() => new BudgetGuard().check('x', -1, 0)).toThrow(/amount must not be negative/);
  });
});
