import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
import {
  attenuationProblems,
  toolPatternIsSubset,
  toolPatternMatches,
  type DelegationGrant,
} from '../../src/policy/delegation';
import { IdempotencyStore, paramsFingerprint } from '../../src/policy/idempotency';
import { resolveDelegation, riskRank } from '../../src/policy/delegation';
import type { MatimoEvent } from '../../src/policy/events';

/**
 * Attenuated delegation + idempotency keys. Pure-function cases come from
 * conformance/policy/delegation-idempotency.json, asserted identically by
 * the Python SDK's test_delegation_idempotency.py.
 */
const spec = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/policy/delegation-idempotency.json'),
    'utf8'
  )
);

describe('delegation + idempotency conformance', () => {
  it.each(spec.toolPatternIsSubset)(
    'toolPatternIsSubset $child <= $parent',
    (c: { child: string; parent: string; expected: boolean }) => {
      expect(toolPatternIsSubset(c.child, c.parent)).toBe(c.expected);
    }
  );

  it.each(spec.toolPatternMatches)(
    'toolPatternMatches $pattern ~ $tool',
    (c: { pattern: string; tool: string; expected: boolean }) => {
      expect(toolPatternMatches(c.pattern, c.tool)).toBe(c.expected);
    }
  );

  it.each(spec.attenuationProblems)('attenuationProblems: $name', (c: never) => {
    const tc = c as {
      parent: Record<string, unknown>;
      child: Record<string, unknown>;
      expected: string[];
    };
    const parent = {
      id: 'p',
      agentId: 'parent',
      ...tc.parent,
    } as unknown as DelegationGrant;
    const child = {
      id: 'c',
      agentId: 'child',
      ...tc.child,
    } as unknown as DelegationGrant;
    const remaining = (tc.parent.remainingCalls as number | null) ?? undefined;
    expect(attenuationProblems(parent, child, remaining)).toEqual(tc.expected);
  });

  it.each(spec.paramsFingerprint)('paramsFingerprint: $name', (c: never) => {
    const tc = c as { a: never; b: never; equal: boolean };
    expect(paramsFingerprint(tc.a) === paramsFingerprint(tc.b)).toBe(tc.equal);
  });
});

describe('delegation + idempotency instance behaviour', () => {
  let toolDir: string;
  let events: MatimoEvent[];
  let matimo: MatimoInstance;
  let counterFile: string;

  const writeTool = (name: string, risk: string, body: string, extra = '') => {
    const dir = path.join(toolDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'definition.yaml'),
      `name: ${name}\nversion: '1.0.0'\nrisk: ${risk}\ndescription: d\n${extra}` +
        `execution:\n  type: function\n  code: './${name}.js'\n`
    );
    fs.writeFileSync(path.join(dir, `${name}.js`), body);
  };

  const count = () => Number(fs.readFileSync(counterFile, 'utf8'));

  beforeAll(async () => {
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-delegation-'));
    counterFile = path.join(toolDir, 'count.txt');
    fs.writeFileSync(counterFile, '0');
    const bump =
      `import fs from 'fs';const F=${JSON.stringify(counterFile)};` +
      `const bump=()=>{const n=Number(fs.readFileSync(F,'utf8'))+1;fs.writeFileSync(F,String(n));return n;};`;

    writeTool(
      'search_web',
      'low',
      'export default async (params, context) => ({ success: true, q: params.query, ' +
        'agent: context?.policyContext?.agentId });\n'
    );
    writeTool(
      'delete_record',
      'high',
      'export default async () => ({ success: true, deleted: true });\n',
      'requires_approval: true\n'
    );
    writeTool(
      'charge_card',
      'medium',
      `${bump}\nexport default async (params) => ({ success: true, charge: bump(), amount: params.amount });\n`
    );
    writeTool(
      'flaky_charge',
      'medium',
      `${bump}\nexport default async () => { const n = bump(); ` +
        `if (n % 2 === 1) throw new Error('gateway down'); ` +
        `return { success: true, charge: n }; };\n`
    );
    writeTool(
      'slow_charge',
      'medium',
      `${bump}\nexport default async () => { const n = bump(); ` +
        `await new Promise((r) => setTimeout(r, 60)); return { success: true, charge: n }; };\n`
    );

    matimo = await MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      onEvent: (e) => events.push(e),
      onApproval: async () => true,
    });
  });

  beforeEach(() => {
    events = [];
    fs.writeFileSync(counterFile, '0');
  });

  afterAll(() => fs.rmSync(toolDir, { recursive: true, force: true }));

  it('delegated agent runs allowed tools under its own identity', async () => {
    const child = matimo.delegate({
      agentId: 'researcher-1',
      tools: ['search_*'],
      maxRisk: 'low',
      roles: ['reader'],
      maxCalls: 5,
    });
    const result = (await child.execute(
      'search_web',
      { query: 'matimo' },
      // Caller-supplied context must not escalate the delegated identity.
      { context: { agentId: 'admin', roles: ['admin'] } }
    )) as { agent: string };
    expect(result.agent).toBe('researcher-1');
    expect(child.listTools()).toEqual(['search_web']);
    expect(events.map((e) => e.type)).toContain('delegation:created');
  });

  it('tool outside patterns and above risk ceiling are denied', async () => {
    const child = matimo.delegate({
      agentId: 'researcher-2',
      tools: ['search_*', 'delete_record'],
      maxRisk: 'low',
    });
    await expect(child.execute('charge_card', { amount: 1 })).rejects.toMatchObject({
      code: 'DELEGATION_DENIED',
    });
    await expect(child.execute('delete_record', {})).rejects.toThrow(/exceeds delegated maxRisk/);
    expect(events.filter((e) => e.type === 'tool:delegation_denied')).toHaveLength(2);
  });

  it('widening a child delegation is refused', () => {
    const parent = matimo.delegate({
      agentId: 'parent',
      tools: ['search_*'],
      maxRisk: 'low',
      roles: ['reader'],
      maxCalls: 3,
      expiresInSeconds: 600,
    });
    expect(() => parent.delegate({ agentId: 'c1', tools: ['*'] })).toThrow(/would widen/);
    expect(() => parent.delegate({ agentId: 'c2', maxRisk: 'high' })).toThrow(/would widen/);
    expect(() => parent.delegate({ agentId: 'c3', roles: ['admin'] })).toThrow(/would widen/);
    expect(() => parent.delegate({ agentId: 'c4', maxCalls: 99 })).toThrow(/would widen/);
    expect(() => parent.delegate({ agentId: 'c5', expiresInSeconds: 99999 })).toThrow(
      /would widen/
    );
    const ok = parent.delegate({ agentId: 'c6', tools: ['search_web'], maxCalls: 2 });
    expect(ok.agentId).toBe('c6');
  });

  it('call budget is shared across the chain and exhausts', async () => {
    const parent = matimo.delegate({
      agentId: 'budget-parent',
      tools: ['search_*'],
      maxRisk: 'low',
      maxCalls: 2,
    });
    const child = parent.delegate({ agentId: 'budget-child' });
    await parent.execute('search_web', { query: 'a' });
    await child.execute('search_web', { query: 'b' });
    await expect(child.execute('search_web', { query: 'c' })).rejects.toThrow(/budget exhausted/);
    expect(parent.remainingCalls).toBe(0);
  });

  it('revoking a parent revokes descendants, not siblings', async () => {
    const parent = matimo.delegate({ agentId: 'rev-parent', tools: ['search_*'] });
    const child = parent.delegate({ agentId: 'rev-child' });
    const sibling = matimo.delegate({ agentId: 'rev-sibling', tools: ['search_*'] });
    parent.revoke();
    await expect(child.execute('search_web', { query: 'x' })).rejects.toThrow(/revoked/);
    await expect(sibling.execute('search_web', { query: 'x' })).resolves.toMatchObject({
      success: true,
    });
    expect(events.map((e) => e.type)).toContain('delegation:revoked');
  });

  it('expired grants are denied', async () => {
    const child = matimo.delegate({
      agentId: 'short-lived',
      tools: ['search_*'],
      expiresInSeconds: 0.05,
    });
    await new Promise((r) => setTimeout(r, 70));
    await expect(child.execute('search_web', { query: 'x' })).rejects.toThrow(/expired/);
  });

  it('idempotency key replays instead of executing twice', async () => {
    const first = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'order-7' }
    );
    const second = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'order-7' }
    );
    expect(second).toEqual(first);
    expect(count()).toBe(1);
    expect(events.filter((e) => e.type === 'tool:idempotent_replay')).toHaveLength(1);

    const other = (await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'order-8' }
    )) as { charge: number };
    expect(other.charge).toBe(2);
  });

  it('same key with different params is a conflict', async () => {
    await matimo.execute('charge_card', { amount: 42 }, { idempotencyKey: 'order-9' });
    await expect(
      matimo.execute('charge_card', { amount: 43 }, { idempotencyKey: 'order-9' })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(count()).toBe(1);
  });

  it('concurrent duplicates share the in-flight call', async () => {
    const [a, b] = await Promise.all([
      matimo.execute('slow_charge', {}, { idempotencyKey: 'slow-1' }),
      matimo.execute('slow_charge', {}, { idempotencyKey: 'slow-1' }),
    ]);
    expect(a).toEqual(b);
    expect(count()).toBe(1);
  });

  it('a failed call frees its key for a genuine retry', async () => {
    const failed = (await matimo.execute('flaky_charge', {}, { idempotencyKey: 'flaky-1' })) as {
      success: boolean;
    };
    expect(failed.success).toBe(false);
    const retry = (await matimo.execute('flaky_charge', {}, { idempotencyKey: 'flaky-1' })) as {
      charge: number;
    };
    expect(retry.charge).toBe(2);
  });

  it('delegated execution composes with idempotency keys', async () => {
    const child = matimo.delegate({
      agentId: 'billing-child',
      tools: ['charge_card'],
      maxRisk: 'medium',
      maxCalls: 5,
    });
    await child.execute('charge_card', { amount: 10 }, { idempotencyKey: 'bill-1' });
    await child.execute('charge_card', { amount: 10 }, { idempotencyKey: 'bill-1' });
    expect(count()).toBe(1);
    // Both admitted delegated calls consumed budget, replay included.
    expect(child.callsUsed).toBe(2);
  });
});

describe('delegation + idempotency edges', () => {
  it('rejects invalid delegation requests', () => {
    expect(() => resolveDelegation(undefined, { agentId: '' }, undefined)).toThrow(/agentId/);
    expect(() => resolveDelegation(undefined, { agentId: 'x', maxCalls: -1 }, undefined)).toThrow(
      /maxCalls/
    );
    expect(() =>
      resolveDelegation(undefined, { agentId: 'x', expiresInSeconds: 0 }, undefined)
    ).toThrow(/expiresInSeconds/);
    expect(riskRank('critical')).toBeGreaterThan(riskRank('low'));
  });

  it('idempotency store expires keys after the TTL', async () => {
    const store = new IdempotencyStore(0.05, 10);
    let calls = 0;
    const fn = async () => ++calls;
    expect(await store.run('t', 'k', {}, fn)).toEqual({ result: 1, replayed: false });
    expect(await store.run('t', 'k', {}, fn)).toEqual({ result: 1, replayed: true });
    await new Promise((r) => setTimeout(r, 70));
    expect(await store.run('t', 'k', {}, fn)).toEqual({ result: 2, replayed: false });
  });

  it('idempotency store evicts settled entries beyond the cap', async () => {
    const store = new IdempotencyStore(60, 2);
    await store.run('t', 'a', {}, async () => 1);
    await store.run('t', 'b', {}, async () => 2);
    await store.run('t', 'c', {}, async () => 3);
    expect(store.size).toBeLessThanOrEqual(2);
  });

  it('empty idempotency key is refused', async () => {
    const store = new IdempotencyStore();
    await expect(store.run('t', '', {}, async () => 1)).rejects.toThrow(/non-empty/);
  });
});
