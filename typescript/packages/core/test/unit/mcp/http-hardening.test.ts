import fs from 'fs';
import path from 'path';
import {
  DEFAULT_MAX_BODY_BYTES,
  assertHitlHandler,
  corsOrigin,
  normalizeOrigin,
  originAllowed,
  validateAllowedOrigins,
  validateMaxBodyBytes,
} from '../../../src/mcp/http-hardening';
import { MCPServer } from '../../../src/mcp/mcp-server';

/**
 * Cross-SDK conformance: the same fixture is asserted by
 * python/packages/core/tests/unit/test_mcp_http_hardening.py, so both SDKs
 * make identical Origin / CORS / body-cap / HITL-misconfiguration decisions.
 */
interface Fixture {
  defaultMaxBodyBytes: number;
  originCases: {
    origin: string | null;
    allowedOrigins: string[];
    allowed: boolean;
    corsOrigin: string | null;
  }[];
  invalidAllowedOrigins: string[][];
  invalidMaxBodyBytes: number[];
  hitlCases: { enableHitl: boolean; hasHandler: boolean; ok: boolean }[];
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/mcp/http-hardening.json'),
    'utf8'
  )
) as Fixture;

describe('MCP HTTP hardening conformance', () => {
  it('default body cap matches the fixture', () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(fixture.defaultMaxBodyBytes);
    expect(validateMaxBodyBytes(undefined)).toBe(fixture.defaultMaxBodyBytes);
  });

  it.each(fixture.originCases)(
    'origin $origin against $allowedOrigins → allowed=$allowed',
    ({ origin, allowedOrigins, allowed, corsOrigin: expectedCors }) => {
      const allowlist = validateAllowedOrigins(allowedOrigins);
      expect(originAllowed(origin ?? undefined, allowlist)).toBe(allowed);
      expect(corsOrigin(origin ?? undefined, allowlist)).toBe(expectedCors);
    }
  );

  it.each(fixture.invalidAllowedOrigins.map((allowedOrigins) => ({ allowedOrigins })))(
    'refuses allowlist $allowedOrigins at startup',
    ({ allowedOrigins }) => {
      expect(() => validateAllowedOrigins(allowedOrigins)).toThrow(/allowedOrigins/);
      expect(() => new MCPServer({ allowedOrigins })).toThrow(/allowedOrigins/);
    }
  );

  it.each(fixture.invalidMaxBodyBytes)('refuses maxBodyBytes %s', (maxBodyBytes) => {
    expect(() => validateMaxBodyBytes(maxBodyBytes)).toThrow(/maxBodyBytes/);
    expect(() => new MCPServer({ maxBodyBytes })).toThrow(/maxBodyBytes/);
  });

  it.each(fixture.hitlCases)(
    'enableHITL=$enableHitl hasHandler=$hasHandler → ok=$ok',
    ({ enableHitl, hasHandler, ok }) => {
      if (ok) {
        expect(() => assertHitlHandler(enableHitl, hasHandler)).not.toThrow();
      } else {
        expect(() => assertHitlHandler(enableHitl, hasHandler)).toThrow(/onHITL/);
      }
    }
  );
});

describe('normalizeOrigin', () => {
  it('rejects whitespace-smuggled and credentialed origins', () => {
    expect(normalizeOrigin('https://app.example.com https://evil.com')).toBeNull();
    expect(normalizeOrigin('https://app.example.com@evil.com')).toBeNull();
    expect(normalizeOrigin('https://app.example.com#frag')).toBeNull();
    expect(normalizeOrigin('https://app.example.com//')).toBeNull();
  });

  it('keeps an explicit port as part of the origin', () => {
    expect(normalizeOrigin('http://localhost:5173/')).toBe('http://localhost:5173');
  });
});

describe('originAllowed adversarial inputs', () => {
  it('refuses a duplicated Origin header', () => {
    expect(
      originAllowed(
        ['https://app.example.com', 'https://app.example.com'],
        ['https://app.example.com']
      )
    ).toBe(false);
    expect(corsOrigin(['https://app.example.com'], ['https://app.example.com'])).toBeNull();
  });
});

describe('MCPServer HITL misconfiguration (B6)', () => {
  it('fails loud at construction when enableHITL has no onHITL handler', () => {
    expect(() => new MCPServer({ policyConfig: { enableHITL: true } })).toThrow(
      /enableHITL is true but no onHITL handler/
    );
  });

  it('starts when an onHITL handler is supplied', () => {
    expect(
      () =>
        new MCPServer({
          policyConfig: { enableHITL: true },
          onHITL: async () => true,
        })
    ).not.toThrow();
  });

  it('deduplicates allowlist entries after normalisation', () => {
    const server = new MCPServer({
      allowedOrigins: ['https://app.example.com/', 'HTTPS://APP.EXAMPLE.COM'],
    });
    expect((server as unknown as { allowedOrigins: string[] }).allowedOrigins).toEqual([
      'https://app.example.com',
    ]);
  });
});
