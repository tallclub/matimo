/**
 * ============================================================================
 * POLICY SIMULATOR — replay recorded calls against a candidate policy
 * ============================================================================
 *
 * Before tightening a policy, replay what already happened through it.
 * `simulatePolicy` takes recorded calls (or an audit log) plus a candidate
 * policy and reports per call: would_allow, would_require_approval, or
 * would_block — and where that differs from the recorded decision.
 * It never executes a tool and never asks a human.
 *
 * This example:
 *   1. Replays three recorded calls under the default policy
 *   2. Replays them under a stricter candidate (HITL quarantine at medium)
 *   3. Replays an audit log (events resolved against supplied tool definitions)
 *
 * No API keys, no network. Mirrors policy_simulator_demo.py.
 *
 * Run: pnpm policy:simulate
 * ============================================================================
 */

import assert from 'assert';
import {
  formatSimulationReport,
  parseRecordedCalls,
  parseToolDefinitions,
  simulatePolicy,
} from '@matimo/core';

const RECORDED_CALLS = [
  {
    tool: {
      name: 'get_post',
      version: '1.0.0',
      description: 'Fetch one post',
      execution: { type: 'http', method: 'GET', url: 'https://api.example.com/posts/1' },
    },
    recordedDecision: 'would_allow',
  },
  {
    tool: {
      name: 'create_post',
      version: '1.0.0',
      description: 'Create a post',
      execution: { type: 'http', method: 'POST', url: 'https://api.example.com/posts' },
    },
    recordedDecision: 'would_allow',
  },
  {
    tool: {
      name: 'create_refund',
      version: '1.0.0',
      description: 'Refund a customer',
      requires_approval: true,
      risk: 'high',
      execution: { type: 'http', method: 'POST', url: 'https://api.example.com/refunds' },
    },
    recordedDecision: 'would_require_approval',
  },
];

const AUDIT_LOG = [
  {
    seq: 1,
    prevHash: 'genesis',
    hash: 'h1',
    event: { type: 'tool:approval_granted', toolName: 'create_refund' },
  },
  {
    seq: 2,
    prevHash: 'h1',
    hash: 'h2',
    event: { type: 'tool:executed', toolName: 'create_refund' },
  },
  {
    seq: 3,
    prevHash: 'h2',
    hash: 'h3',
    event: { type: 'tool:executed', toolName: 'get_post' },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join('\n');

function main(): void {
  const calls = parseRecordedCalls(JSON.stringify(RECORDED_CALLS));

  console.info('\n1. Recorded calls under the default policy\n');
  const byDefault = simulatePolicy(calls);
  console.info(formatSimulationReport(byDefault));
  // Secure-mode default: the medium write now asks a human too, so one
  // recorded allow would change under today's policy.
  assert.strictEqual(byDefault.summary.wouldAllow, 1);
  assert.strictEqual(byDefault.summary.wouldRequireApproval, 2);
  assert.strictEqual(byDefault.summary.changed, 1);

  console.info('\n2. Same calls under a stricter candidate: HITL quarantine at medium\n');
  const stricter = simulatePolicy(calls, {
    policy: { enableHITL: true, quarantineRiskLevels: ['medium'] },
  });
  console.info(formatSimulationReport(stricter));
  // The medium-risk write now needs a human; the read still flows.
  assert.strictEqual(stricter.summary.wouldRequireApproval, 2);
  assert.strictEqual(stricter.summary.changed, 1);

  console.info('\n3. Audit log replay (tools supplied separately)\n');
  const tools = parseToolDefinitions(JSON.stringify(RECORDED_CALLS.map((c) => c.tool)));
  const audit = simulatePolicy(parseRecordedCalls(AUDIT_LOG), { tools });
  console.info(formatSimulationReport(audit));
  assert.strictEqual(audit.summary.total, 2);
  assert.strictEqual(audit.summary.changed, 0);
  console.info('\n✅ Simulation only — no tool was executed.\n');
}

main();
