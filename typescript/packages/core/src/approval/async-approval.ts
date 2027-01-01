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
 *   resuming with different params is refused.
 * - Single-use: resume consumes the approval before executing, so a
 *   failed execution cannot be replayed with the same token.
 * - Expiry bounds both the decision and the resume.
 * - Self-approval is refused when the requester (`context.agentId`) and
 *   the approver are the same identity.
 *
 * The store is in-memory per instance. Hosts that need approvals to
 * survive a restart can persist `exportSnapshot()` and restore it with
 * `importSnapshot()` — snapshots contain params, so store them like the
 * call itself; tokens are hashes only.
 *
 * Mirrors: matimo/approval/async_approval.py
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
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
  | 'approval_invalid_ttl'
  | 'approval_invalid_snapshot';

export interface AsyncApprovalRequestOptions {
  context?: PolicyContext;
  /** Seconds until the approval expires (decision + resume). Default 3600, max 604800. */
  ttlSeconds?: number;
  /** Label for who should decide (person, role, or queue). */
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
  version: 1;
  records: AsyncApprovalRecord[];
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
}

export class AsyncApprovalStore {
  #records = new Map<string, AsyncApprovalRecord>();
  #now: () => number;
  #generateId: () => string;
  #generateToken: () => string;

  constructor(options: AsyncApprovalStoreOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#generateId = options.generateId ?? (() => randomUUID());
    this.#generateToken = options.generateToken ?? (() => randomBytes(32).toString('hex'));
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
   * Verify and consume an approved approval for resume. Consumes before
   * the caller executes, so the token can never be replayed.
   */
  consume(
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
    if (params !== undefined && hashApprovalParams(record.tool, params) !== record.paramsHash) {
      throw approvalError(
        'approval_params_mismatch',
        `Resume params do not match the approved params for '${record.tool}'`,
        approvalId
      );
    }
    record.status = 'consumed';
    record.consumedAt = new Date(this.#now()).toISOString();
    return structuredClone(record);
  }

  exportSnapshot(): AsyncApprovalSnapshot {
    return { version: 1, records: [...this.#records.values()].map((r) => structuredClone(r)) };
  }

  importSnapshot(snapshot: AsyncApprovalSnapshot): number {
    if (
      snapshot === null ||
      typeof snapshot !== 'object' ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.records)
    ) {
      throw approvalError('approval_invalid_snapshot', 'Invalid async approval snapshot');
    }
    let imported = 0;
    for (const record of snapshot.records) {
      if (
        record === null ||
        typeof record !== 'object' ||
        typeof record.approvalId !== 'string' ||
        typeof record.tokenHash !== 'string' ||
        typeof record.tool !== 'string' ||
        typeof record.paramsHash !== 'string' ||
        record.params === null ||
        typeof record.params !== 'object'
      ) {
        throw approvalError('approval_invalid_snapshot', 'Invalid async approval record');
      }
      this.#records.set(record.approvalId, structuredClone(record));
      imported++;
    }
    return imported;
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
