/**
 * Which MatimoInstance is running the current tool, so that it can own background processes.
 * Kept out of the tool context, which custom tools receive.
 *
 * Mirrors: the instance id on FunctionToolContext in the Python SDK.
 */

import { AsyncLocalStorage } from 'async_hooks';

const executingInstance = new AsyncLocalStorage<string>();

export function runAsInstance<T>(instanceId: string, run: () => T): T {
  return executingInstance.run(instanceId, run);
}

export function currentInstanceId(): string | undefined {
  return executingInstance.getStore();
}
