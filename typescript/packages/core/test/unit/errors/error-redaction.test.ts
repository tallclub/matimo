/**
 * Credential-leak regression tests: a MatimoError must never carry the
 * headers/auth/proxy credentials of the request that failed.
 * Shared cases: conformance/security/error-redaction.json (also run by
 * python/packages/core/tests/unit/test_error_redaction.py).
 */
import fs from 'fs';
import path from 'path';
import { inspect } from 'util';
import {
  MatimoError,
  ErrorCode,
  fromHttpError,
  redactSensitiveText,
  sanitizeErrorCause,
  sanitizeErrorValue,
} from '../../../src/errors/matimo-error';

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/security/error-redaction.json'),
    'utf8'
  )
) as {
  text_cases: { name: string; input: string; expected: string }[];
  value_cases: { name: string; input: unknown; expected: unknown }[];
};

const SECRETS = ['Bearer live-token-123', 'basic-pw', 'proxy-pw', 'api-key-456', 'cookie-val'];

function axiosLikeError(): Error & Record<string, unknown> {
  const err = new Error(
    'Request failed with status code 401 for https://user:basic-pw@api.example.com?api_key=api-key-456'
  ) as Error & Record<string, unknown>;
  err.name = 'AxiosError';
  err.code = 'ERR_BAD_REQUEST';
  err.isAxiosError = true;
  err.config = {
    url: 'https://api.example.com/v1',
    headers: { Authorization: 'Bearer live-token-123', 'X-Api-Key': 'api-key-456' },
    auth: { username: 'svc', password: 'basic-pw' },
    proxy: { host: 'proxy.local', auth: { username: 'pu', password: 'proxy-pw' } },
    data: JSON.stringify({ password: 'basic-pw' }),
  };
  err.request = { headers: { cookie: 'cookie-val' } };
  err.response = {
    status: 401,
    data: { error: 'unauthorized', echoed: 'Bearer live-token-123' },
    headers: { 'set-cookie': 'cookie-val' },
    config: err.config,
  };
  return err;
}

describe('error redaction conformance', () => {
  it.each(fixture.text_cases)('text: $name', ({ input, expected }) => {
    expect(redactSensitiveText(input)).toBe(expected);
  });

  it.each(fixture.value_cases)('value: $name', ({ input, expected }) => {
    expect(sanitizeErrorValue(input)).toEqual(expected);
  });
});

describe('fromHttpError credential leak', () => {
  it('drops Axios config/request/response from cause, details and logs', () => {
    const error = fromHttpError(axiosLikeError());
    const surfaces = [
      JSON.stringify(error),
      JSON.stringify(error.toJSON()),
      inspect(error, { depth: 10 }),
      String(error.message),
      JSON.stringify(error.details),
      inspect(error.cause, { depth: 10 }),
    ].join('\n');
    for (const secret of SECRETS) {
      expect(surfaces).not.toContain(secret);
    }
    expect(surfaces).not.toContain('config');
    expect(error.code).toBe(ErrorCode.AUTH_FAILED);
    expect(error.details?.statusCode).toBe(401);
    const cause = error.cause as Error & { code?: string };
    expect(cause).toBeInstanceOf(Error);
    expect(cause.name).toBe('AxiosError');
    expect(cause.code).toBe('ERR_BAD_REQUEST');
    expect(cause.stack).toBeUndefined();
  });

  it('sanitises a network-error cause the same way', () => {
    const raw = axiosLikeError();
    delete raw.response;
    raw.code = 'ECONNREFUSED';
    const error = fromHttpError(raw);
    expect(error.code).toBe(ErrorCode.NETWORK_ERROR);
    expect(inspect(error, { depth: 10 })).not.toContain('live-token-123');
  });
});

describe('MatimoError constructor sanitisation', () => {
  it('redacts message, details and a plain-object cause', () => {
    const error = new MatimoError(
      'failed with password=hunter2',
      ErrorCode.EXECUTION_FAILED,
      { headers: { Authorization: 'Bearer live-token-123' }, tool: 'refund' },
      { proxy: { auth: { password: 'proxy-pw' } }, note: 'ok' }
    );
    expect(error.message).toBe('failed with password=[REDACTED]');
    expect(error.details).toEqual({ headers: '[REDACTED]', tool: 'refund' });
    expect(error.cause).toEqual({ proxy: '[REDACTED]', note: 'ok' });
  });

  it('does not retain the original cause object', () => {
    const cause = new Error('boom');
    const error = new MatimoError('wrapped', ErrorCode.EXECUTION_FAILED, {}, cause);
    expect(error.cause).not.toBe(cause);
    expect((error.cause as Error).message).toBe('boom');
  });

  it('sanitises nested causes recursively', () => {
    const inner = axiosLikeError();
    const outer = new Error('outer') as Error & { cause?: unknown };
    outer.cause = inner;
    const clean = sanitizeErrorCause(outer) as Error & { cause?: Error };
    expect(inspect(clean, { depth: 10 })).not.toContain('live-token-123');
    expect(clean.cause?.name).toBe('AxiosError');
  });

  it('keeps a nested MatimoError code and sanitised details', () => {
    const inner = new MatimoError('inner password=hunter2', ErrorCode.TIMEOUT, {
      token: 'live-token-123',
    });
    const clean = sanitizeErrorCause(inner) as Error & {
      code?: string;
      details?: Record<string, unknown>;
    };
    expect(clean.code).toBe(ErrorCode.TIMEOUT);
    expect(clean.details).toEqual({ token: '[REDACTED]' });
    expect(clean.message).not.toContain('hunter2');
  });
});

describe('sanitizeErrorValue adversarial inputs', () => {
  it('handles cycles, depth, binary, functions and class instances', () => {
    const cyclic: Record<string, unknown> = { name: 'x' };
    cyclic.self = cyclic;
    expect(sanitizeErrorValue(cyclic)).toEqual({ name: 'x', self: '[Circular]' });

    let deep: Record<string, unknown> = { leaf: 'password=hunter2' };
    for (let i = 0; i < 20; i++) deep = { next: deep };
    expect(JSON.stringify(sanitizeErrorValue(deep))).not.toContain('hunter2');
    expect(JSON.stringify(sanitizeErrorValue(deep))).toContain('[Truncated]');

    expect(sanitizeErrorValue({ buf: Buffer.from('secret') })).toEqual({ buf: '[Binary]' });
    expect(sanitizeErrorValue({ fn: () => 'secret' })).toEqual({ fn: '[Function]' });
    class Config {
      password = 'hunter2';
    }
    expect(sanitizeErrorValue({ cfg: new Config() })).toEqual({ cfg: { type: 'Config' } });
    expect(sanitizeErrorValue({ when: new Date('2027-01-01T00:00:00Z') })).toEqual({
      when: '2027-01-01T00:00:00.000Z',
    });
    expect(sanitizeErrorValue(new Map([['token', 'abc']]))).toEqual([['token', '[REDACTED]']]);
    expect(sanitizeErrorValue(new Set(['password=hunter2']))).toEqual(['password=[REDACTED]']);
    expect(sanitizeErrorValue({ inner: new Error('password=hunter2') })).toEqual({
      inner: { name: 'Error', message: 'password=[REDACTED]' },
    });
  });

  it('fails closed on throwing getters and __proto__ keys', () => {
    const hostile = {};
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('nope');
      },
    });
    expect(sanitizeErrorValue(hostile)).toBe('[Unserializable]');

    const parsed = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}') as unknown;
    const clean = sanitizeErrorValue(parsed) as Record<string, unknown>;
    expect(clean.ok).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('truncates very long strings', () => {
    const out = redactSensitiveText('x'.repeat(20_000));
    expect(out.length).toBeLessThan(10_100);
    expect(out.endsWith('…[truncated]')).toBe(true);
  });
});

describe('provider credential shapes (Stripe/Shopify regression)', () => {
  const stripeLive = 'sk_live_' + 'A'.repeat(24);
  const stripeTest = 'sk_test_' + 'B'.repeat(24);
  const shopify = 'shpat_' + 'c'.repeat(32);

  it('redacts keys in message, nested details, cause, URL and header-like text', () => {
    const cause = new Error(`upstream said no to ${stripeTest}`) as Error & { cause?: unknown };
    cause.cause = new Error(`inner ${shopify}`);
    const error = new MatimoError(
      `charge failed with ${stripeLive} for order 1234`,
      ErrorCode.EXECUTION_FAILED,
      {
        nested: {
          note: `see https://api.example.com/v1/${stripeLive}/charge`,
          header: `X-Shopify-Access-Token: ${shopify}`,
          bare: shopify,
        },
        order: '1234',
      },
      cause
    );
    const surfaces = [
      error.message,
      JSON.stringify(error.details),
      JSON.stringify(error.toJSON()),
      inspect(error, { depth: 10 }),
    ].join('\n');
    for (const secret of [stripeLive, stripeTest, shopify]) {
      expect(surfaces).not.toContain(secret);
    }
    // Non-secret context survives.
    expect(error.message).toContain('order 1234');
    expect((error.details as { order: string }).order).toBe('1234');
  });

  it('preserves publishable keys, prefix mentions and plain prose', () => {
    const publishable = 'pk_live_' + 'A'.repeat(24);
    expect(redactSensitiveText(`publishable ${publishable} is public`)).toContain(publishable);
    expect(redactSensitiveText('sk_live_ mode and shpat_ prefix')).toBe(
      'sk_live_ mode and shpat_ prefix'
    );
    expect(redactSensitiveText('basic training, token count: 5')).toBe(
      'basic training, token count: 5'
    );
    expect(redactSensitiveText('tool refund failed with status 404 for order 1234')).toBe(
      'tool refund failed with status 404 for order 1234'
    );
  });
});

describe('redactSensitiveText on long input', () => {
  it('stays linear on a long run of scheme characters', () => {
    const text = 'a'.repeat(200_000);
    const started = Date.now();
    // Output is cut at 10,000 characters, after every pattern has run on the full text.
    expect(redactSensitiveText(text)).toBe(`${text.slice(0, 10_000)}…[truncated]`);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('still redacts userinfo after a very long scheme', () => {
    const prefix = 'a'.repeat(100);
    expect(redactSensitiveText(`${prefix}://alice:pw@host`)).toBe(`${prefix}://[REDACTED]@host`);
  });
});

describe('private key redaction', () => {
  const begin = '-----BEGIN PRIVATE KEY-----';
  const end = '-----END PRIVATE KEY-----';

  it('stays linear on many unterminated headers', () => {
    const started = Date.now();
    redactSensitiveText(begin.repeat(40_000));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('redacts each block and everything between nested headers', () => {
    expect(redactSensitiveText(`a ${begin}x${end} b ${begin}y${end} c`)).toBe(
      'a [REDACTED] b [REDACTED] c'
    );
    expect(redactSensitiveText(`a ${begin}x${begin}y${end} c`)).toBe('a [REDACTED] c');
    expect(redactSensitiveText(`a ${begin}x`)).toBe('a [REDACTED]x');
  });
});
