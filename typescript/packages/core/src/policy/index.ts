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
  verifyAuditLog,
  redactSecrets,
  hashAuditEntry,
  AUDIT_GENESIS_HASH,
} from './audit-sink.js';
export type { AuditSink, AuditLogEntry, AuditLogVerification } from './audit-sink.js';
export {
  simulatePolicy,
  parseRecordedCalls,
  parseToolDefinitions,
  serializeSimulationReport,
  formatSimulationReport,
} from './simulator.js';
export type {
  SimulationOutcome,
  SimulationGate,
  RecordedCall,
  SimulationOptions,
  SimulationResult,
  SimulationSummary,
  SimulationReport,
} from './simulator.js';
