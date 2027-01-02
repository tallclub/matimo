import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JsonlFileSink } from '@matimo/core';
import {
  doctorCommand,
  formatDoctorReport,
  parseDoctorArgs,
  runDoctor,
  type DoctorReport,
} from '../../../src/commands/doctor';

const HEALTHY_POLICY = `
allowedDomains: [api.example.com]
allowedCredentials: [EXAMPLE_TOKEN]
allowedHttpMethods: [GET, POST]
enableHITL: true
hitlMinRiskLevel: medium
approvalTtlSeconds: 3600
`;

const GET_TOOL = `
name: get_post
version: '1.0.0'
risk: low
description: Fetch a post
execution:
  type: http
  method: GET
  url: 'https://api.example.com/posts/1'
`;

const SEND_TOOL = `
name: send_email
version: '1.0.0'
risk: medium
requires_approval: true
description: Send an email
execution:
  type: http
  method: POST
  url: 'https://api.example.com/send'
  headers:
    Authorization: 'Bearer {EXAMPLE_TOKEN}'
`;

describe('matimo doctor', () => {
  let root: string;
  const env = { MATIMO_APPROVAL_SECRET: 'a-stable-secret-value', EXAMPLE_TOKEN: 'tok' };

  const write = (rel: string, content: string): string => {
    // Dedent template literals so YAML indentation stays relative.
    const lines = content.replace(/^\n/, '').split('\n');
    const rest = lines.slice(1).filter((l) => l.trim());
    const indent = rest.length ? Math.min(...rest.map((l) => l.match(/^ */)?.[0].length ?? 0)) : 0;
    content = [lines[0], ...lines.slice(1).map((l) => l.slice(indent))].join('\n');
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const byId = (report: DoctorReport, id: string) => report.checks.filter((c) => c.id === id);
  const severityOf = (report: DoctorReport, id: string) => byId(report, id)[0]?.severity;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-doctor-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function healthyProject(): void {
    write('policy.yaml', HEALTHY_POLICY);
    write('tools/get_post/definition.yaml', GET_TOOL);
    write('tools/send_email/definition.yaml', SEND_TOOL);
    write(
      'src/app.ts',
      `import { MatimoInstance, JsonlFileSink } from '@matimo/core';
       const matimo = await MatimoInstance.init({
         policyFile: './policy.yaml',
         auditSink: new JsonlFileSink('./matimo-audit.jsonl'),
         onApproval: async () => true,
         onHITL: async () => true,
       });`
    );
    fs.mkdirSync(path.join(root, 'node_modules/@matimo/core'), { recursive: true });
    const sink = new JsonlFileSink(path.join(root, 'matimo-audit.jsonl'));
    sink.write({
      type: 'tool:execution_denied',
      toolName: 'send_email',
      reason: 'demo',
      timestamp: '2026-09-30T00:00:00.000Z',
    });
    // Anchor sidecar as written by an anchoring JsonlFileSink.
    const lines = fs.readFileSync(path.join(root, 'matimo-audit.jsonl'), 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    write(
      'matimo-audit.jsonl.anchor.json',
      JSON.stringify({ version: 1, entries: lines.length, headHash: last.hash })
    );
  }

  it('passes a healthy project with no errors or warnings', async () => {
    healthyProject();
    const report = await runDoctor({ root, env });
    expect(report.errors).toBe(0);
    expect(report.warnings).toBe(0);
    expect(report.ok).toBe(true);
    expect(severityOf(report, 'reviewer.on-approval')).toBe('pass');
    expect(severityOf(report, 'reviewer.on-hitl')).toBe('pass');
    expect(severityOf(report, 'audit.anchored')).toBe('pass');
    expect(formatDoctorReport(report)).toContain('Matimo is ready');
  });

  it('reports config, tool, reviewer and audit gaps', async () => {
    write(
      'policy.yaml',
      `allowedDomains: [api.example.com]
       allowedCredentials: [EXAMPLE_TOKEN]
       allowedHttpMethods: [GET, POST, DELETE]
       enableHITL: true
       hitlMinRiskLevel: high
       governanceMode: legacy
       bogusKey: true\n`
    );
    write(
      'tools/send_email/definition.yaml',
      `name: send_email
       version: '1.0.0'
       description: Send
       execution:
         type: http
         method: POST
         url: 'https://api.other.com/send'
         headers:
           Authorization: 'Bearer {EXAMPLE_TOKEN}'\n`
    );
    write('app.ts', 'const m = await MatimoInstance.init({ policyFile: "./policy.yaml" });');
    const report = await runDoctor({ root, env: {} });
    expect(report.ok).toBe(false);
    expect(severityOf(report, 'config.policy-unknown-keys')).toBe('warn');
    expect(severityOf(report, 'config.governance-legacy')).toBe('warn');
    expect(severityOf(report, 'config.hitl-threshold-high')).toBe('warn');
    expect(severityOf(report, 'config.delete-allowed')).toBe('warn');
    expect(severityOf(report, 'tools.risk-missing')).toBe('warn');
    expect(severityOf(report, 'tools.approval-gap')).toBe('warn');
    expect(severityOf(report, 'tools.missing-env')).toBe('error');
    expect(severityOf(report, 'tools.domain-not-allowed')).toBe('warn');
    expect(severityOf(report, 'reviewer.on-hitl-missing')).toBe('error');
    expect(severityOf(report, 'reviewer.approval-secret-missing')).toBe('warn');
    expect(severityOf(report, 'audit.none-found')).toBe('warn');
    expect(formatDoctorReport(report)).toContain('error(s) found');
  });

  it('warns (but passes) with no policy, tools or source; strict fails', async () => {
    const report = await runDoctor({ root, env });
    expect(report.errors).toBe(0);
    expect(report.ok).toBe(true);
    expect(severityOf(report, 'config.policy-missing')).toBe('warn');
    expect(severityOf(report, 'tools.none-found')).toBe('info');
    const strict = await runDoctor({ root, env, strict: true });
    expect(strict.ok).toBe(false);
    expect(formatDoctorReport(strict)).toContain('--strict');
  });

  it('errors when approval-required tools have no reviewer wired', async () => {
    write(
      'tools/delete_thing/definition.yaml',
      `name: delete_thing
       version: '1.0.0'
       risk: high
       description: Delete
       execution:
         type: http
         method: DELETE
         url: 'https://api.example.com/things/1'\n`
    );
    write('app.ts', 'const m = await MatimoInstance.init({ autoDiscover: true });');
    const report = await runDoctor({ root, env });
    expect(severityOf(report, 'reviewer.on-approval-missing')).toBe('error');

    const patterned = await runDoctor({
      root,
      env: { ...env, MATIMO_APPROVED_PATTERNS: 'delete_*' },
    });
    expect(severityOf(patterned, 'reviewer.approved-patterns')).toBe('warn');
    expect(byId(patterned, 'reviewer.on-approval-missing')).toHaveLength(0);

    const auto = await runDoctor({ root, env: { ...env, MATIMO_AUTO_APPROVE: 'true' } });
    expect(severityOf(auto, 'reviewer.auto-approve')).toBe('warn');

    const wildcard = await runDoctor({
      root,
      env: { ...env, MATIMO_APPROVED_PATTERNS: '*' },
    });
    expect(severityOf(wildcard, 'reviewer.approved-patterns-wildcard')).toBe('error');

    const shortSecret = await runDoctor({
      root,
      env: { MATIMO_APPROVAL_SECRET: 'short' },
    });
    expect(severityOf(shortSecret, 'reviewer.approval-secret-short')).toBe('warn');
  });

  it('marks reviewer wiring unverified when no init() is under the root', async () => {
    write('tools/send_email/definition.yaml', SEND_TOOL);
    write('policy.yaml', 'enableHITL: true\n');
    const report = await runDoctor({ root, env });
    expect(severityOf(report, 'reviewer.unverified')).toBe('warn');
    expect(severityOf(report, 'reviewer.on-hitl-unverified')).toBe('warn');
  });

  it('flags dangerous policy values', async () => {
    write(
      'policy.yaml',
      `allowedDomains: ['*']
       allowedCredentials: ['*']
       allowCommandTools: true
       allowFunctionTools: true
       protectedNamespaces: [other_]
       quarantineRiskLevels: []\n`
    );
    const report = await runDoctor({ root, env });
    expect(severityOf(report, 'config.allowed-domains-wildcard')).toBe('warn');
    expect(severityOf(report, 'config.allowed-credentials-wildcard')).toBe('warn');
    expect(severityOf(report, 'config.allow-command-tools')).toBe('warn');
    expect(severityOf(report, 'config.allow-function-tools')).toBe('warn');
    expect(severityOf(report, 'config.protected-namespaces')).toBe('error');
    expect(severityOf(report, 'config.quarantine-empty')).toBe('warn');
    expect(severityOf(report, 'config.hitl-disabled')).toBe('info');
  });

  it('errors on invalid policy YAML and missing explicit paths', async () => {
    write('policy.yaml', 'allowedDomains: [unclosed\n');
    const report = await runDoctor({
      root,
      env,
      policyPath: 'nope.yaml',
      toolPaths: ['no-tools'],
      auditLogPath: 'no-audit.jsonl',
    });
    expect(severityOf(report, 'config.policy-missing')).toBe('error');
    expect(severityOf(report, 'tools.path-missing')).toBe('error');
    expect(severityOf(report, 'audit.missing')).toBe('error');

    const invalid = await runDoctor({ root, env });
    expect(severityOf(invalid, 'config.policy-parse')).toBe('error');

    write('policy.yaml', 'allowedHttpMethods: [TELEPORT]\n');
    const invalidValue = await runDoctor({ root, env });
    expect(severityOf(invalidValue, 'config.policy-invalid')).toBe('error');
  });

  it('flags invalid, duplicate and opted-out tool definitions', async () => {
    write('tools/bad/definition.yaml', 'name: [unclosed\n');
    write('tools/broken/definition.yaml', 'name: broken\n');
    write('tools/a/definition.yaml', GET_TOOL);
    write('tools/b/definition.yaml', GET_TOOL);
    write(
      'tools/optout/definition.yaml',
      `name: delete_thing
       version: '1.0.0'
       risk: high
       requires_approval: false
       description: Delete
       execution:
         type: http
         method: DELETE
         url: 'not a url'\n`
    );
    write(
      'tools/weird/definition.yaml',
      `name: weird
       version: '1.0.0'
       risk: high
       requires_approval: true
       description: Weird
       execution:
         type: http
         method: PUT
         url: 'https://api.example.com/x'
         headers:
           Authorization: 'Bearer {OTHER_TOKEN}'\n`
    );
    write(
      'policy.yaml',
      'allowedDomains: [api.example.com]\nallowedCredentials: [EXAMPLE_TOKEN]\n'
    );
    const report = await runDoctor({ root, env });
    expect(severityOf(report, 'tools.invalid-yaml')).toBe('error');
    expect(severityOf(report, 'tools.invalid-definition')).toBe('error');
    expect(severityOf(report, 'tools.duplicate-name')).toBe('error');
    expect(severityOf(report, 'tools.approval-opt-out')).toBe('error');
    expect(severityOf(report, 'tools.credential-not-allowed')).toBe('warn');
    expect(severityOf(report, 'tools.method-not-allowed')).toBe('warn');
  });

  it('notes command and function tools against policy', async () => {
    write(
      'tools/run/definition.yaml',
      `name: run_it
       version: '1.0.0'
       risk: high
       requires_approval: true
       description: Run
       execution:
         type: command
         command: 'echo hi'\n`
    );
    write(
      'tools/fn/definition.yaml',
      `name: fn_tool
       version: '1.0.0'
       risk: low
       description: Fn
       execution:
         type: function
         code: './fn.js'\n`
    );
    const report = await runDoctor({ root, env });
    expect(severityOf(report, 'tools.command-tool')).toBe('info');
    expect(severityOf(report, 'tools.function-tool')).toBe('info');
  });

  it('covers miscellaneous config and wiring states', async () => {
    write('policy.yaml', '- just\n- a list\n');
    expect(severityOf(await runDoctor({ root, env }), 'config.policy-parse')).toBe('error');

    write('policy.yaml', 'enableHITL: true\nquarantineRiskLevels: [high, medium]\n');
    write(
      'app.ts',
      'const s = new JsonlFileSink("./x.jsonl"); const m = await MatimoInstance.init({ onHITL: async () => true });'
    );
    fs.mkdirSync(path.join(root, 'node_modules/@matimo'), { recursive: true });
    const report = await runDoctor({
      root,
      env: { ...env, MATIMO_APPROVED_PATTERNS: 'nothing_*' },
    });
    expect(severityOf(report, 'runtime.packages')).toBe('warn');
    expect(severityOf(report, 'config.hitl-threshold-high')).toBeUndefined();
    expect(severityOf(report, 'audit.none-found')).toBe('info');
  });

  describe('audit checks', () => {
    const writeLog = (entries: number): string => {
      const logFile = path.join(root, 'matimo-audit.jsonl');
      const sink = new JsonlFileSink(logFile);
      for (let i = 0; i < entries; i++) {
        sink.write({
          type: 'tool:execution_denied',
          toolName: `t${i}`,
          reason: 'demo',
          timestamp: '2026-09-30T00:00:00.000Z',
        });
      }
      // JsonlFileSink now anchors every entry; remove the anchor so each
      // scenario below starts from a legacy unanchored log and installs
      // exactly the anchor it wants to test.
      fs.rmSync(`${logFile}.anchor.json`, { force: true });
      return logFile;
    };
    const anchorFor = (logFile: string, entries?: number) => {
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      write(
        'matimo-audit.jsonl.anchor.json',
        JSON.stringify({ version: 1, entries: entries ?? lines.length, headHash: last.hash })
      );
    };

    it('warns when the log is unanchored', async () => {
      writeLog(2);
      const report = await runDoctor({ root, env });
      expect(severityOf(report, 'audit.valid')).toBe('pass');
      expect(severityOf(report, 'audit.unanchored')).toBe('warn');
    });

    it('errors on a truncated log', async () => {
      const logFile = writeLog(3);
      anchorFor(logFile);
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      fs.writeFileSync(logFile, lines.slice(0, 1).join('\n') + '\n');
      const report = await runDoctor({ root, env });
      expect(severityOf(report, 'audit.truncated')).toBe('error');
    });

    it('errors on anchor mismatch and malformed anchors, warns when ahead', async () => {
      const logFile = writeLog(2);
      write(
        'matimo-audit.jsonl.anchor.json',
        JSON.stringify({ version: 1, entries: 2, headHash: 'a'.repeat(64) })
      );
      expect(severityOf(await runDoctor({ root, env }), 'audit.anchor-mismatch')).toBe('error');

      write('matimo-audit.jsonl.anchor.json', 'not json');
      expect(severityOf(await runDoctor({ root, env }), 'audit.anchor-malformed')).toBe('error');

      write('matimo-audit.jsonl.anchor.json', JSON.stringify({ entries: 'x' }));
      expect(severityOf(await runDoctor({ root, env }), 'audit.anchor-malformed')).toBe('error');

      anchorFor(logFile, 1);
      expect(severityOf(await runDoctor({ root, env }), 'audit.ahead-of-anchor')).toBe('warn');
    });

    it('warns when a signed anchor cannot be verified here', async () => {
      const logFile = writeLog(1);
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      const last = JSON.parse(lines[0]);
      write(
        'matimo-audit.jsonl.anchor.json',
        JSON.stringify({
          version: 1,
          entries: 1,
          headHash: last.hash,
          signature: 'b'.repeat(64),
        })
      );
      const report = await runDoctor({ root, env });
      expect(severityOf(report, 'audit.anchor-signed-unverified')).toBe('warn');
    });

    it('errors on a tampered chain', async () => {
      const logFile = writeLog(2);
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      lines[0] = lines[0].replace('"toolName":"t0"', '"toolName":"evil"');
      fs.writeFileSync(logFile, lines.join('\n') + '\n');
      const report = await runDoctor({ root, env });
      expect(severityOf(report, 'audit.invalid')).toBe('error');
    });
  });

  describe('arguments and command', () => {
    it('parses flags', () => {
      expect(
        parseDoctorArgs([
          '--root',
          'app',
          '--policy',
          'p.yaml',
          '--tools',
          't1',
          '--tools',
          't2',
          '--audit-log',
          'a.jsonl',
          '--strict',
          '--json',
        ])
      ).toEqual({
        root: 'app',
        policyPath: 'p.yaml',
        toolPaths: ['t1', 't2'],
        auditLogPath: 'a.jsonl',
        strict: true,
        json: true,
      });
      expect(parseDoctorArgs(['--help']).help).toBe(true);
      expect(() => parseDoctorArgs(['--bogus'])).toThrow(/unknown option/);
      expect(() => parseDoctorArgs(['--root'])).toThrow(/needs a value/);
    });

    it('prints help, JSON, and exits 1/2 appropriately', async () => {
      const info = jest.spyOn(console, 'info').mockImplementation();
      const error = jest.spyOn(console, 'error').mockImplementation();
      const exit = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`exit:${code}`);
      }) as never);
      try {
        await doctorCommand(['--help']);
        expect(info.mock.calls.flat().join('\n')).toContain('matimo doctor');

        healthyProject();
        process.env.MATIMO_APPROVAL_SECRET = env.MATIMO_APPROVAL_SECRET;
        process.env.EXAMPLE_TOKEN = env.EXAMPLE_TOKEN;
        await doctorCommand(['--root', root, '--json']);
        const parsed = JSON.parse(info.mock.calls.at(-1)?.[0] as string) as DoctorReport;
        expect(parsed.ok).toBe(true);

        await expect(doctorCommand(['--bogus'])).rejects.toThrow('exit:2');
        expect(error).toHaveBeenCalled();

        fs.rmSync(path.join(root, 'policy.yaml'));
        write('policy.yaml', 'protectedNamespaces: [other_]\n');
        await expect(doctorCommand(['--root', root])).rejects.toThrow('exit:1');
      } finally {
        delete process.env.MATIMO_APPROVAL_SECRET;
        delete process.env.EXAMPLE_TOKEN;
        info.mockRestore();
        error.mockRestore();
        exit.mockRestore();
      }
    });
  });
});
