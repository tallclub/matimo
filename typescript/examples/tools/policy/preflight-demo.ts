/**
 * ============================================================================
 * AGENT PREFLIGHT — "can I do this?" without doing it
 * ============================================================================
 *
 * `matimo.preflight(tool, params)` (alias `canI`) evaluates every gate
 * execute() would apply — tool lookup, policy, parameter sanity, quarantine,
 * per-call approval, host limits — WITHOUT executing the tool and WITHOUT
 * asking an approver. It returns a machine-readable decision
 * (allow / require_approval / deny), a stable code, who would approve, a
 * redacted diff of the proposed change, and a safe alternative.
 *
 * No API keys, no network: preflight never runs the tool. Mirrors
 * preflight_demo.py.
 *
 * Run: pnpm policy:preflight
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

const TOOLS: Record<string, string> = {
  'refund_create/definition.yaml': `name: refund_create
version: '1.0.0'
description: Create a refund
requires_approval: true
risk: high
parameters:
  customer_id: { type: string, required: true, description: Customer id }
  amount_usd: { type: number, required: true, description: Amount in USD }
execution:
  type: http
  method: POST
  url: 'https://api.example.com/refunds'
`,
  'get_customer/definition.yaml': `name: get_customer
version: '1.0.0'
description: Fetch a customer
risk: low
parameters:
  customer_id: { type: string, required: true, description: Customer id }
execution:
  type: http
  method: GET
  url: 'https://api.example.com/customers'
`,
};

async function main(): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-preflight-'));
  const toolsDir = path.join(workDir, 'tools');
  for (const [file, content] of Object.entries(TOOLS)) {
    fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
    fs.writeFileSync(path.join(toolsDir, file), content);
  }

  const asked: string[] = [];
  try {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      onApproval: async (request) => {
        asked.push(request.toolName);
        return true;
      },
    });

    console.info('\n1. A read the agent may just run');
    const read = matimo.canI('get_customer', { customer_id: 'cus_1' });
    console.info(`   ${read.decision} (${read.code}): ${read.reason}`);

    console.info('\n2. A refund above the host limit: who decides, what changes, safer call');
    const result = matimo.preflight(
      'refund_create',
      { customer_id: 'cus_1', amount_usd: 1850 },
      {
        approver: 'ops-lead',
        limits: { amount_usd: 100 },
        current: { customer_id: 'cus_1', amount_usd: 0 },
      }
    );
    console.info(JSON.stringify(result, null, 2));
    if (result.decision !== 'require_approval') throw new Error('expected require_approval');
    if (result.safeAlternative?.params?.amount_usd !== 100) {
      throw new Error('expected capped safe alternative');
    }

    console.info('\n3. Denials are data, not exceptions');
    const bad = matimo.preflight('refund_create', { amount_usd: 'lots' });
    console.info(`   ${bad.decision} (${bad.code}): ${bad.reason}`);
    const typo = matimo.preflight('refund_creat', {});
    console.info(`   ${typo.decision} (${typo.code}): ${typo.safeAlternative?.description}`);

    if (asked.length > 0) throw new Error('preflight must never ask an approver');
    console.info('\n✅ Nothing executed, approver never asked.\n');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('❌', error instanceof Error ? error.message : error);
  process.exit(1);
});
