import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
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
    expect(() => new BudgetGuard({ spendCap: 0 })).toThrow(/spendCap must be a finite/);
    expect(() => new BudgetGuard({ perToolSpendCaps: { x: 0 } })).toThrow(/per-tool spend cap/);
    expect(() => new BudgetGuard({ rateLimitCalls: 0, rateLimitWindowSeconds: 60 })).toThrow(
      /rateLimitCalls must be a finite integer/
    );
    expect(() => new BudgetGuard({ rateLimitCalls: 5 })).toThrow(/rateLimitWindowSeconds/);
    expect(
      () => new BudgetGuard({ perToolRateLimits: { x: 0 }, rateLimitWindowSeconds: 60 })
    ).toThrow(/per-tool rate limit/);
    expect(() => new BudgetGuard({ perToolRateLimits: { x: 1 } })).toThrow(/perToolRateLimits/);
    expect(() => new BudgetGuard({ windowSeconds: 0 })).toThrow(/windowSeconds must be a finite/);
    expect(() => new BudgetGuard().check('x', -1, 0)).toThrow(/amount must be a finite/);
  });

  it('non-finite/non-numeric amounts and caps throw instead of disabling the cap', () => {
    const guard = new BudgetGuard({ spendCap: 100 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, '50', null, {}]) {
      expect(() => guard.checkAndRecord('pay', bad as number, 0)).toThrow(
        /amount must be a finite, non-negative number/
      );
    }
    // The cap is untouched by the rejected attempts and still enforced.
    expect(guard.snapshot(0).spent).toBe(0);
    expect(guard.checkAndRecord('pay', 1000000, 1).allowed).toBe(false);
    expect(guard.checkAndRecord('pay', 60, 2).allowed).toBe(true);
    expect(guard.checkAndRecord('pay', 60, 3).code).toBe('spend_cap');

    for (const badCap of [Number.NaN, Number.POSITIVE_INFINITY, '100' as unknown as number]) {
      expect(() => new BudgetGuard({ spendCap: badCap })).toThrow(/spendCap must be a finite/);
      expect(() => new BudgetGuard({ perToolSpendCaps: { pay: badCap } })).toThrow(
        /per-tool spend cap/
      );
      expect(() => new BudgetGuard({ windowSeconds: badCap })).toThrow(/windowSeconds/);
    }
    expect(
      () => new BudgetGuard({ rateLimitCalls: Number.NaN, rateLimitWindowSeconds: 60 })
    ).toThrow(/rateLimitCalls/);
    expect(() => new BudgetGuard({ rateLimitCalls: 1.5, rateLimitWindowSeconds: 60 })).toThrow(
      /rateLimitCalls/
    );
    expect(() => guard.check('pay', 1, Number.NaN)).toThrow(/now must be a finite/);
  });
});

describe('budget guard wired into execute()', () => {
  jest.setTimeout(15000);
  let toolDir: string;

  beforeEach(() => {
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-budget-'));
    const dir = path.join(toolDir, 'pay-echo');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'definition.yaml'),
      [
        'name: pay-echo',
        "version: '1.0.0'",
        'description: Echo a payment amount',
        'parameters:',
        '  amount:',
        '    type: number',
        '    description: Amount',
        '    required: false',
        'execution:',
        '  type: command',
        '  command: echo',
        "  args: ['paid']",
        '',
      ].join('\n')
    );
  });

  afterEach(() => {
    delete process.env.MATIMO_KILL_SWITCH;
    fs.rmSync(toolDir, { recursive: true, force: true });
  });

  const init = (budgetGuard?: BudgetGuard) =>
    MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      budgetGuard,
      onApproval: async () => true,
    });

  it('spend cap blocks execution; denied calls are not counted', async () => {
    const guard = new BudgetGuard({ spendCap: 100 });
    const matimo = await init(guard);
    await expect(matimo.execute('pay-echo', { amount: 60 })).resolves.toBeDefined();
    await expect(matimo.execute('pay-echo', { amount: 60 })).rejects.toThrow(
      /Budget guard denied execution of 'pay-echo': Spend cap/
    );
    expect(guard.snapshot().spent).toBe(60);
    expect(guard.snapshot().calls).toBe(1);
  });

  it('NaN/Infinity/string amounts fail closed and the cap survives', async () => {
    const guard = new BudgetGuard({ spendCap: 100 });
    const matimo = await init(guard);
    // Argument validation (#253) runs before the budget gate, so a
    // non-finite/non-numeric amount in params is rejected there first;
    // either way it fails closed and is never counted. A negative amount
    // is well-typed, so the budget guard itself rejects it.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '60']) {
      await expect(matimo.execute('pay-echo', { amount: bad as number })).rejects.toThrow(
        /Invalid parameters|Budget guard rejected/
      );
    }
    await expect(matimo.execute('pay-echo', { amount: -5 })).rejects.toThrow(
      /Budget guard rejected/
    );
    // An explicit budgetAmount bypasses params validation and must also
    // fail closed in the guard.
    await expect(
      matimo.execute('pay-echo', { amount: 1 }, { budgetAmount: Number.NaN })
    ).rejects.toThrow(/Budget guard rejected/);
    expect(guard.snapshot().spent).toBe(0);
    await expect(matimo.execute('pay-echo', { amount: 1000000 })).rejects.toThrow(
      /Budget guard denied/
    );
  });

  it('kill switch blocks execute() until released; env installs a guard', async () => {
    const matimo = await init();
    matimo.engageKillSwitch('incident');
    await expect(matimo.execute('pay-echo', { amount: 1 })).rejects.toThrow(
      /Budget guard denied.*incident/
    );
    matimo.releaseKillSwitch();
    await expect(matimo.execute('pay-echo', { amount: 1 })).resolves.toBeDefined();

    process.env.MATIMO_KILL_SWITCH = '1';
    const envMatimo = await init();
    expect(envMatimo.getBudgetGuard()).not.toBeNull();
    await expect(envMatimo.execute('pay-echo', {})).rejects.toThrow(/Budget guard denied/);
  });

  it('budgetAmount overrides params.amount; rate limit applies', async () => {
    const guard = new BudgetGuard({
      spendCap: 10,
      rateLimitCalls: 2,
      rateLimitWindowSeconds: 3600,
    });
    const matimo = await init(guard);
    await expect(
      matimo.execute('pay-echo', { amount: 999 }, { budgetAmount: 5 })
    ).resolves.toBeDefined();
    await expect(matimo.execute('pay-echo', {}, { budgetAmount: 5 })).resolves.toBeDefined();
    await expect(matimo.execute('pay-echo', {}, { budgetAmount: 0 })).rejects.toThrow(
      /Budget guard denied/
    );
    expect(guard.snapshot().calls).toBe(2);
  });
});
