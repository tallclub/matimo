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
  EnforcementMode,
} from './types.js';
export { classifyShadowDecision, assertEnforcementMode } from './shadow.js';
export type {
  ShadowDecision,
  ShadowDecisionInput,
  ShadowDecisionKind,
  ShadowGate,
} from './shadow.js';
export { DefaultPolicyEngine } from './default-policy.js';
export { validateToolContent, isSSRFTarget } from './content-validator.js';
export { classifyRisk, classifyExecutionRisk, meetsRiskThreshold } from './risk-classifier.js';
export { ToolIntegrityTracker } from './integrity-tracker.js';
export type { IntegrityRecord, IntegrityAction } from './integrity-tracker.js';
export {
  ApprovalManifest,
  approvalSecretProblem,
  timingSafeEqualStrings,
  MIN_APPROVAL_SECRET_LENGTH,
} from './approval-manifest.js';
export type { ApprovalRecord, ApprovalManifestOptions } from './approval-manifest.js';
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
export {
  listPolicyPacks,
  getPolicyPack,
  createPolicyPack,
  evaluatePolicyPack,
  evaluatePolicyPacks,
  isReadOnlyToolName,
} from './packs.js';
export type {
  PackDecision,
  PackRiskLevel,
  PolicyPack,
  PolicyPackRule,
  PolicyPackEvaluation,
} from './packs.js';
export {
  buildPreview,
  normalizeChange,
  renderTemplate,
  resolveUndoParams,
  validatePreviewUndo,
} from './preview.js';
export type {
  PreviewDeclaration,
  UndoDeclaration,
  DiffPreview,
  PreviewChange,
  ChangeKind,
  ExecutionReceipt,
} from './preview.js';
export { evaluatePreflight, checkPreflightParameters } from './preflight.js';
export type {
  PreflightDecision,
  PreflightCode,
  PreflightDiffEntry,
  PreflightSafeAlternative,
  PreflightParameterError,
  PreflightLimitExceeded,
  PreflightResult,
  PreflightOptions,
  PreflightInput,
} from './preflight.js';
export {
  EVIDENCE_FORMAT,
  buildEvidenceBundle,
  evidenceToCsv,
  exportEvidenceBundle,
  readAuditLog,
  verifyEvidenceBundle,
} from './evidence.js';
export type {
  EvidenceBundle,
  EvidenceBundleVerification,
  EvidenceSummary,
  ExportEvidenceOptions,
} from './evidence.js';
export { OtelAuditSink, eventToSpan } from './otel.js';
export type { OtelSpanData, OtelSpanLike, OtelTracerLike } from './otel.js';
export {
  buildDenial,
  denialDetails,
  denialCodeForPolicyReason,
  defaultSafeAlternative,
  getDenial,
  isDenial,
  DENIAL_CODES,
} from './denial.js';
export type { DenialCode, SafeAlternative, StructuredDenial, DenialInput } from './denial.js';
export { BudgetGuard, KillSwitch } from './budgets.js';
export type { BudgetCode, BudgetDecision, BudgetGuardOptions } from './budgets.js';
export {
  DelegatedAgent,
  resolveDelegation,
  attenuationProblems,
  toolPatternMatches,
  toolPatternIsSubset,
  riskRank,
} from './delegation.js';
export type {
  DelegationRequest,
  DelegationGrant,
  DelegationChainState,
  DelegatedExecutor,
} from './delegation.js';
export { IdempotencyStore, paramsFingerprint, idempotencyPrincipal } from './idempotency.js';
