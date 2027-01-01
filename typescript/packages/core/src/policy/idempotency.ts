/**
 * Idempotency keys for tool execution: a retry with the same key and the
 * same params returns the first call's result instead of executing
 * again; a concurrent duplicate shares the in-flight call. The same key
 * with different params is a conflict, never a silent second execution.
 *
 * ```ts
 * await matimo.execute('charge_card', { amount: 42 }, { idempotencyKey: 'order-7' });
 * await matimo.execute('charge_card', { amount: 42 }, { idempotencyKey: 'order-7' });
 * // second call replays the first result; the tool ran once
 * ```
 *
 * Only successful results are cached: a call that throws or reports
 * `{ success: false }` frees its key,
 * so a genuine retry can proceed (a tool that failed after a side effect
 * is the tool author's problem to make safe — document it in the tool).
 * A replay skips approval: the first call already asked. Records are
 * in-memory with a TTL; idempotency does not survive a restart.
 *
 * Keys are scoped to the calling principal (see `idempotencyPrincipal`):
 * the same key presented by a different agent / tenant / credential set
 * is a different record, so one caller can never replay — or learn —
 * another caller's result, and never inherits its approval. Within a
 * principal's scope the params fingerprint still binds the key: same
 * key + different params is a conflict, not a second execution.
 *
 * Mirrors policy/idempotency.py; both assert
 * conformance/policy/delegation-idempotency.json.
 */

import { createHash } from 'crypto';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import { canonicalJson } from './audit-sink.js';
import type { PolicyContext } from './types.js';

/** Stable fingerprint of call params: SHA-256 of canonical JSON. */
export function paramsFingerprint(params: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(params)).digest('hex');
}

/** Metadata keys that identify a principal (stable across retries). */
const PRINCIPAL_METADATA_KEYS = [
  'delegationId',
  'delegation_id',
  'userId',
  'user_id',
  'tenantId',
  'tenant_id',
  'principalId',
  'principal_id',
  'accountId',
  'account_id',
  'subjectId',
  'subject_id',
] as const;

/**
 * Opaque scope for an idempotency key: SHA-256 over the caller's
 * identity (agent, roles, environment, identity metadata such as the
 * delegation id) and a hash of any per-call credentials. Two callers
 * that differ in any of these never share a record; credential values
 * themselves are never stored, only their hash inside this scope.
 * A context-less host call scopes to a fixed anonymous principal,
 * distinct from every named caller.
 */
export function idempotencyPrincipal(
  context?: PolicyContext,
  credentials?: Record<string, string>
): string {
  const metadata: Record<string, unknown> = {};
  for (const key of PRINCIPAL_METADATA_KEYS) {
    const value = context?.metadata?.[key];
    if (value !== undefined) metadata[key] = value;
  }
  const identity = {
    agentId: context?.agentId ?? null,
    roles: [...(context?.roles ?? [])].sort(),
    environment: context?.environment ?? null,
    metadata,
    credentialsHash:
      credentials && Object.keys(credentials).length > 0
        ? createHash('sha256').update(canonicalJson(credentials)).digest('hex')
        : null,
  };
  return createHash('sha256').update(canonicalJson(identity)).digest('hex');
}

interface IdempotencyEntry {
  fingerprint: string;
  promise: Promise<unknown>;
  settled: boolean;
  expiresAt: number;
}

/**
 * In-memory idempotency store. `run()` executes at most once per
 * (tool, key, params) within the TTL; duplicates replay or share.
 */
export class IdempotencyStore {
  readonly #entries = new Map<string, IdempotencyEntry>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;

  constructor(ttlSeconds: number = 3600, maxEntries: number = 10000) {
    this.#ttlMs = ttlSeconds * 1000;
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * Run `fn` once for (principal, toolName, key). Returns the result and
   * whether it was a replay/share of an earlier call by the SAME
   * principal. Throws IDEMPOTENCY_CONFLICT when that principal already
   * used the key with different params (params-hash mismatch).
   */
  async run(
    toolName: string,
    key: string,
    params: Record<string, unknown>,
    fn: () => Promise<unknown>,
    principal: string = idempotencyPrincipal()
  ): Promise<{ result: unknown; replayed: boolean }> {
    if (!key) {
      throw new MatimoError('idempotencyKey must be non-empty', ErrorCode.INVALID_PARAMETER, {
        toolName,
      });
    }
    const storeKey = `${principal}\0${toolName}\0${key}`;
    const fingerprint = paramsFingerprint(params);
    const now = Date.now();
    const existing = this.#entries.get(storeKey);
    if (existing && existing.expiresAt > now) {
      if (existing.fingerprint !== fingerprint) {
        throw new MatimoError(
          `Idempotency key '${key}' for '${toolName}' was already used with different params`,
          ErrorCode.IDEMPOTENCY_CONFLICT,
          { toolName, idempotencyKey: key }
        );
      }
      return { result: await existing.promise, replayed: true };
    }
    if (existing) this.#entries.delete(storeKey);

    const entry: IdempotencyEntry = {
      fingerprint,
      // Assigned below before any await can observe the entry.
      promise: undefined as unknown as Promise<unknown>,
      settled: false,
      expiresAt: now + this.#ttlMs,
    };
    entry.promise = (async () => {
      try {
        const result = await fn();
        entry.settled = true;
        if (
          typeof result === 'object' &&
          result !== null &&
          (result as { success?: unknown }).success === false
        ) {
          // A reported failure frees the key too, like a thrown one.
          if (this.#entries.get(storeKey) === entry) this.#entries.delete(storeKey);
        }
        return result;
      } catch (error) {
        // Failures free the key: a retry is a new attempt, not a replay.
        if (this.#entries.get(storeKey) === entry) this.#entries.delete(storeKey);
        throw error;
      }
    })();
    this.#entries.set(storeKey, entry);
    this.#evict();
    return { result: await entry.promise, replayed: false };
  }

  /** FIFO-evict settled entries beyond the cap; in-flight entries stay. */
  #evict(): void {
    if (this.#entries.size <= this.#maxEntries) return;
    for (const [storeKey, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries) break;
      if (entry.settled) this.#entries.delete(storeKey);
    }
  }
}
