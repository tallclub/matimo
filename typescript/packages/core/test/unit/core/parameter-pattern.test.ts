import axios from 'axios';
jest.mock('axios');

import {
  validateParameterPatterns,
  hostMatchesAllowlist,
  assertAllowedHost,
} from '../../../src/core/parameter-pattern';
import { HttpExecutor } from '../../../src/executors/http-executor';
import { MatimoError, ErrorCode } from '../../../src/errors/matimo-error';

const LABEL = '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$';
const tool = {
  name: 'salesforce_create_record',
  parameters: {
    instance: { type: 'string' as const, required: true, pattern: LABEL, description: 'host' },
    note: { type: 'string' as const, description: 'free text' },
  },
};

describe('validateParameterPatterns', () => {
  it.each(['acme', 'na123', 'acme--dev', 'a'])('accepts label %s', (instance) => {
    expect(() => validateParameterPatterns(tool, { instance })).not.toThrow();
  });

  it.each([
    'attacker.example/?x=',
    'attacker.example',
    'acme.salesforce.com',
    'acme@attacker.example',
    'acme:443',
    'acme/path',
    'acme?x=1',
    'acme#frag',
    'ACME',
    '-acme',
    'acme-',
    'ac me',
    '',
    'a'.repeat(64),
  ])('rejects injected host value %j', (instance) => {
    try {
      validateParameterPatterns(tool, { instance });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as MatimoError).code).toBe(ErrorCode.INVALID_PARAMETER);
    }
  });

  it('rejects non-string values and skips missing/unpatterned params', () => {
    expect(() => validateParameterPatterns(tool, { instance: 42 })).toThrow(/does not match/);
    expect(() => validateParameterPatterns(tool, {})).not.toThrow();
    expect(() => validateParameterPatterns(tool, { instance: null })).not.toThrow();
    expect(() => validateParameterPatterns(tool, { note: 'anything/?@' })).not.toThrow();
    expect(() => validateParameterPatterns({ name: 'x' }, { a: 1 })).not.toThrow();
  });

  it('reports an invalid declared pattern as INVALID_SCHEMA', () => {
    const bad = {
      name: 'bad',
      parameters: { p: { type: 'string' as const, pattern: '([', description: 'd' } },
    };
    try {
      validateParameterPatterns(bad, { p: 'x' });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as MatimoError).code).toBe(ErrorCode.INVALID_SCHEMA);
    }
  });
});

describe('hostMatchesAllowlist / assertAllowedHost', () => {
  it('matches exact and wildcard-subdomain hosts only', () => {
    expect(hostMatchesAllowlist('api.stripe.com', ['api.stripe.com'])).toBe(true);
    expect(hostMatchesAllowlist('API.Stripe.com.', ['api.stripe.com'])).toBe(true);
    expect(hostMatchesAllowlist('acme.salesforce.com', ['*.salesforce.com'])).toBe(true);
    expect(hostMatchesAllowlist('acme.my.salesforce.com', ['*.salesforce.com'])).toBe(true);
    expect(hostMatchesAllowlist('salesforce.com', ['*.salesforce.com'])).toBe(false);
    expect(hostMatchesAllowlist('acme.salesforce.com.attacker.example', ['*.salesforce.com'])).toBe(
      false
    );
    expect(hostMatchesAllowlist('evilsalesforce.com', ['*.salesforce.com'])).toBe(false);
    expect(hostMatchesAllowlist('attacker.example', ['*.salesforce.com'])).toBe(false);
  });

  it('is a no-op without an allowlist', () => {
    expect(() => assertAllowedHost('t', 'https://anything.example/x', undefined)).not.toThrow();
    expect(() => assertAllowedHost('t', 'https://anything.example/x', [])).not.toThrow();
  });

  it.each([
    'https://attacker.example/?x=.salesforce.com/services',
    'https://acme.salesforce.com@attacker.example/services',
    'http://acme.salesforce.com/services',
    'https://salesforce.com/services',
    'not a url',
  ])('blocks %s', (url) => {
    try {
      assertAllowedHost('t', url, ['*.salesforce.com']);
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as MatimoError).code).toBe(ErrorCode.POLICY_DENIED);
    }
  });

  it('allows a declared host', () => {
    expect(() =>
      assertAllowedHost('t', 'https://acme.salesforce.com/services', ['*.salesforce.com'])
    ).not.toThrow();
  });
});

describe('HttpExecutor allowed_hosts enforcement', () => {
  const mockedAxios = axios as jest.Mocked<typeof axios>;
  beforeEach(() => jest.clearAllMocks());

  const makeTool = (url: string) =>
    ({
      name: 'provider_write',
      version: '1.0.0',
      description: 'test',
      parameters: {},
      execution: {
        type: 'http' as const,
        method: 'POST' as const,
        url,
        allowed_hosts: ['*.salesforce.com'],
        headers: { Authorization: 'Bearer test-token' },
      },
    }) as never;

  it('never dispatches (no credential sent) to an unvalidated host', async () => {
    const executor = new HttpExecutor();
    await expect(
      executor.execute(makeTool('https://attacker.example/?x=.salesforce.com/services'), {})
    ).rejects.toThrow(/may only call/);
    expect(mockedAxios.request).not.toHaveBeenCalled();
  });

  it('dispatches to an allowlisted host and re-checks redirects', async () => {
    mockedAxios.request = jest
      .fn()
      .mockResolvedValue({ status: 200, data: { ok: true }, headers: {} }) as never;
    const executor = new HttpExecutor();
    const result = (await executor.execute(
      makeTool('https://acme.salesforce.com/services'),
      {}
    )) as Record<string, unknown>;
    expect(result.success).toBe(true);
    const config = (mockedAxios.request as jest.Mock).mock.calls[0][0];
    expect(() =>
      config.beforeRedirect({ protocol: 'https:', hostname: 'attacker.example', path: '/x' }, {})
    ).toThrow(/may only call/);
    expect(() =>
      config.beforeRedirect({ protocol: 'https:', hostname: 'acme.salesforce.com', path: '/x' }, {})
    ).not.toThrow();
  });
});
