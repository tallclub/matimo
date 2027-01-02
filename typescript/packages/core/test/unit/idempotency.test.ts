import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
import {
  IdempotencyStore,
  idempotencyPrincipal,
  paramsFingerprint,
} from '../../src/policy/idempotency';
import type { MatimoEvent } from '../../src/policy/events';

/**
 * Idempotency keys. Pure-function cases come from
 * conformance/policy/idempotency.json, asserted identically by
 * the Python SDK's test_idempotency.py.
 */
const spec = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/policy/idempotency.json'),
    'utf8'
  )
);

describe('idempotency conformance', () => {
  it.each(spec.paramsFingerprint)('paramsFingerprint: $name', (c: never) => {
    const tc = c as { a: never; b: never; equal: boolean };
    expect(paramsFingerprint(tc.a) === paramsFingerprint(tc.b)).toBe(tc.equal);
  });

  it.each(spec.idempotencyPrincipal)('idempotencyPrincipal: $name', (c: never) => {
    const tc = c as {
      a: { context?: never; credentials?: Record<string, string> };
      b: { context?: never; credentials?: Record<string, string> };
      equal: boolean;
    };
    expect(
      idempotencyPrincipal(tc.a.context, tc.a.credentials) ===
        idempotencyPrincipal(tc.b.context, tc.b.credentials)
    ).toBe(tc.equal);
  });
});

describe('idempotency instance behaviour', () => {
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
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-idempotency-'));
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

  it('idempotency keys are scoped per caller, no cross-caller replay', async () => {
    const alice = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'shared-key', context: { agentId: 'alice', roles: ['reader'] } }
    );
    const bob = (await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'shared-key', context: { agentId: 'bob', roles: ['reader'] } }
    )) as { charge: number };
    // Bob executed on his own; he did not replay (or learn) Alice's result.
    expect(bob.charge).toBe(2);
    expect(count()).toBe(2);
    // Alice's own retry still replays Alice's record.
    const aliceRetry = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'shared-key', context: { agentId: 'alice', roles: ['reader'] } }
    );
    expect(aliceRetry).toEqual(alice);
    expect(count()).toBe(2);
    // Bob reusing his key with different params conflicts in HIS scope.
    await expect(
      matimo.execute(
        'charge_card',
        { amount: 43 },
        { idempotencyKey: 'shared-key', context: { agentId: 'bob', roles: ['reader'] } }
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    // Anonymous host call is yet another scope.
    const host = (await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'shared-key' }
    )) as { charge: number };
    expect(host.charge).toBe(3);
  });

  it('executeTracked honours idempotency keys, same executionId on replay', async () => {
    const first = await matimo.executeTracked(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'tracked-1' }
    );
    const second = await matimo.executeTracked(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'tracked-1' }
    );
    expect(count()).toBe(1);
    expect(second.result).toEqual(first.result);
    expect(first.executionId).not.toBe('');
    expect(second.executionId).toBe(first.executionId);
    expect(events.filter((e) => e.type === 'tool:idempotent_replay')).toHaveLength(1);
  });

  it('idempotency keys compose across execute and executeTracked', async () => {
    // execute first, then executeTracked with the same key: replay,
    // with the original executionId, never a second execution.
    const plain = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'cross-1' }
    );
    const tracked = await matimo.executeTracked(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'cross-1' }
    );
    expect(count()).toBe(1);
    expect(tracked.result).toEqual(plain);
    expect(tracked.executionId).not.toBe('');

    // And the other direction: executeTracked first, execute replays
    // the raw result (no wrapper leaks into the plain result).
    const trackedFirst = await matimo.executeTracked(
      'charge_card',
      { amount: 7 },
      { idempotencyKey: 'cross-2' }
    );
    const plainSecond = await matimo.execute(
      'charge_card',
      { amount: 7 },
      { idempotencyKey: 'cross-2' }
    );
    expect(count()).toBe(2);
    expect(plainSecond).toEqual(trackedFirst.result);
    expect(plainSecond).not.toHaveProperty('__matimoResult');
  });

  it('executeTracked same key with different params is a conflict', async () => {
    await matimo.executeTracked('charge_card', { amount: 42 }, { idempotencyKey: 'tracked-2' });
    await expect(
      matimo.executeTracked('charge_card', { amount: 43 }, { idempotencyKey: 'tracked-2' })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    // Cross-entry-point conflict too.
    await expect(
      matimo.execute('charge_card', { amount: 43 }, { idempotencyKey: 'tracked-2' })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(count()).toBe(1);
  });

  it('executeTracked concurrent duplicates share the in-flight call', async () => {
    const [a, b] = await Promise.all([
      matimo.executeTracked('slow_charge', {}, { idempotencyKey: 'tracked-slow' }),
      matimo.executeTracked('slow_charge', {}, { idempotencyKey: 'tracked-slow' }),
      matimo.execute('slow_charge', {}, { idempotencyKey: 'tracked-slow' }),
    ]);
    expect(count()).toBe(1);
    expect(b.result).toEqual(a.result);
    expect(b.executionId).toBe(a.executionId);
  });

  it('executeTracked keys are scoped per caller and empty keys refused', async () => {
    const alice = await matimo.executeTracked(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'tracked-shared', context: { agentId: 'alice', roles: ['reader'] } }
    );
    const bob = await matimo.executeTracked(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'tracked-shared', context: { agentId: 'bob', roles: ['reader'] } }
    );
    // Bob executed on his own; no replay of Alice's result or receipt.
    expect(count()).toBe(2);
    expect(bob.executionId).not.toBe(alice.executionId);
    await expect(
      matimo.executeTracked('charge_card', { amount: 42 }, { idempotencyKey: '' })
    ).rejects.toThrow(/non-empty/);
    expect(count()).toBe(2);
  });

  it('a failed executeTracked call frees its key for a genuine retry', async () => {
    const failed = await matimo.executeTracked(
      'flaky_charge',
      {},
      { idempotencyKey: 'tracked-flaky' }
    );
    expect((failed.result as { success: boolean }).success).toBe(false);
    const retry = await matimo.executeTracked(
      'flaky_charge',
      {},
      { idempotencyKey: 'tracked-flaky' }
    );
    expect((retry.result as { charge: number }).charge).toBe(2);
    expect(count()).toBe(2);
  });

});

describe('idempotency edges', () => {
  it('idempotency store scopes records by principal', async () => {
    const store = new IdempotencyStore(60, 10);
    let calls = 0;
    const fn = async () => ++calls;
    expect(await store.run('t', 'k', { a: 1 }, fn, 'principal-a')).toEqual({
      result: 1,
      replayed: false,
    });
    expect(await store.run('t', 'k', { a: 1 }, fn, 'principal-b')).toEqual({
      result: 2,
      replayed: false,
    });
    expect(await store.run('t', 'k', { a: 1 }, fn, 'principal-a')).toEqual({
      result: 1,
      replayed: true,
    });
    await expect(store.run('t', 'k', { a: 2 }, fn, 'principal-a')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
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
