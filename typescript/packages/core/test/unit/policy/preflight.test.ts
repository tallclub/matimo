import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  evaluatePreflight,
  checkPreflightParameters,
  closestToolName,
  classifyPolicyDenial,
  type PreflightInput,
} from '../../../src/policy/preflight';
import { MatimoInstance } from '../../../src/matimo-instance';
import type { ToolDefinition } from '../../../src/core/schema';

/**
 * Cross-SDK conformance: conformance/policy/preflight.json is asserted by
 * python/packages/core/tests/unit/test_preflight.py with identical
 * expectations, so both SDKs answer "can I?" the same way.
 */
interface FixtureCase {
  name: string;
  tool: string | null;
  toolName?: string;
  params: Record<string, unknown>;
  policyDecision: PreflightInput['policyDecision'];
  riskLevel: PreflightInput['riskLevel'];
  requiresApproval: boolean;
  approvalBypassed?: boolean;
  quarantinePreApproved?: boolean;
  approver?: string;
  limits?: Record<string, number>;
  current?: Record<string, unknown>;
  expected: Record<string, unknown>;
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/policy/preflight.json'),
    'utf8'
  )
) as { tools: Record<string, ToolDefinition>; cases: FixtureCase[] };

describe('preflight conformance', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, testCase) => {
    const tool = testCase.tool ? fixture.tools[testCase.tool] : null;
    const result = evaluatePreflight({
      toolName: testCase.toolName ?? testCase.tool ?? '',
      tool,
      availableTools: Object.keys(fixture.tools),
      params: testCase.params,
      policyDecision: testCase.policyDecision,
      riskLevel: testCase.riskLevel,
      requiresApproval: testCase.requiresApproval,
      approvalBypassed: testCase.approvalBypassed ?? false,
      quarantinePreApproved: testCase.quarantinePreApproved ?? false,
      approver: testCase.approver,
      limits: testCase.limits,
      current: testCase.current,
    });
    const expected = testCase.expected;
    expect(result.decision).toBe(expected.decision);
    expect(result.code).toBe(expected.code);
    if ('approver' in expected) expect(result.approver).toBe(expected.approver);
    if ('requiresApproval' in expected) {
      expect(result.requiresApproval).toBe(expected.requiresApproval);
    }
    if ('executed' in expected) expect(result.executed).toBe(expected.executed);
    if ('riskLevel' in expected) expect(result.riskLevel).toBe(expected.riskLevel);
    if ('diff' in expected) expect(result.diff).toEqual(expected.diff);
    if ('limitsExceeded' in expected) {
      expect(result.limitsExceeded).toEqual(expected.limitsExceeded);
    }
    if ('parameterErrorCodes' in expected) {
      expect(result.parameterErrors.map((e) => e.code)).toEqual(expected.parameterErrorCodes);
    }
    if ('safeAlternative' in expected) {
      expect(result.safeAlternative).toBe(expected.safeAlternative);
    }
    if ('safeAlternativeKind' in expected) {
      expect(result.safeAlternative?.kind).toBe(expected.safeAlternativeKind);
    }
    if ('safeAlternativeAction' in expected) {
      expect(result.safeAlternative?.action).toBe(expected.safeAlternativeAction);
    }
    if ('safeAlternativeTool' in expected) {
      expect(result.safeAlternative?.tool).toBe(expected.safeAlternativeTool);
    }
    if ('safeAlternativeParams' in expected) {
      expect(result.safeAlternative?.params).toEqual(expected.safeAlternativeParams);
    }
    if ('safeAlternativeRequiresApproval' in expected) {
      expect(result.safeAlternative?.requiresApproval).toBe(
        expected.safeAlternativeRequiresApproval
      );
    }
  });
});

describe('preflight helpers', () => {
  const tool = fixture.tools.refund_create;

  it('checks enum, boolean-as-number and optional-null parameters', () => {
    const enumTool: ToolDefinition = {
      ...tool,
      parameters: {
        mode: { type: 'string', required: true, enum: ['fast', 'slow'] },
        count: { type: 'number', required: true },
        flag: { type: 'boolean', required: false },
        items: { type: 'array', required: false },
        meta: { type: 'object', required: false },
      },
    };
    expect(
      checkPreflightParameters(enumTool, { mode: 'warp', count: true }).map((e) => e.code)
    ).toEqual(['invalid_type', 'invalid_enum']);
    expect(
      checkPreflightParameters(enumTool, {
        mode: 'fast',
        count: 1,
        flag: true,
        items: [],
        meta: {},
      })
    ).toEqual([]);
    expect(checkPreflightParameters(enumTool, { mode: 'fast', count: Number.NaN })).toHaveLength(1);
    expect(checkPreflightParameters({ ...tool, parameters: undefined }, {})).toEqual([]);
    const oddTool = {
      ...tool,
      parameters: {
        when: { type: 'date', required: true },
        count: { type: 'number', required: true },
      },
    } as unknown as ToolDefinition;
    const odd = checkPreflightParameters(oddTool, { when: 'today', count: [] });
    expect(odd).toHaveLength(1);
    expect(odd[0].receivedType).toBe('array');
  });

  it('closestToolName handles empty registry and exact-ish names', () => {
    expect(closestToolName('anything', [])).toBeNull();
    expect(closestToolName('refund_create', ['refund_create'])).toBe('refund_create');
  });

  it('classifyPolicyDenial covers draft-admin wording', () => {
    expect(classifyPolicyDenial('x', 'Draft tool "x" requires admin role').code).toBe(
      'insufficient_role'
    );
  });
});

describe('MatimoInstance.preflight', () => {
  let workDir: string;
  let toolsDir: string;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-preflight-'));
    toolsDir = path.join(workDir, 'tools');
    const files: Record<string, string> = {
      'refund_create/definition.yaml': `name: refund_create
version: '1.0.0'
description: Create a refund
requires_approval: true
risk: high
parameters:
  customer_id: { type: string, required: true, description: Customer id }
  amount_usd: { type: number, required: true, description: Amount in USD }
execution:
  type: http
  method: POST
  url: 'https://api.example.com/refunds'
`,
      'get_customer/definition.yaml': `name: get_customer
version: '1.0.0'
description: Fetch a customer
risk: low
parameters:
  customer_id: { type: string, required: true, description: Customer id }
execution:
  type: http
  method: GET
  url: 'https://api.example.com/customers'
`,
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
      fs.writeFileSync(path.join(toolsDir, file), content);
    }
  });

  afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

  it('never executes and never asks the approver', async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      onApproval,
    });
    const result = matimo.canI(
      'refund_create',
      { customer_id: 'cus_1', amount_usd: 1850 },
      { approver: 'ops-lead', limits: { amount_usd: 100 } }
    );
    expect(result.decision).toBe('require_approval');
    expect(result.approver).toBe('ops-lead');
    expect(result.safeAlternative?.params).toEqual({ customer_id: 'cus_1', amount_usd: 100 });
    expect(result.executed).toBe(false);
    expect(onApproval).not.toHaveBeenCalled();

    expect(matimo.preflight('get_customer', { customer_id: 'cus_1' }).decision).toBe('allow');
    expect(matimo.preflight('nope', {}).code).toBe('tool_not_found');
    expect(
      matimo.preflight('refund_create', { customer_id: 'cus_1', amount_usd: 1 }).approver
    ).toBe('onApproval callback');
  });
});
