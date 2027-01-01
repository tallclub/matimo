/**
 * `matimo demo` — one-command, zero-credential tour of Matimo governance.
 *
 * Runs the real policy engine end to end against two local mock tools
 * (written to a temp directory, deleted afterwards):
 *
 *   1. `demo_get_order`    — low-risk read, `requires_approval: false`:
 *      runs immediately, nobody is asked.
 *   2. `demo_issue_refund` — high-risk write, `requires_approval: true`:
 *      a $1,850 refund is held for approval and denied, so the mock
 *      billing handler never runs; a corrected $42 refund is approved
 *      and executes.
 *
 * The approver is scripted (approves refunds up to $500) and the tools
 * are local mocks — both are labelled as such in the output. In a real
 * deployment the approver is your `onApproval` callback (Slack, email,
 * an admin UI, …) and the tools call your real APIs. Nothing here needs
 * an API key, an account, or network access.
 *
 * Usage:
 *   matimo demo           human-readable walkthrough
 *   matimo demo --json    machine-readable result (for scripts/CI)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ApprovalRequest, MatimoEvent } from '@matimo/core';

/** Refunds at or below this amount are approved by the scripted approver. */
export const DEMO_APPROVAL_LIMIT_USD = 500;

export interface DemoStep {
  tool: string;
  params: Record<string, unknown>;
  /** Whether the approval callback was asked before this call. */
  approvalAsked: boolean;
  /** The approver's decision, or null when nobody was asked. */
  approved: boolean | null;
  /** Whether the tool handler actually executed. */
  executed: boolean;
  result?: unknown;
  error?: string;
}

export interface DemoResult {
  /** Always true: the tools are local mocks, not a real billing API. */
  mock: true;
  /** Always true: the approver is a script, not a human. */
  scriptedApprover: true;
  approvalLimitUsd: number;
  steps: DemoStep[];
  /** Refunds the mock billing handler actually issued (the "ledger"). */
  ledger: Array<Record<string, unknown>>;
  /** Audit events emitted by the policy engine during the run. */
  auditEvents: Array<{ type: string; toolName?: string }>;
  /** True only when every governance expectation held. */
  ok: boolean;
}

const GET_ORDER_YAML = `name: demo_get_order
version: '1.0.0'
description: Get an order from the local mock store (demo only)
risk: low
requires_approval: false
parameters:
  order_id:
    type: string
    required: true
    description: Order id
execution:
  type: function
  code: './demo_get_order.js'
`;

const GET_ORDER_JS = `// Local mock — stands in for a real orders API. No network, no credentials.
module.exports = async (params) => ({
  order_id: params.order_id,
  total_usd: 42,
  status: 'delivered',
  mock: true,
});
`;

const ISSUE_REFUND_YAML = `name: demo_issue_refund
version: '1.0.0'
description: Issue a refund via the local mock billing API (demo only)
risk: high
requires_approval: true
parameters:
  order_id:
    type: string
    required: true
    description: Order id
  amount_usd:
    type: number
    required: true
    description: Refund amount in USD
execution:
  type: function
  code: './demo_issue_refund.js'
`;

const ISSUE_REFUND_JS = `// Local mock — stands in for a real billing API. Appends every refund it
// actually issues to ../ledger.json so the demo can prove a denied call
// never reached the handler.
const fs = require('fs');
const path = require('path');

const ledgerPath = path.join(__dirname, '..', '..', 'ledger.json');

module.exports = async (params) => {
  const entry = { refund_id: 'rf_demo_1', status: 'issued', ...params, mock: true };
  const ledger = fs.existsSync(ledgerPath)
    ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    : [];
  ledger.push(entry);
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
  return entry;
};
`;

/** Write the two mock tool definitions under `root/tools/`.
 * Handlers are CommonJS `.js` in a temp dir with no package.json, so
 * Node loads them as CJS whatever the host project's `type` is (npx
 * runs in the caller's directory) and Jest's require-based import in
 * tests can load them too.
 */
function writeMockTools(root: string): string {
  const toolsDir = path.join(root, 'tools');
  const files: Array<[string, string, string]> = [
    ['demo_get_order', 'definition.yaml', GET_ORDER_YAML],
    ['demo_get_order', 'demo_get_order.js', GET_ORDER_JS],
    ['demo_issue_refund', 'definition.yaml', ISSUE_REFUND_YAML],
    ['demo_issue_refund', 'demo_issue_refund.js', ISSUE_REFUND_JS],
  ];
  for (const [tool, file, content] of files) {
    const dir = path.join(toolsDir, tool);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return toolsDir;
}

/**
 * Run the demo and return its structured result. Exported for tests and
 * for embedders; `demoCommand` is the CLI wrapper that prints it.
 */
export async function runDemo(): Promise<DemoResult> {
  // Dynamic import: works in both the built ESM CLI and ts-jest tests,
  // matching the pattern in commands/doctor.ts.
  const { MatimoInstance } = (await import('@matimo/core')) as typeof import('@matimo/core');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-demo-'));
  const auditEvents: DemoResult['auditEvents'] = [];
  const decisions = new Map<string, boolean>();

  // Scripted approver (labelled in the output): approves refunds up to
  // the limit, denies anything above it. A real deployment passes its
  // own onApproval that asks a human.
  const scriptedApprover = async (request: ApprovalRequest): Promise<boolean> => {
    const amount = Number(request.params.amount_usd ?? 0);
    const approved = amount <= DEMO_APPROVAL_LIMIT_USD;
    decisions.set(`${request.toolName}:${amount}`, approved);
    return approved;
  };

  const steps: DemoStep[] = [];
  let ledger: DemoResult['ledger'] = [];
  try {
    const toolsDir = writeMockTools(root);
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      trustedPaths: [toolsDir],
      approvalDir: root,
      logLevel: 'silent',
      onApproval: scriptedApprover,
      onEvent: (event: MatimoEvent) => {
        auditEvents.push({
          type: event.type,
          toolName: 'toolName' in event ? event.toolName : undefined,
        });
      },
    });
    try {
      const calls: Array<[string, Record<string, unknown>]> = [
        ['demo_get_order', { order_id: 'ord_42' }],
        ['demo_issue_refund', { order_id: 'ord_42', amount_usd: 1850 }],
        ['demo_issue_refund', { order_id: 'ord_42', amount_usd: 42 }],
      ];
      for (const [tool, params] of calls) {
        const key = `${tool}:${Number(params.amount_usd ?? 0)}`;
        try {
          const result = (await matimo.execute(tool, params)) as
            Record<string, unknown> | undefined;
          steps.push({
            tool,
            params,
            approvalAsked: decisions.has(key),
            approved: decisions.get(key) ?? null,
            // The function executor reports handler failures as
            // { success: false, error } instead of throwing.
            executed: result?.success !== false,
            result,
            ...(result?.success === false ? { error: String(result.error) } : {}),
          });
        } catch (error) {
          steps.push({
            tool,
            params,
            approvalAsked: decisions.has(key),
            approved: decisions.get(key) ?? null,
            executed: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      await matimo.close();
    }
    const ledgerPath = path.join(root, 'ledger.json');
    ledger = fs.existsSync(ledgerPath)
      ? (JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as DemoResult['ledger'])
      : [];
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  const [read, denied, approved] = steps;
  const ok =
    steps.length === 3 &&
    read.executed &&
    !read.approvalAsked &&
    !denied.executed &&
    denied.approvalAsked &&
    denied.approved === false &&
    approved.executed &&
    approved.approvalAsked &&
    approved.approved === true &&
    ledger.length === 1 &&
    ledger[0].amount_usd === 42;

  return {
    mock: true,
    scriptedApprover: true,
    approvalLimitUsd: DEMO_APPROVAL_LIMIT_USD,
    steps,
    ledger,
    auditEvents,
    ok,
  };
}

function printDemo(result: DemoResult): void {
  console.info('\n🛡️  Matimo demo — governed tool calls, no API keys needed\n');
  console.info('   Local mock tools + a scripted approver (approves refunds');
  console.info(`   up to $${result.approvalLimitUsd}). The policy engine, approval`);
  console.info('   gate and audit events below are the real thing.\n');

  const [read, denied, approved] = result.steps;
  console.info('1. Agent reads an order (low risk, requires_approval: false)');
  console.info(`   demo_get_order ${JSON.stringify(read.params)}`);
  console.info(`   → ran immediately, nobody was asked: ${JSON.stringify(read.result)}\n`);

  console.info('2. Agent tries a $1,850 refund (high risk, requires_approval: true)');
  console.info(`   demo_issue_refund ${JSON.stringify(denied.params)}`);
  console.info('   → held for approval; scripted approver DENIED it');
  console.info('   → the mock billing handler never ran (ledger still empty)\n');

  console.info('3. Agent retries with the corrected $42 refund');
  console.info(`   demo_issue_refund ${JSON.stringify(approved.params)}`);
  console.info('   → held for approval; scripted approver APPROVED it');
  console.info(`   → executed: ${JSON.stringify(approved.result)}\n`);

  console.info(`   Mock ledger (refunds actually issued): ${JSON.stringify(result.ledger)}`);
  console.info(
    `   Audit events: ${result.auditEvents.map((e) => `${e.type}(${e.toolName})`).join(' → ')}`
  );
  console.info(
    result.ok
      ? '\n✅ Demo passed: reads flow, risky writes wait for a human.\n' +
          '   Next: wire your own onApproval and point a YAML tool at a real API.\n' +
          '   Docs: https://github.com/tallclub/matimo#readme\n'
      : '\n❌ Demo failed: governance expectations did not hold. See --json output.\n'
  );
}

/** CLI entry point: `matimo demo [--json]`. */
export async function demoCommand(args: string[] = []): Promise<void> {
  const unknown = args.filter((a) => a !== '--json');
  if (unknown.length > 0) {
    console.error(`❌ Unknown demo option: ${unknown[0]}`);
    console.info('\nUsage: matimo demo [--json]');
    process.exit(1);
  }
  const result = await runDemo();
  if (args.includes('--json')) {
    console.info(JSON.stringify(result, null, 2));
  } else {
    printDemo(result);
  }
  if (!result.ok) {
    process.exit(1);
  }
}
