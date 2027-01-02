import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseSimulateArgs, simulateCommand } from '../../../src/commands/simulate';

const CALLS = [
  {
    tool: {
      name: 'get_post',
      version: '1.0.0',
      description: 'read',
      execution: { type: 'http', method: 'GET', url: 'https://api.example.com/posts/1' },
    },
    recordedDecision: 'would_allow',
  },
  {
    tool: {
      name: 'create_refund',
      version: '1.0.0',
      description: 'refund',
      requires_approval: true,
      execution: { type: 'http', method: 'POST', url: 'https://api.example.com/refunds' },
    },
    recordedDecision: 'would_allow',
  },
];

describe('matimo simulate', () => {
  let dir: string;
  let info: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-simulate-'));
    info = jest.spyOn(console, 'info').mockImplementation();
    error = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    info.mockRestore();
    error.mockRestore();
  });

  function write(name: string, content: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
  }

  it('parses arguments and rejects bad usage', () => {
    expect(parseSimulateArgs(['--calls', 'c.jsonl', '--json'])).toMatchObject({
      calls: 'c.jsonl',
      json: true,
      help: false,
    });
    expect(parseSimulateArgs(['--help']).help).toBe(true);
    expect(() => parseSimulateArgs([])).toThrow('Missing required --calls <file>');
    expect(() => parseSimulateArgs(['--calls'])).toThrow('Missing value for --calls');
    expect(() => parseSimulateArgs(['--calls', '--json'])).toThrow('Missing value for --calls');
    expect(() => parseSimulateArgs(['--nope'])).toThrow('Unknown argument: --nope');
  });

  it('prints help and usage errors with the right exit codes', async () => {
    await expect(simulateCommand(['--help'])).resolves.toBe(0);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Usage: matimo simulate'));
    await expect(simulateCommand([])).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Missing required --calls'));
  });

  it('replays recorded calls and reports the diff', async () => {
    const calls = write('calls.jsonl', CALLS.map((c) => JSON.stringify(c)).join('\n'));
    await expect(simulateCommand(['--calls', calls])).resolves.toBe(0);
    const output = info.mock.calls.map((c) => c[0] as string).join('\n');
    expect(output).toContain('would_allow 1, would_require_approval 1');
    expect(output).toContain('changed 1');
    await expect(simulateCommand(['--calls', calls, '--fail-on-change'])).resolves.toBe(2);
  });

  it('prints JSON with --json and applies a candidate policy file', async () => {
    const calls = write('calls.json', JSON.stringify(CALLS));
    const policy = write('policy.yaml', 'enableHITL: true\nquarantineRiskLevels: [low]\n');
    await expect(simulateCommand(['--calls', calls, '--policy', policy, '--json'])).resolves.toBe(
      0
    );
    const report = JSON.parse(info.mock.calls[0][0] as string) as {
      summary: Record<string, number>;
      results: Array<{ gate: string }>;
    };
    // HITL at low quarantines even the read.
    expect(report.summary.would_require_approval).toBe(2);
    expect(report.results[0].gate).toBe('hitl');
  });

  it('replays an audit log against a tools file', async () => {
    const audit = write(
      'audit.jsonl',
      JSON.stringify({
        seq: 1,
        prevHash: 'genesis',
        hash: 'h1',
        event: { type: 'tool:executed', toolName: 'get_post', timestamp: '2027-01-01T00:00:00Z' },
      })
    );
    const tools = write('tools.json', JSON.stringify([CALLS[0].tool]));
    await expect(simulateCommand(['--calls', audit, '--tools', tools])).resolves.toBe(0);
    expect(info.mock.calls[0][0]).toContain('would_allow 1');
  });

  it('supports --scan-all-params', async () => {
    const calls = write(
      'calls.json',
      JSON.stringify([{ tool: CALLS[0].tool, params: { note: 'DELETE everything' } }])
    );
    await expect(simulateCommand(['--calls', calls, '--scan-all-params'])).resolves.toBe(0);
    expect(info.mock.calls[0][0]).toContain('would_require_approval 1');
  });

  it('exits 1 on missing or malformed files', async () => {
    await expect(simulateCommand(['--calls', path.join(dir, 'missing.jsonl')])).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Cannot read calls file'));
    const bad = write('bad.jsonl', 'not json');
    await expect(simulateCommand(['--calls', bad])).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Invalid JSON'));
    const calls = write('calls.json', JSON.stringify(CALLS));
    await expect(
      simulateCommand(['--calls', calls, '--policy', path.join(dir, 'missing.yaml')])
    ).resolves.toBe(1);
  });
});
