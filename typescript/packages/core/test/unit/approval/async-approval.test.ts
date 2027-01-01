import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AsyncApprovalStore,
  hashApprovalParams,
  hashApprovalToken,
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
  });

  it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', (_n, scenario) => {
    expect(runScenario(scenario)).toEqual(scenario.expected);
  });

  it('validates TTL and snapshot shape; snapshot round-trips without raw tokens', () => {
    const store = new AsyncApprovalStore({ generateToken: () => 'raw-token' });
    expect(() => store.create('x', {}, { ttlSeconds: 0 })).toThrow(/ttlSeconds/);
    expect(() => store.create('x', {}, { ttlSeconds: 99999999 })).toThrow(/ttlSeconds/);
    const ticket = store.create('refund_create', { api_token: 'sk-secret', amount_usd: 1 });
    expect(store.status(ticket.approvalId)?.params.api_token).toBe('[REDACTED]');
    expect(store.status('unknown')).toBeNull();
    const snapshot = store.exportSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain('raw-token');
    const restored = new AsyncApprovalStore();
    expect(restored.importSnapshot(snapshot)).toBe(1);
    expect(restored.approve(ticket.approvalId, 'raw-token', { approver: 'ops' }).status).toBe(
      'approved'
    );
    expect(() => restored.importSnapshot({ version: 2, records: [] } as never)).toThrow(/snapshot/);
    expect(() =>
      restored.importSnapshot({ version: 1, records: [{ approvalId: 1 }] } as never)
    ).toThrow(/record/);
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
    });
    expect(other.importAsyncApprovals(snapshot)).toBe(1);
    expect(other.getAsyncApprovalStatus(ticket.approvalId)?.status).toBe('denied');
  });
});
