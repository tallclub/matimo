/**
 * Waiver strict mode (B4): a per-call waiver cannot approve its own call.
 *
 * In the default `secure` governance mode, and in production under any
 * mode, `execute(..., { approved: true })` and a per-call `onApproval`
 * are ignored. Only the host-configured approver (instance `onApproval`)
 * decides. The explicit escape is `governanceMode: 'legacy'` outside
 * production. Approval requests carry the requester identity, and an
 * approver who names themselves as the requester is refused.
 *
 * No API keys, no network: one local echo tool that requires approval.
 * Run: pnpm policy:waiver-strict
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance, type ApprovalRequest } from '@matimo/core';

async function attempt(label: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
    console.info(`${label}: ran`);
  } catch (error) {
    console.info(`${label}: refused (${error instanceof Error ? error.message : error})`);
  }
}

async function main(): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-waiver-'));
  const toolDir = path.join(workDir, 'guarded_echo');
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(
    path.join(toolDir, 'definition.yaml'),
    [
      'name: guarded_echo',
      "version: '1.0.0'",
      'description: Echo that always needs approval',
      'requires_approval: true',
      'parameters:',
      '  text: { type: string, description: Text to echo, required: true }',
      'execution:',
      '  type: command',
      '  command: echo',
      "  args: ['{text}']",
      '',
    ].join('\n')
  );
  const base = { toolPaths: [workDir], logLevel: 'silent' as const, approvalDir: workDir };

  try {
    // 1. Secure default: the host approver says no; waivers cannot override.
    const secure = await MatimoInstance.init({
      ...base,
      onApproval: async (request: ApprovalRequest) => {
        console.info(
          `   host approver asked: ${request.toolName} requested by ${request.requesterId}`
        );
        return { approved: false, approverId: 'alice' };
      },
    });
    await attempt('secure + approved:true', () =>
      secure.execute(
        'guarded_echo',
        { text: 'hi' },
        { approved: true, context: { agentId: 'agent-1' } }
      )
    );
    await attempt('secure + per-call onApproval that approves itself', () =>
      secure.execute(
        'guarded_echo',
        { text: 'hi' },
        { onApproval: async () => true, context: { agentId: 'agent-1' } }
      )
    );

    // 2. A named approver who is the requester is refused as self-approval.
    const selfApproving = await MatimoInstance.init({
      ...base,
      onApproval: async (request: ApprovalRequest) => ({
        approved: true,
        approverId: request.requesterId,
      }),
    });
    await attempt('secure + approver == requester', () =>
      selfApproving.execute('guarded_echo', { text: 'hi' }, { context: { agentId: 'agent-1' } })
    );

    // 3. A different named approver approves.
    const approved = await MatimoInstance.init({
      ...base,
      onApproval: async () => ({ approved: true, approverId: 'alice' }),
    });
    await attempt('secure + approver alice, requester agent-1', () =>
      approved.execute('guarded_echo', { text: 'hi' }, { context: { agentId: 'agent-1' } })
    );

    // 4. Legacy outside production is the explicit escape: waivers work.
    const legacy = await MatimoInstance.init({ ...base, governanceMode: 'legacy' });
    await attempt('legacy + approved:true', () =>
      legacy.execute('guarded_echo', { text: 'hi' }, { approved: true })
    );

    // 5. Legacy in production is strict again.
    await attempt('legacy + production context + approved:true', () =>
      legacy.execute(
        'guarded_echo',
        { text: 'hi' },
        {
          approved: true,
          context: { agentId: 'agent-1', environment: 'production', roles: ['admin'] },
        }
      )
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
