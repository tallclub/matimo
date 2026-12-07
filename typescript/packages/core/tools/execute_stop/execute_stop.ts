/**
 * Execute Stop Tool - stop a background command and anything it started.
 * Mirrors: python/packages/core/src/matimo/tools/execute_stop/execute_stop.py
 */

import {
  MatimoError,
  ErrorCode,
  stopProcess,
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

export default async function executeStopTool(
  params: { processId: string },
  context?: FunctionToolContext
) {
  if (!params.processId) {
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'processId is required',
    });
  }
  return { success: true, ...(await stopProcess(owner(context), params.processId)) };
}
