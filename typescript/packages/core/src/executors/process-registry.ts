/**
 * Background processes started by the execute_start tool.
 *
 * A process belongs to the Matimo instance that started it, and to the agentId of that call
 * when there is one. Nobody else can read or stop it. Processes are stopped by their maximum
 * lifetime, by execute_stop, by MatimoInstance.close() and when the host process exits.
 *
 * Mirrors: python/packages/core/src/matimo/executors/process_registry.py
 */

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';

export const DEFAULT_LIFETIME_MS = 10 * 60 * 1000;
export const MAX_LIFETIME_MS = 60 * 60 * 1000;
export const MAX_RUNNING = 8;
const MAX_FINISHED = 32;
/** Characters of output kept per process; older output is dropped. */
export const MAX_BUFFERED = 1_000_000;
/** Characters returned by one read. */
export const MAX_PER_READ = 100_000;
/** How long to wait for the rest of the output once a process has exited. */
const DRAIN_MS = 1000;

export interface ProcessOwner {
  instanceId: string;
  agentId?: string;
}

export interface ProcessOutput {
  processId: string;
  running: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  next: number;
  more: boolean;
  truncated: boolean;
}

type Stream = 'stdout' | 'stderr';

interface Chunk {
  start: number;
  stream: Stream;
  text: string;
}

interface Entry {
  id: string;
  owner: ProcessOwner;
  child: ChildProcess;
  chunks: Chunk[];
  length: number;
  running: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** We ended it, so whatever code the system gave it means nothing. */
  killed: boolean;
  done: Promise<void>;
}

const entries = new Map<string, Entry>();
let exitHookInstalled = false;

/**
 * Stop a process together with anything it started. `blocking` is for the exit hook, where
 * nothing asynchronous runs any more.
 */
function killTree(child: ChildProcess, blocking = false): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) {
      const args = ['/PID', String(child.pid), '/T', '/F'];
      if (blocking) {
        spawnSync('taskkill', args, { windowsHide: true });
      } else {
        spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' }).on('error', () => {
          child.kill();
        });
      }
    }
    return;
  }
  try {
    // The child leads its own process group (detached), so this reaches its children too.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function end(entry: Entry): void {
  if (entry.child.exitCode === null && entry.child.signalCode === null) entry.killed = true;
  killTree(entry.child);
}

function append(entry: Entry, stream: Stream, text: string): void {
  entry.chunks.push({ start: entry.length, stream, text });
  entry.length += text.length;
  while (entry.chunks.length > 1 && entry.length - entry.chunks[0].start > MAX_BUFFERED) {
    entry.chunks.shift();
  }
}

function forgetOldFinished(instanceId: string): void {
  const finished = [...entries.values()].filter(
    (e) => !e.running && e.owner.instanceId === instanceId
  );
  for (const entry of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) {
    entries.delete(entry.id);
  }
}

function find(owner: ProcessOwner, processId: string): Entry {
  const entry = entries.get(processId);
  if (
    !entry ||
    entry.owner.instanceId !== owner.instanceId ||
    entry.owner.agentId !== owner.agentId
  ) {
    // The same answer for "never existed" and "belongs to someone else".
    throw new MatimoError('Unknown processId', ErrorCode.INVALID_PARAMETER, { processId });
  }
  return entry;
}

export async function startProcess(
  owner: ProcessOwner,
  argv: string[],
  options: { cwd?: string; lifetimeMs: number }
): Promise<{ processId: string; pid: number }> {
  const running = [...entries.values()].filter(
    (e) => e.running && e.owner.instanceId === owner.instanceId
  );
  if (running.length >= MAX_RUNNING) {
    throw new MatimoError('Too many background processes', ErrorCode.EXECUTION_FAILED, {
      reason: `at most ${MAX_RUNNING} can run at once; stop one first`,
    });
  }

  const failed = (reason: string): MatimoError =>
    new MatimoError('Could not start command', ErrorCode.EXECUTION_FAILED, { reason });

  const [file, ...args] = argv;
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    throw failed((error as Error).message);
  }

  let finish: () => void = () => {};
  const entry: Entry = {
    id: randomUUID(),
    owner,
    child,
    chunks: [],
    length: 0,
    running: true,
    exitCode: null,
    timedOut: false,
    killed: false,
    done: new Promise<void>((resolve) => {
      finish = resolve;
    }),
  };

  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream]?.setEncoding('utf8');
    child[stream]?.on('data', (text: string) => append(entry, stream, text));
  }

  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => reject(failed(error.message)));
  });
  child.on('error', () => {});

  const lifetime = setTimeout(() => {
    entry.timedOut = true;
    end(entry);
  }, options.lifetimeMs);
  lifetime.unref();

  const settle = (): void => {
    if (!entry.running) return;
    clearTimeout(lifetime);
    entry.running = false;
    // A process ended by us, or by a signal, has no exit code of its own.
    entry.exitCode = entry.killed ? -1 : (child.exitCode ?? -1);
    finish();
    forgetOldFinished(owner.instanceId);
  };
  child.once('close', settle);
  // 'close' waits for every holder of the pipes, which may outlive the process itself.
  child.once('exit', () => setTimeout(settle, DRAIN_MS).unref());

  entries.set(entry.id, entry);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const e of entries.values()) if (e.running) killTree(e.child, true);
    });
  }
  return { processId: entry.id, pid: child.pid as number };
}

export function readProcess(owner: ProcessOwner, processId: string, since = 0): ProcessOutput {
  const entry = find(owner, processId);
  if (!Number.isInteger(since) || since < 0) {
    throw new MatimoError('Invalid since', ErrorCode.INVALID_PARAMETER, {
      reason: 'since must be 0 or the next value from an earlier read',
    });
  }

  const earliest = entry.chunks[0]?.start ?? entry.length;
  const from = Math.min(Math.max(since, earliest), entry.length);
  const to = Math.min(entry.length, from + MAX_PER_READ);
  const text: Record<Stream, string> = { stdout: '', stderr: '' };
  for (const chunk of entry.chunks) {
    const start = Math.max(from, chunk.start);
    const end = Math.min(to, chunk.start + chunk.text.length);
    if (start < end) {
      text[chunk.stream] += chunk.text.slice(start - chunk.start, end - chunk.start);
    }
  }

  return {
    processId,
    running: entry.running,
    exitCode: entry.exitCode,
    timedOut: entry.timedOut,
    stdout: text.stdout,
    stderr: text.stderr,
    next: to,
    more: to < entry.length,
    truncated: since < earliest,
  };
}

export async function stopProcess(
  owner: ProcessOwner,
  processId: string
): Promise<{ processId: string; stopped: boolean; running: boolean; exitCode: number | null }> {
  const entry = find(owner, processId);
  const stopped = entry.running;
  if (stopped) {
    end(entry);
    await entry.done;
  }
  return { processId, stopped, running: entry.running, exitCode: entry.exitCode };
}

/** Stop and forget every process that belongs to one Matimo instance. */
export async function stopInstanceProcesses(instanceId: string): Promise<void> {
  const owned = [...entries.values()].filter((e) => e.owner.instanceId === instanceId);
  await Promise.all(
    owned.map(async (entry) => {
      if (entry.running) {
        end(entry);
        await entry.done;
      }
      entries.delete(entry.id);
    })
  );
}
