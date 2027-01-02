import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
import {
  getGlobalApprovalHandler,
  type ApprovalRequest,
} from '../../src/approval/approval-handler';
import { createRoutedApprovalCallback } from '../../src/approval/routing';

/**
 * InitOptions.onApproval / setApprovalCallback(): the per-call approval
 * callback belongs to the instance, so two instances (e.g. two tenants)
 * never share a reviewer. The global handler's callback is only a fallback.
 */
describe('MatimoInstance per-instance approval callback', () => {
  jest.setTimeout(15000);

  let toolDir: string;

  beforeEach(() => {
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-on-approval-'));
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
  });

  afterEach(() => {
    getGlobalApprovalHandler().setApprovalCallback(null);
    fs.rmSync(toolDir, { recursive: true, force: true });
  });

  const init = (
    onApproval?: (r: ApprovalRequest) => Promise<boolean>,
    governanceMode?: 'secure' | 'legacy'
  ) =>
    MatimoInstance.init({ toolPaths: [toolDir], logLevel: 'silent', onApproval, governanceMode });

  it('asks onApproval with the call details and runs when approved', async () => {
    const requests: ApprovalRequest[] = [];
    const matimo = await init(async (r) => {
      requests.push(r);
      return true;
    });

    await expect(matimo.execute('guarded-echo', { text: 'hi' })).resolves.toBeDefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ toolName: 'guarded-echo', params: { text: 'hi' } });
  });

  it('blocks the call when onApproval rejects', async () => {
    const matimo = await init(async () => false);
    await expect(matimo.execute('guarded-echo', { text: 'hi' })).rejects.toThrow(
      /rejected by approval handler: guarded-echo/
    );
  });

  it('takes precedence over the global approval handler callback', async () => {
    const globalCallback = jest.fn(async () => false);
    getGlobalApprovalHandler().setApprovalCallback(globalCallback);
    const matimo = await init(async () => true);

    await expect(matimo.execute('guarded-echo', { text: 'hi' })).resolves.toBeDefined();
    expect(globalCallback).not.toHaveBeenCalled();
  });

  it('lets a per-call onApproval override the instance callback in legacy mode', async () => {
    // Waiver strict mode (secure default) ignores per-call callbacks;
    // see waiver-strict-mode.test.ts. Legacy is the explicit escape.
    const instanceCallback = jest.fn(async () => false);
    const perCall = jest.fn(async () => true);
    const matimo = await init(instanceCallback, 'legacy');

    await expect(
      matimo.execute('guarded-echo', { text: 'hi' }, { onApproval: perCall })
    ).resolves.toBeDefined();
    expect(perCall).toHaveBeenCalledTimes(1);
    expect(instanceCallback).not.toHaveBeenCalled();
  });

  it('keeps instances isolated from each other', async () => {
    const tenantA = jest.fn(async () => true);
    const tenantB = jest.fn(async () => false);
    const a = await init(tenantA);
    const b = await init(tenantB);

    await expect(a.execute('guarded-echo', { text: 'a' })).resolves.toBeDefined();
    await expect(b.execute('guarded-echo', { text: 'b' })).rejects.toThrow(/rejected/);
    expect(tenantA).toHaveBeenCalledTimes(1);
    expect(tenantB).toHaveBeenCalledTimes(1);
  });

  it('falls back to the global callback once cleared with setApprovalCallback(null)', async () => {
    const globalCallback = jest.fn(async () => true);
    getGlobalApprovalHandler().setApprovalCallback(globalCallback);
    const matimo = await init(async () => false);
    matimo.setApprovalCallback(null);

    await expect(matimo.execute('guarded-echo', { text: 'hi' })).resolves.toBeDefined();
    expect(globalCallback).toHaveBeenCalledTimes(1);
  });

  it('asks for approval on command tools that do not declare requires_approval', async () => {
    const dir = path.join(toolDir, 'plain-echo');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'definition.yaml'),
      "name: plain-echo\nversion: '1.0.0'\ndescription: Echo\nexecution:\n  type: command\n  command: echo\n  args: ['hi']\n"
    );
    const requests: string[] = [];
    const matimo = await init(async (r) => {
      requests.push(r.toolName);
      return true;
    });

    await expect(matimo.execute('plain-echo', {})).resolves.toBeDefined();
    expect(requests).toEqual(['plain-echo']);
  });

  it('fails closed when no callback is configured anywhere', async () => {
    const matimo = await init();
    await expect(matimo.execute('guarded-echo', { text: 'hi' })).rejects.toThrow(
      /requires approval: guarded-echo/
    );
  });

  it('passes riskLevel and requesterId to the approval callback (routing wiring)', async () => {
    const requests: ApprovalRequest[] = [];
    const matimo = await init(async (r) => {
      requests.push(r);
      return true;
    });
    await matimo.execute('guarded-echo', { text: 'hi' }, { context: { agentId: 'agent-7' } });
    // Command tool => high risk; requester is the calling agent, so a
    // routed callback can match on risk and enforce the two-person rule.
    expect(requests[0]).toMatchObject({ riskLevel: 'high', requesterId: 'agent-7' });

    // End to end: the requester listed as sole approver cannot self-approve.
    const routed = createRoutedApprovalCallback({
      routes: [{ name: 'r', minRiskLevel: 'high', tiers: [{ approvers: ['agent-7'] }] }],
      approvers: { 'agent-7': async () => true },
    });
    const matimo2 = await init(routed);
    await expect(
      matimo2.execute('guarded-echo', { text: 'hi' }, { context: { agentId: 'agent-7' } })
    ).rejects.toThrow(/rejected by approval handler/);
    // A different requester is approved by that approver.
    await expect(
      matimo2.execute('guarded-echo', { text: 'hi' }, { context: { agentId: 'agent-8' } })
    ).resolves.toBeDefined();
  });

  describe('MATIMO_AUTO_APPROVE warning', () => {
    const capture = () => {
      const warnings: string[] = [];
      const logger = {
        info: () => {},
        debug: () => {},
        error: () => {},
        warn: (message: string) => warnings.push(message),
      };
      return { warnings, logger };
    };

    it('warns on init while auto-approve is active', async () => {
      const spy = jest
        .spyOn(getGlobalApprovalHandler(), 'isAutoApproveEnabled')
        .mockReturnValue(true);
      const { warnings, logger } = capture();
      try {
        await MatimoInstance.init({ toolPaths: [toolDir], logger });
      } finally {
        spy.mockRestore();
      }
      expect(warnings.some((w) => w.includes('MATIMO_AUTO_APPROVE=true'))).toBe(true);
    });

    it('stays quiet otherwise', async () => {
      const spy = jest
        .spyOn(getGlobalApprovalHandler(), 'isAutoApproveEnabled')
        .mockReturnValue(false);
      const { warnings, logger } = capture();
      try {
        await MatimoInstance.init({ toolPaths: [toolDir], logger });
      } finally {
        spy.mockRestore();
      }
      expect(warnings.some((w) => w.includes('MATIMO_AUTO_APPROVE'))).toBe(false);
    });
  });
});
