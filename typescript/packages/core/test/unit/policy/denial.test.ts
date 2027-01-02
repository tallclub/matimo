import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildDenial,
  denialDetails,
  denialCodeForPolicyReason,
  getDenial,
  isDenial,
  type DenialCode,
} from '../../../src/policy/denial';
import { MatimoInstance } from '../../../src/matimo-instance';
import { MatimoError } from '../../../src/errors/matimo-error';

/**
 * Cross-SDK conformance: conformance/policy/structured-denial.json is
 * asserted by python/packages/core/tests/unit/test_denial.py identically.
 */
interface FixtureCase {
  code: DenialCode;
  tool: string;
  reason: string;
  availableTools?: string[];
  params?: Record<string, unknown>;
  expected: {
    retryable: boolean;
    safeAlternativeKind: string;
    safeAlternativeTool: string | null;
    safeAlternativeAction: string | null;
  };
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/policy/structured-denial.json'),
    'utf8'
  )
) as {
  cases: FixtureCase[];
  policyReasons: Array<{ reason: string; expectedCode: DenialCode }>;
};

describe('structured denial conformance', () => {
  it.each(fixture.cases.map((c) => [`${c.code}:${c.tool}`, c] as const))('%s', (_n, testCase) => {
    const denial = buildDenial(testCase);
    expect(denial.code).toBe(testCase.code);
    expect(denial.retryable).toBe(testCase.expected.retryable);
    expect(denial.safeAlternative.kind).toBe(testCase.expected.safeAlternativeKind);
    expect(denial.safeAlternative.tool ?? null).toBe(testCase.expected.safeAlternativeTool);
    expect(denial.safeAlternative.action ?? null).toBe(testCase.expected.safeAlternativeAction);
    expect(denial.safeAlternative.description.length).toBeGreaterThan(0);
  });

  it.each(fixture.policyReasons)('classifies "$reason"', ({ reason, expectedCode }) => {
    expect(denialCodeForPolicyReason(reason)).toBe(expectedCode);
  });

  it('redacts secrets in call alternatives', () => {
    const denial = buildDenial({
      code: 'invalid_parameters',
      tool: 'refund_create',
      reason: 'bad',
      params: { amount_usd: 'lots', api_token: 'sk-secret' },
    });
    expect(denial.safeAlternative.params).toEqual({
      amount_usd: 'lots',
      api_token: '[REDACTED]',
    });
  });

  it('denialDetails carries denial, denialCode and safeAlternative', () => {
    const details = denialDetails({ code: 'approval_denied', tool: 'x', reason: 'no' });
    expect(details.denialCode).toBe('approval_denied');
    expect(details.safeAlternative).toBe(details.denial.safeAlternative);
  });

  it('getDenial/isDenial parse errors and reject non-denials', () => {
    const error = new MatimoError('nope', 'EXECUTION_FAILED' as never, {
      ...denialDetails({ code: 'approval_denied', tool: 'x', reason: 'no' }),
    });
    expect(getDenial(error)?.code).toBe('approval_denied');
    expect(isDenial(error)).toBe(true);
    expect(isDenial(error, 'approval_denied')).toBe(true);
    expect(isDenial(error, 'policy_denied')).toBe(false);
    // JSON-boundary shape
    expect(getDenial(JSON.parse(JSON.stringify(error)))?.code).toBe('approval_denied');
    expect(getDenial(null)).toBeNull();
    expect(getDenial('nope')).toBeNull();
    expect(getDenial(new Error('plain'))).toBeNull();
    expect(getDenial({ details: { denial: { code: 'bogus' } } })).toBeNull();
    expect(getDenial({ details: null })).toBeNull();
  });
});

describe('gate refusals carry structured denials', () => {
  let workDir: string;
  let toolsDir: string;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-denial-'));
    toolsDir = path.join(workDir, 'tools');
    const files: Record<string, string> = {
      'refund_create/definition.yaml': `name: refund_create
version: '1.0.0'
description: Create a refund
requires_approval: true
risk: high
parameters:
  customer_id: { type: string, required: true, description: Customer id }
execution:
  type: http
  method: POST
  url: 'https://api.example.com/refunds'
`,
      'old_refund/definition.yaml': `name: old_refund
version: '1.0.0'
description: Old refund tool
deprecated: true
deprecation_message: 'Tool "old_refund" is deprecated, use refund_create'
execution:
  type: http
  method: POST
  url: 'https://api.example.com/old-refunds'
`,
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(toolsDir, file)), { recursive: true });
      fs.writeFileSync(path.join(toolsDir, file), content);
    }
  });

  afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const init = (extra: object = {}) =>
    MatimoInstance.init({
      toolPaths: [toolsDir],
      logLevel: 'silent',
      approvalDir: workDir,
      ...extra,
    });

  it('approval denied by a human', async () => {
    const matimo = await init({ onApproval: async () => false });
    const error = await matimo.execute('refund_create', { customer_id: 'cus_1' }).catch((e) => e);
    expect(isDenial(error, 'approval_denied')).toBe(true);
    expect(getDenial(error)?.retryable).toBe(false);
    expect(getDenial(error)?.safeAlternative.action).toBe('revise_and_request_approval');
  });

  it('approval unavailable without a callback is retryable', async () => {
    const matimo = await init();
    const error = await matimo.execute('refund_create', { customer_id: 'cus_1' }).catch((e) => e);
    expect(isDenial(error, 'approval_unavailable')).toBe(true);
    expect(getDenial(error)?.retryable).toBe(true);
  });

  it('deprecated tool and unknown tool', async () => {
    const matimo = await init({ onApproval: async () => true });
    const deprecated = await matimo.execute('old_refund', {}).catch((e) => e);
    expect(isDenial(deprecated, 'tool_deprecated')).toBe(true);
    const missing = await matimo.execute('refund_creat', {}).catch((e) => e);
    expect(isDenial(missing, 'tool_not_found')).toBe(true);
    expect(getDenial(missing)?.safeAlternative.tool).toBe('refund_create');
    // Existing detail keys are preserved for older callers.
    expect(missing.details.toolName).toBe('refund_creat');
    expect(missing.code).toBe('TOOL_NOT_FOUND');
  });
});
