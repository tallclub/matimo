import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
import { getGlobalApprovalHandler } from '../../src/approval/approval-handler';
import { parsePolicyFile } from '../../src/policy/policy-loader';
import { classifyShadowDecision, type ShadowDecision } from '../../src/policy/shadow';
import type { MatimoEvent } from '../../src/policy/events';
import type { EnforcementMode, PolicyEngine } from '../../src/policy/types';

/**
 * enforcement: 'shadow' — every gate is evaluated, no real approver is
 * asked, allowed calls execute for real, and calls that would require
 * approval or would be blocked are withheld and returned as a structured
 * shadow decision. Mirrors python/packages/core/tests/unit/test_shadow_mode.py;
 * the classifier cases are the shared conformance fixture both suites assert.
 */

interface ConformanceCase {
  name: string;
  input: Parameters<typeof classifyShadowDecision>[0];
  expected: Omit<ShadowDecision, 'timestamp'>;
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/policy/shadow-mode.json'),
    'utf8'
  )
) as { timestamp: string; cases: ConformanceCase[] };

describe('shadow decision conformance', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, testCase) => {
    const decision = classifyShadowDecision({
      ...testCase.input,
      timestamp: fixture.timestamp,
    });
    expect(decision).toEqual({ ...testCase.expected, timestamp: fixture.timestamp });
  });

  it('stamps the current time when no timestamp is given', () => {
    const before = Date.now();
    const decision = classifyShadowDecision({
      toolName: 'get_post',
      riskLevel: 'low',
      params: {},
      policyDecision: 'allowed',
    });
    const stamped = Date.parse(decision.timestamp);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });
});

describe('shadow enforcement', () => {
  let dir: string;
  let toolDir: string;
  let events: MatimoEvent[];

  const writeTool = (name: string, extra: string) => {
    const toolPath = path.join(toolDir, name);
    fs.mkdirSync(toolPath, { recursive: true });
    fs.writeFileSync(
      path.join(toolPath, 'definition.yaml'),
      `name: ${name}\nversion: '1.0.0'\ndescription: ${name}\n${extra}` +
        `execution:\n  type: command\n  command: echo\n  args: ['hi']\n`
    );
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-shadow-'));
    toolDir = path.join(dir, 'tools');
    // Explicit requires_approval: false — allowed even though command tools
    // ask by default in secure governance mode.
    writeTool('echo_allowed', 'requires_approval: false\n');
    writeTool('echo_guarded', 'requires_approval: true\n');
    writeTool('echo_deprecated', 'requires_approval: false\nstatus: deprecated\n');
    events = [];
    getGlobalApprovalHandler().setApprovalCallback(null);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const init = (options: Parameters<typeof MatimoInstance.init>[0] & object = {}) =>
    MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      approvalDir: dir,
      onEvent: (event) => events.push(event),
      ...options,
    });

  const shadowEvents = () => events.filter((e) => e.type === 'tool:shadow_decision');

  it("defaults to 'enforce': approval-required calls ask, denials throw, no shadow events", async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await init({ onApproval });
    expect(matimo.getEnforcement()).toBe('enforce');

    await expect(matimo.execute('echo_guarded', {})).resolves.toMatchObject({
      success: true,
      stdout: 'hi',
    });
    expect(onApproval).toHaveBeenCalledTimes(1);
    await expect(matimo.execute('echo_deprecated', {})).rejects.toThrow(/Policy denied/);
    expect(shadowEvents()).toEqual([]);
  });

  it('executes allowed calls for real and records the decision', async () => {
    const matimo = await init({ enforcement: 'shadow' });
    expect(matimo.getEnforcement()).toBe('shadow');

    const result = await matimo.execute('echo_allowed', { note: 'hello' });
    expect(result).toMatchObject({ success: true, stdout: 'hi' });

    expect(shadowEvents()).toEqual([
      expect.objectContaining({
        toolName: 'echo_allowed',
        decision: 'allowed',
        gate: 'none',
        executed: true,
        redactedParams: { note: 'hello' },
      }),
    ]);
    // The run itself still ends in the usual outcome event.
    expect(events.map((e) => e.type)).toEqual(['tool:shadow_decision', 'tool:executed']);
  });

  it('withholds approval-required calls without asking the approver', async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await init({ enforcement: 'shadow', onApproval });

    const result = (await matimo.execute('echo_guarded', {
      amount: 1850,
      apiKey: 'sk-live-not-a-real-key',
    })) as Record<string, unknown>;

    expect(onApproval).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      shadow: true,
      success: false,
      executed: false,
      decision: 'would_require_approval',
      gate: 'approval',
      toolName: 'echo_guarded',
      reason: "Tool 'echo_guarded' requires approval before execution",
      redactedParams: { amount: 1850, apiKey: '[REDACTED]' },
    });
    expect(typeof result.timestamp).toBe('string');
    // No approval or execution events: the shadow decision is the record.
    expect(events.map((e) => e.type)).toEqual(['tool:shadow_decision']);
    expect(JSON.stringify(events)).not.toContain('sk-live-not-a-real-key');
  });

  it('withholds policy-denied calls as would_block instead of throwing', async () => {
    const matimo = await init({ enforcement: 'shadow' });

    const result = (await matimo.execute('echo_deprecated', {})) as Record<string, unknown>;

    expect(result).toMatchObject({
      shadow: true,
      success: false,
      executed: false,
      decision: 'would_block',
      gate: 'policy',
      toolName: 'echo_deprecated',
    });
    expect(result.reason).toContain('deprecated');
    expect(events.map((e) => e.type)).toEqual(['tool:shadow_decision']);
  });

  it('withholds quarantined calls without asking the HITL callback', async () => {
    const onHITL = jest.fn(async () => true);
    const matimo = await init({
      enforcement: 'shadow',
      policyConfig: { enableHITL: true, hitlMinRiskLevel: 'medium' },
      onHITL,
    });

    const result = (await matimo.execute('echo_allowed', {})) as Record<string, unknown>;

    expect(onHITL).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      executed: false,
      decision: 'would_require_approval',
      gate: 'quarantine',
    });
  });

  it('withholds an approval-required call despite a per-call approved waiver in secure mode', async () => {
    // Waiver strict mode (B4) composes with shadow: approved:true is
    // ignored in secure governance, so shadow must classify the call as
    // would_require_approval and withhold it — never execute on a waiver
    // enforcement would have ignored.
    const onApproval = jest.fn(async () => true);
    const matimo = await init({ enforcement: 'shadow', onApproval });

    const result = await matimo.execute('echo_guarded', {}, { approved: true });

    expect(result).toMatchObject({
      shadow: true,
      success: false,
      executed: false,
      decision: 'would_require_approval',
      gate: 'approval',
    });
    expect(onApproval).not.toHaveBeenCalled();
    expect(shadowEvents()).toEqual([
      expect.objectContaining({ decision: 'would_require_approval', executed: false }),
    ]);
  });

  it('executes an approval-required call the caller already approved in legacy governance', async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await init({ enforcement: 'shadow', governanceMode: 'legacy', onApproval });

    const result = await matimo.execute('echo_guarded', {}, { approved: true });

    expect(result).toMatchObject({ success: true, stdout: 'hi' });
    expect(onApproval).not.toHaveBeenCalled();
    expect(shadowEvents()).toEqual([
      expect.objectContaining({ decision: 'allowed', executed: true }),
    ]);
  });

  it('executes an approval-required call that is pre-approved by pattern', async () => {
    const handler = getGlobalApprovalHandler();
    handler.addApprovedPattern('echo_guarded');
    try {
      const matimo = await init({ enforcement: 'shadow' });
      await expect(matimo.execute('echo_guarded', {})).resolves.toMatchObject({
        success: true,
        stdout: 'hi',
      });
      expect(shadowEvents()).toEqual([
        expect.objectContaining({ decision: 'allowed', executed: true }),
      ]);
    } finally {
      // The handler is process-wide and has no remove API; clear the
      // pattern so later cases in this file see the unapproved default.
      (handler as unknown as { approvedPatterns: Set<string> }).approvedPatterns.delete(
        'echo_guarded'
      );
    }
  });

  it('still throws for an unknown tool', async () => {
    const matimo = await init({ enforcement: 'shadow' });
    await expect(matimo.execute('no_such_tool', {})).rejects.toThrow(/not found/);
    expect(shadowEvents()).toEqual([]);
  });

  it('reads the mode from policyConfig and from a policy file', async () => {
    const fromConfig = await init({ policyConfig: { enforcement: 'shadow' } });
    expect(fromConfig.getEnforcement()).toBe('shadow');

    const file = path.join(dir, 'policy.yaml');
    fs.writeFileSync(file, 'enforcement: shadow\n');
    expect(parsePolicyFile(file)).toEqual({ enforcement: 'shadow' });
    const fromFile = await init({ policyFile: file });
    expect(fromFile.getEnforcement()).toBe('shadow');
  });

  it('rejects an unknown mode in a policy file', () => {
    const file = path.join(dir, 'policy.yaml');
    fs.writeFileSync(file, 'enforcement: observe\n');
    expect(() => parsePolicyFile(file)).toThrow();
  });

  it('lets InitOptions override the policy config', async () => {
    const matimo = await init({
      enforcement: 'enforce',
      policyConfig: { enforcement: 'shadow' },
    });
    expect(matimo.getEnforcement()).toBe('enforce');
  });

  it('follows the policy config across reloadPolicy()', async () => {
    const matimo = await init({ policyConfig: {} });
    expect(matimo.getEnforcement()).toBe('enforce');
    const file = path.join(dir, 'policy.yaml');
    fs.writeFileSync(file, 'enforcement: shadow\n');
    await matimo.reloadPolicy(file);
    expect(matimo.getEnforcement()).toBe('shadow');
  });

  it("uses 'enforce' with a custom PolicyEngine unless InitOptions says otherwise", async () => {
    const custom: PolicyEngine = {
      canExecute: () => ({ allowed: true }),
      canCreate: () => ({ allowed: true }),
      filterForAgent: (_c, tools) => tools,
    };
    const matimo = await init({ policy: custom });
    expect(matimo.getEnforcement()).toBe('enforce');

    const shadow = await init({ policy: custom, enforcement: 'shadow' });
    expect(shadow.getEnforcement()).toBe('shadow');
    await expect(shadow.execute('echo_guarded', {})).resolves.toMatchObject({
      decision: 'would_require_approval',
      executed: false,
    });
  });

  it('rejects an invalid enforcement value instead of guessing', async () => {
    await expect(init({ enforcement: 'observe' as EnforcementMode })).rejects.toThrow(
      /Invalid enforcement mode/
    );
    await expect(
      init({ policyConfig: { enforcement: 'observe' as EnforcementMode } })
    ).rejects.toThrow(/Invalid enforcement mode/);
  });

  it('records the agent id on the shadow event when the context has one', async () => {
    const matimo = await init({ enforcement: 'shadow' });
    await matimo.execute('echo_guarded', {}, { context: { agentId: 'agent-1' } });
    expect(shadowEvents()).toEqual([expect.objectContaining({ agentId: 'agent-1' })]);
  });
});
