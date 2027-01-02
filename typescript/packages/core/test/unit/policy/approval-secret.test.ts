/**
 * Approval-secret guard + constant-time HMAC verification.
 * Shared cases: conformance/security/approval-secret.json (also run by
 * python/packages/core/tests/unit/test_approval_secret.py).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ApprovalManifest,
  approvalSecretProblem,
  timingSafeEqualStrings,
} from '../../../src/policy/approval-manifest';

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/security/approval-secret.json'),
    'utf8'
  )
) as { cases: { name: string; secret: string | null; expected: string | null }[] };

const STRONG = '9f2c41aa07b34d5e8f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70';
const ENV_KEYS = [
  'NODE_ENV',
  'MATIMO_ENV',
  'MATIMO_APPROVAL_SECRET',
  'MATIMO_APPROVAL_SECRET_STRICT',
];

describe('approvalSecretProblem conformance', () => {
  it.each(fixture.cases)('$name', ({ secret, expected }) => {
    expect(approvalSecretProblem(secret ?? undefined)).toBe(expected);
  });

  it('never echoes the secret in the problem text', () => {
    expect(approvalSecretProblem('hunter2')).not.toContain('hunter2');
  });
});

describe('timingSafeEqualStrings', () => {
  it('matches equal strings and rejects different ones of any length', () => {
    expect(timingSafeEqualStrings('abc', 'abc')).toBe(true);
    expect(timingSafeEqualStrings('abc', 'abd')).toBe(false);
    expect(timingSafeEqualStrings('abc', 'abcd')).toBe(false);
    expect(timingSafeEqualStrings('', '')).toBe(true);
  });

  it('rejects non-strings instead of throwing (tampered manifest)', () => {
    expect(timingSafeEqualStrings(123, '123')).toBe(false);
    expect(timingSafeEqualStrings(null, 'x')).toBe(false);
    expect(timingSafeEqualStrings('x', undefined)).toBe(false);
    expect(timingSafeEqualStrings({ toString: () => 'x' }, 'x')).toBe(false);
  });
});

describe('ApprovalManifest secret guard', () => {
  let tmpDir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-secret-test-'));
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (saved[key] !== undefined) process.env[key] = saved[key];
      else delete process.env[key];
    }
  });

  it.each(['production', 'prod', 'PRODUCTION-us-east', 'Prod'])(
    'rejects a missing secret when NODE_ENV=%s',
    (env) => {
      process.env.NODE_ENV = env;
      expect(() => new ApprovalManifest(tmpDir)).toThrow(/required in production/);
    }
  );

  it('rejects a missing secret when MATIMO_ENV names production', () => {
    process.env.MATIMO_ENV = 'prod-eu';
    expect(() => new ApprovalManifest(tmpDir)).toThrow(/required in production/);
  });

  it.each(['changeme', 'short-secret', 'a'.repeat(40), ` ${STRONG}`])(
    'rejects a weak/short/default secret in production without echoing it',
    (secret) => {
      process.env.NODE_ENV = 'production';
      let message = '';
      try {
        new ApprovalManifest(tmpDir, secret);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/MATIMO_APPROVAL_SECRET/);
      expect(message).not.toContain(secret.trim());
    }
  );

  it('accepts a strong secret in production and verifies approvals', () => {
    process.env.NODE_ENV = 'production';
    const manifest = new ApprovalManifest(tmpDir, STRONG);
    const hash = manifest.computeHash('name: tool');
    manifest.approve('tool', hash);
    expect(manifest.isApproved('tool', hash)).toBe(true);
    expect(manifest.isApproved('tool', manifest.computeHash('name: other'))).toBe(false);
  });

  it('strictSecret option applies production rules outside production', () => {
    expect(
      () => new ApprovalManifest(tmpDir, undefined, undefined, { strictSecret: true })
    ).toThrow(/required in production/);
    expect(
      () => new ApprovalManifest(tmpDir, 'changeme', undefined, { strictSecret: true })
    ).toThrow(/weak or default/);
    expect(
      () => new ApprovalManifest(tmpDir, STRONG, undefined, { strictSecret: true })
    ).not.toThrow();
  });

  it('MATIMO_APPROVAL_SECRET_STRICT env applies production rules', () => {
    process.env.MATIMO_APPROVAL_SECRET_STRICT = 'true';
    expect(() => new ApprovalManifest(tmpDir)).toThrow(/required in production/);
    process.env.MATIMO_APPROVAL_SECRET = STRONG;
    expect(() => new ApprovalManifest(tmpDir)).not.toThrow();
  });

  it('development keeps working with a weak secret or an ephemeral one', () => {
    const weak = new ApprovalManifest(tmpDir, 'test-secret');
    const hash = weak.computeHash('name: tool');
    weak.approve('tool', hash);
    expect(weak.isApproved('tool', hash)).toBe(true);

    const ephemeral = new ApprovalManifest(tmpDir);
    const hash2 = ephemeral.computeHash('name: tool2');
    ephemeral.approve('tool2', hash2);
    expect(ephemeral.isApproved('tool2', hash2)).toBe(true);
  });

  it('rejects tampered signatures of any type or length', () => {
    const manifest = new ApprovalManifest(tmpDir, STRONG);
    const hash = manifest.computeHash('name: tool');
    manifest.approve('tool', hash);
    const manifestPath = path.join(tmpDir, '.matimo-approvals.json');

    for (const signature of ['x', 'a'.repeat(64), 12345, null, { evil: true }]) {
      const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      data.approvals[0].signature = signature;
      fs.writeFileSync(manifestPath, JSON.stringify(data));
      const reloaded = new ApprovalManifest(tmpDir, STRONG);
      expect(reloaded.isApproved('tool', hash)).toBe(false);
    }
  });
});

describe('ApprovalManifest refresh', () => {
  it('reloads approvals written by another instance', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-refresh-test-'));
    try {
      const manifest = new ApprovalManifest(dir, STRONG);
      const other = new ApprovalManifest(dir, STRONG);
      const hash = other.computeHash('name: tool');
      other.approve('tool', hash);
      expect(manifest.isApproved('tool', hash)).toBe(false);
      manifest.refresh();
      expect(manifest.isApproved('tool', hash)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
