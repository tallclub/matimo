/**
 * ============================================================================
 * SECURITY HARDENING — errors never carry credentials, secrets are checked
 * ============================================================================
 *
 * Three guarantees, demonstrated with no API keys and no network:
 *
 *   1. A failed HTTP call raises a MatimoError whose message, details and
 *      cause contain no Authorization header, API key, basic-auth or
 *      proxy credentials — the raw AxiosError (whose `config` carries
 *      them) is never retained.
 *   2. Approval-manifest HMAC signatures are compared in constant time,
 *      and a tampered signature is rejected.
 *   3. In production (or strict mode) a missing, weak, default or short
 *      MATIMO_APPROVAL_SECRET is rejected instead of silently signing
 *      approvals with a guessable key. Development still works with a
 *      weak or ephemeral secret, with a warning.
 *
 * Mirrors security_hardening_demo.py.
 *
 * Run: pnpm policy:security
 * ============================================================================
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { inspect } from 'util';
import {
  ApprovalManifest,
  MatimoError,
  approvalSecretProblem,
  fromHttpError,
  timingSafeEqualStrings,
} from '@matimo/core';

const STRONG_SECRET = '9f2c41aa07b34d5e8f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70';

function demoErrorRedaction(): void {
  console.info('1. A failed HTTP call leaks no credentials');
  const axiosError = new Error(
    'Request failed with status code 401 for https://svc:basic-pw@api.example.com?api_key=api-key-456'
  ) as Error & Record<string, unknown>;
  axiosError.name = 'AxiosError';
  axiosError.code = 'ERR_BAD_REQUEST';
  axiosError.config = {
    headers: { Authorization: 'Bearer live-token-123', 'X-Api-Key': 'api-key-456' },
    auth: { username: 'svc', password: 'basic-pw' },
    proxy: { host: 'proxy.local', auth: { username: 'pu', password: 'proxy-pw' } },
  };
  axiosError.response = {
    status: 401,
    data: { error: 'unauthorized', echoed: 'Bearer live-token-123' },
    headers: { 'set-cookie': 'cookie-val' },
    config: axiosError.config,
  };

  const error = fromHttpError(axiosError);
  const surfaces = [error.message, JSON.stringify(error), inspect(error, { depth: 10 })].join('\n');
  for (const secret of ['live-token-123', 'basic-pw', 'proxy-pw', 'api-key-456', 'cookie-val']) {
    assert.ok(!surfaces.includes(secret), `leaked ${secret}`);
  }
  console.info(`   code=${error.code} status=${error.details?.statusCode}`);
  console.info(`   cause kept sanitised: ${JSON.stringify(error.toJSON().cause)}`);
  console.info('   no token, password or API key in message/details/cause ✅\n');
}

function demoTimingSafeAndTamper(): void {
  console.info('2. HMAC signatures compare in constant time; tampering is rejected');
  assert.ok(timingSafeEqualStrings('abc', 'abc'));
  assert.ok(!timingSafeEqualStrings('abc', 'abcd'));
  assert.ok(!timingSafeEqualStrings(12345, '12345')); // tampered JSON type
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-security-'));
  try {
    const manifest = new ApprovalManifest(dir, STRONG_SECRET);
    const hash = manifest.computeHash('name: refund_tool');
    manifest.approve('refund_tool', hash);
    assert.ok(manifest.isApproved('refund_tool', hash));
    const manifestPath = path.join(dir, '.matimo-approvals.json');
    const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    data.approvals[0].signature = 'f'.repeat(64);
    fs.writeFileSync(manifestPath, JSON.stringify(data));
    assert.ok(!new ApprovalManifest(dir, STRONG_SECRET).isApproved('refund_tool', hash));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.info('   valid approval verifies, forged signature rejected ✅\n');
}

function demoSecretGuard(): void {
  console.info('3. Weak/default/short approval secrets are rejected in production');
  for (const candidate of ['changeme', 'short', 'a'.repeat(40)]) {
    console.info(
      `   ${JSON.stringify(candidate.slice(0, 12)).padEnd(16)} -> ${approvalSecretProblem(candidate)}`
    );
  }
  console.info(`   strong secret   -> ${approvalSecretProblem(STRONG_SECRET)}`);
  const savedNodeEnv = process.env.NODE_ENV;
  const savedSecret = process.env.MATIMO_APPROVAL_SECRET;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-security-'));
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.MATIMO_APPROVAL_SECRET;
    assert.throws(
      () => new ApprovalManifest(dir, 'changeme'),
      (err: unknown) => err instanceof MatimoError && /weak or default/.test(err.message)
    );
    console.info("   production + 'changeme' -> rejected");
    new ApprovalManifest(dir, STRONG_SECRET);
    console.info('   production + strong secret -> accepted ✅');
  } finally {
    if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
    else delete process.env.NODE_ENV;
    if (savedSecret !== undefined) process.env.MATIMO_APPROVAL_SECRET = savedSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

demoErrorRedaction();
demoTimingSafeAndTamper();
demoSecretGuard();
console.info('\nAll security-hardening checks passed.');
