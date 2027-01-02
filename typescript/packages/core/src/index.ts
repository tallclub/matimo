/**
 * Matimo - Universal AI Agent Tools Ecosystem
 *
 * Framework-agnostic SDK that enables any developer to integrate 1000+ tools
 * across any AI framework (LangChain, CrewAI, Anthropic SDK, etc.).
 */

// Core types and schema
export type {
  Parameter,
  AuthConfig,
  HttpExecution,
  CommandExecution,
  FunctionExecution,
  OutputSchema,
  RateLimitConfig,
  ErrorHandlingConfig,
  ToolDefinition,
  ExecuteOptions,
  SkillDefinition,
  SkillFrontmatter,
  ParsedSkill,
  SkillSummary,
  SearchSkillsOptions,
  BundledResources,
  SkillCatalogInfo,
  SkillSection,
  SkillContentOptions,
  EmbeddingProvider,
} from './core/types.js';
export { ParameterSchema, AuthConfigSchema, ExecutionConfigSchema } from './core/schema.js';
export { ToolLoader } from './core/tool-loader.js';
export { ToolRegistry } from './core/tool-registry.js';
export { SkillLoader } from './core/skill-loader.js';
export { SkillRegistry } from './core/skill-registry.js';
export type { SemanticSearchResult } from './core/skill-registry.js';
export {
  parseSkillSections,
  extractSkillContent,
  listSkillSections,
} from './core/skill-content-parser.js';
export { extractSkillMetadata } from './core/skill-loader.js';
export type { ParsedSkillContent } from './core/skill-content-parser.js';
export { TfIdfEmbeddingProvider, cosineSimilarity } from './core/tfidf-embedding.js';

// Executors
export { CommandExecutor } from './executors/command-executor.js';
export { HttpExecutor } from './executors/http-executor.js';
export { FunctionExecutor } from './executors/function-executor.js';
export type { FunctionToolContext } from './executors/function-executor.js';

// Parameter Encoding
export { applyParameterEncodings } from './encodings/parameter-encoding.js';
export type { ParameterEncodingConfig } from './encodings/parameter-encoding.js';

// Decorators
export {
  tool,
  setGlobalMatimoInstance,
  getGlobalMatimoInstance,
} from './decorators/tool-decorator.js';

// Error handling
export {
  MatimoError,
  ErrorCode,
  createValidationError,
  createExecutionError,
  fromHttpError,
  redactSensitiveText,
  sanitizeErrorValue,
  sanitizeErrorCause,
  ERROR_REDACTED,
} from './errors/matimo-error.js';

// Logging
export {
  MatimoLogger,
  LogLevel,
  LoggerConfig,
  getLoggerConfig,
  setGlobalMatimoLogger,
  getGlobalMatimoLogger,
} from './logging/index.js';
export { WinstonMatimoLogger, createLogger } from './logging/winston-logger.js';

// Matimo instance and namespace
export { MatimoInstance, matimo } from './matimo-instance.js';
export type { InitOptions } from './matimo-instance.js';

// OAuth2 authentication (Phase 2+)
export type {
  OAuth2Provider,
  OAuth2Token,
  OAuth2Config,
  AuthorizationOptions,
  TokenResponse,
  OAuth2Endpoints,
} from './auth/oauth2-config.js';
export type { ProviderDefinition } from './core/schema.js';
export { OAuth2ProviderLoader } from './auth/oauth2-provider-loader.js';
export { OAuth2Handler } from './auth/oauth2-handler.js';

// LangChain integration
export {
  convertToolsToLangChain,
  getSkillsMetadata,
  buildRelevantSkillPrompt,
} from './integrations/langchain.js';
export type { LangChainTool, SkillContext } from './integrations/langchain.js';

// Vercel AI integration
// export { convertToolsToVercelAI } from './integrations/vercel-ai.js';
// export type { VercelAITool, VercelAIToolSet } from './integrations/vercel-ai.js';

// Policy engine
export type {
  PolicyEngine,
  PolicyContext,
  PolicyDecision,
  PolicyConfig,
  PolicyTier,
  RiskLevel,
  Violation,
  ValidationResult,
  ValidationContext,
  HITLCallback,
  HITLRequest,
  GovernanceMode,
  EnforcementMode,
} from './policy/types.js';
export { classifyShadowDecision, assertEnforcementMode } from './policy/shadow.js';
export type {
  ShadowDecision,
  ShadowDecisionInput,
  ShadowDecisionKind,
  ShadowGate,
} from './policy/shadow.js';
export { DefaultPolicyEngine, getTierForTool } from './policy/default-policy.js';
export { validateToolContent, isSSRFTarget } from './policy/content-validator.js';
export {
  classifyRisk,
  classifyExecutionRisk,
  meetsRiskThreshold,
} from './policy/risk-classifier.js';
export { ToolIntegrityTracker } from './policy/integrity-tracker.js';
export {
  ApprovalManifest,
  approvalSecretProblem,
  timingSafeEqualStrings,
  MIN_APPROVAL_SECRET_LENGTH,
} from './policy/approval-manifest.js';
export type { ApprovalManifestOptions } from './policy/approval-manifest.js';
export { loadPolicyFromFile, parsePolicyFile } from './policy/policy-loader.js';
export {
  listPolicyPacks,
  getPolicyPack,
  createPolicyPack,
  evaluatePolicyPack,
  evaluatePolicyPacks,
  isReadOnlyToolName,
} from './policy/packs.js';
export type {
  PackDecision,
  PackRiskLevel,
  PolicyPack,
  PolicyPackRule,
  PolicyPackEvaluation,
} from './policy/packs.js';
export { evaluatePreflight, checkPreflightParameters } from './policy/preflight.js';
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
} from './policy/preflight.js';
export {
  buildDenial,
  denialDetails,
  denialCodeForPolicyReason,
  defaultSafeAlternative,
  getDenial,
  isDenial,
  DENIAL_CODES,
} from './policy/denial.js';
export type {
  DenialCode,
  SafeAlternative,
  StructuredDenial,
  DenialInput,
} from './policy/denial.js';
export { BudgetGuard, KillSwitch } from './policy/budgets.js';
export type { BudgetCode, BudgetDecision, BudgetGuardOptions } from './policy/budgets.js';
export type { MatimoEvent, MatimoEventHandler } from './policy/events.js';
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
} from './policy/audit-sink.js';
export type {
  AuditSink,
  AuditLogEntry,
  AuditLogVerification,
  AuditAnchor,
  AuditAnchorStore,
  JsonlFileSinkOptions,
  VerifyAuditLogOptions,
} from './policy/audit-sink.js';
export {
  simulatePolicy,
  parseRecordedCalls,
  parseToolDefinitions,
  serializeSimulationReport,
  formatSimulationReport,
} from './policy/simulator.js';
export type {
  SimulationOutcome,
  SimulationGate,
  RecordedCall,
  SimulationOptions,
  SimulationResult,
  SimulationSummary,
  SimulationReport,
} from './policy/simulator.js';
export {
  buildPreview,
  normalizeChange,
  renderTemplate,
  resolveUndoParams,
  validatePreviewUndo,
} from './policy/preview.js';
export type {
  PreviewDeclaration,
  UndoDeclaration,
  DiffPreview,
  PreviewChange,
  ChangeKind,
  ExecutionReceipt,
} from './policy/preview.js';
export {
  EVIDENCE_FORMAT,
  buildEvidenceBundle,
  evidenceToCsv,
  exportEvidenceBundle,
  readAuditLog,
  verifyEvidenceBundle,
} from './policy/evidence.js';
export type {
  EvidenceBundle,
  EvidenceBundleVerification,
  EvidenceSummary,
  ExportEvidenceOptions,
} from './policy/evidence.js';
export { OtelAuditSink, eventToSpan } from './policy/otel.js';
export type { OtelSpanData, OtelSpanLike, OtelTracerLike } from './policy/otel.js';
export {
  DelegatedAgent,
  resolveDelegation,
  attenuationProblems,
  toolPatternMatches,
  toolPatternIsSubset,
  riskRank,
} from './policy/delegation.js';
export type {
  DelegationRequest,
  DelegationGrant,
  DelegationChainState,
  DelegatedExecutor,
} from './policy/delegation.js';
export { IdempotencyStore, paramsFingerprint, idempotencyPrincipal } from './policy/idempotency.js';

// Schema validation
export { ToolDefinitionSchema, validateToolDefinition } from './core/schema.js';
export {
  validateToolParameters,
  assertValidToolParameters,
  type ParameterValidationError,
  type ParameterValidationErrorCode,
} from './core/parameter-validation.js';

// Hot-reload
export type { ReloadResult } from './matimo-instance.js';

// Generic Approval System - Simple, scalable flow for any tool
// Tools declare requires_approval in YAML, or system detects destructive keywords
// Single approval callback handles all tools - no per-provider logic needed
export {
  ApprovalHandler,
  DEFAULT_DESTRUCTIVE_KEYWORDS,
  definitionRequiresApproval,
  getGlobalApprovalHandler,
  isWaiverStrictMode,
} from './approval/approval-handler.js';
export type {
  ApprovalRequest,
  ApprovalCallback,
  ApprovalDecision,
} from './approval/approval-handler.js';
export {
  AsyncApprovalStore,
  hashApprovalToken,
  hashApprovalParams,
  signApprovalSnapshot,
  DEFAULT_ASYNC_APPROVAL_TTL_SECONDS,
  MAX_ASYNC_APPROVAL_TTL_SECONDS,
} from './approval/async-approval.js';
export type {
  AsyncApprovalStatus,
  AsyncApprovalErrorCode,
  AsyncApprovalRequestOptions,
  AsyncApprovalTicket,
  AsyncApprovalView,
  AsyncApprovalRecord,
  AsyncApprovalSnapshot,
} from './approval/async-approval.js';
export { createRoutedApprovalCallback, resolveRoute } from './approval/routing.js';
export type {
  ApprovalRoute,
  ApproverTier,
  ApproverFn,
  RoutedApprovalOptions,
  RoutingEvent,
  RoutingEventType,
} from './approval/routing.js';
export {
  SlackApprovalHandler,
  MockSlackClient,
  createSlackWebClient,
  buildSlackApprovalBlocks,
  SLACK_APPROVE_ACTION,
  SLACK_DENY_ACTION,
} from './approval/slack-approval.js';
export type {
  SlackClient,
  SlackApprovalOptions,
  SlackActionPayload,
  SlackPostMessage,
  RecordedSlackMessage,
  SlackWebClientOptions,
} from './approval/slack-approval.js';
export {
  GovernedMcpClient,
  governMcpClient,
  classifyMcpToolRisk,
} from './mcp/client-governance.js';
export type {
  McpClientLike,
  McpToolInfo,
  GovernedMcpClientOptions,
  McpGovernanceEvent,
  McpGovernanceEventType,
} from './mcp/client-governance.js';
export {
  EmailApprovalChannel,
  TeamsApprovalChannel,
  TelegramApprovalChannel,
  MobilePushApprovalChannel,
  MultiChannelApprovalChannel,
  createApprovalCallback,
  parseApprovalDecision,
  redactParams,
} from './approval/channels.js';
export type { ApprovalChannelRequest, ApprovalSender } from './approval/channels.js';

// MCP Server - Model Context Protocol integration
// Exposes all Matimo tools via MCP for Claude Desktop, Cursor, etc.
export { MCPServer, createMCPServer } from './mcp/index.js';
export type { MCPServerOptions } from './mcp/index.js';

// Secret Resolvers - pluggable secret management
export type {
  SecretResolver,
  SecretResolverConfig,
  SecretResolverChainConfig,
} from './mcp/index.js';
export {
  EnvSecretResolver,
  DotenvSecretResolver,
  SecretResolverChain,
  createResolverChain,
} from './mcp/index.js';
export {
  convertParametersToMcpSchema,
  toolToMcpRegistration,
  extractAuthPlaceholders,
} from './mcp/index.js';
