import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AsyncApprovalStore,
  hashApprovalParams,
  hashApprovalToken,
  signApprovalSnapshot,
  type AsyncApprovalRecord,
} from '../../../src/approval/async-approval';
import { MatimoInstance } from '../../../src/matimo-instance';
import type { MatimoError } from '../../../src/errors/matimo-error';

/**
 * Cross-SDK conformance: conformance/approval/async-approval.json is
 * asserted by python/packages/core/tests/unit/test_async_approval.py with
 * identical statuses, error codes and hashes.
 */
interface Scenario {
  name: string;
  steps: string[];
  expected: string[];
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/approval/async-approval.json'),
    'utf8'
  )
) as {
  hashes: {
    tool: string;
    params: Record<string, unknown>;
    paramsHash: string;
    token: string;
    tokenHash: string;
    snapshotSecret: string;
    snapshotRecords: AsyncApprovalRecord[];
    snapshotSignature: string;
  };
  scenarios: Scenario[];
};

function runScenario(scenario: Scenario): string[] {
  let now = 1_700_000_000_000;
  const store = new AsyncApprovalStore({
    now: () => now,
    generateId: () => 'approval-1',
    generateToken: () => 'secret-token',
  });
  const outcomes: string[] = [];
  let approvalId = 'approval-1';
  let token = 'secret-token';
  const params = { customer_id: 'cus_1', amount_usd: 42 };

  for (const step of scenario.steps) {
    try {
      switch (step) {
        case 'create': {
          const ticket = store.create('refund_create', params, { ttlSeconds: 60 });
          approvalId = ticket.approvalId;
          token = ticket.token;
          outcomes.push(ticket.status);
          break;
        }
        case 'create_as_agent': {
          const ticket = store.create('refund_create', params, {
            ttlSeconds: 60,
            context: { agentId: 'agent-7' },
          });
          approvalId = ticket.approvalId;
          token = ticket.token;
          outcomes.push(ticket.status);
          break;
        }
        case 'create_named_approver': {
          const ticket = store.create('refund_create', params, {
            ttlSeconds: 60,
            context: { agentId: 'agent-7' },
            approver: 'ops-lead',
          });
          approvalId = ticket.approvalId;
          token = ticket.token;
          outcomes.push(ticket.status);
          break;
        }
        case 'approve_as_other':
          outcomes.push(store.approve(approvalId, token, { approver: 'mallory' }).status);
          break;
        case 'deny_as_other':
          outcomes.push(store.deny(approvalId, token, { approver: 'mallory' }).status);
          break;
        case 'approve':
          outcomes.push(store.approve(approvalId, token, { approver: 'ops-lead' }).status);
          break;
        case 'deny':
          outcomes.push(store.deny(approvalId, token, { approver: 'ops-lead' }).status);
          break;
        case 'approve_wrong_token':
          outcomes.push(store.approve(approvalId, 'wrong', { approver: 'ops-lead' }).status);
          break;
        case 'approve_as_agent':
          outcomes.push(store.approve(approvalId, token, { approver: 'agent-7' }).status);
          break;
        case 'approve_unknown':
          outcomes.push(store.approve('nope', token, { approver: 'ops-lead' }).status);
          break;
        case 'consume':
          outcomes.push(store.consume(approvalId, token).status);
          break;
        case 'consume_other_params':
          outcomes.push(
            store.consume(approvalId, token, { customer_id: 'cus_1', amount_usd: 9999 }).status
          );
          break;
        case 'advance_past_ttl':
          now += 61_000;
          break;
        case 'status':
          outcomes.push(store.status(approvalId)?.status ?? 'null');
          break;
        default:
          throw new Error(`unknown step ${step}`);
      }
    } catch (error) {
      outcomes.push(String((error as MatimoError).details?.approvalErrorCode));
    }
  }
  return outcomes;
}

describe('async approval conformance', () => {
  it('hashes match the Python SDK', () => {
    expect(hashApprovalParams(fixture.hashes.tool, fixture.hashes.params)).toBe(
      fixture.hashes.paramsHash
    );
    expect(hashApprovalToken(fixture.hashes.token)).toBe(fixture.hashes.tokenHash);
    expect(
      signApprovalSnapshot(fixture.hashes.snapshotSecret, fixture.hashes.snapshotRecords)
    ).toBe(fixture.hashes.snapshotSignature);
  });

  it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', (_n, scenario) => {
    expect(runScenario(scenario)).toEqual(scenario.expected);
  });

  it('validates TTL and snapshot shape; snapshot round-trips without raw tokens', () => {
    const store = new AsyncApprovalStore({
      generateToken: () => 'raw-token',
      snapshotSecret: 'test-secret',
    });
    expect(() => store.create('x', {}, { ttlSeconds: 0 })).toThrow(/ttlSeconds/);
    expect(() => store.create('x', {}, { ttlSeconds: 99999999 })).toThrow(/ttlSeconds/);
    const ticket = store.create('refund_create', { api_token: 'sk-secret', amount_usd: 1 });
    expect(store.status(ticket.approvalId)?.params.api_token).toBe('[REDACTED]');
    expect(store.status('unknown')).toBeNull();
    const snapshot = store.exportSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain('raw-token');
    const restored = new AsyncApprovalStore({ snapshotSecret: 'test-secret' });
    expect(restored.importSnapshot(snapshot)).toBe(1);
    expect(restored.approve(ticket.approvalId, 'raw-token', { approver: 'ops' }).status).toBe(
      'approved'
    );
    expect(() => restored.importSnapshot({ version: 2, records: [] } as never)).toThrow(/snapshot/);
    expect(() =>
      restored.importSnapshot({ version: 1, records: [{ approvalId: 1 }] } as never)
    ).toThrow(/snapshot/);
  });
});

describe('MatimoInstance async approval', () => {
  let workDir: string;
  let toolsDir: string;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-async-approval-'));
    toolsDir = path.join(workDir, 'tools');
    const files: Record<string, string> = {
      'shell_echo/definition.yaml': `name: shell_echo
version: '1.0.0'
description: Print a greeting
execution:
  type: command
  command: echo
  args: ['hello from async approval']
`,
      'old_tool/definition.yaml': `name: old_tool
version: '1.0.0'
description: Deprecated tool
deprecated: true
execution:
  type: http
  method: GET
  url: 'https://api.example.com/old'
`,
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
      fs.writeFileSync(path.join(toolsDir, file), content);
    }
  });

  afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

  it('request → approve → resume executes exactly once', async () => {
    const events: string[] = [];
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      onEvent: (event) => events.push(event.type),
    });
    const ticket = matimo.requestAsyncApproval(
      'shell_echo',
      {},
      { context: { agentId: 'agent-7' }, approver: 'ops-lead', ttlSeconds: 600 }
    );
    expect(ticket.status).toBe('pending');
    expect(matimo.getAsyncApprovalStatus(ticket.approvalId)?.requestedBy).toBe('agent-7');
    // Resume before approval is refused and does not consume.
    await expect(matimo.resumeAsyncApproval(ticket.approvalId, ticket.token)).rejects.toThrow(
      /not approved/
    );
    matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'ops-lead' });
    const result = (await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token)) as {
      stdout?: string;
    };
    expect(JSON.stringify(result)).toContain('hello from async approval');
    expect(matimo.getAsyncApprovalStatus(ticket.approvalId)?.status).toBe('consumed');
    await expect(matimo.resumeAsyncApproval(ticket.approvalId, ticket.token)).rejects.toThrow(
      /already used/
    );
    expect(events).toContain('tool:async_approval_requested');
    expect(events).toContain('tool:approval_granted');
  });

  it('policy-denied and unknown tools get no token; denial is final', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      approvalSecret: 'instance-secret',
    });
    expect(() => matimo.requestAsyncApproval('old_tool', {})).toThrow(/Policy denied/);
    expect(() => matimo.requestAsyncApproval('nope', {})).toThrow(/not found/);
    const ticket = matimo.requestAsyncApproval('shell_echo', {});
    matimo.denyAsyncApproval(ticket.approvalId, ticket.token, {
      approver: 'ops-lead',
      reason: 'not today',
    });
    await expect(matimo.resumeAsyncApproval(ticket.approvalId, ticket.token)).rejects.toThrow(
      /not approved/
    );
    const snapshot = matimo.exportAsyncApprovals();
    const other = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      approvalSecret: 'instance-secret',
    });
    expect(other.importAsyncApprovals(snapshot)).toBe(1);
    // A different secret cannot verify the snapshot at all.
    const stranger = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      approvalSecret: 'other-secret',
    });
    expect(() => stranger.importAsyncApprovals(snapshot)).toThrow(/signature/);
    expect(other.getAsyncApprovalStatus(ticket.approvalId)?.status).toBe('denied');
  });
});

describe('async approval adversarial snapshot/approver cases', () => {
  const secret = 'adversarial-secret';
  const makeStore = () =>
    new AsyncApprovalStore({ snapshotSecret: secret, generateToken: () => 'tok' });

  it('named approver is enforced for approve and deny', () => {
    const store = makeStore();
    const ticket = store.create(
      'refund',
      { amount: 10 },
      {
        context: { agentId: 'agent-1' },
        approver: 'ops-lead',
      }
    );
    expect(() => store.approve(ticket.approvalId, 'tok', { approver: 'mallory' })).toThrow(
      /must be decided by 'ops-lead'/
    );
    expect(() => store.deny(ticket.approvalId, 'tok', { approver: 'mallory' })).toThrow(
      /must be decided by 'ops-lead'/
    );
    expect(store.status(ticket.approvalId)?.status).toBe('pending');
    expect(store.approve(ticket.approvalId, 'tok', { approver: 'ops-lead' }).status).toBe(
      'approved'
    );
  });

  it('re-importing an older snapshot never revives a consumed approval', () => {
    const store = makeStore();
    const ticket = store.create('refund', { amount: 10 }, { approver: 'ops-lead' });
    store.approve(ticket.approvalId, 'tok', { approver: 'ops-lead' });
    const approvedSnapshot = JSON.parse(JSON.stringify(store.exportSnapshot()));
    expect(store.consume(ticket.approvalId, 'tok').params.amount).toBe(10);
    expect(store.importSnapshot(approvedSnapshot)).toBe(0);
    expect(store.status(ticket.approvalId)?.status).toBe('consumed');
    expect(() => store.consume(ticket.approvalId, 'tok')).toThrow(/already used/);
    // Also across stores sharing the secret: consumed wins over approved.
    const consumedSnapshot = store.exportSnapshot();
    const restored = makeStore();
    expect(restored.importSnapshot(approvedSnapshot)).toBe(1);
    expect(restored.importSnapshot(consumedSnapshot)).toBe(1);
    expect(restored.importSnapshot(approvedSnapshot)).toBe(0);
    expect(restored.status(ticket.approvalId)?.status).toBe('consumed');
  });

  it('edited params, unsigned, legacy and forged snapshots are rejected', () => {
    const store = makeStore();
    const ticket = store.create('refund', { amount: 10 }, { approver: 'ops-lead' });
    store.approve(ticket.approvalId, 'tok', { approver: 'ops-lead' });
    const snapshot = JSON.parse(JSON.stringify(store.exportSnapshot()));

    const edited = JSON.parse(JSON.stringify(snapshot));
    edited.records[0].params.amount = 99999;
    expect(() => makeStore().importSnapshot(edited)).toThrow(/signature/);

    const unsigned = { version: 2, records: snapshot.records };
    expect(() => makeStore().importSnapshot(unsigned as never)).toThrow(/signed version 2/);
    const legacy = { version: 1, records: snapshot.records };
    expect(() => makeStore().importSnapshot(legacy as never)).toThrow(/signed version 2/);

    // Even correctly signed (secret holder), params that no longer hash
    // to the approved fingerprint are refused.
    const resigned = JSON.parse(JSON.stringify(snapshot));
    resigned.records[0].params.amount = 99999;
    resigned.signature = signApprovalSnapshot(secret, resigned.records);
    expect(() => makeStore().importSnapshot(resigned)).toThrow(/edited params/);

    // Signed but decided by someone other than the named approver.
    const wrongDecider = JSON.parse(JSON.stringify(snapshot));
    wrongDecider.records[0].decidedBy = 'mallory';
    wrongDecider.signature = signApprovalSnapshot(secret, wrongDecider.records);
    expect(() => makeStore().importSnapshot(wrongDecider)).toThrow(/named approver/);

    // Wrong secret cannot import a genuine snapshot.
    const stranger = new AsyncApprovalStore({ snapshotSecret: 'wrong' });
    expect(() => stranger.importSnapshot(snapshot)).toThrow(/signature/);
  });

  it('expired approvals stay expired across snapshot import', () => {
    let now = 1_700_000_000_000;
    const store = new AsyncApprovalStore({
      snapshotSecret: secret,
      generateToken: () => 'tok',
      now: () => now,
    });
    const ticket = store.create('refund', { amount: 10 }, { ttlSeconds: 60 });
    const pendingSnapshot = store.exportSnapshot();
    now += 61_000;
    expect(store.status(ticket.approvalId)?.status).toBe('expired');
    expect(store.importSnapshot(pendingSnapshot)).toBe(0);
    expect(store.status(ticket.approvalId)?.status).toBe('expired');
    // A fresh store importing the stale snapshot sees it expired, and
    // deciding/resuming is refused.
    const restored = new AsyncApprovalStore({
      snapshotSecret: secret,
      now: () => now,
    });
    restored.importSnapshot(pendingSnapshot);
    expect(restored.status(ticket.approvalId)?.status).toBe('expired');
    expect(() => restored.approve(ticket.approvalId, 'tok', { approver: 'ops' })).toThrow(
      /expired/
    );
  });

  it('conflicting record for a known approval rejects the whole import', () => {
    const store = makeStore();
    const ticket = store.create('refund', { amount: 10 }, { approver: 'ops-lead' });
    const snapshot = JSON.parse(JSON.stringify(store.exportSnapshot()));
    snapshot.records[0].approver = 'mallory';
    snapshot.signature = signApprovalSnapshot(secret, snapshot.records);
    expect(() => store.importSnapshot(snapshot)).toThrow(/Conflicting record/);
    expect(store.status(ticket.approvalId)?.approver).toBe('ops-lead');
  });

  it('signed but malformed records are rejected field by field', () => {
    const store = makeStore();
    const ticket = store.create('refund', { amount: 10 }, { approver: 'ops-lead' });
    store.approve(ticket.approvalId, 'tok', { approver: 'ops-lead' });
    const base = JSON.parse(JSON.stringify(store.exportSnapshot()));
    const mutations: [string, (r: Record<string, unknown>) => void][] = [
      ['approvalId', (r) => (r.approvalId = '')],
      ['tokenHash', (r) => (r.tokenHash = 'not-hex')],
      ['tool', (r) => (r.tool = '')],
      ['params', (r) => (r.params = [])],
      ['paramsHash', (r) => (r.paramsHash = 42)],
      ['status', (r) => (r.status = 'whatever')],
      ['context', (r) => (r.context = null)],
      ['createdAt/expiresAt', (r) => (r.expiresAt = r.createdAt)],
      ['expiry beyond max TTL', (r) => (r.expiresAt = '2999-01-01T00:00:00.000Z')],
      ['approver', (r) => (r.approver = 42)],
      ['decidedBy', (r) => (r.decidedBy = null)],
      [
        'consumedAt',
        (r) => {
          r.status = 'consumed';
          r.consumedAt = null;
        },
      ],
    ];
    for (const [why, mutate] of mutations) {
      const snapshot = JSON.parse(JSON.stringify(base));
      mutate(snapshot.records[0]);
      snapshot.signature = signApprovalSnapshot(secret, snapshot.records);
      expect(() => makeStore().importSnapshot(snapshot)).toThrow(
        new RegExp(why.replace('/', '\\/'))
      );
    }
    const notObject = { version: 2, records: ['nope'], signature: '' };
    notObject.signature = signApprovalSnapshot(secret, notObject.records as never);
    expect(() => makeStore().importSnapshot(notObject as never)).toThrow(/not an object/);
    // Empty approver identities are refused at create and decide time.
    expect(() => store.create('refund', {}, { approver: '' })).toThrow(/non-empty/);
    const pending = store.create('refund', { amount: 1 });
    expect(() => store.approve(pending.approvalId, 'tok', { approver: '' })).toThrow(
      /must name its approver/
    );
  });
});

describe('async approval x waiver strict mode (merged #268 + #270)', () => {
  let workDir: string;
  let toolsDir: string;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-async-waiver-'));
    toolsDir = path.join(workDir, 'tools');
    const files: Record<string, string> = {
      'shell_echo/definition.yaml': `name: shell_echo
version: '1.0.0'
description: Print a greeting
execution:
  type: command
  command: echo
  args: ['hello from async approval']
`,
      'execute/definition.yaml': `name: execute
version: '1.0.0'
description: Run a command (mandatory-human when a shell is named)
requires_approval: true
parameters:
  command:
    type: string
    description: Command to run
    required: true
  shell:
    type: string
    description: Shell to run through
    required: false
execution:
  type: command
  command: echo
  args: ['mandatory-ran']
`,
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
      fs.writeFileSync(path.join(toolsDir, file), content);
    }
  });

  afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const init = (options: Record<string, unknown> = {}) =>
    MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      approvalSecret: 'merged-secret',
      ...options,
    } as never);

  it('approved async resume runs in secure mode even though public approved:true is ignored', async () => {
    const host = jest.fn(async () => false);
    const matimo = await init({ onApproval: host });
    // Public waiver: ignored in secure mode, rejecting host decides.
    await expect(matimo.execute('shell_echo', {}, { approved: true })).rejects.toThrow(/rejected/);
    expect(host).toHaveBeenCalledTimes(1);
    host.mockClear();
    // Async decision: presented over the internal trusted channel, so
    // resume runs without re-asking (or being blocked by) the host.
    const ticket = matimo.requestAsyncApproval(
      'shell_echo',
      {},
      { context: { agentId: 'agent-7' }, approver: 'ops-lead' }
    );
    matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'ops-lead' });
    const result = await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token);
    expect(JSON.stringify(result)).toContain('hello from async approval');
    expect(host).not.toHaveBeenCalled();
    expect(matimo.getAsyncApprovalStatus(ticket.approvalId)?.status).toBe('consumed');
  });

  it('forged trusted channel via public options cannot mint approval', async () => {
    const matimo = await init();
    const forgedOptions: Record<string | symbol, unknown>[] = [
      { approved: true },
      { [Symbol.for('matimo.trustedApproval')]: { approved: true } },
      { 'matimo.trustedApproval': { approved: true } },
      JSON.parse('{"approved":true,"matimo.trustedApproval":{"approved":true}}'),
      { onApproval: async () => true },
    ];
    for (const options of forgedOptions) {
      await expect(matimo.execute('shell_echo', {}, options as never)).rejects.toThrow(
        /requires approval/
      );
    }
  });

  it('mandatory-human resume asks the host; no host approver refuses without consuming', async () => {
    const matimo = await init();
    const ticket = matimo.requestAsyncApproval(
      'execute',
      {
        command: 'echo mandatory-ran',
        shell: process.platform === 'win32' ? 'cmd' : '/bin/sh',
      },
      { context: { agentId: 'agent-7' }, approver: 'ops-lead' }
    );
    matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'ops-lead' });
    // Async decision alone does not waive a mandatory-human call, and
    // the refusal must not burn the single-use approval.
    await expect(matimo.resumeAsyncApproval(ticket.approvalId, ticket.token)).rejects.toThrow(
      /mandatory-human/
    );
    expect(matimo.getAsyncApprovalStatus(ticket.approvalId)?.status).toBe('approved');
    const host = jest.fn(async () => ({ approved: true, approverId: 'host-human' }));
    matimo.setApprovalCallback(host);
    const result = await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token);
    expect(JSON.stringify(result)).toContain('mandatory-ran');
    expect(host).toHaveBeenCalledTimes(1);
    expect(matimo.getAsyncApprovalStatus(ticket.approvalId)?.status).toBe('consumed');
  });

  it('param-bound resume does not unquarantine the tool for other params', async () => {
    const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-async-quarantine-'));
    try {
      const qTools = path.join(qDir, 'tools');
      fs.mkdirSync(path.join(qTools, 'refund_q'), { recursive: true });
      fs.writeFileSync(
        path.join(qTools, 'refund_q', 'definition.yaml'),
        [
          'name: refund_q',
          "version: '1.0.0'",
          'risk: medium',
          'requires_approval: true',
          'description: Quarantined refund',
          'parameters:',
          '  amount:',
          '    type: number',
          '    description: Amount',
          '    required: true',
          'execution:',
          '  type: function',
          "  code: './refund_q.js'",
          '',
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(qTools, 'refund_q', 'refund_q.js'),
        'module.exports = async (params) => ({ success: true, amount: params.amount });\n'
      );
      const matimo = await MatimoInstance.init({
        toolPaths: [qTools],
        logLevel: 'silent',
        approvalDir: qDir,
        approvalSecret: 'quarantine-secret',
        policyConfig: { enableHITL: true, hitlMinRiskLevel: 'medium' },
        // Per-call approver always approves, so quarantine is the only
        // gate that can refuse the direct executions below.
        onApproval: async () => true,
      });
      // Quarantined: direct execution is refused (no HITL callback).
      await expect(matimo.execute('refund_q', { amount: 42 })).rejects.toThrow(/quarantined/);
      expect(matimo.preflight('refund_q', { amount: 42 }).code).toBe(
        'quarantine_approval_required'
      );

      const ticket = matimo.requestAsyncApproval(
        'refund_q',
        { amount: 42 },
        { context: { agentId: 'agent-7' }, approver: 'ops-lead' }
      );
      matimo.approveAsyncApproval(ticket.approvalId, ticket.token, { approver: 'ops-lead' });
      const result = (await matimo.resumeAsyncApproval(ticket.approvalId, ticket.token)) as {
        amount: number;
      };
      expect(result.amount).toBe(42);

      // The approval was bound to amount=42. It must not have written a
      // permanent manifest approval: other params (and the same params
      // without a fresh approval) stay quarantined, and preflight agrees.
      await expect(matimo.execute('refund_q', { amount: 9999 })).rejects.toThrow(/quarantined/);
      await expect(matimo.execute('refund_q', { amount: 42 })).rejects.toThrow(/quarantined/);
      expect(matimo.preflight('refund_q', { amount: 9999 }).code).toBe(
        'quarantine_approval_required'
      );
    } finally {
      fs.rmSync(qDir, { recursive: true, force: true });
    }
  });

  it('LIMIT: approver identity is a caller-supplied name, not authenticated', () => {
    // Anyone holding approvalId+token who supplies the named approver
    // string can decide. The host must authenticate the approver and
    // keep approve/deny away from the requesting agent (see
    // docs/api-reference/ASYNC_APPROVAL.md, Limits).
    const store = new AsyncApprovalStore({
      snapshotSecret: 'limit-secret',
      generateToken: () => 'tok',
    });
    const ticket = store.create('refund', { amount: 10 }, { approver: 'ops-lead' });
    expect(store.approve(ticket.approvalId, 'tok', { approver: 'ops-lead' }).status).toBe(
      'approved'
    );
  });

  it('LIMIT: fresh instance importing a pre-resume snapshot replays the call', () => {
    // Monotonic merge only protects an instance that already knows the
    // consumed state. If the host persists the approved snapshot,
    // resumes, then restarts and restores that older snapshot without
    // the consumed state ever being persisted, the call runs again.
    // Hosts must persist after every resume in a single-writer store.
    const make = () =>
      new AsyncApprovalStore({ snapshotSecret: 'limit-secret', generateToken: () => 'tok' });
    const first = make();
    const ticket = first.create('refund', { amount: 10 }, { approver: 'ops-lead' });
    first.approve(ticket.approvalId, 'tok', { approver: 'ops-lead' });
    const preResumeSnapshot = JSON.parse(JSON.stringify(first.exportSnapshot()));
    expect(first.consume(ticket.approvalId, 'tok').status).toBe('consumed');
    const restarted = make();
    expect(restarted.importSnapshot(preResumeSnapshot)).toBe(1);
    expect(restarted.consume(ticket.approvalId, 'tok').status).toBe('consumed');
  });
});
