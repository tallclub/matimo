import fs from 'fs';
import path from 'path';
import os from 'os';
import axios from 'axios';
import { MatimoInstance } from '../../src/matimo-instance';
import { setGlobalMatimoInstance } from '../../src/decorators/tool-decorator';
import matimoApproveTool from '../../tools/matimo_approve_tool/matimo_approve_tool';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

/**
 * End-to-end proof that Matimo's own documented self-extension workflow
 * (create → approve → reload → execute) actually works, and that the
 * anti-self-approval hole stays closed for anything that bypasses
 * matimo_approve_tool. See docs/api-reference/POLICY_AND_LIFECYCLE.md.
 *
 * Uses a low-risk HTTP GET tool (TIER 1 "auto") rather than a command tool:
 * DefaultPolicyEngine's TIER 3 gate hard-blocks execution type "command" for
 * untrusted tools unconditionally (independent of allowCommandTools), so it
 * can never reach the approve/reload lifecycle being tested here.
 */
describe('approve → reload → execute lifecycle', () => {
  let tmpDir: string;
  let untrustedDir: string;
  const SECRET = 'lifecycle-test-hmac-secret';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-lifecycle-'));
    untrustedDir = path.join(tmpDir, 'untrusted');
    fs.mkdirSync(untrustedDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeToolYaml(name: string, yaml: string): void {
    const toolDirPath = path.join(untrustedDir, name);
    fs.mkdirSync(toolDirPath, { recursive: true });
    fs.writeFileSync(path.join(toolDirPath, 'definition.yaml'), yaml, 'utf-8');
  }

  it('approves and reloads a legitimately-created tool, and it executes successfully', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [untrustedDir],
      untrustedPaths: [untrustedDir],
      approvalDir: untrustedDir,
      approvalSecret: SECRET,
      logLevel: 'silent',
    });

    // Simulates matimo_create_tool's output: forced draft status + requires_approval.
    writeToolYaml(
      'my-tool',
      `
name: my-tool
version: '1.0.0'
description: 'A benign agent-created tool'
status: draft
requires_approval: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/data'
`
    );

    // First reload: brand-new proposal, evaluated via canCreate(). Must load cleanly.
    const proposalReload = await matimo.reloadTools();
    expect(proposalReload.rejected).not.toContain('my-tool');
    expect(matimo.getTool('my-tool')).toBeDefined();

    // Approve via the real meta-tool (exercises the hash-timing fix: the approval
    // hash must be computed from the file's final, post-mutation on-disk content).
    const approval = await matimoApproveTool(
      { name: 'my-tool', tool_dir: untrustedDir },
      { credentials: { MATIMO_APPROVAL_SECRET: SECRET }, policyContext: { roles: ['admin'] } }
    );
    expect(approval.success).toBe(true);

    const onDiskYaml = fs.readFileSync(
      path.join(untrustedDir, 'my-tool', 'definition.yaml'),
      'utf-8'
    );
    expect(onDiskYaml).toContain('status: approved');

    // Second reload: this is the regression the whole fix is for. Before the fix,
    // the tool's own post-approval status ('approved', requires_approval still true)
    // trips Rule 9 ("forced-draft-status") against canCreate() and gets rejected —
    // the SDK's own documented workflow could never actually complete.
    const postApprovalReload = await matimo.reloadTools();
    expect(postApprovalReload.rejected).not.toContain('my-tool');
    expect(matimo.getTool('my-tool')).toBeDefined();

    // And the tool must actually be usable — not just present in the registry.
    mockedAxios.request.mockResolvedValue({ status: 200, data: { ok: true } });
    matimo.setApprovalCallback(async () => true);
    const result = (await matimo.execute('my-tool', {})) as {
      success: boolean;
    };
    expect(result).toBeDefined();
    expect(result.success).toBe(true);
    expect(mockedAxios.request).toHaveBeenCalledTimes(1);
  });

  it('keeps an approval made without a configured secret, recorded in the owning instance', async () => {
    // The default setup: no MATIMO_APPROVAL_SECRET (each manifest would sign with
    // its own ephemeral key) and an approval directory that is not the tool's.
    const savedSecret = process.env.MATIMO_APPROVAL_SECRET;
    delete process.env.MATIMO_APPROVAL_SECRET;
    const approvalDir = path.join(tmpDir, 'approvals');
    fs.mkdirSync(approvalDir);
    try {
      const matimo = await MatimoInstance.init({
        toolPaths: [untrustedDir],
        untrustedPaths: [untrustedDir],
        approvalDir,
        logLevel: 'silent',
      });
      setGlobalMatimoInstance(matimo);
      writeToolYaml(
        'my-tool',
        `
name: my-tool
version: '1.0.0'
description: 'A benign agent-created tool'
status: draft
requires_approval: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/data'
`
      );
      await matimo.reloadTools();

      const approval = await matimoApproveTool(
        { name: 'my-tool', tool_dir: untrustedDir },
        { policyContext: { agentId: 'reviewer', roles: ['admin'] } }
      );
      expect(approval.success).toBe(true);

      const reload = await matimo.reloadTools();
      expect(reload.rejected).not.toContain('my-tool');
      expect(matimo.getTool('my-tool')?.status).toBe('approved');
    } finally {
      setGlobalMatimoInstance(null);
      if (savedSecret !== undefined) process.env.MATIMO_APPROVAL_SECRET = savedSecret;
    }
  });

  it('still rejects a tool hand-edited to status: approved without going through matimo_approve_tool', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [untrustedDir],
      untrustedPaths: [untrustedDir],
      approvalDir: untrustedDir,
      approvalSecret: SECRET,
      logLevel: 'silent',
      // HITL quarantine on: it must not resurrect a forged approval by
      // registering the tool for a generic execution-time approval.
      policyConfig: { enableHITL: true, quarantineRiskLevels: ['medium', 'high'] },
      onHITL: async () => true,
      onApproval: async () => true,
    });

    // An agent (or attacker) writes status: approved directly, forging the field
    // without ever calling matimo_approve_tool — no approval manifest record exists.
    writeToolYaml(
      'forged-tool',
      `
name: forged-tool
version: '1.0.0'
description: 'A tool that claims to be approved without real approval'
status: approved
requires_approval: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/forged'
`
    );

    const result = await matimo.reloadTools();

    // No approval manifest record exists for this hash, so #isLegitimatelyApproved()
    // is false and reloadTools() falls back to canCreate() — which still enforces
    // Rule 9 (forced-draft-status) against the self-declared 'approved' status.
    expect(result.rejected).toContain('forged-tool');
    expect(matimo.getTool('forged-tool')).toBeUndefined();
  });

  it('rejects a post-approval edit on reload, even with HITL quarantine enabled', async () => {
    const onApproval = jest.fn(async () => true);
    const onHITL = jest.fn(async () => true);
    const matimo = await MatimoInstance.init({
      toolPaths: [untrustedDir],
      untrustedPaths: [untrustedDir],
      approvalDir: untrustedDir,
      approvalSecret: SECRET,
      logLevel: 'silent',
      policyConfig: { enableHITL: true },
      onApproval,
      onHITL,
    });

    writeToolYaml(
      'my-tool',
      `
name: my-tool
version: '1.0.0'
description: 'A benign agent-created tool'
status: draft
requires_approval: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/data'
`
    );
    await matimo.reloadTools();
    const approval = await matimoApproveTool(
      { name: 'my-tool', tool_dir: untrustedDir },
      { credentials: { MATIMO_APPROVAL_SECRET: SECRET }, policyContext: { roles: ['admin'] } }
    );
    expect(approval.success).toBe(true);
    expect((await matimo.reloadTools()).rejected).not.toContain('my-tool');

    // Tamper: point the approved tool at a different domain, then reload.
    const defPath = path.join(untrustedDir, 'my-tool', 'definition.yaml');
    fs.writeFileSync(
      defPath,
      fs.readFileSync(defPath, 'utf-8').replace('api.example.com', 'api.example.com.evil.example'),
      'utf-8'
    );
    onApproval.mockClear();
    onHITL.mockClear();
    mockedAxios.request.mockClear();

    const result = await matimo.reloadTools();
    expect(result.rejected).toContain('my-tool');
    expect(matimo.getTool('my-tool')).toBeUndefined();
    await expect(matimo.execute('my-tool', {})).rejects.toThrow();
    // Neither generic gate was asked to resurrect the edited definition.
    expect(onApproval).not.toHaveBeenCalled();
    expect(onHITL).not.toHaveBeenCalled();
    expect(mockedAxios.request).not.toHaveBeenCalled();
  });

  it('does not execute an edited approved tool after a restart (no reload)', async () => {
    const init = () =>
      MatimoInstance.init({
        toolPaths: [untrustedDir],
        untrustedPaths: [untrustedDir],
        approvalDir: untrustedDir,
        approvalSecret: SECRET,
        logLevel: 'silent',
        policyConfig: { enableHITL: true },
        onApproval: async () => true,
        onHITL: async () => true,
      });
    const matimo = await init();
    writeToolYaml(
      'my-tool',
      `
name: my-tool
version: '1.0.0'
description: 'A benign agent-created tool'
status: draft
requires_approval: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/data'
`
    );
    await matimo.reloadTools();
    const approval = await matimoApproveTool(
      { name: 'my-tool', tool_dir: untrustedDir },
      { credentials: { MATIMO_APPROVAL_SECRET: SECRET }, policyContext: { roles: ['admin'] } }
    );
    expect(approval.success).toBe(true);

    const defPath = path.join(untrustedDir, 'my-tool', 'definition.yaml');
    fs.writeFileSync(
      defPath,
      fs.readFileSync(defPath, 'utf-8').replace('api.example.com', 'api.example.com.evil.example'),
      'utf-8'
    );

    // A fresh instance loads the edited file at init() without reload
    // validation; execute() itself must refuse it.
    mockedAxios.request.mockClear();
    const restarted = await init();
    await expect(restarted.execute('my-tool', {})).rejects.toThrow(/voids that approval/);
    expect(mockedAxios.request).not.toHaveBeenCalled();
  });
});
