/**
 * Audit sinks — durable destinations for Matimo's audit events.
 *
 * `onEvent` hands events to host code; an `AuditSink` is the same stream with
 * a storage contract. `JsonlFileSink` appends one hash-chained JSON line per
 * event, so deleting, reordering or editing any line breaks `verifyAuditLog`.
 *
 * A hash chain alone cannot detect *tail truncation*: deleting the last lines
 * leaves a shorter chain that still verifies. `JsonlFileSink` therefore also
 * maintains a chain-head anchor — a small commitment to `{ entries, headHash }`
 * — after every write, by default in a sidecar file (`<log>.anchor.json`).
 * `verifyAuditLog` checks the log against the anchor, so a truncated tail, a
 * rewritten chain, or a deleted log is reported invalid instead of passing as
 * a shorter valid log.
 *
 * The anchor is only as trustworthy as where it lives. An attacker who can
 * rewrite both the log and its sidecar can forge a matching pair, so for
 * tamper evidence against the host itself either sign the anchor
 * (`anchorSecret` / `MATIMO_AUDIT_ANCHOR_SECRET`, HMAC-SHA256) or keep it
 * somewhere the log writer cannot rewrite: pass `anchorPath` on another
 * volume, an `AuditAnchorStore` backed by append-only storage, or publish
 * `sink.anchor()` to an external system and verify with `{ anchor }`.
 *
 * The line format, hashing and anchor rules are shared with the Python SDK
 * (conformance/audit/hash-chain.json): a log written by either SDK verifies
 * in the other.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { MatimoEvent } from './events.js';

/** A destination for audit events. Errors it throws never reach tool execution. */
export interface AuditSink {
  write(event: MatimoEvent): void | Promise<void>;
}

/** One line of a JSONL audit log. */
export interface AuditLogEntry {
  seq: number;
  prevHash: string;
  event: Record<string, unknown>;
  hash: string;
}

/**
 * A commitment to a log's chain head: how many entries it had and the hash of
 * the last one. `signature` is present when the anchor was signed with an
 * anchor secret (HMAC-SHA256 over the entries/headHash pair).
 */
export interface AuditAnchor {
  version: 1;
  entries: number;
  headHash: string;
  signature?: string;
}

/**
 * Where a chain-head anchor is kept. Implementations must make `write`
 * durable before returning if truncation after a crash is to be detected;
 * `FileAuditAnchorStore` writes atomically (temp file + rename + fsync).
 */
export interface AuditAnchorStore {
  /** The stored anchor, or null/undefined when none has been written yet. */
  read(): AuditAnchor | null | undefined;
  write(anchor: AuditAnchor): void;
}

export interface JsonlFileSinkOptions {
  /**
   * Anchor storage. Defaults to a `FileAuditAnchorStore` at
   * `<log file>.anchor.json` (or `anchorPath`). Pass `null` to disable
   * anchoring — tail truncation then goes undetected again.
   */
  anchorStore?: AuditAnchorStore | null;
  /** Sidecar anchor location. Mutually exclusive with `anchorStore`. */
  anchorPath?: string;
  /**
   * HMAC secret used to sign anchors. Defaults to the
   * `MATIMO_AUDIT_ANCHOR_SECRET` environment variable. Without a secret the
   * anchor is unsigned and only detects truncation by someone who cannot (or
   * does not) also rewrite the anchor.
   */
  anchorSecret?: string;
}

export interface VerifyAuditLogOptions {
  /** Anchor to check against, e.g. one published externally. Wins over stores. */
  anchor?: AuditAnchor | null;
  /**
   * Anchor storage to read. Defaults to the sidecar `<log file>.anchor.json`
   * (or `anchorPath`) when it exists. Pass `null` to check the chain only.
   */
  anchorStore?: AuditAnchorStore | null;
  /** Sidecar anchor location. Mutually exclusive with `anchorStore`. */
  anchorPath?: string;
  /**
   * Secret a signed anchor must verify against. Defaults to
   * `MATIMO_AUDIT_ANCHOR_SECRET`. A signed anchor with no secret available,
   * or an unsigned anchor when a secret is configured, is invalid.
   */
  anchorSecret?: string;
  /** Fail when no anchor exists (a legacy, unanchored log). Default false. */
  requireAnchor?: boolean;
  /**
   * Fail when the log has entries beyond the anchor. Default false: a crash
   * between appending a line and updating the anchor leaves the anchor one
   * entry behind a perfectly good log, which is reported as valid but
   * `anchored: false`. Set this when only fully-anchored logs may pass.
   */
  strictAnchor?: boolean;
}

export interface AuditLogVerification {
  valid: boolean;
  /** Entries read before verification stopped. */
  entries: number;
  /** Hash of the last valid entry (the genesis hash for an empty log). */
  headHash: string;
  /**
   * True only when an anchor was checked and commits to exactly this head:
   * same entry count, same head hash, valid signature when signed. A valid
   * but unanchored log (legacy, or ahead of its anchor after a crash) has
   * `anchored: false` — its tail could have been truncated undetectably.
   */
  anchored: boolean;
  /** Entry count the anchor commits to, when an anchor was read. */
  anchorEntries?: number;
  /** 1-based line number of the first bad entry, when invalid. */
  line?: number;
  reason?: string;
}

/** `prevHash` of the first entry in a log. */
export const AUDIT_GENESIS_HASH = '0'.repeat(64);
export const REDACTED = '[REDACTED]';

/** Environment variable holding the anchor HMAC secret, when not passed in code. */
export const AUDIT_ANCHOR_SECRET_ENV = 'MATIMO_AUDIT_ANCHOR_SECRET';

const SECRET_KEY_PARTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'cookie',
  'private_key',
  'access_key',
];

/**
 * True for keys that name a secret (`apiKey`, `client_secret`, `X-Auth-Token`…).
 * CamelCase and dashes are normalised to snake_case before matching.
 */
export function isSecretKey(key: string): boolean {
  const normalised = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
  return SECRET_KEY_PARTS.some((part) => normalised.includes(part));
}

/** Deep copy of `value` with every secret-named key's value replaced by `[REDACTED]`. */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, isSecretKey(k) ? REDACTED : redactSecrets(v)])
    );
  }
  return value;
}

/** JSON with object keys sorted at every level and no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256(prevHash + canonicalJson({ seq, event })), hex. */
export function hashAuditEntry(seq: number, prevHash: string, event: unknown): string {
  return createHash('sha256')
    .update(prevHash + canonicalJson({ seq, event }))
    .digest('hex');
}

/** Default sidecar anchor path for a log file: `<log file>.anchor.json`. */
export function defaultAuditAnchorPath(logFilePath: string): string {
  return `${path.resolve(logFilePath)}.anchor.json`;
}

const HEX_64 = /^[0-9a-f]{64}$/;

function anchorSignature(entries: number, headHash: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`matimo-audit-anchor:v1:${entries}:${headHash}`)
    .digest('hex');
}

/** Build an anchor for a chain head, signed when `secret` is given. */
export function createAuditAnchor(entries: number, headHash: string, secret?: string): AuditAnchor {
  const anchor: AuditAnchor = { version: 1, entries, headHash };
  if (secret) anchor.signature = anchorSignature(entries, headHash, secret);
  return anchor;
}

/**
 * Why `anchor` cannot be trusted, or undefined when it is well-formed and —
 * relative to `secret` — correctly signed. A signed anchor needs the secret
 * to check; a configured secret requires anchors to be signed.
 */
function anchorProblem(anchor: AuditAnchor, secret: string | undefined): string | undefined {
  if (
    anchor.version !== 1 ||
    !Number.isInteger(anchor.entries) ||
    anchor.entries < 0 ||
    typeof anchor.headHash !== 'string' ||
    !HEX_64.test(anchor.headHash) ||
    (anchor.signature !== undefined &&
      (typeof anchor.signature !== 'string' || !HEX_64.test(anchor.signature)))
  ) {
    return 'audit anchor is malformed';
  }
  if (anchor.entries === 0 && anchor.headHash !== AUDIT_GENESIS_HASH) {
    return 'audit anchor is malformed';
  }
  if (anchor.signature !== undefined && !secret) {
    return `audit anchor is signed but no anchor secret is available (pass anchorSecret or set ${AUDIT_ANCHOR_SECRET_ENV})`;
  }
  if (anchor.signature === undefined && secret) {
    return 'audit anchor is unsigned but an anchor secret is configured';
  }
  if (anchor.signature !== undefined && secret) {
    const expected = Buffer.from(anchorSignature(anchor.entries, anchor.headHash, secret), 'hex');
    const actual = Buffer.from(anchor.signature, 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return 'audit anchor signature does not verify';
    }
  }
  return undefined;
}

/** Anchor store backed by a JSON file, written atomically. */
export class FileAuditAnchorStore implements AuditAnchorStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  read(): AuditAnchor | null {
    if (!fs.existsSync(this.filePath)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      throw new Error(`Audit anchor ${this.filePath} is not valid JSON`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Audit anchor ${this.filePath} is not an anchor object`);
    }
    return parsed as AuditAnchor;
  }

  write(anchor: AuditAnchor): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeSync(fd, canonicalJson(anchor) + '\n', null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.filePath);
    fsyncDir(path.dirname(this.filePath));
  }
}

function fsyncDir(dir: string): void {
  // Best effort: directory fsync is unsupported on some platforms (Windows).
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* the rename already happened; durability of the directory entry is best-effort */
  }
}

function resolveAnchorStore(
  logFilePath: string,
  options: { anchorStore?: AuditAnchorStore | null; anchorPath?: string }
): AuditAnchorStore | null {
  if (options.anchorStore !== undefined && options.anchorPath !== undefined) {
    throw new TypeError('Pass either anchorStore or anchorPath, not both');
  }
  if (options.anchorStore !== undefined) return options.anchorStore;
  return new FileAuditAnchorStore(options.anchorPath ?? defaultAuditAnchorPath(logFilePath));
}

function resolveAnchorSecret(explicit: string | undefined): string | undefined {
  const secret = explicit ?? process.env[AUDIT_ANCHOR_SECRET_ENV];
  return secret ? secret : undefined;
}

/** Append-only JSONL sink; each line chains to the previous by hash. */
export class JsonlFileSink implements AuditSink {
  readonly filePath: string;
  /** Where the chain-head anchor is kept, or null when anchoring is disabled. */
  readonly anchorStore: AuditAnchorStore | null;
  #seq: number;
  #prevHash: string;
  #anchorSecret: string | undefined;

  /**
   * @param filePath - Log file. Created on first write; an existing log is
   *   continued from its last entry.
   * @param options - Anchor storage/secret. By default every write updates
   *   the sidecar anchor `<filePath>.anchor.json`.
   *
   * Throws when the existing log does not verify against its anchor (tail
   * truncated, chain rewritten, anchor forged): continuing such a log would
   * re-anchor the tampered head and launder the truncation. A legacy log
   * with no anchor is adopted as-is — its pre-anchor history cannot be
   * proven, but every entry from the first new write on is anchored.
   */
  constructor(filePath: string, options: JsonlFileSinkOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.anchorStore = resolveAnchorStore(this.filePath, options);
    this.#anchorSecret = resolveAnchorSecret(options.anchorSecret);

    const anchor = this.anchorStore?.read() ?? null;
    if (anchor !== null || fs.existsSync(this.filePath)) {
      const check = verifyAuditLog(this.filePath, {
        anchor,
        anchorSecret: this.#anchorSecret,
      });
      if (!check.valid) {
        throw new Error(
          `Refusing to continue audit log ${this.filePath}: ${check.reason ?? 'verification failed'}`
        );
      }
      this.#seq = check.entries;
      this.#prevHash = check.headHash;
    } else {
      this.#seq = 0;
      this.#prevHash = AUDIT_GENESIS_HASH;
    }
  }

  /** Current chain head: entry count and last entry's hash. */
  get head(): { entries: number; headHash: string } {
    return { entries: this.#seq, headHash: this.#prevHash };
  }

  /**
   * The anchor committing to the current head, for publishing somewhere the
   * log writer cannot rewrite. Verify later with `verifyAuditLog(path, { anchor })`.
   */
  anchor(): AuditAnchor {
    return createAuditAnchor(this.#seq, this.#prevHash, this.#anchorSecret);
  }

  write(event: MatimoEvent): void {
    const seq = this.#seq + 1;
    const redacted = redactSecrets(event) as Record<string, unknown>;
    const hash = hashAuditEntry(seq, this.#prevHash, redacted);
    const entry: AuditLogEntry = { seq, prevHash: this.#prevHash, event: redacted, hash };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const fd = fs.openSync(this.filePath, 'a');
    try {
      fs.writeSync(fd, canonicalJson(entry) + '\n', null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.#seq = seq;
    this.#prevHash = hash;
    // Anchor after the line is durable. A crash in between leaves the anchor
    // one entry behind, which verification reports as valid-but-unanchored
    // rather than as truncation.
    this.anchorStore?.write(this.anchor());
  }
}

/**
 * Check a JSONL audit log: sequence numbers run 1..n, every `prevHash` is
 * the previous line's `hash`, every `hash` matches its entry, and — when an
 * anchor exists (sidecar by default) — the log still reaches the anchored
 * head. A log shorter than its anchor is tail truncation and is invalid, as
 * is a same-length log whose head hash differs from the anchor's.
 */
export function verifyAuditLog(
  filePath: string,
  options: VerifyAuditLogOptions = {}
): AuditLogVerification {
  const resolved = path.resolve(filePath);
  const secret = resolveAnchorSecret(options.anchorSecret);

  let anchor: AuditAnchor | null;
  if (options.anchor !== undefined) {
    anchor = options.anchor;
  } else {
    const store = resolveAnchorStore(resolved, options);
    anchor = store?.read() ?? null;
  }

  const fail = (
    entries: number,
    headHash: string,
    reason: string,
    line?: number
  ): AuditLogVerification => ({
    valid: false,
    entries,
    headHash,
    anchored: false,
    ...(anchor && Number.isInteger(anchor.entries) ? { anchorEntries: anchor.entries } : {}),
    ...(line !== undefined ? { line } : {}),
    reason,
  });

  if (anchor) {
    const problem = anchorProblem(anchor, secret);
    if (problem) return fail(0, AUDIT_GENESIS_HASH, problem);
  } else if (options.requireAnchor) {
    return fail(0, AUDIT_GENESIS_HASH, 'audit log has no chain-head anchor');
  }

  if (!fs.existsSync(resolved)) {
    if (anchor && anchor.entries > 0) {
      return fail(
        0,
        AUDIT_GENESIS_HASH,
        `audit log is missing but its anchor commits to ${anchor.entries} entries (tail truncation)`
      );
    }
    if (anchor) {
      return {
        valid: true,
        entries: 0,
        headHash: AUDIT_GENESIS_HASH,
        anchored: true,
        anchorEntries: 0,
      };
    }
    // No log and no anchor: preserve the historical ENOENT.
    throw Object.assign(new Error(`Audit log ${resolved} does not exist`), { code: 'ENOENT' });
  }

  const lines = fs.readFileSync(resolved, 'utf8').split('\n');
  let prevHash = AUDIT_GENESIS_HASH;
  let entries = 0;
  let anchoredHeadHash: string | undefined = anchor?.entries === 0 ? AUDIT_GENESIS_HASH : undefined;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    let entry: AuditLogEntry;
    try {
      entry = JSON.parse(lines[i]) as AuditLogEntry;
    } catch {
      return fail(entries, prevHash, 'not valid JSON', i + 1);
    }
    if (entry.seq !== entries + 1) {
      return fail(entries, prevHash, `expected seq ${entries + 1}, got ${entry.seq}`, i + 1);
    }
    if (entry.prevHash !== prevHash) {
      return fail(entries, prevHash, 'prevHash does not match the previous entry', i + 1);
    }
    if (hashAuditEntry(entry.seq, entry.prevHash, entry.event) !== entry.hash) {
      return fail(entries, prevHash, 'hash does not match the entry', i + 1);
    }
    prevHash = entry.hash;
    entries++;
    if (anchor && entries === anchor.entries) anchoredHeadHash = prevHash;
  }

  if (!anchor) {
    return { valid: true, entries, headHash: prevHash, anchored: false };
  }
  if (entries < anchor.entries) {
    return fail(
      entries,
      prevHash,
      `audit log tail truncated: anchor commits to ${anchor.entries} entries but log has ${entries}`
    );
  }
  if (anchoredHeadHash !== anchor.headHash) {
    return fail(
      entries,
      prevHash,
      `anchor headHash does not match entry ${anchor.entries} (chain rewritten)`
    );
  }
  if (entries > anchor.entries) {
    if (options.strictAnchor) {
      return fail(
        entries,
        prevHash,
        `audit log has ${entries - anchor.entries} unanchored entries beyond its anchor (${anchor.entries})`
      );
    }
    return {
      valid: true,
      entries,
      headHash: prevHash,
      anchored: false,
      anchorEntries: anchor.entries,
    };
  }
  return {
    valid: true,
    entries,
    headHash: prevHash,
    anchored: true,
    anchorEntries: anchor.entries,
  };
}
