/**
 * Async approval: submit a call now, a human decides later, resume once.
 *
 * The synchronous `onApproval` callback blocks the agent while a human
 * decides. This store decouples the three moments:
 *
 *   const { approvalId, token, expiresAt } =
 *     matimo.requestAsyncApproval('refund_create', params, { ttlSeconds: 3600 });
 *   // ... agent parks, human is notified out-of-band ...
 *   matimo.approveAsyncApproval(approvalId, token, { approver: 'ops-lead' });
 *   const result = await matimo.resumeAsyncApproval(approvalId, token);
 *
 * Security properties:
 * - The token is returned once; only its SHA-256 hash is stored, so a
 *   leaked snapshot does not leak usable tokens.
 * - The approval is bound to the exact params (canonical-JSON hash);
 *   resuming with different params is refused, and the stored params
 *   are re-hashed on consume/import so edited params never execute.
 * - Single-use: resume consumes the approval before executing, so a
 *   failed execution cannot be replayed with the same token. Snapshot
 *   import merges monotonically — re-importing an older snapshot can
 *   never revive a consumed/denied/expired approval.
 * - Expiry bounds both the decision and the resume.
 * - Self-approval is refused when the requester (`context.agentId`) and
 *   the approver are the same identity. When a named approver was
 *   requested, only that exact identity may decide.
 * - Snapshots are tamper-evident: version 2, HMAC-SHA256 signed with
 *   the store's snapshot secret. Unsigned, legacy (v1), or tampered
 *   snapshots are rejected on import.
 *
 * The store is in-memory per instance. Hosts that need approvals to
 * survive a restart can persist `exportSnapshot()` and restore it with
 * `importSnapshot()` — snapshots contain params, so store them like the
 * call itself; tokens are hashes only. Restart restore requires a
 * stable secret: set `approvalSecret` (or `MATIMO_APPROVAL_SECRET`) on
 * the instance, otherwise an ephemeral per-store secret is generated
 * and snapshots only verify within that store's lifetime.
 *
 * LIMITS (host responsibilities, not enforced here):
 * - The approver is a caller-supplied name string. Matimo does NOT
 *   authenticate it: named-approver and self-approval checks are string
 *   comparisons only, and the token is returned to the requester. The
 *   host must verify the approver's authenticated identity itself and
 *   must never expose approve/deny to the requesting agent.
 * - Snapshot monotonicity protects only an instance that already knows
 *   the consumed/denied/expired state. A fresh instance importing an
 *   older (pre-resume) approved snapshot WILL replay the call if the
 *   consumed state was never persisted. Persist the snapshot after
 *   every decision and after every resume, in a single-writer durable
 *   store, and discard superseded snapshots.
 *
 * Mirrors: matimo/approval/async_approval.py
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import { canonicalJson, redactSecrets } from '../policy/audit-sink.js';
import type { PolicyContext } from '../policy/types.js';

export type AsyncApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';

export type AsyncApprovalErrorCode =
  | 'approval_not_found'
  | 'approval_token_invalid'
  | 'approval_expired'
  | 'approval_already_decided'
  | 'approval_not_approved'
  | 'approval_consumed'
  | 'approval_params_mismatch'
  | 'approval_self_approval_forbidden'
  | 'approval_approver_mismatch'
  | 'approval_invalid_ttl'
  | 'approval_invalid_snapshot'
  | 'approval_mandatory_human_required';

export interface AsyncApprovalRequestOptions {
  context?: PolicyContext;
  /** Seconds until the approval expires (decision + resume). Default 3600, max 604800. */
  ttlSeconds?: number;
  /**
   * Identity that must decide. When set, only this exact approver may
   * approve/deny; anyone else is refused (approval_approver_mismatch).
   */
  approver?: string;
  /** Why the agent is asking, shown to the approver. */
  reason?: string;
}

export interface AsyncApprovalTicket {
  approvalId: string;
  /** Returned once. Only its hash is stored. */
  token: string;
  tool: string;
  status: 'pending';
  approver: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AsyncApprovalView {
  approvalId: string;
  tool: string;
  status: AsyncApprovalStatus;
  /** Proposed params with secret-named values redacted. */
  params: Record<string, unknown>;
  approver: string | null;
  reason: string | null;
  requestedBy: string | null;
  decidedBy: string | null;
  decisionReason: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  consumedAt: string | null;
}

export interface AsyncApprovalRecord {
  approvalId: string;
  tokenHash: string;
  tool: string;
  params: Record<string, unknown>;
  paramsHash: string;
  context: PolicyContext;
  approver: string | null;
  reason: string | null;
  status: AsyncApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decisionReason: string | null;
  decidedAt: string | null;
  consumedAt: string | null;
}

export interface AsyncApprovalSnapshot {
  version: 2;
  records: AsyncApprovalRecord[];
  /** HMAC-SHA256 (hex) over canonical JSON of {version, records}. */
  signature: string;
}

export const DEFAULT_ASYNC_APPROVAL_TTL_SECONDS = 3600;
export const MAX_ASYNC_APPROVAL_TTL_SECONDS = 604800;

export function hashApprovalToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function hashApprovalParams(tool: string, params: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson({ tool, params })).digest('hex');
}

function approvalError(code: AsyncApprovalErrorCode, message: string, approvalId?: string) {
  return new MatimoError(message, ErrorCode.EXECUTION_FAILED, {
    approvalErrorCode: code,
    ...(approvalId ? { approvalId } : {}),
  });
}

export interface AsyncApprovalStoreOptions {
  /** Injectable clock for tests. Returns epoch milliseconds. */
  now?: () => number;
  /** Injectable id generator for tests. */
  generateId?: () => string;
  /** Injectable token generator for tests. */
  generateToken?: () => string;
  /**
   * Secret signing exported snapshots (HMAC-SHA256). Set a stable value
   * to restore snapshots after a restart / in another process; when
   * unset an ephemeral secret is generated and snapshots verify only
   * within this store.
   */
  snapshotSecret?: string;
}

/** Sign a snapshot body. Exported for cross-SDK conformance vectors. */
export function signApprovalSnapshot(secret: string, records: AsyncApprovalRecord[]): string {
  return createHmac('sha256', secret)
    .update(canonicalJson({ version: 2, records }))
    .digest('hex');
}

const TERMINAL_STATUSES: ReadonlySet<AsyncApprovalStatus> = new Set([
  'denied',
  'expired',
  'consumed',
]);

/**
 * True when importing `incoming` over `existing` moves the approval
 * forward (pending -> decided/expired/consumed, approved ->
 * consumed/expired). Terminal states never move; nothing revives.
 */
function isForwardTransition(
  existing: AsyncApprovalStatus,
  incoming: AsyncApprovalStatus
): boolean {
  if (existing === incoming || TERMINAL_STATUSES.has(existing)) return false;
  if (existing === 'pending') return true;
  // existing === 'approved': only consumption or expiry is forward.
  return incoming === 'consumed' || incoming === 'expired';
}

export class AsyncApprovalStore {
  #records = new Map<string, AsyncApprovalRecord>();
  #now: () => number;
  #generateId: () => string;
  #generateToken: () => string;
  #snapshotSecret: string;

  constructor(options: AsyncApprovalStoreOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#generateId = options.generateId ?? (() => randomUUID());
    this.#generateToken = options.generateToken ?? (() => randomBytes(32).toString('hex'));
    this.#snapshotSecret = options.snapshotSecret ?? randomBytes(32).toString('hex');
  }

  create(
    tool: string,
    params: Record<string, unknown>,
    options: AsyncApprovalRequestOptions = {}
  ): AsyncApprovalTicket {
    const ttl = options.ttlSeconds ?? DEFAULT_ASYNC_APPROVAL_TTL_SECONDS;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_ASYNC_APPROVAL_TTL_SECONDS) {
      throw approvalError(
        'approval_invalid_ttl',
        `ttlSeconds must be between 1 and ${MAX_ASYNC_APPROVAL_TTL_SECONDS}, got ${ttl}`
      );
    }
    if (options.approver !== undefined && !options.approver) {
      throw approvalError(
        'approval_approver_mismatch',
        'approver, when set, must be a non-empty identity'
      );
    }
    const created = this.#now();
    const token = this.#generateToken();
    const record: AsyncApprovalRecord = {
      approvalId: this.#generateId(),
      tokenHash: hashApprovalToken(token),
      tool,
      params: structuredClone(params),
      paramsHash: hashApprovalParams(tool, params),
      context: structuredClone(options.context ?? {}),
      approver: options.approver ?? null,
      reason: options.reason ?? null,
      status: 'pending',
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + ttl * 1000).toISOString(),
      decidedBy: null,
      decisionReason: null,
      decidedAt: null,
      consumedAt: null,
    };
    this.#records.set(record.approvalId, record);
    return {
      approvalId: record.approvalId,
      token,
      tool,
      status: 'pending',
      approver: record.approver,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  /** Current view (lazily expiring), or null when unknown. Never throws. */
  status(approvalId: string): AsyncApprovalView | null {
    const record = this.#records.get(approvalId);
    if (!record) return null;
    this.#expireIfNeeded(record);
    return this.#view(record);
  }

  approve(
    approvalId: string,
    token: string,
    decision: { approver: string; reason?: string }
  ): AsyncApprovalView {
    return this.#decide(approvalId, token, true, decision);
  }

  deny(
    approvalId: string,
    token: string,
    decision: { approver: string; reason?: string }
  ): AsyncApprovalView {
    return this.#decide(approvalId, token, false, decision);
  }

  /**
   * Validate that an approval is resumable (token, status, expiry,
   * params, named approver) WITHOUT consuming it. Lets the instance
   * refuse a resume it cannot execute (e.g. a mandatory-human call
   * with no host approver configured) without burning the token.
   * Callers must still consume() before executing; peek alone grants
   * nothing.
   */
  peekApproved(
    approvalId: string,
    token: string,
    params?: Record<string, unknown>
  ): AsyncApprovalRecord {
    return structuredClone(this.#verifiedApproved(approvalId, token, params));
  }

  /**
   * Verify and consume an approved approval for resume. Consumes before
   * the caller executes, so the token can never be replayed.
   */
  consume(
    approvalId: string,
    token: string,
    params?: Record<string, unknown>
  ): AsyncApprovalRecord {
    const record = this.#verifiedApproved(approvalId, token, params);
    record.status = 'consumed';
    record.consumedAt = new Date(this.#now()).toISOString();
    return structuredClone(record);
  }

  #verifiedApproved(
    approvalId: string,
    token: string,
    params?: Record<string, unknown>
  ): AsyncApprovalRecord {
    const record = this.#verified(approvalId, token);
    if (record.status === 'consumed') {
      throw approvalError(
        'approval_consumed',
        `Approval ${approvalId} was already used to resume '${record.tool}'`,
        approvalId
      );
    }
    if (record.status !== 'approved') {
      throw approvalError(
        'approval_not_approved',
        `Approval ${approvalId} is ${record.status}, not approved`,
        approvalId
      );
    }
    // The stored params themselves must still hash to the approved
    // fingerprint — edited snapshot params never execute.
    if (hashApprovalParams(record.tool, record.params) !== record.paramsHash) {
      throw approvalError(
        'approval_params_mismatch',
        `Stored params do not match the approved params for '${record.tool}'`,
        approvalId
      );
    }
    if (record.approver !== null && record.decidedBy !== record.approver) {
      throw approvalError(
        'approval_approver_mismatch',
        `Approval ${approvalId} was not decided by its named approver '${record.approver}'`,
        approvalId
      );
    }
    if (params !== undefined && hashApprovalParams(record.tool, params) !== record.paramsHash) {
      throw approvalError(
        'approval_params_mismatch',
        `Resume params do not match the approved params for '${record.tool}'`,
        approvalId
      );
    }
    return record;
  }

  exportSnapshot(): AsyncApprovalSnapshot {
    const records = [...this.#records.values()].map((r) => structuredClone(r));
    return { version: 2, records, signature: signApprovalSnapshot(this.#snapshotSecret, records) };
  }

  /**
   * Restore a signed snapshot. Unsigned/legacy/tampered snapshots are
   * rejected, as are records whose params no longer hash to the
   * approved fingerprint or whose decision was not made by the named
   * approver. Merging is monotonic: an older snapshot can never revive
   * a consumed/denied/expired approval, and a conflicting record for a
   * known approvalId rejects the whole import (nothing is applied).
   * Returns how many records were applied (forward transitions + new).
   */
  importSnapshot(snapshot: AsyncApprovalSnapshot): number {
    if (
      snapshot === null ||
      typeof snapshot !== 'object' ||
      snapshot.version !== 2 ||
      !Array.isArray(snapshot.records) ||
      typeof snapshot.signature !== 'string'
    ) {
      throw approvalError(
        'approval_invalid_snapshot',
        'Invalid async approval snapshot: expected a signed version 2 snapshot'
      );
    }
    const expected = Buffer.from(
      signApprovalSnapshot(this.#snapshotSecret, snapshot.records),
      'hex'
    );
    const presented = Buffer.from(snapshot.signature, 'hex');
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      throw approvalError(
        'approval_invalid_snapshot',
        'Async approval snapshot signature verification failed'
      );
    }
    // Validate everything before applying anything (atomic import).
    const validated = snapshot.records.map((record) => this.#validateRecord(record));
    const seen = new Map<string, AsyncApprovalRecord>();
    for (const record of validated) {
      const prior = seen.get(record.approvalId) ?? this.#records.get(record.approvalId);
      if (prior && !this.#sameIdentity(prior, record)) {
        throw approvalError(
          'approval_invalid_snapshot',
          `Conflicting record for approval ${record.approvalId} in snapshot`
        );
      }
      seen.set(record.approvalId, record);
    }
    let imported = 0;
    for (const record of validated) {
      const existing = this.#records.get(record.approvalId);
      if (!existing) {
        const copy = structuredClone(record);
        this.#expireIfNeeded(copy);
        this.#records.set(copy.approvalId, copy);
        imported++;
      } else if (isForwardTransition(existing.status, record.status)) {
        const copy = structuredClone(record);
        this.#expireIfNeeded(copy);
        // Expiry on import must not turn an approved record back into
        // something resumable, and a forward step stays forward.
        this.#records.set(copy.approvalId, copy);
        imported++;
      }
      // Otherwise the existing (further-along) state wins: no revival.
    }
    return imported;
  }

  #validateRecord(record: AsyncApprovalRecord): AsyncApprovalRecord {
    const invalid = (why: string): never => {
      throw approvalError('approval_invalid_snapshot', `Invalid async approval record: ${why}`);
    };
    if (record === null || typeof record !== 'object') invalid('not an object');
    const statuses: AsyncApprovalStatus[] = [
      'pending',
      'approved',
      'denied',
      'expired',
      'consumed',
    ];
    if (typeof record.approvalId !== 'string' || !record.approvalId) invalid('approvalId');
    if (typeof record.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.tokenHash)) {
      invalid('tokenHash');
    }
    if (typeof record.tool !== 'string' || !record.tool) invalid('tool');
    if (
      record.params === null ||
      typeof record.params !== 'object' ||
      Array.isArray(record.params)
    ) {
      invalid('params');
    }
    if (typeof record.paramsHash !== 'string') invalid('paramsHash');
    if (hashApprovalParams(record.tool, record.params) !== record.paramsHash) {
      invalid('params do not match paramsHash (edited params)');
    }
    if (!statuses.includes(record.status)) invalid('status');
    if (record.context === null || typeof record.context !== 'object') invalid('context');
    const created = Date.parse(record.createdAt);
    const expires = Date.parse(record.expiresAt);
    if (!Number.isFinite(created) || !Number.isFinite(expires) || expires <= created) {
      invalid('createdAt/expiresAt');
    }
    if (expires - created > MAX_ASYNC_APPROVAL_TTL_SECONDS * 1000) invalid('expiry beyond max TTL');
    if (record.approver !== null && typeof record.approver !== 'string') invalid('approver');
    if (
      record.status === 'approved' ||
      record.status === 'denied' ||
      record.status === 'consumed'
    ) {
      if (typeof record.decidedBy !== 'string' || !record.decidedBy) invalid('decidedBy');
      if (record.approver !== null && record.decidedBy !== record.approver) {
        invalid('decidedBy is not the named approver');
      }
    }
    if (record.status === 'consumed' && typeof record.consumedAt !== 'string') {
      invalid('consumedAt');
    }
    return record;
  }

  /** Identity fields that must agree for two records of one approval. */
  #sameIdentity(a: AsyncApprovalRecord, b: AsyncApprovalRecord): boolean {
    return (
      a.tokenHash === b.tokenHash &&
      a.tool === b.tool &&
      a.paramsHash === b.paramsHash &&
      a.approver === b.approver &&
      a.createdAt === b.createdAt &&
      a.expiresAt === b.expiresAt &&
      (a.context.agentId ?? null) === (b.context.agentId ?? null)
    );
  }

  #decide(
    approvalId: string,
    token: string,
    approved: boolean,
    decision: { approver: string; reason?: string }
  ): AsyncApprovalView {
    const record = this.#verified(approvalId, token);
    if (record.status !== 'pending') {
      throw approvalError(
        'approval_already_decided',
        `Approval ${approvalId} is already ${record.status}`,
        approvalId
      );
    }
    if (!decision.approver) {
      throw approvalError(
        'approval_approver_mismatch',
        'A decision must name its approver',
        approvalId
      );
    }
    if (record.approver !== null && decision.approver !== record.approver) {
      throw approvalError(
        'approval_approver_mismatch',
        `Approval ${approvalId} must be decided by '${record.approver}', not '${decision.approver}'`,
        approvalId
      );
    }
    if (record.context.agentId && decision.approver === record.context.agentId) {
      throw approvalError(
        'approval_self_approval_forbidden',
        `Requester '${decision.approver}' cannot decide their own approval`,
        approvalId
      );
    }
    record.status = approved ? 'approved' : 'denied';
    record.decidedBy = decision.approver;
    record.decisionReason = decision.reason ?? null;
    record.decidedAt = new Date(this.#now()).toISOString();
    return this.#view(record);
  }

  #verified(approvalId: string, token: string): AsyncApprovalRecord {
    const record = this.#records.get(approvalId);
    if (!record) {
      throw approvalError('approval_not_found', `Approval ${approvalId} not found`, approvalId);
    }
    const presented = Buffer.from(hashApprovalToken(token), 'hex');
    const stored = Buffer.from(record.tokenHash, 'hex');
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) {
      throw approvalError(
        'approval_token_invalid',
        `Invalid token for approval ${approvalId}`,
        approvalId
      );
    }
    this.#expireIfNeeded(record);
    if (record.status === 'expired') {
      throw approvalError(
        'approval_expired',
        `Approval ${approvalId} expired at ${record.expiresAt}`,
        approvalId
      );
    }
    return record;
  }

  #expireIfNeeded(record: AsyncApprovalRecord): void {
    if (
      (record.status === 'pending' || record.status === 'approved') &&
      this.#now() >= Date.parse(record.expiresAt)
    ) {
      record.status = 'expired';
    }
  }

  #view(record: AsyncApprovalRecord): AsyncApprovalView {
    return {
      approvalId: record.approvalId,
      tool: record.tool,
      status: record.status,
      params: redactSecrets(record.params) as Record<string, unknown>,
      approver: record.approver,
      reason: record.reason,
      requestedBy: record.context.agentId ?? null,
      decidedBy: record.decidedBy,
      decisionReason: record.decisionReason,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      decidedAt: record.decidedAt,
      consumedAt: record.consumedAt,
    };
  }
}
