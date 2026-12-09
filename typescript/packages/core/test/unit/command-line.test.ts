/**
 * Program paths with spaces. Keep in step with python/packages/core/tests/unit/test_command_line.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { commandArgv } from '../../src/executors/command-line';
import executeCommand from '../../tools/execute/execute';
import executeStart from '../../tools/execute_start/execute_start';
import executeOutput from '../../tools/execute_output/execute_output';
import { runAsInstance } from '../../src/executors/executing-instance';
import { stopInstanceProcesses } from '../../src/executors/process-registry';

describe('a program path that contains spaces', () => {
  let dir: string;
  let program: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo space '));
    program = path.join(dir, path.basename(process.execPath));
    // A Windows symlink needs extra rights, so copy there.
    if (process.platform === 'win32') fs.copyFileSync(process.execPath, program);
    else fs.symlinkSync(process.execPath, program);
  });

  afterAll(async () => {
    await stopInstanceProcesses('spaces');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('is the program when args are given', () => {
    expect(commandArgv(program, ['--version'])).toEqual([program, '--version']);
  });

  it('can still be quoted, with or without args', () => {
    expect(commandArgv(`"${program}"`)).toEqual([program]);
    expect(commandArgv(`"${program}" -v`, ['x'])).toEqual([program, '-v', 'x']);
  });

  it('is split as before without args, or when it is not an existing file', () => {
    expect(commandArgv(program).length).toBeGreaterThan(1);
    expect(commandArgv(`${program} -v`, ['x']).slice(-2)).toEqual(['-v', 'x']);
    expect(commandArgv(`${program}-missing`, ['x']).length).toBeGreaterThan(2);
    expect(commandArgv(dir, ['x']).length).toBeGreaterThan(2);
    expect(commandArgv('node server.js', ['x'])).toEqual(['node', 'server.js', 'x']);
  });

  it('runs with execute', async () => {
    const result = await executeCommand({ command: program, args: ['-e', 'console.log("ran")'] });
    expect(result).toMatchObject({ success: true, stdout: 'ran' });
  });

  it('runs with execute_start', async () => {
    await runAsInstance('spaces', async () => {
      const { processId } = await executeStart({
        command: program,
        args: ['-e', 'console.log("ran")'],
      });
      const deadline = Date.now() + 15000;
      let output = await executeOutput({ processId });
      while (output.running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        output = await executeOutput({ processId });
      }
      expect(output.stdout.trim()).toBe('ran');
    });
  });
});
