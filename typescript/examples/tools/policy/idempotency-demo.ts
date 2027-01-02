/**
 * ============================================================================
 * IDEMPOTENCY KEYS, retry-safe writes
 * ============================================================================
 *
 * `idempotencyKey` makes a retry safe: same key + same params replays the
 * first result instead of executing again; same key + different params is
 * a conflict. Only successes are cached. Keys are scoped to the calling
 * principal, so another caller with the same key executes on its own.
 *
 * No API keys needed. Mirrors idempotency_demo.py.
 *
 * Run: pnpm policy:idempotency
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-idempotency-'));
  try {
    const counter = path.join(root, 'count.txt');
    fs.writeFileSync(counter, '0');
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
