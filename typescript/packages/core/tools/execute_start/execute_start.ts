/**
 * Execute Start Tool - start a command in the background, without a shell.
 * Mirrors: python/packages/core/src/matimo/tools/execute_start/execute_start.py
 */

import fs from 'fs';
import {
  MatimoError,
  ErrorCode,
  detectCommandInjection,
  splitCommand,
  startProcess,
  resolveToolPath,
  DEFAULT_LIFETIME_MS,
  MAX_LIFETIME_MS,
  currentInstanceId,
  type FunctionToolContext,
  type ProcessOwner,
} from '@matimo/core/runtime';

interface Params {
  command: string;
  args?: string[];
  cwd?: string;
  timeout?: number;
}

function invalid(message: string, reason: string): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, { reason });
}

/** Who may see the process: this instance, and this agent when the call names one. */
function owner(context?: FunctionToolContext): ProcessOwner {
  return {
    instanceId: currentInstanceId() ?? '',
    ...(context?.policyContext?.agentId && { agentId: context.policyContext.agentId }),
  };
}

export default async function executeStartTool(params: Params, context?: FunctionToolContext) {
  const { command, args = [], cwd, timeout = DEFAULT_LIFETIME_MS } = params;
  const startTime = Date.now();

  if (!command || command.trim().length === 0) {
    throw invalid('Command required', 'No command provided');
  }
  if (detectCommandInjection(command)) {
    throw invalid(
      'Command injection detected',
      'Command contains potentially dangerous shell metacharacters'
    );
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    throw invalid('Invalid args', 'args must be an array of strings');
  }
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_LIFETIME_MS) {
    throw invalid('Invalid timeout', `timeout must be between 1 and ${MAX_LIFETIME_MS} ms`);
  }
  const argv = [...splitCommand(command), ...args];
  if (argv.length === 0) {
    throw invalid('Command required', 'No command provided');
  }

  const directory = cwd ? resolveToolPath(cwd) : undefined;
  if (directory && !fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new MatimoError('Directory not found', ErrorCode.FILE_NOT_FOUND, { directory });
  }

  const started = await startProcess(owner(context), argv, {
    cwd: directory,
    lifetimeMs: timeout,
  });
  return { success: true, ...started, command, duration: Date.now() - startTime };
}
