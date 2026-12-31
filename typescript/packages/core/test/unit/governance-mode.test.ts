import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { MatimoInstance } from '../../src/matimo-instance';
import { getGlobalApprovalHandler } from '../../src/approval/approval-handler';
import { DefaultPolicyEngine } from '../../src/policy/default-policy';
import { parsePolicyFile } from '../../src/policy/policy-loader';
import { toolToMcpRegistration } from '../../src/mcp/tool-converter';
import type { PolicyEngine } from '../../src/policy/types';
import type { ToolDefinition } from '../../src/core/schema';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

/**
 * governanceMode: 'secure' (default) asks before every call to a
 * medium-risk-or-above tool (writes, command tools) that doesn't declare
 * requires_approval; 'legacy' restores the earlier default of not asking.
 */
describe('governanceMode', () => {
  let dir: string;
  let toolDir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-governance-'));
    toolDir = path.join(dir, 'tools');
    const echo = path.join(toolDir, 'plain-echo');
    fs.mkdirSync(echo, { recursive: true });
    fs.writeFileSync(
      path.join(echo, 'definition.yaml'),
      "name: plain-echo\nversion: '1.0.0'\ndescription: Echo\nexecution:\n  type: command\n  command: echo\n  args: ['hi']\n"
    );
    getGlobalApprovalHandler().setApprovalCallback(null);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const init = (options: Parameters<typeof MatimoInstance.init>[0] & object = {}) =>
    MatimoInstance.init({ toolPaths: [toolDir], logLevel: 'silent', ...options });

  const writePolicy = (mode: string) => {
    const file = path.join(dir, 'policy.yaml');
    fs.writeFileSync(file, `governanceMode: ${mode}\n`);
    return file;
  };

  it("defaults to 'secure', which asks before running a command tool", async () => {
    const matimo = await init();
    expect(matimo.getGovernanceMode()).toBe('secure');
    await expect(matimo.execute('plain-echo', {})).rejects.toThrow(/requires approval/);
  });

  it("'legacy' runs the command tool without asking", async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await init({ governanceMode: 'legacy', onApproval });
    expect(matimo.getGovernanceMode()).toBe('legacy');
    await expect(matimo.execute('plain-echo', {})).resolves.toBeDefined();
    expect(onApproval).not.toHaveBeenCalled();
  });

  describe('medium writes (the two-gate trap)', () => {
    const writeSendEmail = () => {
      const send = path.join(toolDir, 'send-email');
      fs.mkdirSync(send, { recursive: true });
      fs.writeFileSync(
        path.join(send, 'definition.yaml'),
        "name: send-email\nversion: '1.0.0'\ndescription: Send\n" +
          'parameters:\n  to: {type: string, required: true, description: Recipient}\n' +
          "execution:\n  type: http\n  method: POST\n  url: 'https://api.example.com/send'\n"
      );
    };

    it('a refusing onApproval reviewer blocks a POST write with no requires_approval', async () => {
      writeSendEmail();
      const onApproval = jest.fn(async () => false);
      const matimo = await init({ onApproval });
      await expect(matimo.execute('send-email', { to: 'all@example.com' })).rejects.toThrow(
        /rejected by approval handler/
      );
      expect(onApproval).toHaveBeenCalledTimes(1);
      expect(mockedAxios.request).not.toHaveBeenCalled();
    });

    it('fails closed with no reviewer, and runs when the reviewer approves', async () => {
      writeSendEmail();
      const noReviewer = await init();
      await expect(noReviewer.execute('send-email', { to: 'a@example.com' })).rejects.toThrow(
        /requires approval/
      );

      mockedAxios.request.mockResolvedValue({ status: 200, data: { sent: true } });
      const onApproval = jest.fn(async () => true);
      const matimo = await init({ onApproval });
      await expect(matimo.execute('send-email', { to: 'a@example.com' })).resolves.toBeDefined();
      expect(onApproval).toHaveBeenCalledTimes(1);
    });

    it("'legacy' runs the POST write without asking", async () => {
      writeSendEmail();
      mockedAxios.request.mockResolvedValue({ status: 200, data: { sent: true } });
      const onApproval = jest.fn(async () => false);
      const matimo = await init({ governanceMode: 'legacy', onApproval });
      await expect(matimo.execute('send-email', { to: 'a@example.com' })).resolves.toBeDefined();
      expect(onApproval).not.toHaveBeenCalled();
    });
  });

  it('reads the mode from policyConfig', async () => {
    const matimo = await init({ policyConfig: { governanceMode: 'legacy' } });
    expect(matimo.getGovernanceMode()).toBe('legacy');
  });

  it('reads the mode from a policy file', async () => {
    const file = writePolicy('legacy');
    expect(parsePolicyFile(file)).toEqual({ governanceMode: 'legacy' });
    const matimo = await init({ policyFile: file });
    expect(matimo.getGovernanceMode()).toBe('legacy');
  });

  it('rejects an unknown mode in a policy file', () => {
    expect(() => parsePolicyFile(writePolicy('relaxed'))).toThrow();
  });

  it('lets InitOptions override the policy config', async () => {
    const matimo = await init({
      governanceMode: 'secure',
      policyConfig: { governanceMode: 'legacy' },
    });
    expect(matimo.getGovernanceMode()).toBe('secure');
  });

  it('follows the policy config across reloadPolicy()', async () => {
    const matimo = await init({ policyConfig: {} });
    await matimo.reloadPolicy(writePolicy('legacy'));
    expect(matimo.getGovernanceMode()).toBe('legacy');
  });

  it("uses 'secure' with a custom PolicyEngine", async () => {
    const custom: PolicyEngine = {
      canExecute: () => ({ allowed: true }),
      canCreate: () => ({ allowed: true }),
      filterForAgent: (_c, tools) => tools,
    };
    const matimo = await init({ policy: custom });
    expect(matimo.getGovernanceMode()).toBe('secure');
    expect(new DefaultPolicyEngine().getConfig().governanceMode).toBeUndefined();
  });

  describe('MCP clientApproval', () => {
    const deleteTool = {
      name: 'wipe',
      version: '1.0.0',
      description: 'd',
      parameters: {},
      execution: { type: 'http', method: 'DELETE', url: 'https://api.example.com/x' },
    } as unknown as ToolDefinition;

    it.each([
      ['secure', true],
      ['legacy', false],
    ] as const)('%s mode offers _matimo_approved: %s', (governanceMode, offered) => {
      const { inputSchema } = toolToMcpRegistration(deleteTool, {
        clientApproval: true,
        governanceMode,
      });
      expect('_matimo_approved' in inputSchema).toBe(offered);
    });
  });
});
