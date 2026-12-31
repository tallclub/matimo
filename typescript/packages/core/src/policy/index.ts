/**
 * Policy Engine — barrel export.
 */

export type {
  PolicyEngine,
  PolicyContext,
  PolicyDecision,
  PolicyConfig,
  RiskLevel,
  Violation,
  ValidationResult,
  ValidationContext,
  GovernanceMode,
} from './types.js';
export { DefaultPolicyEngine } from './default-policy.js';
export { validateToolContent, isSSRFTarget } from './content-validator.js';
export { classifyRisk, classifyExecutionRisk, meetsRiskThreshold } from './risk-classifier.js';
export { ToolIntegrityTracker } from './integrity-tracker.js';
export type { IntegrityRecord, IntegrityAction } from './integrity-tracker.js';
export { ApprovalManifest } from './approval-manifest.js';
export type { ApprovalRecord } from './approval-manifest.js';
export type { MatimoEvent, MatimoEventHandler } from './events.js';
export {
  JsonlFileSink,
  FileAuditAnchorStore,
  verifyAuditLog,
  createAuditAnchor,
  defaultAuditAnchorPath,
  redactSecrets,
  hashAuditEntry,
  AUDIT_GENESIS_HASH,
  AUDIT_ANCHOR_SECRET_ENV,
} from './audit-sink.js';
export type {
  AuditSink,
  AuditLogEntry,
  AuditLogVerification,
  AuditAnchor,
  AuditAnchorStore,
  JsonlFileSinkOptions,
  VerifyAuditLogOptions,
} from './audit-sink.js';
