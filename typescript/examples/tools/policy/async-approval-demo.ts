/**
 * ============================================================================
 * ASYNC APPROVAL — submit now, human decides later, resume once
 * ============================================================================
 *
 * requestAsyncApproval() returns a token bound to the exact params with
 * an expiry. The agent parks instead of blocking on onApproval; a human
 * approves/denies out-of-band; resumeAsyncApproval() executes exactly
 * once. Self-approval is refused, tokens are stored hashed, and snapshots
 * survive restarts. No API keys, no network. Mirrors async_approval_demo.py.
 *
 * LIMITS: the approver name is caller-supplied and NOT authenticated by
 * Matimo — a real host must verify the approver's identity itself and
 * keep approve/deny away from the requesting agent (who holds the
 * token). Restoring a pre-resume snapshot into a fresh instance can
 * replay a used approval if consumed state was never persisted;
 * persist after every decision and resume, single-writer. See
 * docs/api-reference/ASYNC_APPROVAL.md.
 *
 * Run: pnpm policy:async-approval
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

const TOOLS: Record<string, string> = {
  'shell_echo/definition.yaml': `name: shell_echo
version: '1.0.0'
description: Print a greeting with the echo command
execution:
  type: command
  command: echo
  args: ['hello from async approval']
`,
};

async function main(): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-async-approval-'));
  const toolsDir = path.join(workDir, 'tools');
  for (const [file, content] of Object.entries(TOOLS)) {
    fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
    fs.writeFileSync(path.join(toolsDir, file), content);
  }

  try {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      // Stable secret: snapshots are HMAC-signed and restore after restart.
      approvalSecret: 'demo-secret-change-me',
    });

    console.info('\n1. Agent submits the call and parks (no blocking callback)');
    const ticket = matimo.requestAsyncApproval(
      'shell_echo',
      {},
      {
        context: { agentId: 'agent-7' },
        approver: 'ops-lead',
        ttlSeconds: 600,
        reason: 'deploy greeting',
      }
    );
    console.info(
      `   approval ${ticket.approvalId.slice(0, 8)}… status=${ticket.status} expires=${ticket.expiresAt}`
    );

    console.info('\n2. The requester cannot approve their own call');
    try {
      matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'agent-7' });
    } catch (error) {
      console.info(`   ⛔ ${error instanceof Error ? error.message : error}`);
    }

    console.info('\n3. Only the named approver may decide');
    try {
      matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'mallory' });
    } catch (error) {
      console.info(`   ⛔ ${error instanceof Error ? error.message : error}`);
    }
    matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'ops-lead' });
    const approvedSnapshot = matimo.exportAsyncApprovals();
    const view = matimo.getAsyncApprovalStatus(ticket.approvalId);
    console.info(`   status=${view?.status} decided_by=${view?.decidedBy}`);

    console.info('\n4. Resume executes exactly once');
    const result = await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token);
    console.info(`   result: ${JSON.stringify(result).slice(0, 120)}`);
    try {
      await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token);
    } catch (error) {
      console.info(`   ⛔ replay refused: ${error instanceof Error ? error.message : error}`);
    }
    console.info('\n5. Re-importing the pre-resume snapshot cannot revive it');
    console.info(`   applied=${matimo.importAsyncApprovals(approvedSnapshot)} (0 = no revival)`);
    console.info(`   status=${matimo.getAsyncApprovalStatus(ticket.approvalId)?.status}`);
    console.info('\n✅ Async approval complete.\n');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('❌', error instanceof Error ? error.message : error);
  process.exit(1);
});
