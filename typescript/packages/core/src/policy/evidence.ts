/**
 * Evidence export, a JSON bundle of a Matimo audit log (not tamper-proof).
 *
 * `exportEvidenceBundle` packages the hash-chained JSONL audit log (see
 * audit-sink.ts) into one JSON document a reviewer, auditor or customer can
 * check without Matimo installed: the entries, the chain verification
 * result, a summary (event types, tools, time range, chain head) and a
 * `bundleHash` over the whole document. `verifyEvidenceBundle` recomputes
 * the chain and the bundle hash, so an edit that does not recompute the
 * hashes is detected.
 *
 * A log whose chain is already broken still exports, the bundle records
 * `verification.valid: false` with the first bad line, because evidence of
 * tampering is still evidence. A line that is not JSON at all cannot be
 * bundled and throws. Verification of such a bundle fails: recomputing
 * the chain never upgrades a recorded invalid result (for example an
 * anchor mismatch or tail truncation, where the bundled entries chain
 * cleanly) to valid.
 *
 * Not tamper-proof: the chain and `bundleHash` are unkeyed SHA-256, so
 * anyone who can edit the bundle can also recompute the entry hashes, the
 * summary and `bundleHash` and verification will pass. It is tamper-evident
 * only against a hash anchored or signed outside the bundle, sign
 * `bundleHash` (or the chain head) with a key the bundle holder does not
 * control and/or anchor it externally (timestamping, WORM storage, a
 * transparency log) at export time, and verify against that anchor. Without
 * an external anchor, verification only catches edits that did not recompute
 * the hashes.
 *
 * The bundle format and hashing rules are shared with the Python SDK
 * (conformance/audit/evidence-otel.json): a bundle exported by either SDK
 * verifies in the other.
 */

import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  AUDIT_GENESIS_HASH,
  canonicalJson,
  hashAuditEntry,
  redactSecrets,
  verifyAuditLog,
} from './audit-sink.js';
import type { AuditLogEntry, AuditLogVerification } from './audit-sink.js';

export const EVIDENCE_FORMAT = 'matimo-evidence/1';

export interface EvidenceSummary {
  entries: number;
  /** Hash of the last entry, or the genesis hash for an empty log. */
  chainHead: string;
  eventTypes: Record<string, number>;
  tools: string[];
  firstTimestamp?: string;
  lastTimestamp?: string;
}

export interface EvidenceBundle {
  format: typeof EVIDENCE_FORMAT;
  exportedAt: string;
  /** Caller-supplied context (exporter, tenant, ticket…), secrets redacted. */
  metadata: Record<string, unknown>;
  verification: AuditLogVerification;
  summary: EvidenceSummary;
  entries: AuditLogEntry[];
  /** sha256 of canonicalJson of the bundle without this field. */
  bundleHash: string;
}

export interface EvidenceBundleVerification {
  valid: boolean;
  entries: number;
  reason?: string;
}

export interface ExportEvidenceOptions {
  /** ISO timestamp stamped on the bundle. Defaults to now. */
  exportedAt?: string;
  metadata?: Record<string, unknown>;
}

/** Read a JSONL audit log into entries. Throws on a line that is not JSON. */
export function readAuditLog(filePath: string): AuditLogEntry[] {
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const entries: AuditLogEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    try {
      entries.push(JSON.parse(lines[i]) as AuditLogEntry);
    } catch {
      throw new Error(`Audit log ${filePath} line ${i + 1} is not valid JSON`);
    }
  }
  return entries;
}

function eventField(event: Record<string, unknown>, camel: string, snake: string): unknown {
  return event[camel] ?? event[snake];
}

function summarise(entries: AuditLogEntry[]): EvidenceSummary {
  const eventTypes: Record<string, number> = {};
  const tools = new Set<string>();
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;
  for (const entry of entries) {
    const event = (entry.event ?? {}) as Record<string, unknown>;
    if (typeof event.type === 'string') {
      eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
    }
    const tool = eventField(event, 'toolName', 'tool_name');
    if (typeof tool === 'string') tools.add(tool);
    if (typeof event.timestamp === 'string') {
      firstTimestamp ??= event.timestamp;
      lastTimestamp = event.timestamp;
    }
  }
  const summary: EvidenceSummary = {
    entries: entries.length,
    chainHead: entries.length > 0 ? entries[entries.length - 1].hash : AUDIT_GENESIS_HASH,
    eventTypes,
    tools: [...tools].sort(),
  };
  if (firstTimestamp !== undefined) summary.firstTimestamp = firstTimestamp;
  if (lastTimestamp !== undefined) summary.lastTimestamp = lastTimestamp;
  return summary;
}

function bundleHashOf(bundle: Omit<EvidenceBundle, 'bundleHash'>): string {
  return createHash('sha256').update(canonicalJson(bundle)).digest('hex');
}

/** Build an evidence bundle from audit entries (pure; no file I/O). */
export function buildEvidenceBundle(
  entries: AuditLogEntry[],
  verification: AuditLogVerification,
  options: ExportEvidenceOptions = {}
): EvidenceBundle {
  const unsigned: Omit<EvidenceBundle, 'bundleHash'> = {
    format: EVIDENCE_FORMAT,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    metadata: redactSecrets(options.metadata ?? {}) as Record<string, unknown>,
    verification,
    summary: summarise(entries),
    entries,
  };
  return { ...unsigned, bundleHash: bundleHashOf(unsigned) };
}

/**
 * Export the audit log at `auditLogPath` as an evidence bundle JSON file at
 * `outPath`. Returns the bundle. The log is verified first and the result is
 * recorded in the bundle, valid or not.
 */
export function exportEvidenceBundle(
  auditLogPath: string,
  outPath: string,
  options: ExportEvidenceOptions = {}
): EvidenceBundle {
  const bundle = buildEvidenceBundle(
    readAuditLog(auditLogPath),
    verifyAuditLog(auditLogPath),
    options
  );
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
  return bundle;
}

/**
 * Recompute an evidence bundle's hash chain, summary and bundle hash.
 * Accepts the bundle object or a path to the exported JSON file.
 */
export function verifyEvidenceBundle(
  bundleOrPath: EvidenceBundle | string
): EvidenceBundleVerification {
  let bundle: EvidenceBundle;
  if (typeof bundleOrPath === 'string') {
    try {
      bundle = JSON.parse(fs.readFileSync(bundleOrPath, 'utf8')) as EvidenceBundle;
    } catch {
      return { valid: false, entries: 0, reason: 'not valid JSON' };
    }
  } else {
    bundle = bundleOrPath;
  }
  const entries = Array.isArray(bundle.entries) ? bundle.entries : [];
  const fail = (reason: string): EvidenceBundleVerification => ({
    valid: false,
    entries: entries.length,
    reason,
  });
  if (bundle.format !== EVIDENCE_FORMAT) return fail(`unknown format ${String(bundle.format)}`);

  let prevHash = AUDIT_GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.seq !== i + 1) return fail(`expected seq ${i + 1}, got ${entry.seq}`);
    if (entry.prevHash !== prevHash) return fail('prevHash does not match the previous entry');
    if (hashAuditEntry(entry.seq, entry.prevHash, entry.event) !== entry.hash) {
      return fail('hash does not match the entry');
    }
    prevHash = entry.hash;
  }
  if (canonicalJson(bundle.summary) !== canonicalJson(summarise(entries))) {
    return fail('summary does not match the entries');
  }
  const { bundleHash, ...unsigned } = bundle;
  if (bundleHashOf(unsigned) !== bundleHash) return fail('bundleHash does not match the bundle');
  // A recorded invalid verification stays invalid, even when the
  // bundled entries recompute cleanly (anchor mismatch, tail
  // truncation) and bundleHash was recomputed over the whole document.
  const recorded = bundle.verification;
  if (!recorded || recorded.valid !== true) {
    const detail = recorded?.reason ? `: ${recorded.reason}` : '';
    const line = recorded?.line !== undefined ? ` (line ${recorded.line})` : '';
    return fail(`recorded verification is invalid${detail}${line}`);
  }
  return { valid: true, entries: entries.length };
}

function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One CSV row per entry: seq, timestamp, type, tool, risk, success, hash. */
export function evidenceToCsv(bundle: EvidenceBundle): string {
  const rows = ['seq,timestamp,type,tool,risk,success,hash'];
  for (const entry of bundle.entries) {
    const event = (entry.event ?? {}) as Record<string, unknown>;
    rows.push(
      [
        entry.seq,
        event.timestamp,
        event.type,
        eventField(event, 'toolName', 'tool_name'),
        eventField(event, 'riskLevel', 'risk_level'),
        event.success,
        entry.hash,
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return rows.join('\n') + '\n';
}
