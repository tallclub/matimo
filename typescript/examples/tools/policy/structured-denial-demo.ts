/**
 * ============================================================================
 * STRUCTURED DENIAL — branch on codes, not prose
 * ============================================================================
 *
 * When a gate refuses a call, the thrown MatimoError carries
 * error.details.denial: a stable code, retryable flag, and a
 * safeAlternative the agent can act on. getDenial()/isDenial() extract it.
 * No API keys, no network (every call below is refused before execution).
 * Mirrors structured_denial_demo.py.
 *
 * Run: pnpm policy:structured-denial
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance, getDenial } from '@matimo/core';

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
};

async function attempt(
  matimo: MatimoInstance,
  tool: string,
  params: Record<string, unknown>
): Promise<void> {
  try {
    await matimo.execute(tool, params);
    console.info(`   ✅ ${tool} ran`);
  } catch (error) {
    const denial = getDenial(error);
    if (!denial) throw new Error(`expected structured denial, got ${String(error)}`);
    console.info(`   ⛔ ${tool}: code=${denial.code} retryable=${denial.retryable}`);
    console.info(`      safe alternative: ${JSON.stringify(denial.safeAlternative)}`);
  }
}

async function main(): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-denial-'));
  const toolsDir = path.join(workDir, 'tools');
  for (const [file, content] of Object.entries(TOOLS)) {
    fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
    fs.writeFileSync(path.join(toolsDir, file), content);
  }

  try {
    console.info('\n1. A human declines the exact call');
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      onApproval: async () => false,
    });
    await attempt(matimo, 'refund_create', { customer_id: 'cus_1', amount_usd: 1850 });

    console.info('\n2. No approver configured (retryable once one is wired)');
    const unwired = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
    });
    await attempt(unwired, 'refund_create', { customer_id: 'cus_1', amount_usd: 42 });

    console.info("\n3. A typo'd tool name suggests the real one");
    await attempt(matimo, 'refund_creat', {});
    console.info('\n✅ Every refusal was machine-readable.\n');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('❌', error instanceof Error ? error.message : error);
  process.exit(1);
});
