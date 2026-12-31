/**
 * ============================================================================
 * MATIMO DOCTOR — find config, reviewer and policy gaps before they bite
 * ============================================================================
 *
 * `matimo doctor` inspects a project, not just the runtime:
 *   config    policy.yaml gaps (legacy governance, wildcard domains, HITL
 *             threshold too high, unknown keys, DELETE allowed…)
 *   tools     tool definitions: schema, missing risk, missing credential env
 *             vars, medium+ writes that would run unasked
 *   reviewer  onApproval/onHITL wiring in source, MATIMO_AUTO_APPROVE and
 *             MATIMO_APPROVED_PATTERNS bypasses, MATIMO_APPROVAL_SECRET
 *   audit     audit log chain + chain-head anchor (tail-truncation evidence)
 *
 * This example builds a deliberately gappy project, runs doctor on it
 * (exit 1, gaps listed), fixes the project, and runs doctor again (clean).
 * Use --json + --strict in CI to fail builds on gaps.
 *
 * No API keys, no network. Mirrors doctor_demo.py. Build first so the CLI
 * exists: pnpm install && pnpm build (from typescript/).
 *
 * Run: pnpm policy:doctor
 * ============================================================================
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { JsonlFileSink } from '@matimo/core';

const GAPPY_POLICY = `allowedDomains: [api.example.com]
allowedHttpMethods: [GET, POST, DELETE]
enableHITL: true
hitlMinRiskLevel: high
governanceMode: legacy
bogusKey: true
`;

const FIXED_POLICY = `allowedDomains: [api.example.com]
allowedCredentials: [EXAMPLE_TOKEN]
allowedHttpMethods: [GET, POST]
enableHITL: true
hitlMinRiskLevel: medium
approvalTtlSeconds: 3600
`;

const sendTool = (risk: string) => `name: send_email
version: '1.0.0'
${risk}description: Send an email
execution:
  type: http
  method: POST
  url: 'https://api.example.com/send'
  headers:
    Authorization: 'Bearer {EXAMPLE_TOKEN}'
`;

const GAPPY_APP = `import { MatimoInstance } from '@matimo/core';
const matimo = await MatimoInstance.init({ policyFile: './policy.yaml' });
`;

const FIXED_APP = `import { MatimoInstance, JsonlFileSink } from '@matimo/core';
const matimo = await MatimoInstance.init({
  policyFile: './policy.yaml',
  auditSink: new JsonlFileSink('./matimo-audit.jsonl'),
  onApproval: async () => true,
  onHITL: async () => true,
});
`;

interface DoctorReport {
  ok: boolean;
  errors: number;
  warnings: number;
  checks: { id: string; severity: string; message: string }[];
}

function cliBin(): string {
  // Prefer the workspace build; fall back to a `matimo` on PATH.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const workspaceBin = path.resolve(here, '../../../packages/cli/dist/bin.js');
  return fs.existsSync(workspaceBin) ? workspaceBin : 'matimo';
}

function runDoctor(
  root: string,
  env: Record<string, string>
): { code: number; report: DoctorReport } {
  const bin = cliBin();
  const args = bin === 'matimo' ? ['doctor'] : [bin, 'doctor'];
  const command = bin === 'matimo' ? 'matimo' : process.execPath;
  try {
    const out = execFileSync(command, [...args, '--root', root, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    return { code: 0, report: JSON.parse(out) as DoctorReport };
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    return { code: e.status ?? 1, report: JSON.parse(e.stdout ?? '{}') as DoctorReport };
  }
}

function main(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-doctor-demo-'));
  try {
    fs.mkdirSync(path.join(root, 'tools/send_email'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules/@matimo/core'), { recursive: true });
    fs.writeFileSync(path.join(root, 'policy.yaml'), GAPPY_POLICY);
    fs.writeFileSync(path.join(root, 'tools/send_email/definition.yaml'), sendTool(''));
    fs.writeFileSync(path.join(root, 'app.ts'), GAPPY_APP);

    console.info('1. Doctor on a gappy project (medium write unasked, HITL unwired…)');
    let { code, report } = runDoctor(root, {
      MATIMO_APPROVAL_SECRET: '',
      EXAMPLE_TOKEN: '',
    });
    for (const check of report.checks.filter((c) => ['warn', 'error'].includes(c.severity))) {
      console.info(`   ${check.severity.padEnd(5)} ${check.id}: ${check.message}`);
    }
    console.info(`   exit=${code} errors=${report.errors} warnings=${report.warnings}`);
    assert.strictEqual(code, 1);
    const ids = new Set(report.checks.map((c) => c.id));
    assert(ids.has('tools.approval-gap'));
    assert(ids.has('reviewer.on-hitl-missing'));
    assert(ids.has('config.governance-legacy'));

    console.info('\n2. Fix the project: secure policy, risk + approval, reviewer, audit');
    fs.writeFileSync(path.join(root, 'policy.yaml'), FIXED_POLICY);
    fs.writeFileSync(
      path.join(root, 'tools/send_email/definition.yaml'),
      sendTool('risk: medium\nrequires_approval: true\n')
    );
    fs.writeFileSync(path.join(root, 'app.ts'), FIXED_APP);
    const logFile = path.join(root, 'matimo-audit.jsonl');
    const sink = new JsonlFileSink(logFile);
    sink.write({
      type: 'tool:execution_denied',
      toolName: 'send_email',
      reason: 'demo',
      timestamp: '2026-09-30T00:00:00.000Z',
    });
    if (!fs.existsSync(`${logFile}.anchor.json`)) {
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      fs.writeFileSync(
        `${logFile}.anchor.json`,
        JSON.stringify({ version: 1, entries: lines.length, headHash: last.hash })
      );
    }

    ({ code, report } = runDoctor(root, {
      MATIMO_APPROVAL_SECRET: 'a-stable-secret-value',
      EXAMPLE_TOKEN: 'tok',
    }));
    for (const check of report.checks) {
      console.info(`   ${check.severity.padEnd(5)} ${check.id}: ${check.message}`);
    }
    console.info(`   exit=${code} errors=${report.errors} warnings=${report.warnings}`);
    assert.strictEqual(code, 0);
    assert.strictEqual(report.errors, 0);
    console.info('\n✅ Doctor found the gaps, then verified the fixes.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
