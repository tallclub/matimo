/**
 * ============================================================================
 * SHADOW MODE — observe governance before you enforce it
 * ============================================================================
 *
 * `enforcement: 'shadow'` evaluates every gate a call would face — policy,
 * HITL quarantine, per-call approval — but never asks a real approver:
 *
 *   1. Allowed call            → executes for real (shadow is NOT a dry run)
 *   2. Approval-required call  → withheld, returns a shadow decision
 *   3. Policy-denied call      → withheld, returns a shadow decision
 *
 * Every decision is emitted as a `tool:shadow_decision` audit event with
 * secret-named params redacted, so the hash-chained audit log becomes the
 * record of what enforcement *would* have done. Run it against real traffic,
 * read the decisions, then flip to the default `enforcement: 'enforce'`.
 *
 * This is the open-source SDK behaviour only — not the hosted Matimo
 * platform's Shadow Mode.
 *
 * No API keys, no network. The approver below throws if it is ever called.
 *
 * Run: pnpm policy:shadow
 * ============================================================================
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MatimoInstance,
  JsonlFileSink,
  verifyAuditLog,
  type MatimoEvent,
  type ShadowDecision,
} from '@matimo/core';

function writeTool(toolsDir: string, name: string, extra: string): void {
  const dir = path.join(toolsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'definition.yaml'),
    `name: ${name}\nversion: '1.0.0'\ndescription: ${name}\n${extra}` +
      `execution:\n  type: command\n  command: echo\n  args: ['hi']\n`
  );
}

async function main(): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-shadow-'));
  const toolsDir = path.join(workDir, 'tools');
  writeTool(toolsDir, 'get_status', 'requires_approval: false\n');
  writeTool(toolsDir, 'refund_create', 'requires_approval: true\n');
  writeTool(toolsDir, 'legacy_report', 'requires_approval: false\nstatus: deprecated\n');
  const logFile = path.join(workDir, 'audit.jsonl');
  const events: MatimoEvent[] = [];
  let approverCalls = 0;

  try {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      enforcement: 'shadow',
      auditSink: new JsonlFileSink(logFile),
      onEvent: (event) => events.push(event),
      onApproval: async () => {
        approverCalls++;
        throw new Error('shadow mode must never ask a real approver');
      },
    });
    assert.equal(matimo.getEnforcement(), 'shadow');

    console.info('1. Allowed call executes for real');
    const allowed = (await matimo.execute('get_status', {})) as { stdout: string };
    assert.equal(allowed.stdout, 'hi');
    console.info(`   get_status → executed, stdout=${JSON.stringify(allowed.stdout)}`);

    console.info('\n2. Approval-required call is withheld, approver never asked');
    const guarded = (await matimo.execute('refund_create', {
      amount_usd: 1850,
      apiKey: 'sk-live-not-a-real-key',
    })) as ShadowDecision & { success: boolean };
    assert.equal(guarded.decision, 'would_require_approval');
    assert.equal(guarded.gate, 'approval');
    assert.equal(guarded.executed, false);
    assert.equal(guarded.success, false);
    assert.deepEqual(guarded.redactedParams, { amount_usd: 1850, apiKey: '[REDACTED]' });
    console.info(
      `   refund_create → ${guarded.decision} (gate: ${guarded.gate}), ` +
        `executed=${guarded.executed}, redactedParams=${JSON.stringify(guarded.redactedParams)}`
    );

    console.info('\n3. Policy-denied call would block instead of erroring');
    const denied = (await matimo.execute('legacy_report', {})) as ShadowDecision & {
      success: boolean;
    };
    assert.equal(denied.decision, 'would_block');
    assert.equal(denied.gate, 'policy');
    assert.equal(denied.executed, false);
    console.info(
      `   legacy_report → ${denied.decision} (gate: ${denied.gate}), executed=${denied.executed}`
    );

    console.info('\n4. Every decision is in the audit log, secrets redacted');
    assert.equal(approverCalls, 0);
    const shadowEvents = events.filter((e) => e.type === 'tool:shadow_decision');
    assert.equal(shadowEvents.length, 3);
    const verification = verifyAuditLog(logFile);
    assert.equal(verification.valid, true);
    assert.ok(!fs.readFileSync(logFile, 'utf8').includes('sk-live-not-a-real-key'));
    console.info(
      `   ${shadowEvents.length} tool:shadow_decision events, ` +
        `audit log valid=${verification.valid} entries=${verification.entries}, ` +
        `approver calls=${approverCalls}`
    );
    console.info('\nShadow mode observed all three calls. Nothing was approved by a human.\n');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('❌', error instanceof Error ? error.message : error);
  process.exit(1);
});
