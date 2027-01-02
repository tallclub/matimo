/**
 * ============================================================================
 * GOVERNED REFUND — a read flows, a risky write waits for a human
 * ============================================================================
 *
 * The same scenario as `npx matimo demo`, written out as code you can
 * adapt: two local mock tools (no API keys, no network), a scripted
 * approver that approves refunds up to $500, and the real policy engine.
 *
 *   1. demo_get_order    (low risk)   — runs immediately, nobody asked.
 *   2. demo_issue_refund $1,850       — held for approval, DENIED, the
 *      mock billing handler never runs.
 *   3. demo_issue_refund $42          — held for approval, APPROVED, runs.
 *
 * In production, replace the scripted approver with a human (Slack,
 * email, admin UI) and the mock handlers with real API calls — or use a
 * YAML HTTP tool for your billing provider.
 *
 * Run: pnpm policy:governed-refund
 * ============================================================================
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-governed-refund-'));
const toolsDir = path.join(root, 'tools');

function writeTool(name: string, yaml: string, handlerFile: string, handler: string): void {
  const dir = path.join(toolsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'definition.yaml'), yaml);
  fs.writeFileSync(path.join(dir, handlerFile), handler);
}

writeTool(
  'demo_get_order',
  `name: demo_get_order
version: '1.0.0'
description: Get an order from the local mock store (example only)
risk: low
requires_approval: false
parameters:
  order_id: { type: string, required: true, description: Order id }
execution: { type: function, code: './demo_get_order.js' }
`,
  'demo_get_order.js',
  `export default async (params) => ({ order_id: params.order_id, total_usd: 42, mock: true });\n`
);

writeTool(
  'demo_issue_refund',
  `name: demo_issue_refund
version: '1.0.0'
description: Issue a refund via the local mock billing API (example only)
risk: high
requires_approval: true
parameters:
  order_id: { type: string, required: true, description: Order id }
  amount_usd: { type: number, required: true, description: Refund amount in USD }
execution: { type: function, code: './demo_issue_refund.js' }
`,
  'demo_issue_refund.js',
  `export default async (params) => ({ refund_id: 'rf_demo_1', status: 'issued', ...params, mock: true });\n`
);

async function main(): Promise<void> {
  const matimo = await MatimoInstance.init({
    toolPaths: [toolsDir],
    trustedPaths: [toolsDir],
    approvalDir: root,
    logLevel: 'silent',
    // Scripted approver for the example — ask a human in real code.
    onApproval: async (request) => Number(request.params.amount_usd ?? 0) <= 500,
    onEvent: (event) => console.log('  audit:', event.type),
  });
  try {
    console.log('read:  ', await matimo.execute('demo_get_order', { order_id: 'ord_42' }));
    try {
      await matimo.execute('demo_issue_refund', { order_id: 'ord_42', amount_usd: 1850 });
      console.log('refund $1850: EXECUTED (unexpected!)');
    } catch {
      console.log('refund $1850: denied before the handler ran');
    }
    console.log(
      'refund $42:  ',
      await matimo.execute('demo_issue_refund', { order_id: 'ord_42', amount_usd: 42 })
    );
  } finally {
    await matimo.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
