/**
 * Execute Output Tool - read the output and state of a background command.
 * Mirrors: python/packages/core/src/matimo/tools/execute_output/execute_output.py
 */

import {
  MatimoError,
  ErrorCode,
  readProcess,
  currentInstanceId,
  type FunctionToolContext,
  type ProcessOwner,
} from '@matimo/core/runtime';

/** Who may see the process: this instance, and this agent when the call names one. */
function owner(context?: FunctionToolContext): ProcessOwner {
  return {
    instanceId: currentInstanceId() ?? '',
    ...(context?.policyContext?.agentId && { agentId: context.policyContext.agentId }),
  };
}

export default async function executeOutputTool(
  params: { processId: string; since?: number },
  context?: FunctionToolContext
) {
  if (!params.processId) {
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'processId is required',
    });
  }
  return { success: true, ...readProcess(owner(context), params.processId, params.since ?? 0) };
}
