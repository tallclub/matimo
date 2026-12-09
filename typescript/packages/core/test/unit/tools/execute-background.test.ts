/**
 * execute_start, execute_output and execute_stop.
 * Keep in step with python/packages/core/tests/unit/test_execute_background.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../../src/matimo-instance';
import { ErrorCode } from '../../../src/errors/matimo-error';
import {
  MAX_RUNNING,
  MAX_LIFETIME_MS,
  stopInstanceProcesses,
} from '../../../src/executors/process-registry';
import { runAsInstance } from '../../../src/executors/executing-instance';
import executeStart from '../../../tools/execute_start/execute_start';
import executeOutput from '../../../tools/execute_output/execute_output';
import executeStop from '../../../tools/execute_stop/execute_stop';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });
const FAILED = expect.objectContaining({ code: ErrorCode.EXECUTION_FAILED });
const NODE = `"${process.execPath}"`;
const ME = { instanceId: 'test-instance' };

/** Call a tool the way an instance does. */
function as<P, R>(
  tool: (params: P, context?: { policyContext?: { agentId: string } }) => Promise<R>
) {
  return (params: P, caller: { instanceId: string; agentId?: string }): Promise<R> =>
    runAsInstance(caller.instanceId, () =>
      tool(params, caller.agentId ? { policyContext: { agentId: caller.agentId } } : undefined)
    );
}

const startTool = as(executeStart);
const outputTool = as(executeOutput);
const stopTool = as(executeStop);
const FOREVER = 'setInterval(() => {}, 1000)';

const start = (script: string, extra: Record<string, unknown> = {}) =>
  startTool({ command: NODE, args: ['-e', script], ...extra }, ME);

async function until<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15000;
  for (;;) {
    const value = read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Read until the process has finished. */
async function finished(processId: string) {
  let latest = await outputTool({ processId }, ME);
  const deadline = Date.now() + 15000;
  while (latest.running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    latest = await outputTool({ processId }, ME);
  }
  return latest;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await stopInstanceProcesses(ME.instanceId);
}, 30000);

describe('background commands', () => {
  it('returns at once, then reports output and exit code', async () => {
    const started = await start(
      'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3'
    );
    expect(started).toMatchObject({ success: true });
    const result = await finished(started.processId);
    expect(result).toMatchObject({
      running: false,
      exitCode: 3,
      timedOut: false,
      stdout: 'out',
      stderr: 'err',
      next: 6,
      more: false,
      truncated: false,
    });
  });

  it('returns only new output after since', async () => {
    const { processId } = await start('process.stdout.write("abcdef")');
    await finished(processId);
    expect((await outputTool({ processId, since: 4 }, ME)).stdout).toBe('ef');
    expect(await outputTool({ processId, since: 6 }, ME)).toMatchObject({ stdout: '', next: 6 });
  });

  it('hands out large output in pieces and drops the oldest', async () => {
    const { processId } = await start('process.stdout.write("x".repeat(1_500_000))');
    const first = await finished(processId);
    expect(first.stdout.length).toBe(100_000);
    expect(first).toMatchObject({ more: true, truncated: true });
    expect(first.next).toBeGreaterThan(100_000);
  });

  it('stops a process and whatever it started', async () => {
    const script =
      'const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });' +
      'console.log(c.pid); setInterval(() => {}, 1000)';
    const { processId, pid } = await start(script);
    let child = 0;
    const deadline = Date.now() + 15000;
    while (!child && Date.now() < deadline) {
      child = Number((await outputTool({ processId }, ME)).stdout.trim());
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(alive(child)).toBe(true);

    const result = await stopTool({ processId }, ME);

    expect(result).toMatchObject({ stopped: true, running: false, exitCode: -1 });
    expect(
      await until(
        () => alive(pid) || alive(child),
        (any) => !any
      )
    ).toBe(false);
    expect(await stopTool({ processId }, ME)).toMatchObject({ stopped: false });
  });

  it('stops a process at its maximum lifetime', async () => {
    const { processId } = await start(FOREVER, { timeout: 200 });
    expect(await finished(processId)).toMatchObject({
      running: false,
      timedOut: true,
      exitCode: -1,
    });
  });

  it('limits how many can run at once', async () => {
    for (let i = 0; i < MAX_RUNNING; i++) await start(FOREVER);
    await expect(start(FOREVER)).rejects.toThrow(FAILED);
  });

  it.each([
    ['another instance', { instanceId: 'other' }],
    ['another agent', { instanceId: ME.instanceId, agentId: 'b' }],
  ])('hides a process from %s', async (_name, other) => {
    const { processId } = await start(FOREVER);
    await expect(outputTool({ processId }, other)).rejects.toThrow(INVALID);
    await expect(stopTool({ processId }, other)).rejects.toThrow(INVALID);
    expect((await outputTool({ processId }, ME)).running).toBe(true);
  });

  it.each([
    ['no command', { command: '  ' }],
    ['shell syntax', { command: 'node a.js && node b.js' }],
    ['args that are not strings', { command: 'node', args: [1] as unknown as string[] }],
    ['a zero timeout', { command: 'node', timeout: 0 }],
    ['a timeout over an hour', { command: 'node', timeout: MAX_LIFETIME_MS + 1 }],
  ])('rejects %s', async (_name, params) => {
    await expect(startTool(params, ME)).rejects.toThrow(INVALID);
  });

  it('reports a program that does not exist', async () => {
    await expect(startTool({ command: 'matimo-no-such-program' }, ME)).rejects.toThrow(FAILED);
  });

  it('reports a missing working directory', async () => {
    await expect(
      startTool({ command: NODE, cwd: path.join(os.tmpdir(), 'matimo-nope') }, ME)
    ).rejects.toThrow(expect.objectContaining({ code: ErrorCode.FILE_NOT_FOUND }));
  });

  it('needs a processId and a valid since', async () => {
    await expect(outputTool({ processId: '' }, ME)).rejects.toThrow(INVALID);
    await expect(stopTool({ processId: '' }, ME)).rejects.toThrow(INVALID);
    const { processId } = await start(FOREVER);
    await expect(outputTool({ processId, since: -1 }, ME)).rejects.toThrow(INVALID);
  });
});

describe('background commands through a MatimoInstance', () => {
  const tools = path.join(__dirname, '../../../tools');

  it('belongs to the instance and stops when it closes', async () => {
    const approve = async () => true;
    const owner = await MatimoInstance.init({ toolPaths: [tools], onApproval: approve });
    const other = await MatimoInstance.init({ toolPaths: [tools], onApproval: approve });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-bg-'));

    const started = (await owner.execute('execute_start', {
      command: NODE,
      args: ['-e', FOREVER],
      cwd: dir,
    })) as { processId: string; pid: number };
    const mine = (await owner.execute('execute_output', { processId: started.processId })) as {
      running: boolean;
    };
    expect(mine.running).toBe(true);
    const theirs = (await other.execute('execute_output', { processId: started.processId })) as {
      success: boolean;
      code: string;
    };
    expect(theirs).toMatchObject({ success: false, code: ErrorCode.INVALID_PARAMETER });

    await other.close();
    expect(alive(started.pid)).toBe(true);
    await owner.close();
    expect(
      await until(
        () => alive(started.pid),
        (up) => !up
      )
    ).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});
