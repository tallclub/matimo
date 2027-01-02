/**
 * ============================================================================
 * ARGUMENT VALIDATION — malformed calls never reach an approver or execution
 * ============================================================================
 *
 * Every execute() call is checked against the tool's declared `parameters`
 * before policy, human approval (including MCP elicitation) or execution:
 * required fields must be present, types must match exactly (no coercion —
 * "lots" and even "42" are not numbers), enum and min/max are enforced, and
 * array items / nested object properties are validated recursively.
 *
 * A violation throws MatimoError with code VALIDATION_FAILED, listing every
 * problem at once. The approver is never asked about a call that could not
 * run anyway.
 *
 * No API keys needed; the refund tool below is an `echo` stand-in.
 *
 * Run: pnpm policy:argument-validation
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

const REFUND_YAML = `name: refund_create
version: '1.0.0'
description: Issue a refund (echo stand-in)
requires_approval: true
risk: high
parameters:
  customer_id:
    type: string
    description: Customer to refund
    required: true
  amount_usd:
    type: number
    description: Refund amount
    required: true
    min: 0
    max: 10000
  reason:
    type: string
    description: Reason code
    required: false
    enum: [duplicate, fraud, goodwill]
execution:
  type: command
  command: echo
  args: ['refunded', '{customer_id}', '{amount_usd}']
`;

async function main(): Promise<void> {
  const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-arg-validation-'));
  fs.mkdirSync(path.join(toolsDir, 'refund_create'));
  fs.writeFileSync(path.join(toolsDir, 'refund_create', 'definition.yaml'), REFUND_YAML);

  let approvalRequests = 0;
  try {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      onApproval: async () => {
        approvalRequests += 1;
        console.log('  [approver] asked to approve this call');
        return true;
      },
    });

    const attempts: [string, Record<string, unknown>][] = [
      ['amount as a word', { customer_id: 'cus_1', amount_usd: 'lots' }],
      ['missing required fields', {}],
      ['enum violation', { customer_id: 'cus_1', amount_usd: 42, reason: 'changed-my-mind' }],
      ['over the max bound', { customer_id: 'cus_1', amount_usd: 10001 }],
      ['valid refund', { customer_id: 'cus_1', amount_usd: 42, reason: 'duplicate' }],
    ];

    for (const [label, params] of attempts) {
      console.log(`\n${label}: ${JSON.stringify(params)}`);
      try {
        const result = await matimo.execute('refund_create', params);
        console.log(`  executed -> ${JSON.stringify(result)}`);
      } catch (error) {
        console.log(`  rejected -> ${(error as Error).message}`);
      }
    }

    console.log(`\nApprover was asked ${approvalRequests} time(s) — only for the valid call.`);
  } finally {
    fs.rmSync(toolsDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
