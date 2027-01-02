import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  assertValidToolParameters,
  validateToolParameters,
} from '../../src/core/parameter-validation';
import type { Parameter } from '../../src/core/types';
import { ErrorCode, MatimoError } from '../../src/errors/matimo-error';
import { MatimoInstance } from '../../src/matimo-instance';
import { getGlobalApprovalHandler } from '../../src/approval/approval-handler';

/**
 * Argument validation (B3): params are checked against the tool's
 * declared parameters before policy, approval (incl. MCP elicitation)
 * or execution. Cross-SDK conformance cases come from
 * conformance/validation/parameter-validation.json, asserted identically
 * by python/packages/core/tests/unit/test_parameter_validation.py.
 */

interface ConformanceFixture {
  tool: { name: string; parameters: Record<string, Parameter> };
  cases: { name: string; params: unknown; expected_errors: unknown[] }[];
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/validation/parameter-validation.json'),
    'utf8'
  )
) as ConformanceFixture;

describe('parameter validation conformance', () => {
  it.each(fixture.cases)('$name', ({ params, expected_errors }) => {
    expect(validateToolParameters(fixture.tool, params)).toEqual(expected_errors);
  });
});

describe('validateToolParameters edge cases', () => {
  const tool = {
    name: 'refund_create',
    parameters: {
      amount_usd: { type: 'number', description: 'Amount', required: true },
      level: { type: 'number', description: 'Level', enum: [1, 2] },
      flag: { type: 'boolean', description: 'Flag', enum: [true] },
    } as Record<string, Parameter>,
  };

  it('rejects NaN and Infinity as numbers', () => {
    for (const amount_usd of [NaN, Infinity, -Infinity]) {
      expect(validateToolParameters(tool, { amount_usd })).toEqual([
        {
          field: 'amount_usd',
          code: 'invalid_type',
          message: 'expected number, received number',
          expectedType: 'number',
          receivedType: 'number',
        },
      ]);
    }
  });

  it('treats undefined like a missing parameter', () => {
    expect(validateToolParameters(tool, { amount_usd: undefined })).toEqual([
      {
        field: 'amount_usd',
        code: 'missing_required',
        message: 'missing required parameter',
        expectedType: 'number',
      },
    ]);
    expect(validateToolParameters(tool, { amount_usd: 1, level: undefined })).toEqual([]);
  });

  it('enforces numeric and boolean enums with strict equality', () => {
    expect(validateToolParameters(tool, { amount_usd: 1, level: 3 })[0].code).toBe('invalid_enum');
    expect(validateToolParameters(tool, { amount_usd: 1, level: 2 })).toEqual([]);
    expect(validateToolParameters(tool, { amount_usd: 1, flag: true })).toEqual([]);
  });

  it('accepts any object params for a tool with no declared parameters', () => {
    expect(validateToolParameters({ parameters: undefined }, { anything: 'goes' })).toEqual([]);
    expect(validateToolParameters({}, {})).toEqual([]);
  });

  it('allows null array items unless items are required', () => {
    const tags = {
      parameters: {
        tags: { type: 'array', description: 'Tags', items: { type: 'string' } },
        ids: {
          type: 'array',
          description: 'Ids',
          items: { type: 'string', required: true },
        },
      } as Record<string, Parameter>,
    };
    expect(validateToolParameters(tags, { tags: [null] })).toEqual([]);
    expect(validateToolParameters(tags, { ids: [null] })).toEqual([
      {
        field: 'ids[0]',
        code: 'missing_required',
        message: 'missing required parameter',
        expectedType: 'string',
      },
    ]);
  });
});

describe('assertValidToolParameters', () => {
  it('throws VALIDATION_FAILED listing every violation, without echoing values', () => {
    const tool = {
      name: 'refund_create',
      parameters: {
        customer_id: { type: 'string', description: 'Customer', required: true },
        amount_usd: { type: 'number', description: 'Amount', required: true },
      } as Record<string, Parameter>,
    };
    let caught: unknown;
    try {
      assertValidToolParameters(tool, { amount_usd: 'lots', secret_note: 'hunter2' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MatimoError);
    const matimoError = caught as MatimoError;
    expect(matimoError.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(matimoError.message).toBe(
      "Invalid parameters for tool 'refund_create': " +
        'customer_id: missing required parameter; ' +
        'amount_usd: expected number, received string'
    );
    expect(matimoError.details).toMatchObject({ toolName: 'refund_create' });
    expect(JSON.stringify(matimoError.details)).not.toContain('hunter2');
    expect(JSON.stringify(matimoError.details)).not.toContain('lots');
  });

  it('does not throw for valid params', () => {
    expect(() =>
      assertValidToolParameters({ name: 'echo', parameters: undefined }, {})
    ).not.toThrow();
  });
});

describe('MatimoInstance.execute argument validation ordering', () => {
  jest.setTimeout(15000);

  let toolDir: string;

  beforeEach(() => {
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-arg-validation-'));
    const dir = path.join(toolDir, 'refund-create');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'definition.yaml'),
      [
        'name: refund_create',
        "version: '1.0.0'",
        'description: Issue a refund (echo stand-in)',
        'requires_approval: true',
        'risk: high',
        'parameters:',
        '  customer_id:',
        '    type: string',
        '    description: Customer to refund',
        '    required: true',
        '  amount_usd:',
        '    type: number',
        '    description: Refund amount',
        '    required: true',
        'execution:',
        '  type: command',
        '  command: echo',
        "  args: ['refunded', '{customer_id}', '{amount_usd}']",
        '',
      ].join('\n')
    );
  });

  afterEach(() => {
    getGlobalApprovalHandler().setApprovalCallback(null);
    fs.rmSync(toolDir, { recursive: true, force: true });
  });

  it('rejects amount_usd="lots" before asking for approval', async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      onApproval,
    });

    await expect(
      matimo.execute('refund_create', { customer_id: 'cus_1', amount_usd: 'lots' })
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
    // The approver (MCP elicitation rides this same callback) is never asked.
    expect(onApproval).not.toHaveBeenCalled();
  });

  it('rejects missing required fields before asking for approval', async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      onApproval,
    });

    await expect(matimo.execute('refund_create', {})).rejects.toThrow(
      /customer_id: missing required parameter; amount_usd: missing required parameter/
    );
    expect(onApproval).not.toHaveBeenCalled();
  });

  it('still asks for approval and runs a valid call', async () => {
    const onApproval = jest.fn(async () => true);
    const matimo = await MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      onApproval,
    });

    const result = await matimo.execute('refund_create', {
      customer_id: 'cus_1',
      amount_usd: 42,
    });
    expect(onApproval).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).toContain('refunded');
  });
});

describe('require_any_of', () => {
  const tool = {
    parameters: {
      a: { type: 'string' as const, description: 'a' },
      b: { type: 'boolean' as const, description: 'b' },
    },
    require_any_of: ['a', 'b'],
  };

  it('rejects a call with none of the fields', () => {
    expect(validateToolParameters(tool, { a: null })).toEqual([
      { field: 'a|b', code: 'missing_required', message: 'at least one of a, b is required' },
    ]);
  });

  it('accepts false and empty string as supplied values', () => {
    expect(validateToolParameters(tool, { b: false })).toEqual([]);
    expect(validateToolParameters(tool, { a: '' })).toEqual([]);
  });
});
