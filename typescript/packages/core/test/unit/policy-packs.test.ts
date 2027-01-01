import fs from 'fs';
import path from 'path';
import {
  createPolicyPack,
  evaluatePolicyPack,
  evaluatePolicyPacks,
  getPolicyPack,
  listPolicyPacks,
} from '../../src/policy/packs';

/**
 * Policy packs — mirrors python/packages/core/tests/unit/test_policy_packs.py.
 * The decision cases are the shared conformance fixture both suites assert.
 */

interface ConformanceCase {
  name: string;
  input: { pack: string; tool_name: string; params: Record<string, unknown> };
  expected: {
    pack: string;
    tool_name: string;
    decision: string;
    rule_id: string | null;
    risk_level: string;
  };
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/policy/policy-packs.json'),
    'utf8'
  )
) as { cases: ConformanceCase[] };

describe('policy packs conformance', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, testCase) => {
    const result = evaluatePolicyPack(
      testCase.input.pack,
      testCase.input.tool_name,
      testCase.input.params
    );
    expect(result.pack).toBe(testCase.expected.pack);
    expect(result.toolName).toBe(testCase.expected.tool_name);
    expect(result.decision).toBe(testCase.expected.decision);
    expect(result.ruleId).toBe(testCase.expected.rule_id);
    expect(result.riskLevel).toBe(testCase.expected.risk_level);
    expect(result.reason).toBeTruthy();
  });
});

describe('policy packs', () => {
  it('lists and gets built-in packs', () => {
    expect(listPolicyPacks().map((p) => p.name)).toEqual([
      'exports',
      'finance',
      'refunds',
      'support',
    ]);
    expect(getPolicyPack(' Refunds ').name).toBe('refunds');
    expect(() => getPolicyPack('nope')).toThrow(/Unknown policy pack/);
  });

  it('most restrictive pack wins, ties keep earliest', () => {
    const result = evaluatePolicyPacks(['support', 'exports'], 'export_customers', {
      row_count: 200000,
    });
    expect(result.decision).toBe('block');
    expect(result.pack).toBe('exports');
    expect(evaluatePolicyPacks(['refunds', 'finance'], 'calculator_add', {}).pack).toBe('refunds');
    expect(() => evaluatePolicyPacks([], 'x', {})).toThrow(/at least one pack/);
  });

  it('custom pack: gte/lte, string equals, custom default and risk', () => {
    const pack = createPolicyPack(
      'Custom',
      'demo',
      [
        {
          id: 'c.gte',
          description: 'gte',
          decision: 'require_approval',
          toolPatterns: ['pay_*'],
          amountParams: ['amount'],
          amountOp: 'gte',
          amountThreshold: 100,
          riskLevel: 'medium',
        },
        {
          id: 'c.lte',
          description: 'lte',
          decision: 'allow',
          toolPatterns: ['pay_*'],
          amountParams: ['amount'],
          amountOp: 'lte',
          amountThreshold: 10,
        },
        {
          id: 'c.env',
          description: 'prod',
          decision: 'block',
          toolPatterns: ['deploy_*'],
          paramEquals: ['environment', 'Production'],
        },
      ],
      'require_approval'
    );
    expect(pack.name).toBe('custom');
    const hit = evaluatePolicyPack(pack, 'pay_vendor', { amount: 100 });
    expect([hit.decision, hit.riskLevel]).toEqual(['require_approval', 'medium']);
    expect(evaluatePolicyPack(pack, 'pay_vendor', { amount: 10 }).decision).toBe('allow');
    expect(evaluatePolicyPack(pack, 'pay_vendor', { amount: 50 }).ruleId).toBeNull();
    expect(evaluatePolicyPack(pack, 'deploy_app', { environment: 'production' }).decision).toBe(
      'block'
    );
    expect(evaluatePolicyPack(pack, 'deploy_app', { environment: 'staging' }).decision).toBe(
      'require_approval'
    );
    expect(evaluatePolicyPack(pack, 'deploy_app', {}).decision).toBe('require_approval');
  });

  it('params default to empty and amount rule without params never matches', () => {
    expect(evaluatePolicyPack('refunds', 'create_refund').decision).toBe('require_approval');
    expect(evaluatePolicyPacks(['refunds'], 'get_refund_status').decision).toBe('allow');
    const bare = {
      name: 'bare',
      description: 'd',
      defaultDecision: 'allow' as const,
      rules: [
        {
          id: 'b.amount',
          description: 'd',
          decision: 'block' as const,
          toolPatterns: ['pay_*'],
          amountOp: 'gt' as const,
          amountThreshold: 1,
        },
      ],
    };
    expect(evaluatePolicyPack(bare, 'pay_vendor', { amount: 99 }).decision).toBe('allow');
  });

  it('validates custom packs', () => {
    const rule = {
      id: 'a',
      description: 'd',
      decision: 'allow' as const,
      toolPatterns: ['x_*'],
    };
    expect(() => createPolicyPack(' ', 'd', [rule])).toThrow(/name must not be empty/);
    expect(() => createPolicyPack('p', 'd', [rule], 'maybe' as never)).toThrow(
      /Invalid default decision/
    );
    expect(() => createPolicyPack('p', 'd', [{ ...rule, id: ' ' }])).toThrow(
      /rule id must not be empty/
    );
    expect(() => createPolicyPack('p', 'd', [rule, rule])).toThrow(/Duplicate/);
    expect(() =>
      createPolicyPack('p', 'd', [{ ...rule, id: 'b', decision: 'maybe' as never }])
    ).toThrow(/Invalid decision/);
    expect(() => createPolicyPack('p', 'd', [{ ...rule, id: 'b', toolPatterns: [] }])).toThrow(
      /at least one tool pattern/
    );
    expect(() =>
      createPolicyPack('p', 'd', [{ ...rule, id: 'b', amountOp: 'gt' as const }])
    ).toThrow(/go together/);
    expect(() =>
      createPolicyPack('p', 'd', [
        { ...rule, id: 'b', amountOp: 'gt' as const, amountThreshold: 1 },
      ])
    ).toThrow(/needs amountParams/);
    expect(() =>
      createPolicyPack('p', 'd', [{ ...rule, id: 'b', excludeToolPatterns: [' '] }])
    ).toThrow(/exclude patterns must not be empty/);
  });
});
