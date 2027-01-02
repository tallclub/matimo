/**
 * ============================================================================
 * DELEGATION + IDEMPOTENCY — narrower sub-agents, retry-safe writes
 * ============================================================================
 *
 * `matimo.delegate(...)` hands a sub-agent strictly narrower permissions:
 * fewer tools, a risk ceiling, subset roles, expiry, a call budget.
 * `child.delegate(...)` can only narrow further — widening is refused.
 * Delegated calls still pass policy and approval gates, under the
 * delegated identity.
 *
 * `idempotencyKey` makes a retry safe: same key + same params replays the
 * first result instead of executing again; same key + different params is
 * a conflict. Only successes are cached.
 *
 * No API keys needed. Mirrors delegation_idempotency_demo.py.
 *
 * Run: pnpm policy:delegation-idempotency
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

function writeTool(root: string, name: string, risk: string, body: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'definition.yaml'),
    `name: ${name}\nversion: '1.0.0'\nrisk: ${risk}\ndescription: d\n` +
      `execution:\n  type: function\n  code: './${name}.js'\n`
  );
  fs.writeFileSync(path.join(dir, `${name}.js`), body);
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-delegation-'));
  try {
    const counter = path.join(root, 'count.txt');
    fs.writeFileSync(counter, '0');
    writeTool(
      root,
      'search_web',
      'low',
      'export default async (params, context) => ({ success: true, q: params.query, ' +
        'agent: context?.policyContext?.agentId });\n'
    );
    writeTool(
      root,
      'charge_card',
      'medium',
      `import fs from 'fs';const F=${JSON.stringify(counter)};\n` +
        'export default async (params) => { const n = Number(fs.readFileSync(F, "utf8")) + 1; ' +
        'fs.writeFileSync(F, String(n)); return { success: true, charge: n, amount: params.amount }; };\n'
    );
    // Medium-risk writes ask a human in secure mode; the host approver says yes.
    const matimo = await MatimoInstance.init({
      toolPaths: [root],
      logLevel: 'silent',
      onApproval: async () => true,
    });

    const researcher = matimo.delegate({
      agentId: 'researcher-1',
      tools: ['search_*'],
      maxRisk: 'low',
      roles: ['reader'],
      maxCalls: 2,
    });
    console.log('researcher tools:', researcher.listTools());
    const result = (await researcher.execute('search_web', { query: 'matimo' })) as {
      agent: string;
    };
    console.log('search as:', result.agent);

    try {
      await researcher.execute('charge_card', { amount: 42 });
    } catch (error) {
      console.log('charge refused:', (error as Error).message);
    }

    try {
      researcher.delegate({ agentId: 'greedy', tools: ['*'], maxRisk: 'critical' });
    } catch (error) {
      console.log('widening refused:', (error as Error).message);
    }

    // A capped grant caps its whole subtree: this 2-call grant makes at
    // most 2 calls across all children combined, never 2 per child.
    const team = matimo.delegate({ agentId: 'team', tools: ['search_*'], maxRisk: 'low' });
    const capped = team.delegate({ agentId: 'capped', maxCalls: 2 });
    let succeeded = 0;
    for (let i = 0; i < 5; i++) {
      const child = capped.delegate({ agentId: `worker-${i}` });
      for (let j = 0; j < 2; j++) {
        try {
          await child.execute('search_web', { query: 'x' });
          succeeded++;
        } catch {
          // budget exhausted
        }
      }
    }
    console.log('2-call grant, descendant calls succeeded:', succeeded);

    const first = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'order-7' }
    );
    const retry = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'order-7' }
    );
    console.log(
      'first:',
      JSON.stringify(first),
      'retry:',
      JSON.stringify(retry),
      'executions:',
      fs.readFileSync(counter, 'utf8')
    );

    try {
      await matimo.execute('charge_card', { amount: 43 }, { idempotencyKey: 'order-7' });
    } catch (error) {
      console.log('conflict refused:', (error as Error).message);
    }

    // Keys are scoped per caller: another agent with the same key
    // executes on its own instead of replaying the first caller's result.
    const other = await matimo.execute(
      'charge_card',
      { amount: 42 },
      { idempotencyKey: 'order-7', context: { agentId: 'other-agent' } }
    );
    console.log('other caller, same key:', JSON.stringify(other));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
