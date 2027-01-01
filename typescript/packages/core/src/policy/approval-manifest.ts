/**
 * Approval Manifest for Matimo.
 *
 * Manages HMAC-signed approval records for agent-created tools.
 * Prevents agent forgery of approvals via cryptographic verification.
 */

import { createHmac, randomBytes, createHash, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import { getGlobalMatimoLogger } from '../logging/index.js';

export interface ApprovalRecord {
  name: string;
  hash: string;
  signature: string;
  approvedAt: string;
  approvedBy?: string;
}

interface ManifestData {
  version: '1';
  approvals: ApprovalRecord[];
  pending?: string[];
}

/** Minimum length for an approval secret outside development. */
export const MIN_APPROVAL_SECRET_LENGTH = 32;

/** Known weak/default values, compared lower-cased. Mirrors approval_manifest.py. */
const WEAK_APPROVAL_SECRETS = new Set([
  'secret',
  'password',
  'passwd',
  'changeme',
  'change-me',
  'change_me',
  'default',
  'matimo',
  'matimo-secret',
  'test',
  'test-secret',
  'testing',
  'example',
  'placeholder',
  'letmein',
  'admin',
  'administrator',
  'root',
  'approval',
  'approval-secret',
  'your-secret',
  'your-secret-here',
  'replace-me',
  'replace_me',
  'supersecret',
  'super-secret',
  'secret123',
  'password123',
  '123456',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty',
  'abc123',
  'dev',
  'development',
  'local',
  'demo',
  'sample',
  'none',
  'null',
  'undefined',
  'todo',
  'xxx',
  'secretkey',
  'secret-key',
  'mysecret',
  'my-secret',
  'hmac-secret',
  'signing-secret',
]);

/**
 * Why an approval secret is unacceptable, or null when it is strong enough.
 * The returned text never contains the secret itself. Mirrors
 * `approval_secret_problem` in approval_manifest.py; the shared cases live
 * in conformance/security/approval-secret.json.
 */
export function approvalSecretProblem(secret: string | undefined): string | null {
  if (!secret || secret.trim() === '') return 'is missing or empty';
  if (secret !== secret.trim()) return 'has leading or trailing whitespace';
  if (WEAK_APPROVAL_SECRETS.has(secret.toLowerCase())) {
    return 'is a known weak or default value';
  }
  if (/^(.)\1+$/.test(secret)) return 'is a single repeated character';
  const codes = Array.from(secret, (c) => c.charCodeAt(0));
  if (codes.length >= 4 && codes.every((code, i) => i === 0 || code === codes[i - 1] + 1)) {
    return 'is a simple ascending sequence';
  }
  if (secret.length < MIN_APPROVAL_SECRET_LENGTH) {
    return `is shorter than ${MIN_APPROVAL_SECRET_LENGTH} characters`;
  }
  return null;
}

/**
 * Constant-time string comparison. Both sides are hashed first because
 * timingSafeEqual requires equal-length inputs and a length check would
 * leak the expected value's length. Non-strings (a tampered manifest can
 * hold any JSON type) compare unequal instead of throwing.
 * Mirrors `timing_safe_equal_strings` in approval_manifest.py.
 */
export function timingSafeEqualStrings(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Production detection for the secret guard: `MATIMO_ENV` or `NODE_ENV`
 * containing `prod` (case-insensitive), matching the default policy's
 * environment check, so `prod`, `production` and `PRODUCTION-us-east`
 * all count — an exact `=== 'production'` match silently missed them.
 */
function isProductionEnv(): boolean {
  return [process.env.MATIMO_ENV, process.env.NODE_ENV].some((value) =>
    (value ?? '').toLowerCase().includes('prod')
  );
}

function strictSecretEnv(): boolean {
  return ['1', 'true', 'yes'].includes(
    (process.env.MATIMO_APPROVAL_SECRET_STRICT ?? '').toLowerCase()
  );
}

export interface ApprovalManifestOptions {
  /**
   * Require a strong, explicitly provided secret even outside production
   * (same rules as production). Defaults to the
   * `MATIMO_APPROVAL_SECRET_STRICT` environment variable.
   */
  strictSecret?: boolean;
}

export class ApprovalManifest {
  private readonly secret: string;
  private readonly manifestPath: string;
  private cache: Map<string, ApprovalRecord> = new Map();
  private pendingSet: Set<string> = new Set();
  private readonly ttlSeconds: number | undefined;

  /**
   * @param approvalDir - Directory where `.matimo-approvals.json` lives
   * @param secret - HMAC secret. If not provided, reads `MATIMO_APPROVAL_SECRET`
   *   from env. In production (or with `strictSecret`) a missing, weak,
   *   default or short secret is rejected; elsewhere a weak secret warns
   *   and a missing one falls back to an ephemeral secret.
   * @param ttlSeconds - Optional TTL in seconds. Approvals older than this are treated as expired.
   * @param options - See ApprovalManifestOptions.
   */
  constructor(
    approvalDir: string,
    secret?: string,
    ttlSeconds?: number,
    options?: ApprovalManifestOptions
  ) {
    this.ttlSeconds = ttlSeconds;
    this.manifestPath = path.join(approvalDir, '.matimo-approvals.json');

    const provided = secret || process.env.MATIMO_APPROVAL_SECRET;
    const strict = options?.strictSecret ?? strictSecretEnv();
    const production = isProductionEnv();
    const problem = approvalSecretProblem(provided);
    if (production || strict) {
      if (!provided) {
        throw new MatimoError(
          'MATIMO_APPROVAL_SECRET is required in production environments. ' +
            'Set it to a stable, securely generated value of at least ' +
            `${MIN_APPROVAL_SECRET_LENGTH} characters (e.g. from a secrets manager).`,
          ErrorCode.AUTH_FAILED
        );
      }
      if (problem) {
        throw new MatimoError(
          `MATIMO_APPROVAL_SECRET ${problem}. ` +
            'Set it to a stable, securely generated value of at least ' +
            `${MIN_APPROVAL_SECRET_LENGTH} characters (e.g. from a secrets manager).`,
          ErrorCode.AUTH_FAILED
        );
      }
      this.secret = provided;
    } else if (provided) {
      this.secret = provided;
      if (problem) {
        getGlobalMatimoLogger().warn(
          `MATIMO_APPROVAL_SECRET ${problem}. Approvals signed with it are ` +
            'forgeable by anyone who guesses it; use a stable, securely ' +
            `generated value of at least ${MIN_APPROVAL_SECRET_LENGTH} characters. ` +
            'This is rejected in production.'
        );
      }
    } else {
      this.secret = randomBytes(32).toString('hex');
      getGlobalMatimoLogger().warn(
        'No MATIMO_APPROVAL_SECRET set. An ephemeral secret was auto-generated ' +
          'for this process. Approvals may not persist across restarts. ' +
          'To persist approvals, set MATIMO_APPROVAL_SECRET to a stable, securely ' +
          'generated value in the environment.'
      );
    }

    this.loadFromDisk();
  }

  /**
   * Compute the HMAC signature for a tool approval.
   */
  private sign(toolName: string, yamlHash: string): string {
    return createHmac('sha256', this.secret).update(`${toolName}:${yamlHash}`).digest('hex');
  }

  /**
   * Compute SHA-256 hash of content.
   */
  computeHash(content: string): string {
    return createHash('sha256').update(content, 'utf8').digest('hex');
  }

  /**
   * Verify that an approval record has a valid HMAC signature and
   * the stored hash matches the current YAML content hash.
   */
  isApproved(toolName: string, currentYamlHash: string): boolean {
    const record = this.cache.get(toolName);
    if (!record) return false;

    // Hash mismatch = YAML was modified after approval → revoked
    if (!timingSafeEqualStrings(record.hash, currentYamlHash)) return false;

    // TTL check — if configured, reject approvals older than ttlSeconds
    if (this.ttlSeconds !== undefined) {
      // Fail closed if timestamp is missing or unparsable
      if (!record.approvedAt) return false;
      const approvedAt = new Date(record.approvedAt).getTime();
      if (!Number.isFinite(approvedAt)) return false;
      const ageMs = Date.now() - approvedAt;
      if (ageMs > this.ttlSeconds * 1000) return false;
    }

    // Verify HMAC to detect manifest tampering, in constant time so
    // response timing reveals nothing about a forged signature.
    const expectedSig = this.sign(toolName, record.hash);
    return timingSafeEqualStrings(record.signature, expectedSig);
  }

  /**
   * Approve a tool. Creates an HMAC-signed record in the manifest.
   */
  approve(toolName: string, yamlHash: string, approvedBy?: string): void {
    const signature = this.sign(toolName, yamlHash);
    const record: ApprovalRecord = {
      name: toolName,
      hash: yamlHash,
      signature,
      approvedAt: new Date().toISOString(),
      approvedBy,
    };
    this.cache.set(toolName, record);
    this.saveToDisk();
  }

  /**
   * Revoke a tool's approval. Removes from both cache and pendingSet
   * to ensure consistent state (tool no longer tracked as approved or pending).
   */
  revoke(toolName: string): boolean {
    const cacheDeleted = this.cache.delete(toolName);
    const pendingDeleted = this.pendingSet.delete(toolName);
    if (cacheDeleted || pendingDeleted) {
      this.saveToDisk();
    }
    return cacheDeleted || pendingDeleted;
  }

  /**
   * Get the approval record for a tool.
   */
  getApproval(toolName: string): ApprovalRecord | undefined {
    return this.cache.get(toolName);
  }

  /**
   * Re-read the manifest file from disk into the in-memory cache.
   *
   * Approvals are normally granted by a separately-constructed ApprovalManifest
   * instance (matimo_approve_tool creates its own per call), so a long-lived
   * instance (e.g. the one MatimoInstance holds for its whole lifetime) would
   * otherwise never see approvals written after it was constructed. Called by
   * `reloadTools()` before checking approval state.
   */
  refresh(): void {
    this.loadFromDisk();
  }

  /**
   * List all approved tool names.
   */
  listApproved(): string[] {
    return Array.from(this.cache.keys());
  }

  /**
   * Mark a tool as pending approval. Called by matimo_create_tool after writing to disk.
   */
  markPending(toolName: string): void {
    this.pendingSet.add(toolName);
    this.saveToDisk();
  }

  /**
   * Return all tool names that have been proposed (written to disk) but not yet approved.
   */
  getPendingTools(): string[] {
    return Array.from(this.pendingSet).filter((name) => !this.cache.has(name));
  }

  /**
   * Load the manifest file from disk.
   */
  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.manifestPath)) return;
      const raw = fs.readFileSync(this.manifestPath, 'utf-8');
      const data: ManifestData = JSON.parse(raw);
      if (data.version !== '1' || !Array.isArray(data.approvals)) return;

      this.cache.clear();
      for (const record of data.approvals) {
        if (
          typeof record.name === 'string' &&
          typeof record.hash === 'string' &&
          typeof record.signature === 'string'
        ) {
          this.cache.set(record.name, record);
        }
      }

      this.pendingSet.clear();
      if (Array.isArray(data.pending)) {
        for (const name of data.pending) {
          if (typeof name === 'string') this.pendingSet.add(name);
        }
      }
    } catch {
      // Corrupted manifest — start fresh
      const logger = getGlobalMatimoLogger();
      logger.warn('Failed to load approval manifest, starting fresh', {
        path: this.manifestPath,
      });
      this.cache.clear();
      this.pendingSet.clear();
    }
  }

  /**
   * Save current approvals to disk using atomic write pattern.
   * Writes to a temporary file first, then atomically renames it.
   * This prevents data corruption if the process crashes mid-write.
   */
  private saveToDisk(): void {
    const data: ManifestData = {
      version: '1',
      approvals: Array.from(this.cache.values()),
      pending: Array.from(this.pendingSet).filter((name) => !this.cache.has(name)),
    };
    const dir = path.dirname(this.manifestPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Atomic write: write to temp file, then rename
    const json = JSON.stringify(data, null, 2);
    const tempPath = path.join(
      dir,
      `${path.basename(this.manifestPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    fs.writeFileSync(tempPath, json, 'utf-8');

    // On Windows, rename over an existing file can fail transiently (EPERM/EBUSY/EACCES)
    // when another process or handle touches the target. Retry briefly before giving up.
    const maxAttempts = 10;
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tempPath, this.manifestPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!transient || attempt >= maxAttempts) {
          try {
            fs.unlinkSync(tempPath);
          } catch {
            // best-effort cleanup
          }
          throw err;
        }
        // Synchronous backoff (this method is sync); ~5ms * attempt
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * attempt);
      }
    }
  }
}
