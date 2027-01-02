import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
import {
  ApprovalHandler,
  TRUSTED_APPROVAL_OPTION,
  getGlobalApprovalHandler,
  identitiesMatch,
  isWaiverStrictMode,
  normalizeApprovalDecision,
  type ApprovalDecision,
  type ApprovalRequest,
} from '../../src/approval/approval-handler';
import type { GovernanceMode } from '../../src/policy/types';

/**
 * B4 waiver strict mode: in `secure` governance (default) or production,
 * per-call waivers (`approved: true`, per-call `onApproval`) cannot bypass
 * the approval gate; only the host-configured approver decides. The escape
 * is explicit `legacy` governance outside production. Approval requests
 * carry the requester identity, and a named approver who is the requester
 * is refused. Mirrors python test_waiver_strict_mode.py; the pure helpers
 * run the shared conformance fixture.
 */
const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/approval/waiver-strict-mode.json'),
    'utf8'
  )
) as {
  strictCases: Array<{
    name: string;
    mode: GovernanceMode;
    environment?: string;
    processEnv?: Record<string, string>;
    expected: boolean;
  }>;
  decisionCases: Array<{ name: string; decision: unknown; expected: ApprovalDecision }>;
  identityCases: Array<{ name: string; a?: string; b?: string; expected: boolean }>;
};

describe('waiver strict mode conformance', () => {
  it.each(fixture.strictCases.map((c) => [c.name, c] as const))('strict: %s', (_name, testCase) => {
    expect(isWaiverStrictMode(testCase.mode, testCase.environment, testCase.processEnv ?? {})).toBe(
      testCase.expected
    );
  });

  it.each(fixture.decisionCases.map((c) => [c.name, c] as const))(
    'decision: %s',
    (_name, testCase) => {
      expect(normalizeApprovalDecision(testCase.decision as boolean | ApprovalDecision)).toEqual(
        testCase.expected
      );
    }
  );

  it.each(fixture.identityCases.map((c) => [c.name, c] as const))(
    'identity: %s',
    (_name, testCase) => {
      expect(identitiesMatch(testCase.a, testCase.b)).toBe(testCase.expected);
    }
  );
});

describe('ApprovalHandler self-approval enforcement', () => {
  const request: ApprovalRequest = {
    toolName: 'issue_refund',
    params: { amount: 1850 },
    requesterId: 'agent-1',
    environment: 'prod',
  };

  it('refuses a named approver who is the requester', async () => {
    const handler = new ApprovalHandler();
    await expect(
      handler.requestApproval(request, async () => ({ approved: true, approverId: 'agent-1' }))
    ).rejects.toThrow(/Self-approval refused/);
  });

  it('refuses case/whitespace variants of the requester identity', async () => {
    const handler = new ApprovalHandler();
    await expect(
      handler.requestApproval(request, async () => ({
        approved: true,
        approverId: '  AGENT-1 ',
      }))
    ).rejects.toThrow(/Self-approval refused/);
  });

  it('allows a different named approver and returns the decision', async () => {
    const handler = new ApprovalHandler();
    await expect(
      handler.requestApproval(request, async () => ({ approved: true, approverId: 'alice' }))
    ).resolves.toEqual({ approved: true, approverId: 'alice' });
  });

  it('allows a bare boolean (no approver identity to compare)', async () => {
    const handler = new ApprovalHandler();
    await expect(handler.requestApproval(request, async () => true)).resolves.toEqual({
      approved: true,
    });
  });

  it('fails closed on truthy non-boolean decisions', async () => {
    const handler = new ApprovalHandler();
    await expect(handler.requestApproval(request, (async () => 'yes') as never)).rejects.toThrow(
      /rejected by approval handler/
    );
  });

  it('a denial by the requester is just a denial, not self-approval', async () => {
    const handler = new ApprovalHandler();
    await expect(
      handler.requestApproval(request, async () => ({ approved: false, approverId: 'agent-1' }))
    ).rejects.toThrow(/rejected by approval handler/);
  });
});

describe('MatimoInstance waiver strict mode', () => {
  jest.setTimeout(15000);
  let toolDir: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.MATIMO_AUTO_APPROVE;
    delete process.env.MATIMO_APPROVED_PATTERNS;
    delete process.env.NODE_ENV;
    delete process.env.MATIMO_ENV;
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-waiver-'));
    const dir = path.join(toolDir, 'guarded-echo');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'definition.yaml'),
      [
        'name: guarded-echo',
        "version: '1.0.0'",
        'description: Echo that always needs approval',
        'requires_approval: true',
        'parameters:',
        '  text:',
        '    type: string',
        '    description: Text to echo',
        '    required: true',
        'execution:',
        '  type: command',
        '  command: echo',
        "  args: ['{text}']",
        '',
      ].join('\n')
    );
    const approveDir = path.join(toolDir, 'matimo_approve_tool');
    fs.mkdirSync(approveDir);
    fs.writeFileSync(
      path.join(approveDir, 'definition.yaml'),
      [
        'name: matimo_approve_tool',
        "version: '1.0.0'",
        'description: Approve a draft tool (never pre-approved)',
        'requires_approval: true',
        'execution:',
        '  type: command',
        '  command: echo',
        "  args: ['approved-tool']",
        '',
      ].join('\n')
    );
  });

  afterEach(() => {
    getGlobalApprovalHandler().setApprovalCallback(null);
    fs.rmSync(toolDir, { recursive: true, force: true });
    process.env = { ...savedEnv };
  });

  const init = (options: Record<string, unknown> = {}) =>
    MatimoInstance.init({ toolPaths: [toolDir], logLevel: 'silent', ...options } as never);

  it('secure default: approved:true does not bypass a rejecting host approver', async () => {
    const host = jest.fn(async () => false);
    const matimo = await init({ onApproval: host });
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { approved: true })
    ).rejects.toThrow(/rejected/);
    expect(host).toHaveBeenCalledTimes(1);
  });

  it('secure default: approved:true with no approver fails closed', async () => {
    const matimo = await init();
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { approved: true })
    ).rejects.toThrow(/requires approval/);
  });

  it('secure default: per-call onApproval cannot approve itself', async () => {
    const perCall = jest.fn(async () => true);
    const matimo = await init();
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { onApproval: perCall })
    ).rejects.toThrow(/requires approval/);
    expect(perCall).not.toHaveBeenCalled();
  });

  it('secure default: per-call onApproval does not override the host approver', async () => {
    const host = jest.fn(async () => false);
    const perCall = jest.fn(async () => true);
    const matimo = await init({ onApproval: host });
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { onApproval: perCall, approved: true })
    ).rejects.toThrow(/rejected/);
    expect(host).toHaveBeenCalledTimes(1);
    expect(perCall).not.toHaveBeenCalled();
  });

  it('legacy outside production: waivers still work (explicit escape)', async () => {
    const matimo = await init({ governanceMode: 'legacy' });
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { approved: true })
    ).resolves.toBeDefined();
    const perCall = jest.fn(async () => true);
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { onApproval: perCall })
    ).resolves.toBeDefined();
    expect(perCall).toHaveBeenCalledTimes(1);
  });

  it('legacy in production context: waivers are ignored', async () => {
    const matimo = await init({ governanceMode: 'legacy' });
    await expect(
      matimo.execute(
        'guarded-echo',
        { text: 'hi' },
        { approved: true, context: { agentId: 'agent-1', environment: 'production' } }
      )
    ).rejects.toThrow(/requires approval/);
  });

  it('legacy with NODE_ENV=production: waivers are ignored', async () => {
    process.env.NODE_ENV = 'production';
    process.env.MATIMO_APPROVAL_SECRET = 'test-secret-for-waiver-strict-mode';
    const matimo = await init({ governanceMode: 'legacy' });
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { approved: true })
    ).rejects.toThrow(/requires approval/);
  });

  it('request carries requester identity; self-approval is refused end to end', async () => {
    const requests: ApprovalRequest[] = [];
    const matimo = await init({
      onApproval: async (r: ApprovalRequest) => {
        requests.push(r);
        return { approved: true, approverId: r.requesterId };
      },
    });
    await expect(
      matimo.execute(
        'guarded-echo',
        { text: 'hi' },
        { context: { agentId: 'agent-1', environment: 'prod', roles: ['admin'] } }
      )
    ).rejects.toThrow(/Self-approval refused/);
    expect(requests[0]).toMatchObject({ requesterId: 'agent-1', environment: 'prod' });
  });

  it('a different approver approves and the granted event names them', async () => {
    const events: Array<Record<string, unknown>> = [];
    const matimo = await init({
      onApproval: async () => ({ approved: true, approverId: 'alice' }),
      onEvent: (e: Record<string, unknown>) => events.push(e),
    });
    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { context: { agentId: 'agent-1' } })
    ).resolves.toBeDefined();
    const granted = events.find((e) => e.type === 'tool:approval_granted');
    expect(granted).toMatchObject({ agentId: 'agent-1', approverId: 'alice' });
  });

  it('forged trusted channel via public options cannot mint approval', async () => {
    const matimo = await init();
    const forged: Record<string | symbol, unknown>[] = [
      { [Symbol.for('matimo.trustedApproval')]: { approved: true } },
      { 'matimo.trustedApproval': { approved: true } },
      JSON.parse('{"approved":true,"matimo.trustedApproval":{"approved":true}}'),
    ];
    for (const options of forged) {
      await expect(
        matimo.execute('guarded-echo', { text: 'hi' }, options as never)
      ).rejects.toThrow(/requires approval/);
    }
  });

  it('matimo_approve_tool is mandatory-human: waivers and trusted approved still prompt', async () => {
    const matimo = await init({ governanceMode: 'legacy' });
    await expect(matimo.execute('matimo_approve_tool', {}, { approved: true })).rejects.toThrow(
      /requires approval/
    );
    await expect(
      matimo.execute('matimo_approve_tool', {}, {
        [TRUSTED_APPROVAL_OPTION]: { approved: true },
      } as never)
    ).rejects.toThrow(/requires approval/);
    const host = jest.fn(async () => ({ approved: true, approverId: 'alice' }));
    matimo.setApprovalCallback(host);
    await expect(matimo.execute('matimo_approve_tool', {})).resolves.toBeDefined();
    expect(host).toHaveBeenCalledTimes(1);
  });
});
