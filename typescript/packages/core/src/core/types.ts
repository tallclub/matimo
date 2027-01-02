/**
 * Core type definitions for Matimo tool ecosystem
 */

import { ParameterEncodingConfig } from '../encodings/parameter-encoding.js';
import type {
  TRUSTED_APPROVAL_OPTION,
  TrustedApprovalOptions,
} from '../approval/approval-handler.js';

/**
 * Parameter definition for a tool
 */
export interface Parameter {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  // Required on top-level tool parameters by convention; optional here so nested
  // items/properties sub-schemas (e.g. `items: { type: string }`) don't need one —
  // the parent array/object parameter's description already documents the field.
  description?: string;
  required?: boolean;
  enum?: (string | number | boolean)[];
  /**
   * Regular expression the supplied string value must match in full,
   * enforced before policy/approval/execution. Provider tools use it to
   * pin agent-supplied host parts to a single DNS label / provider
   * domain, rejecting URL injection characters.
   */
  pattern?: string;
  default?: unknown;
  /** Inclusive bounds for `type: number` parameters, enforced before execution. */
  min?: number;
  max?: number;
  items?: Parameter;
  properties?: Record<string, Parameter>;
}

/**
 * Authentication configuration for a tool
 */
export interface AuthConfig {
  type?: 'none' | 'api_key' | 'oauth2' | 'basic' | 'bearer' | 'custom';
  location?: 'header' | 'query' | 'body';
  name?: string;
  scheme?: string;
  /**
   * For type: basic — name of the environment variable holding the HTTP Basic Auth username.
   * HttpExecutor will read this env var and the password_env var, base64-encode them as
   * "username:password", and inject `Authorization: Basic <encoded>` automatically.
   */
  username_env?: string;
  /**
   * For type: basic — name of the environment variable holding the HTTP Basic Auth password.
   * Used together with username_env to build the Authorization header automatically.
   */
  password_env?: string;
}

/**
 * HTTP execution configuration
 */
export interface HttpExecution {
  type: 'http';
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  params?: Record<string, string>;
  query_params?: Record<string, string>;
  /**
   * Hostnames this tool may call: exact hosts, or `*.example.com` for
   * any subdomain. Enforced on the fully-resolved URL before headers
   * (and credentials) are templated or sent.
   */
  allowed_hosts?: string[];
  parameter_encoding?: ParameterEncodingConfig[];
  timeout?: number;
}

/**
 * Command execution configuration
 */
export interface CommandExecution {
  type: 'command';
  command: string;
  args?: string[];
  cwd?: string;
  shell?: boolean;
  timeout?: number;
  env?: Record<string, string>;
}

/**
 * Function execution configuration
 * Supports embedded async functions for direct execution
 */
export interface FunctionExecution {
  type: 'function';
  code: string; // JavaScript async function code
  timeout?: number;
}

/**
 * Output schema for tool response validation.
 * TypeScript interface inferred from Zod schema in schema.ts.
 * Properties allows nested output schemas or any unknown structure for flexibility.
 */
export interface OutputSchema {
  type?: string;
  properties?: Record<string, unknown>;
  items?: OutputSchema;
  required?: string[];
  description?: string;
}

/**
 * Rate limiting configuration
 */
export interface RateLimitConfig {
  enabled?: boolean;
  requests_per_minute?: number;
  requests_per_hour?: number;
  burst_size?: number;
}

/**
 * Error handling configuration
 */
export interface ErrorHandlingConfig {
  retry?: number;
  backoff_type?: 'exponential' | 'linear' | 'fixed';
  initial_delay_ms?: number;
  max_delay_ms?: number;
}

/**
 * Tool example configuration
 */
export interface ToolExample {
  name: string;
  params: Record<string, unknown>;
  description?: string;
}

/**
 * Complete tool definition
 */
export interface ToolDefinition {
  name: string;
  version: string;
  description: string;
  parameters?: Record<string, Parameter>;
  execution: HttpExecution | CommandExecution | FunctionExecution;
  authentication?: AuthConfig;
  output_schema?: OutputSchema;
  rate_limiting?: RateLimitConfig;
  error_handling?: ErrorHandlingConfig;
  examples?: ToolExample[];
  deprecated?: boolean;
  deprecation_message?: string;
  tags?: string[];
  /**
   * Whether this tool requires approval before execution
   * Set to true for destructive operations (CREATE, DELETE, DROP, etc.)
   */
  requires_approval?: boolean;
  /**
   * Declared risk level. It can only raise the automatically computed risk,
   * never lower it; a function tool is classified by it (and must declare it).
   */
  risk?: 'low' | 'medium' | 'high' | 'critical';
  /**
   * Tool lifecycle status. Tools without a status are treated as 'approved'.
   * - draft: Agent-created, not yet human-reviewed
   * - approved: Human-reviewed and ready for use
   * - deprecated: Scheduled for removal
   */
  status?: 'draft' | 'approved' | 'deprecated';
  /**
   * Diff-preview declaration: summary template and/or code hook shown to
   * approvers and returned by `preview()`. See policy/preview.ts.
   */
  preview?: import('../policy/preview.js').PreviewDeclaration;
  /**
   * Undo/compensating-action declaration: a compensating tool (run through
   * every execute() gate) or a code hook. See policy/preview.ts.
   */
  undo?: import('../policy/preview.js').UndoDeclaration;
  /**
   * Internal: Path to the tool definition file (set by ToolLoader)
   * Used to resolve relative paths for function executors
   */
  _definitionPath?: string;
}

/**
 * Tool execution result
 */
export interface ExecutionResult {
  success: boolean;
  data?: unknown;
  error?: string;
  statusCode?: number;
  duration: number;
  traceId: string;
}

/**
 * Execution context for a tool run
 */
export interface ExecutionContext {
  traceId: string;
  userId?: string;
  toolName: string;
  parameters: Record<string, unknown>;
  timestamp: Date;
  secrets: Record<string, string>;
}

/**
 * Schema validation error
 */
export interface ValidationError {
  field: string;
  message: string;
  expectedType?: string;
  receivedValue?: unknown;
}

/**
 * Validation result
 */
export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
}

/**
 * Options for MatimoInstance.execute()
 *
 * @example
 * // Single-tenant (reads from process.env)
 * await matimo.execute('slack-send-message', { channel: '#general', text: 'Hello' });
 *
 * // Multi-tenant (credentials supplied per call — never touches process.env)
 * await matimo.execute('slack-send-message', { channel: '#general', text: 'Hello' }, {
 *   credentials: { SLACK_BOT_TOKEN: 'xoxb-tenant-a-token' },
 * });
 */
export interface ExecuteOptions {
  /**
   * Maximum time (ms) to wait for the tool to complete.
   * Overrides the timeout defined in the tool's YAML definition.
   */
  timeout?: number;
  /**
   * Per-call credential overrides. Keys must match the env-var names that the
   * tool's YAML references (e.g. `SLACK_BOT_TOKEN`, `GITHUB_TOKEN`).
   *
   * When provided:
   * - **HttpExecutor**: used for Authorization headers / query params / Basic Auth
   *   instead of `process.env`.
   * - **CommandExecutor**: injected as environment variables into the child process
   *   (`{ ...process.env, ...credentials }`), so spawned scripts see them normally.
   * - **FunctionExecutor**: passed as `context.credentials` to the tool function.
   *
   * When NOT provided the current behaviour is unchanged — credentials are read
   * from `process.env` as before (fully backward-compatible).
   *
   * SECURITY: values are never logged, never persisted, and held only for the
   * duration of the execute() call.
   */
  credentials?: Record<string, string>;
  /**
   * Policy context for the current execution. When a PolicyEngine is active,
   * this context is checked against the tool's requirements before execution.
   */
  context?: import('../policy/types.js').PolicyContext;
  /**
   * Skip approval check for this execution. Use when the caller has already
   * confirmed approval out-of-band, to avoid re-prompting the user.
   * Does not override policy-level quarantine checks (pending_approval state).
   * Default: false
   *
   * Waiver strict mode (B4): ignored in the default `secure` governance
   * mode and in production — a per-call flag cannot waive the approval
   * gate there. Honoured only under explicit `legacy` governance outside
   * production. Host integrations that obtain confirmation themselves
   * (MCP elicitation / trustClientApproval) use an internal channel.
   */
  approved?: boolean;
  /**
   * Approval callback for this call only. In `legacy` governance outside
   * production it takes precedence over the instance's `onApproval` and
   * the global approval handler's callback; in waiver strict mode
   * (`secure` governance or production) it is ignored, so a caller cannot
   * supply its own approver. Configure the approver on the instance
   * (`InitOptions.onApproval`) instead.
   */
  onApproval?: import('../approval/approval-handler.js').ApprovalCallback;
  /** Internal: host-integration approval channel. Not public API. */
  [TRUSTED_APPROVAL_OPTION]?: TrustedApprovalOptions;
  /**
   * Amount charged against the instance's `budgetGuard` spend caps for
   * this call. Defaults to a numeric `params.amount` when present, else 0.
   * A non-finite, negative or non-numeric amount fails the call closed.
   */
  budgetAmount?: number;
  /**
   * Idempotency key for this call. A retry with the same key and params
   * replays the first result instead of executing again (and skips
   * approval — the first call already asked); a concurrent duplicate
   * shares the in-flight call. Same key, different params throws
   * IDEMPOTENCY_CONFLICT. Only successes are cached; records are
   * in-memory with a TTL (see InitOptions.idempotencyTtlSeconds).
   */
  idempotencyKey?: string;
}

/**
 * Bundled resources within a skill directory (scripts, references, assets)
 */
export interface BundledResources {
  scripts: string[];
  references: string[];
  assets: string[];
  other: string[];
}

/**
 * YAML frontmatter for a SKILL.md file
 * Follows agentskills.io/specification
 */
export interface SkillFrontmatter {
  name: string;
  description: string;
  version?: string;
  license?: string;
  compatibility?: string;
  'allowed-tools'?: string | string[];
  metadata?: Record<string, string>;
}

/**
 * A single section of a skill body, parsed from Markdown headings.
 */
export interface SkillSection {
  heading: string;
  level: number;
  content: string;
  tokenEstimate: number;
  children: SkillSection[];
  path: string;
}

/**
 * Parsed skill content (frontmatter + body + structured sections)
 */
export interface ParsedSkill {
  frontmatter: SkillFrontmatter;
  body: string;
  raw: string;
  sections?: SkillSection[];
  totalTokens?: number;
}

/**
 * Catalog metadata for a skill (download count, rating, etc.)
 */
export interface SkillCatalogInfo {
  author: string;
  downloads: number;
  rating: number;
  tags: string[];
  publishedAt: string;
  updatedAt: string;
  repository?: string;
  checksum?: string;
}

/**
 * Complete skill definition
 * Implements agentskills.io specification with Matimo extensions
 */
export interface SkillDefinition {
  name: string;
  description: string;
  version?: string;
  license?: string;
  compatibility?: string;
  allowedTools?: string[];
  metadata?: Record<string, string>;
  body: string;
  /** Structured sections parsed from Markdown headings */
  sections?: SkillSection[];
  /** Approximate total token count for the skill body */
  totalTokens?: number;
  resources: BundledResources;
  source: 'builtin' | 'user' | 'catalog';
  _path?: string; // Internal: path to skill directory
  catalogInfo?: SkillCatalogInfo;
  /**
   * Names of other skills this one depends on. Unscheduled placeholder for
   * future skill composition (a skill declaring it needs another loaded
   * first) — nothing in the loader, registry, or meta-tools reads or
   * enforces this field today. Left in place intentionally; not active work.
   */
  dependsOn?: string[];
}

/**
 * Skill summary for discovery (Level 1 - minimal context)
 */
export interface SkillSummary {
  name: string;
  description: string;
  version?: string;
  license?: string;
  metadata?: Record<string, string>;
  source: 'builtin' | 'user' | 'catalog';
}

/**
 * Options for searching skills
 */
export interface SearchSkillsOptions {
  query?: string;
  category?: string;
  difficulty?: string;
  tags?: string[];
  author?: string;
  limit?: number;
  offset?: number;
  /** Use semantic search via embeddings (requires an EmbeddingProvider) */
  semantic?: boolean;
}

/**
 * Options for selective skill content loading
 */
export interface SkillContentOptions {
  /** Only return sections matching these headings (case-insensitive partial match) */
  sections?: string[];
  /** Maximum total tokens to return */
  maxTokens?: number;
  /** Include the preamble (default: true) */
  includePreamble?: boolean;
  /** Depth limit for section inclusion (1 = top-level only) */
  maxDepth?: number;
}

/**
 * Pluggable embedding provider for semantic skill search.
 * Implement this interface to connect to OpenAI, Cohere, local models, etc.
 */
export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  /** Embedding dimensionality */
  dimensions: number;
}
