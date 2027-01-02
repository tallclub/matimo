/**
 * Argument validation for tool calls (B3).
 *
 * Every `execute()` call is checked against the tool's declared
 * `parameters` schema BEFORE policy, human approval (including MCP
 * elicitation) or execution, so a malformed call, e.g. a refund with
 * `amount_usd: "lots"` or a missing required field, is rejected
 * outright instead of being put in front of an approver or, worse,
 * executed.
 *
 * Semantics (mirrored exactly by the Python SDK in
 * `python/packages/core/src/matimo/core/parameter_validation.py`; the
 * shared cases live in `conformance/validation/parameter-validation.json`):
 *
 * - Strict types, no coercion: `"42"` is not a number, `1` is not a
 *   boolean, `true` is not a number. Numbers must be finite
 *   (NaN/Infinity are rejected).
 * - `required: true` parameters must be present and non-null, unless
 *   the parameter declares a `default` (the default is not applied
 *   here, that is pre-existing behaviour; validation only).
 * - Optional parameters may be omitted or explicitly null/undefined.
 * - `enum`, when declared, is enforced with strict equality.
 * - `min`/`max`, when declared on a number parameter, are enforced.
 * - `array` items and `object` properties are validated recursively,
 *   including nested `required`.
 * - Unknown/extra parameters are allowed: auth placeholders are
 *   injected from credentials/env after validation, and callers may
 *   pass credential parameters that are not declared in the YAML.
 * - All violations are collected and reported together, in parameter
 *   declaration order. Error details name the field, the expected and
 *   received *types*, never the received value, which may be a secret.
 */

import { ErrorCode, MatimoError } from '../errors/matimo-error.js';
import type { Parameter, ToolDefinition, ValidationError } from './types.js';

export type ParameterValidationErrorCode =
  'missing_required' | 'invalid_type' | 'invalid_enum' | 'out_of_range' | 'invalid_params';

export interface ParameterValidationError extends ValidationError {
  code: ParameterValidationErrorCode;
  receivedType?: string;
}

/** Name of a value's type in schema terms, for error reporting. */
function receivedTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function typeMatches(type: Parameter['type'], value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

function validateValue(
  field: string,
  schema: Parameter,
  value: unknown,
  errors: ParameterValidationError[]
): void {
  if (!typeMatches(schema.type, value)) {
    errors.push({
      field,
      code: 'invalid_type',
      message: `expected ${schema.type}, received ${receivedTypeOf(value)}`,
      expectedType: schema.type,
      receivedType: receivedTypeOf(value),
    });
    return;
  }

  if (
    schema.enum !== undefined &&
    schema.enum.length > 0 &&
    !schema.enum.includes(value as never)
  ) {
    errors.push({
      field,
      code: 'invalid_enum',
      message: `expected one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`,
      expectedType: schema.type,
      receivedType: receivedTypeOf(value),
    });
    return;
  }

  if (schema.type === 'number') {
    const num = value as number;
    if (schema.min !== undefined && num < schema.min) {
      errors.push({
        field,
        code: 'out_of_range',
        message: `expected number >= ${schema.min}, received ${num}`,
        expectedType: schema.type,
        receivedType: 'number',
      });
    }
    if (schema.max !== undefined && num > schema.max) {
      errors.push({
        field,
        code: 'out_of_range',
        message: `expected number <= ${schema.max}, received ${num}`,
        expectedType: schema.type,
        receivedType: 'number',
      });
    }
  }

  if (schema.type === 'array' && schema.items !== undefined) {
    (value as unknown[]).forEach((item, index) => {
      if (item === null || item === undefined) {
        if (schema.items?.required === true) {
          errors.push({
            field: `${field}[${index}]`,
            code: 'missing_required',
            message: 'missing required parameter',
            expectedType: schema.items.type,
          });
        }
        return;
      }
      validateValue(`${field}[${index}]`, schema.items as Parameter, item, errors);
    });
  }

  if (schema.type === 'object' && schema.properties !== undefined) {
    validateParameterMap(schema.properties, value as Record<string, unknown>, `${field}.`, errors);
  }
}

function validateParameterMap(
  parameters: Record<string, Parameter>,
  params: Record<string, unknown>,
  prefix: string,
  errors: ParameterValidationError[]
): void {
  for (const [name, schema] of Object.entries(parameters)) {
    const field = `${prefix}${name}`;
    const value = params[name];
    if (value === undefined || value === null) {
      if (schema.required === true && schema.default === undefined) {
        errors.push({
          field,
          code: 'missing_required',
          message: 'missing required parameter',
          expectedType: schema.type,
        });
      }
      continue;
    }
    validateValue(field, schema, value, errors);
  }
}

/**
 * Validate `params` against a tool's declared parameters.
 * Returns every violation found (empty array = valid). Never throws.
 */
export function validateToolParameters(
  tool: Pick<ToolDefinition, 'parameters' | 'require_any_of'>,
  params: unknown
): ParameterValidationError[] {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return [
      {
        field: '(root)',
        code: 'invalid_params',
        message: `expected object, received ${receivedTypeOf(params)}`,
        expectedType: 'object',
        receivedType: receivedTypeOf(params),
      },
    ];
  }
  const errors: ParameterValidationError[] = [];
  validateParameterMap(tool.parameters ?? {}, params as Record<string, unknown>, '', errors);
  const anyOf = tool.require_any_of ?? [];
  const values = params as Record<string, unknown>;
  if (anyOf.length > 0 && anyOf.every((name) => values[name] === undefined || values[name] === null)) {
    errors.push({
      field: anyOf.join('|'),
      code: 'missing_required',
      message: `at least one of ${anyOf.join(', ')} is required`,
    } as ParameterValidationError);
  }
  return errors;
}

/**
 * Validate `params` and throw a `VALIDATION_FAILED` MatimoError listing
 * every violation. Called at the top of `MatimoInstance.execute()`,
 * before policy/approval/execution.
 */
export function assertValidToolParameters(
  tool: Pick<ToolDefinition, 'name' | 'parameters' | 'require_any_of'>,
  params: unknown
): void {
  const errors = validateToolParameters(tool, params);
  if (errors.length === 0) return;
  const summary = errors.map((e) => `${e.field}: ${e.message}`).join('; ');
  throw new MatimoError(
    `Invalid parameters for tool '${tool.name}': ${summary}`,
    ErrorCode.VALIDATION_FAILED,
    { toolName: tool.name, errors }
  );
}
