import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { ToolLoader } from './core/tool-loader.js';
import { ToolRegistry } from './core/tool-registry.js';
import { SkillLoader } from './core/skill-loader.js';
import { SkillRegistry } from './core/skill-registry.js';
import type { SemanticSearchResult } from './core/skill-registry.js';
import { CommandExecutor } from './executors/command-executor.js';
import { HttpExecutor } from './executors/http-executor.js';
import { FunctionExecutor } from './executors/function-executor.js';
import { stopInstanceProcesses } from './executors/process-registry.js';
import { runAsInstance } from './executors/executing-instance.js';
import {
  ToolDefinition,
  SkillDefinition,
  SkillSummary,
  SearchSkillsOptions,
  SkillContentOptions,
  EmbeddingProvider,
} from './core/types.js';
import { MatimoError, ErrorCode } from './errors/matimo-error.js';
import {
  MatimoLogger,
  LoggerConfig,
  getLoggerConfig,
  createLogger,
  setGlobalMatimoLogger,
} from './logging/index.js';
import {
  ApprovalHandler,
  NEVER_PRE_APPROVED_TOOLS,
  TRUSTED_APPROVAL_OPTION,
  definitionRequiresApproval,
  getGlobalApprovalHandler,
  isWaiverStrictMode,
  requiresMandatoryHumanApproval,
  type ApprovalCallback,
} from './approval/approval-handler.js';
import type { ExecuteOptions } from './core/types.js';
import type {
  PolicyEngine,
  PolicyContext,
  PolicyConfig,
  HITLCallback,
  GovernanceMode,
  EnforcementMode,
} from './policy/types.js';
import {
  assertEnforcementMode,
  classifyShadowDecision,
  type ShadowDecision,
} from './policy/shadow.js';
import { DefaultPolicyEngine } from './policy/default-policy.js';
import { classifyExecutionRisk, maxRisk } from './policy/risk-classifier.js';
import { loadPolicyFromFile } from './policy/policy-loader.js';
import { ToolIntegrityTracker } from './policy/integrity-tracker.js';
import { ApprovalManifest } from './policy/approval-manifest.js';
import { BudgetGuard } from './policy/budgets.js';
import type { MatimoEvent, MatimoEventHandler } from './policy/events.js';
import type { AuditSink } from './policy/audit-sink.js';
import { applyResponseSizeGuardrail } from './core/response-size-guardrail.js';
import { assertValidToolParameters } from './core/parameter-validation.js';
import {
  AsyncApprovalStore,
  type AsyncApprovalRequestOptions,
  type AsyncApprovalSnapshot,
  type AsyncApprovalTicket,
  type AsyncApprovalView,
} from './approval/async-approval.js';
import { validateParameterPatterns } from './core/parameter-pattern.js';
import {
  evaluatePreflight,
  type PreflightOptions,
  type PreflightResult,
} from './policy/preflight.js';
import { denialCodeForPolicyReason, denialDetails } from './policy/denial.js';
import { buildRelevantSkillPrompt } from './integrations/langchain.js';
import {
  buildPreview,
  resolveUndoParams,
  type DiffPreview,
  type ExecutionReceipt,
} from './policy/preview.js';
import { DelegatedAgent, resolveDelegation, type DelegationRequest } from './policy/delegation.js';
import { IdempotencyStore, idempotencyPrincipal } from './policy/idempotency.js';

/**
 * Find the core skills directory by walking up from process.cwd().
 * Works in CJS (Jest), ESM (tsx), compiled dist, and on all platforms.
 */
function findCoreSkillsPath(): string | null {
  let dir = process.cwd();
  for (let i = 0; i < 20; i++) {
    const candidate = path.join(dir, 'packages', 'core', 'skills');
    if (fs.existsSync(candidate)) return candidate;
    // Also check node_modules/@matimo/core/skills
    const nmCandidate = path.join(dir, 'node_modules', '@matimo', 'core', 'skills');
    if (fs.existsSync(nmCandidate)) return nmCandidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Result of a hot-reload operation
 */
export interface ReloadResult {
  loaded: number;
  removed: number;
  revalidated: number;
  rejected: string[];
  /** True if a mid-load failure caused the registry to be restored to its previous state. */
  rolledBack?: boolean;
}

/**
 * Options for MatimoInstance initialization
 */
const AUTO_APPROVE_WARNING =
  'MATIMO_AUTO_APPROVE=true: every tool call that needs approval (requires_approval, ' +
  'destructive SQL/commands) is approved without a human seeing it. Use only in CI or tests.';

export interface InitOptions extends LoggerConfig {
  toolPaths?: string[];
  /** Skill paths for discovering SKILL.md files (Level 1 discovery) */
  skillPaths?: string[];
  autoDiscover?: boolean;
  includeCore?: boolean;
  /** Custom PolicyEngine implementation. Mutually exclusive with policyConfig and policyFile. */
  policy?: PolicyEngine;
  /** Shorthand to create a DefaultPolicyEngine. Ignored if `policy` is provided. */
  policyConfig?: PolicyConfig;
  /** Path to a policy.yaml file. Loaded into a DefaultPolicyEngine. Ignored if `policy` is provided. */
  policyFile?: string;
  /** Paths containing trusted (developer-authored) tools. Defaults to auto-discovered @matimo/* paths. */
  trustedPaths?: string[];
  /** Paths containing untrusted (agent-created) tools. These tools undergo content validation. */
  untrustedPaths?: string[];
  /**
   * HMAC secret for the approval manifest and for signing async-approval
   * snapshots. Overrides MATIMO_APPROVAL_SECRET env. Set a stable value
   * to restore async-approval snapshots after a restart.
   */
  approvalSecret?: string;
  /** Directory for .matimo-approvals.json. Defaults to process.cwd(). */
  approvalDir?: string;
  /**
   * Approval TTL in seconds. Approvals older than this are treated as expired
   * and the tool must be re-approved. If not set, approvals never expire.
   */
  approvalTtlSeconds?: number;
  /**
   * Default approval behaviour for tools that don't declare
   * `requires_approval`. 'secure' (default): medium-risk-or-above tools
   * (writes, command tools) ask before every call, and per-call approval
   * waivers (`approved: true`, per-call `onApproval`) are ignored.
   * 'legacy': the earlier defaults, including honouring those waivers
   * outside production. Overrides
   * `governanceMode` in the policy config or policy file.
   */
  governanceMode?: GovernanceMode;
  /**
   * Whether gate decisions are enforced or only observed. 'enforce'
   * (default): denials block and approval-required calls ask a human.
   * 'shadow': every gate is evaluated but no real approver is asked —
   * allowed calls execute for real (not a dry run), while calls that would
   * require approval or would be blocked are withheld and `execute()`
   * returns a structured shadow decision instead of throwing. Every
   * decision is emitted as a `tool:shadow_decision` audit event with
   * redacted params. Overrides `enforcement` in the policy config or
   * policy file. Open-source SDK behaviour only; not the hosted Matimo
   * platform's Shadow Mode.
   */
  enforcement?: EnforcementMode;
  /** Event handler for audit events (tool creation, approval, execution, etc.) */
  onEvent?: MatimoEventHandler;
  /**
   * Durable destination for the same audit events, e.g.
   * `new JsonlFileSink('./matimo-audit.jsonl')`. Runs alongside `onEvent`;
   * a failing sink is logged and never fails the tool call.
   */
  auditSink?: AuditSink;
  /**
   * Human-in-the-loop callback for quarantined tools.
   * Called when a tool enters `pending_approval` state (medium-risk in prod with enableHITL).
   * Return `true` to approve, `false` to reject.
   * If not set, quarantined tools are rejected by default.
   */
  onHITL?: HITLCallback;
  /**
   * Per-call approval callback for this instance: decides calls to tools that
   * declare `requires_approval` or whose command/SQL contains a destructive
   * keyword. Takes precedence over the process-wide
   * `getGlobalApprovalHandler().setApprovalCallback()`, so instances serving
   * different tenants never share a reviewer.
   */
  onApproval?: ApprovalCallback;
  /**
   * Budget guard (spend caps, rate limits, kill switch) enforced inside
   * `execute()` before approval and execution: a denied call never runs
   * and is never counted; an allowed call is counted at the gate (so
   * concurrent calls cannot jointly overshoot a cap, and a call that
   * later fails still counts — conservative for money movement). The
   * amount charged is `options.budgetAmount`, else a numeric
   * `params.amount`, else 0. Without a guard, `MATIMO_KILL_SWITCH=1` at
   * init still installs a kill-only guard so the env var is a real
   * emergency stop for `execute()`.
   */
  budgetGuard?: BudgetGuard;
  /**
   * Timeout in milliseconds for the HITL callback.
   * If the callback does not resolve within this time, the tool is auto-rejected.
   * Defaults to no timeout (waits indefinitely).
   */
  hitlTimeoutMs?: number;
  /**
   * Instance-wide default cap (UTF-8 bytes) on a tool's serialized response
   * size, applied to every tool that doesn't declare its own
   * `output_schema.max_response_size`. Falls back to
   * DEFAULT_MAX_RESPONSE_SIZE_BYTES when unset.
   */
  defaultMaxResponseSize?: number;
  /**
   * Default directory `matimo_create_skill` writes new skills to when the
   * caller doesn't pass `target_dir` explicitly. Lets a host configure the
   * write location once at startup instead of relying on every agent call
   * to pass `target_dir` correctly. Falls back to `./matimo-tools/skills`.
   */
  defaultSkillWriteDir?: string;
  /**
   * Max undoable executions kept in memory for undo() (FIFO eviction).
   * Only tools declaring `undo:` are recorded. Default 1000.
   */
  maxExecutionRecords?: number;
  /**
   * How long an idempotency key replays its first result, seconds.
   * Default 3600. Records are in-memory only.
   */
  idempotencyTtlSeconds?: number;
  /** Max idempotency records kept (FIFO eviction of settled ones). Default 10000. */
  idempotencyMaxEntries?: number;
}

/**
 * Matimo Instance - Single initialization point for tool execution
 * Combines loader, registry, and executors into one interface
 */
export class MatimoInstance {
  // Sentinel value used to distinguish HITL timeout from explicit rejection
  private static readonly HITL_TIMEOUT_SENTINEL = Symbol('HITL_TIMEOUT');

  private toolPaths: string[];
  private skillPaths: string[];
  private loader: ToolLoader;
  private registry: ToolRegistry;
  private skillLoader: SkillLoader;
  private skillRegistry: SkillRegistry;
  private commandExecutor: CommandExecutor;
  private httpExecutor: HttpExecutor;
  private functionExecutor: FunctionExecutor;
  private readonly instanceId: string = randomUUID();
  private logger: MatimoLogger;
  private approvalHandler: ApprovalHandler;
  private defaultMaxResponseSize: number | undefined;
  private defaultSkillWriteDir: string | undefined;

  // Policy engine fields — runtime-enforced encapsulation via ES #private
  #policy: PolicyEngine;
  #integrityTracker: ToolIntegrityTracker;
  #approvalManifest: ApprovalManifest | null;
  #onEvent: MatimoEventHandler | null;
  #auditSink: AuditSink | null;
  #hitlCallback: HITLCallback | null;
  #hitlTimeoutMs: number | null;
  #approvalCallback: ApprovalCallback | null;
  #governanceMode: GovernanceMode | null;
  #enforcement: EnforcementMode | null;
  #executionRecords = new Map<
    string,
    {
      toolName: string;
      params: Record<string, unknown>;
      result: unknown;
      timestamp: string;
      undone: boolean;
      undoing: boolean;
    }
  >();
  #maxExecutionRecords: number;
  #idempotency: IdempotencyStore;
  #trustedPaths: string[];
  #untrustedPaths: string[];
  #policyFile: string | null;
  #asyncApprovals: AsyncApprovalStore;
  #budgetGuard: BudgetGuard | null;

  private constructor(
    toolPaths: string[],
    skillPaths: string[],
    logger: MatimoLogger,
    policyOptions: {
      policy: PolicyEngine;
      trustedPaths?: string[];
      untrustedPaths?: string[];
      approvalSecret?: string;
      approvalDir?: string;
      approvalTtlSeconds?: number;
      onEvent?: MatimoEventHandler;
      auditSink?: AuditSink;
      onHITL?: HITLCallback;
      onApproval?: ApprovalCallback;
      governanceMode?: GovernanceMode;
      enforcement?: EnforcementMode;
      hitlTimeoutMs?: number;
      maxExecutionRecords?: number;
      idempotencyTtlSeconds?: number;
      idempotencyMaxEntries?: number;
      policyFile?: string;
      defaultMaxResponseSize?: number;
      defaultSkillWriteDir?: string;
      budgetGuard?: BudgetGuard;
    }
  ) {
    this.toolPaths = toolPaths;
    this.skillPaths = skillPaths;
    this.logger = logger;
    this.defaultMaxResponseSize = policyOptions.defaultMaxResponseSize;
    this.defaultSkillWriteDir = policyOptions.defaultSkillWriteDir;
    this.loader = new ToolLoader();
    this.registry = new ToolRegistry();
    this.skillLoader = new SkillLoader();
    this.skillRegistry = new SkillRegistry();
    // Use the first path (primary) as working directory for command executor
    const workingDir = toolPaths.length > 0 ? path.dirname(toolPaths[0]) : process.cwd();
    this.commandExecutor = new CommandExecutor(workingDir);
    this.httpExecutor = new HttpExecutor();
    this.functionExecutor = new FunctionExecutor(toolPaths[0] || '');
    this.approvalHandler = getGlobalApprovalHandler();
    if (this.approvalHandler.isAutoApproveEnabled()) {
      this.logger.warn(AUTO_APPROVE_WARNING);
    }

    // Policy engine setup — always present; static init() defaults to a
    // DefaultPolicyEngine() when the caller supplies no policy option.
    this.#policy = policyOptions.policy;
    this.#trustedPaths = policyOptions.trustedPaths ?? [];
    this.#untrustedPaths = policyOptions.untrustedPaths ?? [];
    this.#integrityTracker = new ToolIntegrityTracker();
    this.#onEvent = policyOptions.onEvent ?? null;
    this.#auditSink = policyOptions.auditSink ?? null;
    this.#hitlCallback = policyOptions.onHITL ?? null;
    this.#hitlTimeoutMs = policyOptions.hitlTimeoutMs ?? null;
    this.#approvalCallback = policyOptions.onApproval ?? null;
    this.#governanceMode = policyOptions.governanceMode ?? null;
    this.#enforcement =
      policyOptions.enforcement === undefined
        ? null
        : assertEnforcementMode(policyOptions.enforcement);
    this.#maxExecutionRecords = policyOptions.maxExecutionRecords ?? 1000;
    this.#idempotency = new IdempotencyStore(
      policyOptions.idempotencyTtlSeconds,
      policyOptions.idempotencyMaxEntries
    );
    this.#policyFile = policyOptions.policyFile ?? null;
    // A supplied guard already honours MATIMO_KILL_SWITCH in its own
    // constructor; without one, the env var alone installs a kill-only
    // guard so execute() is actually stopped.
    const envKill = (process.env.MATIMO_KILL_SWITCH ?? '').toLowerCase();
    this.#budgetGuard =
      policyOptions.budgetGuard ??
      (envKill === '1' || envKill === 'true' ? new BudgetGuard() : null);

    // Async approvals: snapshots are HMAC-signed with the approval
    // secret (stable across restarts when configured); without one the
    // store generates an ephemeral secret and snapshots verify only
    // within this instance.
    this.#asyncApprovals = new AsyncApprovalStore({
      snapshotSecret: policyOptions.approvalSecret ?? process.env.MATIMO_APPROVAL_SECRET,
    });
    // Validate the resolved enforcement mode now (an invalid value in a
    // policy config must fail at init, not silently enforce), and make
    // shadow mode impossible to miss in the logs: allowed calls still run.
    if (this.getEnforcement() === 'shadow') {
      this.logger.warn(
        "enforcement: 'shadow' — allowed calls execute for real; calls that would " +
          'require approval or would be blocked are withheld and returned as ' +
          'shadow decisions. No approver will be asked.'
      );
    }

    // Approval manifest
    const approvalDir = policyOptions.approvalDir ?? process.cwd();
    this.#approvalManifest = new ApprovalManifest(
      approvalDir,
      policyOptions.approvalSecret,
      policyOptions.approvalTtlSeconds
    );

    // Freeze policy to prevent runtime mutation by agents.
    // (The SDK's own reloadPolicy() bypasses the frozen reference by replacing #policy.)
    Object.freeze(this.#policy);
  }

  /**
   * Initialize Matimo with tools from directory or auto-discovery
   * @param options - Initialization options (string for backward compatibility)
   * @returns MatimoInstance ready to execute tools
   *
   * @example
   * // Backward compatible - single path
   * const matimo = await MatimoInstance.init('./tools');
   *
   * // New - auto-discovery
   * const matimo = await MatimoInstance.init({ autoDiscover: true });
   *
   * // Explicit paths with logging config
   * const matimo = await MatimoInstance.init({
   *   toolPaths: ['./tools'],
   *   logLevel: 'debug',
   *   logFormat: 'json'
   * });
   *
   * // Custom logger
   * const matimo = await MatimoInstance.init({
   *   toolPaths: ['./tools'],
   *   logger: myCustomLogger
   * });
   */
  static async init(options?: InitOptions | string): Promise<MatimoInstance> {
    let finalOptions: InitOptions;

    // Backward compatibility: if string is passed, treat as toolPath
    if (typeof options === 'string') {
      finalOptions = {
        toolPaths: [options],
        autoDiscover: false,
        includeCore: false,
      };
    } else {
      finalOptions = {
        autoDiscover: false,
        includeCore: true,
        ...options,
      };
    }

    // Initialize logger from config and environment variables
    const loggerConfig = getLoggerConfig({
      logLevel: finalOptions.logLevel,
      logFormat: finalOptions.logFormat,
      logger: finalOptions.logger,
    });
    const logger = createLogger(loggerConfig);

    // Set global logger for use by modules
    setGlobalMatimoLogger(logger);

    logger.debug('Matimo SDK initializing', {
      logLevel: loggerConfig.logLevel,
      logFormat: loggerConfig.logFormat,
      hasPaths: !!finalOptions.toolPaths?.length,
      autoDiscover: finalOptions.autoDiscover,
    });

    const toolPaths: string[] = [];
    const skillPaths: string[] = [];

    // Include core tools (calculator, etc.) - currently not used in monorepo
    // Use explicit toolPaths or autoDiscover instead
    // if (finalOptions.includeCore) { ... }

    // Add explicit tool paths
    if (finalOptions.toolPaths) {
      toolPaths.push(...finalOptions.toolPaths);
      logger.debug(`Adding explicit tool paths`, { count: finalOptions.toolPaths.length });
    }

    // Add explicit skill paths (include core skills by default)
    if (finalOptions.skillPaths) {
      skillPaths.push(...finalOptions.skillPaths);
      logger.debug(`Adding explicit skill paths`, { count: finalOptions.skillPaths.length });
    }
    // Always include core skills bundled with Matimo
    const coreSkillsPath = findCoreSkillsPath();
    if (coreSkillsPath && !skillPaths.includes(coreSkillsPath)) {
      skillPaths.push(coreSkillsPath);
      logger.debug(`Including core skills`, { path: coreSkillsPath });
    }

    // Auto-discover @matimo/* packages
    if (finalOptions.autoDiscover) {
      const discoveredPaths = new ToolLoader().autoDiscoverPackages();
      toolPaths.push(...discoveredPaths);
      logger.debug(`Auto-discovered tool paths`, { count: discoveredPaths.length });

      // Also discover skill paths from the same @matimo/* packages
      // Each discovered tool path is like @matimo/slack/tools/ — sibling skills/ may exist
      for (const toolPath of discoveredPaths) {
        const pkgDir = path.dirname(toolPath); // e.g. @matimo/slack/
        const pkgSkillsPath = path.join(pkgDir, 'skills');
        if (fs.existsSync(pkgSkillsPath) && !skillPaths.includes(pkgSkillsPath)) {
          skillPaths.push(pkgSkillsPath);
        }
      }
      logger.debug(`Auto-discovered skill paths`, { count: skillPaths.length });
    }

    // Build policy engine. Always construct one — a zero-config call gets a
    // DefaultPolicyEngine() so execute() is never left ungated (matches Python's
    // Matimo.init(), which cannot reach a "no policy" state either).
    let policy: PolicyEngine;
    if (finalOptions.policy) {
      policy = finalOptions.policy;
    } else if (finalOptions.policyFile) {
      policy = loadPolicyFromFile(finalOptions.policyFile);
    } else if (finalOptions.policyConfig) {
      policy = new DefaultPolicyEngine(finalOptions.policyConfig);
    } else {
      policy = new DefaultPolicyEngine();
    }

    const instance = new MatimoInstance(toolPaths, skillPaths, logger, {
      policy,
      trustedPaths: finalOptions.trustedPaths,
      untrustedPaths: finalOptions.untrustedPaths,
      approvalSecret: finalOptions.approvalSecret,
      approvalDir: finalOptions.approvalDir,
      onEvent: finalOptions.onEvent,
      auditSink: finalOptions.auditSink,
      onHITL: finalOptions.onHITL,
      onApproval: finalOptions.onApproval,
      governanceMode: finalOptions.governanceMode,
      enforcement: finalOptions.enforcement,
      hitlTimeoutMs: finalOptions.hitlTimeoutMs,
      approvalTtlSeconds: finalOptions.approvalTtlSeconds,
      policyFile: finalOptions.policyFile,
      defaultMaxResponseSize: finalOptions.defaultMaxResponseSize,
      defaultSkillWriteDir: finalOptions.defaultSkillWriteDir,
      maxExecutionRecords: finalOptions.maxExecutionRecords,
      budgetGuard: finalOptions.budgetGuard,
      idempotencyTtlSeconds: finalOptions.idempotencyTtlSeconds,
      idempotencyMaxEntries: finalOptions.idempotencyMaxEntries,
    });

    // Load tools from all paths
    const allTools = instance.loader.loadToolsFromMultiplePaths(toolPaths);
    instance.registry.registerAll(Array.from(allTools.values()));

    // Load skills from all paths
    for (const skillPath of skillPaths) {
      try {
        const skillsFromPath = instance.skillLoader.loadSkillsFromDirectory(
          skillPath,
          skillPath.includes('core') ? 'builtin' : 'user'
        );
        instance.skillRegistry.registerAll(skillsFromPath);
      } catch (err) {
        logger.warn(`Failed to load skills from path: ${skillPath}`, {
          error: (err as Error).message,
        });
      }
    }

    logger.info(`Matimo SDK initialized successfully`, {
      toolCount: allTools.size,
      skillCount: instance.skillRegistry.count(),
      paths: toolPaths.length,
      skillPaths: skillPaths.length,
    });

    return instance;
  }

  /**
   * Stop the background processes this instance started with execute_start.
   * Call it when you are done with the instance.
   */
  async close(): Promise<void> {
    await stopInstanceProcesses(this.instanceId);
  }

  /**
   * Get tool paths
   * @returns Array of tool paths
   */
  getToolPaths(): string[] {
    return [...this.toolPaths];
  }

  /**
   * Get the logger instance
   * @returns MatimoLogger instance
   */
  getLogger(): MatimoLogger {
    return this.logger;
  }

  /**
   * Async approval: submit a call for a human to decide later, without
   * blocking the agent on the synchronous `onApproval` callback.
   *
   * Policy is checked now (a policy-denied call gets no token); the
   * approval itself is bound to these exact params, expires after
   * `ttlSeconds` (default 1h), and can be resumed exactly once with
   * {@link resumeAsyncApproval}. The token is returned once — only its
   * hash is stored.
   */
  requestAsyncApproval(
    toolName: string,
    params: Record<string, unknown>,
    options?: AsyncApprovalRequestOptions
  ): AsyncApprovalTicket {
    const tool = this.registry.get(toolName);
    if (!tool) {
      const availableTools = this.registry.getAll().map((t) => t.name);
      throw new MatimoError(`Tool '${toolName}' not found in registry`, ErrorCode.TOOL_NOT_FOUND, {
        toolName,
        availableTools,
      });
    }
    const context: PolicyContext = options?.context ?? {};
    const decision = this.#policy.canExecute(context, tool);
    if (decision.allowed === false) {
      throw new MatimoError(
        `Policy denied execution of '${toolName}': ${decision.reason}`,
        ErrorCode.POLICY_DENIED,
        {
          toolName,
          reason: decision.reason,
          riskLevel: decision.riskLevel,
          ...denialDetails({
            code: denialCodeForPolicyReason(decision.reason),
            tool: toolName,
            reason: decision.reason,
          }),
        }
      );
    }
    const ticket = this.#asyncApprovals.create(toolName, params, options);
    this.#emitEvent({
      type: 'tool:async_approval_requested',
      toolName,
      approvalId: ticket.approvalId,
      agentId: context.agentId,
      expiresAt: ticket.expiresAt,
      timestamp: new Date().toISOString(),
    });
    return ticket;
  }

  /** Status of an async approval (params redacted), or null when unknown. */
  getAsyncApprovalStatus(approvalId: string): AsyncApprovalView | null {
    return this.#asyncApprovals.status(approvalId);
  }

  /** Record a human's approval. Refuses self-approval by the requester. */
  approveAsyncApproval(
    approvalId: string,
    token: string,
    decision: { approver: string; reason?: string }
  ): AsyncApprovalView {
    const view = this.#asyncApprovals.approve(approvalId, token, decision);
    this.#emitEvent({
      type: 'tool:approval_granted',
      toolName: view.tool,
      timestamp: new Date().toISOString(),
    });
    return view;
  }

  /** Record a human's denial. The call can never be resumed. */
  denyAsyncApproval(
    approvalId: string,
    token: string,
    decision: { approver: string; reason?: string }
  ): AsyncApprovalView {
    const view = this.#asyncApprovals.deny(approvalId, token, decision);
    this.#emitEvent({
      type: 'tool:approval_denied',
      toolName: view.tool,
      reason: decision.reason ?? `Async approval denied by ${decision.approver}`,
      timestamp: new Date().toISOString(),
    });
    return view;
  }

  /**
   * Execute an approved async approval exactly once, with the exact
   * params that were approved. Consumes the token before executing, so
   * a failed execution cannot be replayed. Policy is re-checked by
   * `execute()`; a quarantined tool's async approval is recorded in the
   * approval manifest, like a HITL approval.
   *
   * The recorded decision is presented to `execute()` over the internal
   * trusted channel (waiver strict mode, B4) — never as the public
   * `approved: true` waiver, which secure mode ignores. Mandatory-human
   * calls (`execute` with a shell, `matimo_approve_tool`) are the
   * exception: the async decision does not waive them, the
   * host-configured approver is asked synchronously at resume, and if
   * none is configured the resume is refused WITHOUT consuming the
   * approval. A host approver's rejection at resume does consume it.
   *
   * Limits: the approver name is caller-supplied and not authenticated
   * by Matimo (the host must verify identity and keep approve/deny away
   * from the requesting agent), and restoring an older pre-resume
   * snapshot into a fresh instance can replay a call whose consumed
   * state was never persisted. See docs/api-reference/ASYNC_APPROVAL.md.
   */
  async resumeAsyncApproval(
    approvalId: string,
    token: string,
    options?: {
      params?: Record<string, unknown>;
      credentials?: Record<string, string>;
      timeout?: number;
    }
  ): Promise<unknown> {
    // Validate without consuming first: a mandatory-human call still
    // needs the host approver at resume, and refusing here (no host
    // approver configured) must not burn the single-use approval.
    const peeked = this.#asyncApprovals.peekApproved(approvalId, token, options?.params);
    const mandatoryHuman =
      NEVER_PRE_APPROVED_TOOLS.has(peeked.tool) ||
      requiresMandatoryHumanApproval(peeked.tool, peeked.params);
    const hostApprover = this.#approvalCallback ?? this.approvalHandler.getApprovalCallback();
    if (mandatoryHuman && !hostApprover) {
      throw new MatimoError(
        `Async approval ${approvalId} for '${peeked.tool}' needs a host-configured ` +
          'approver at resume (mandatory-human call); the approval was not consumed. ' +
          'Configure onApproval on the instance and resume again before it expires.',
        ErrorCode.EXECUTION_FAILED,
        {
          toolName: peeked.tool,
          approvalId,
          approvalErrorCode: 'approval_mandatory_human_required',
        }
      );
    }
    const record = this.#asyncApprovals.consume(approvalId, token, options?.params);
    const tool = this.registry.get(record.tool);
    if (tool && this.#approvalManifest) {
      const decision = this.#policy.canExecute(record.context, tool);
      if (decision.allowed === 'pending_approval') {
        const yamlHash =
          this.#integrityTracker.getHash(tool.name) ??
          this.#approvalManifest.computeHash(JSON.stringify(tool));
        this.#approvalManifest.approve(tool.name, yamlHash);
      }
    }
    return this.execute(record.tool, record.params, {
      // Internal trusted channel (B4): the human decision was recorded
      // by approveAsyncApproval for these exact params. The public
      // `approved: true` waiver is ignored in waiver strict mode and
      // must never be how an async resume presents its decision.
      [TRUSTED_APPROVAL_OPTION]: { approved: true },
      context: record.context,
      credentials: options?.credentials,
      timeout: options?.timeout,
    });
  }

  /**
   * Snapshot pending/decided async approvals for host persistence.
   * The snapshot is HMAC-signed; unsigned/tampered snapshots and
   * re-imports that would revive a consumed approval are rejected.
   */
  exportAsyncApprovals(): AsyncApprovalSnapshot {
    return this.#asyncApprovals.exportSnapshot();
  }

  /** Restore a snapshot from {@link exportAsyncApprovals}. Returns count. */
  importAsyncApprovals(snapshot: AsyncApprovalSnapshot): number {
    return this.#asyncApprovals.importSnapshot(snapshot);
  }

  /**
   * Agent Preflight: "can I do this?" — evaluate every gate `execute()`
   * would apply (tool lookup, policy, parameter sanity, quarantine,
   * per-call approval, host limits) WITHOUT executing the tool and
   * WITHOUT asking an approver.
   *
   * Returns a machine-readable decision (`allow` / `require_approval` /
   * `deny`), a stable `code`, the `approver` who would decide, a redacted
   * `diff` of the proposed change, and a `safeAlternative` when the call
   * as proposed should not run. Never throws for a denied call — denial
   * is data here, so agents can branch on it.
   */
  preflight(
    toolName: string,
    params: Record<string, unknown>,
    options?: PreflightOptions
  ): PreflightResult {
    const tool = this.registry.get(toolName) ?? null;
    const context: PolicyContext = options?.context ?? {};
    const decision = tool ? this.#policy.canExecute(context, tool) : null;

    let requiresApproval = false;
    let approvalBypassed = false;
    let quarantinePreApproved = false;
    if (tool) {
      const executionType = (tool.execution.type || '') as string;
      let scanContent: string | undefined;
      if (executionType === 'command' && typeof params.command === 'string') {
        scanContent = params.command;
      } else if (typeof params.sql === 'string') {
        scanContent = params.sql;
      } else if (process.env.MATIMO_APPROVAL_SCAN_ALL_PARAMS === 'true') {
        const parts = Object.values(params).filter(
          (value): value is string => typeof value === 'string'
        );
        if (parts.length > 0) scanContent = parts.join(' ');
      }
      requiresApproval =
        requiresMandatoryHumanApproval(toolName, params) ||
        this.approvalHandler.requiresApproval(
          definitionRequiresApproval(tool, this.getGovernanceMode()),
          scanContent
        );
      approvalBypassed = this.approvalHandler.isPreApproved(toolName, params);
      if (decision?.allowed === 'pending_approval' && this.#approvalManifest) {
        const yamlHash =
          this.#integrityTracker.getHash(tool.name) ??
          this.#approvalManifest.computeHash(JSON.stringify(tool));
        quarantinePreApproved = this.#approvalManifest.isApproved(tool.name, yamlHash);
      }
    }

    const metadataApprover = context.metadata?.approver;
    return evaluatePreflight({
      toolName,
      tool,
      availableTools: this.registry.getAll().map((t) => t.name),
      params,
      policyDecision: decision,
      riskLevel: tool
        ? decision && decision.allowed !== true && decision.riskLevel
          ? decision.riskLevel
          : classifyExecutionRisk(tool)
        : 'medium',
      requiresApproval,
      approvalBypassed,
      quarantinePreApproved,
      approver:
        options?.approver ?? (typeof metadataApprover === 'string' ? metadataApprover : undefined),
      limits: options?.limits,
      current: options?.current,
    });
  }

  /** Alias for {@link preflight}: `matimo.canI('refund_create', {...})`. */
  canI(
    toolName: string,
    params: Record<string, unknown>,
    options?: PreflightOptions
  ): PreflightResult {
    return this.preflight(toolName, params, options);
  }

  /**
   * Execute a tool by name with parameters.
   *
   * @param toolName - Name of the tool to execute
   * @param params - Tool parameters
   * @param options - Optional execution options
   * @param options.timeout - Execution timeout in milliseconds
   * @param options.credentials - Per-call credential overrides (multi-tenant support).
   *   Keys must match the env-var names the tool references (e.g. `SLACK_BOT_TOKEN`).
   *   When provided, they take precedence over `process.env` for that single call.
   *   Values are never logged and held in memory only for the duration of the call.
   * @returns Tool execution result. Under `enforcement: 'shadow'`, a call
   *   that would require approval or would be blocked is withheld instead:
   *   it returns a structured shadow decision (`shadow: true`,
   *   `executed: false`, `success: false`, `decision`, `gate`, `reason`,
   *   `redactedParams`) and no approver is asked. Allowed calls execute
   *   and return their normal result.
   */
  async execute(
    toolName: string,
    params: Record<string, unknown>,
    options?: ExecuteOptions
  ): Promise<unknown> {
    if (options?.idempotencyKey !== undefined) {
      const { result, replayed } = await this.#idempotency.run(
        toolName,
        options.idempotencyKey,
        params,
        () => this.#executeInternal(toolName, params, options),
        // Scope the key to the caller: another principal reusing the
        // same key must execute (and be approved) on its own, never
        // replay this caller's result.
        idempotencyPrincipal(options.context, options.credentials)
      );
      if (replayed) {
        this.#emitEvent({
          type: 'tool:idempotent_replay',
          toolName,
          ...(options.context?.agentId !== undefined ? { agentId: options.context.agentId } : {}),
          idempotencyKey: options.idempotencyKey,
          timestamp: new Date().toISOString(),
        });
      }
      return result;
    }
    return this.#executeInternal(toolName, params, options);
  }

  async #executeInternal(
    toolName: string,
    params: Record<string, unknown>,
    options?: ExecuteOptions,
    onTraceId?: (traceId: string) => void
  ): Promise<unknown> {
    const tool = this.registry.get(toolName);
    if (!tool) {
      const availableTools = this.registry.getAll().map((t) => t.name);
      this.logger.error(`Tool not found: ${toolName}`, {
        toolName,
        availableTools,
      });
      throw new MatimoError(`Tool '${toolName}' not found in registry`, ErrorCode.TOOL_NOT_FOUND, {
        toolName,
        availableTools,
        ...denialDetails({
          code: 'tool_not_found',
          tool: toolName,
          reason: `Tool '${toolName}' not found in registry`,
          availableTools,
        }),
      });
    }

    // Argument validation first — before policy, human approval (incl.
    // MCP elicitation) or execution — so a malformed call is rejected
    // outright instead of being put in front of an approver or run.
    assertValidToolParameters(tool, params);

    this.logger.debug(`Executing tool: ${toolName}`, {
      toolName,
      paramCount: Object.keys(params).length,
    });

    // Set once every gate (policy, quarantine, approval) has passed: from then
    // on the call is the tool's own run and ends in tool:executed or
    // tool:execution_failed. Gate refusals have their own events.
    let run: { traceId: string; startedAt: number } | undefined;

    try {
      // Parameter patterns (e.g. provider host labels) are checked before
      // policy/approval so a malformed or injected value is never put in
      // front of a human approver or an executor.
      validateParameterPatterns(tool, params);

      // Policy check: enforce RBAC and tool status before any execution
      // Policy check: enforce RBAC and tool status before any execution.
      // Every gate is evaluated before any of them is acted on, so shadow
      // mode can report the first gate that would have stopped the call
      // without asking a real approver. Evaluating a gate has no side
      // effects; acting on it (below) is what enforcement means.
      const policyContext: PolicyContext = options?.context ?? {};

      // Approval-integrity check — an untrusted (agent-created) tool claiming
      // `status: approved` may only run while its current on-disk YAML matches
      // a signed approval record. Editing the definition after approval voids
      // that approval, and neither HITL quarantine nor the per-call prompt may
      // resurrect it: it must go through matimo_approve_tool again (admin,
      // not the creator). This also covers a tool loaded at init() from an
      // already-edited file, which never passes through reloadTools()
      // validation. Mirrors the check in Matimo.execute() (Python).
      const voided = this.#voidedApprovalReason(tool);
      if (voided !== null) {
        this.#emitEvent({
          type: 'tool:execution_denied',
          toolName,
          reason: voided,
          agentId: policyContext.agentId,
          timestamp: new Date().toISOString(),
        });
        throw new MatimoError(
          `Policy denied execution of '${toolName}': ${voided}`,
          ErrorCode.POLICY_DENIED,
          {
            toolName,
            reason: voided,
            ...denialDetails({
              code: denialCodeForPolicyReason(voided),
              tool: toolName,
              reason: voided,
            }),
          }
        );
      }

      // Policy check: enforce RBAC and tool status before any execution
      const decision = this.#policy.canExecute(policyContext, tool);

      // Budget guard + kill switch, phase 1 (check only): enforced inside
      // execute() so every entry point (SDK, LangChain, MCP) is covered,
      // and checked before approval so a human is never asked to approve
      // a call the budget would deny. Phase 2 records after approval.
      this.#enforceBudget(toolName, params, options, policyContext, false);

      // Simple approval flow:
      // 1. Check if tool requires approval (from YAML or keyword detection)
      // 2. Check if pre-approved via env vars
      // 3. Call approval callback if not pre-approved

      // Prefer execution-type-specific checks to reduce false positives.
      // - `command` tools: scan `params.command`
      // - SQL tools (convention): scan `params.sql`
      // If configured via `MATIMO_APPROVAL_SCAN_ALL_PARAMS=true`, fall back
      // to scanning all string-valued params.
      const executionType = (tool.execution.type || '') as string;
      let scanContent: string | undefined;

      if (executionType === 'command' && typeof params.command === 'string') {
        scanContent = params.command;
      } else if (typeof params.sql === 'string') {
        scanContent = params.sql;
      } else if (process.env.MATIMO_APPROVAL_SCAN_ALL_PARAMS === 'true') {
        const parts: string[] = [];
        for (const val of Object.values(params)) {
          if (typeof val === 'string') parts.push(val);
        }
        if (parts.length > 0) scanContent = parts.join(' ');
      }

      // Some calls (execute with a shell) always need a human, whatever the YAML
      // or the pre-approval settings say.
      const mandatoryHuman =
        NEVER_PRE_APPROVED_TOOLS.has(toolName) ||
        requiresMandatoryHumanApproval(toolName, params);

      const requiresApproval =
        mandatoryHuman ||
        this.approvalHandler.requiresApproval(
          definitionRequiresApproval(tool, this.getGovernanceMode()),
          scanContent
        );

      // Waiver strict mode (B4): in `secure` governance (the default) or
      // production, per-call waivers cannot bypass the gate — neither
      // `approved: true` nor a caller-supplied `onApproval` that could
      // simply approve itself. Only the host-configured path decides:
      // instance `onApproval`, the global handler, operator pre-approval,
      // or a host integration's internal trusted channel (MCP elicitation
      // / trustClientApproval, framework confirmation). The explicit
      // escape is `legacy` governance outside production. Waivers are
      // never honoured for mandatory-human calls either way.
      const waiverStrict = isWaiverStrictMode(this.getGovernanceMode(), policyContext.environment);
      // Only a well-formed trusted value counts; anything else under the
      // symbol (forged shapes, truthy stand-ins) is ignored, fail-closed.
      const rawTrusted = options?.[TRUSTED_APPROVAL_OPTION];
      const trustedApproval =
        rawTrusted !== null && typeof rawTrusted === 'object'
          ? {
              approved: rawTrusted.approved === true,
              onApproval:
                typeof rawTrusted.onApproval === 'function' ? rawTrusted.onApproval : undefined,
            }
          : undefined;
      if (waiverStrict && (options?.approved === true || options?.onApproval)) {
        this.logger.warn(
          `Ignoring per-call approval waiver for '${toolName}': waiver strict mode ` +
            `(${this.getGovernanceMode()} governance` +
            `${policyContext.environment ? `, environment '${policyContext.environment}'` : ''}) ` +
            'requires the host-configured approver',
          { toolName }
        );
      }
      const skipApprovalPrompt =
        (trustedApproval?.approved === true || (!waiverStrict && options?.approved === true)) &&
        !mandatoryHuman;

      // Approval would be bypassed without asking anyone. False for a
      // mandatory-human call: isPreApproved() refuses those and
      // skipApprovalPrompt is already false for them.
      const approvalBypassed =
        this.approvalHandler.isPreApproved(toolName, params) || skipApprovalPrompt;

      if (this.getEnforcement() === 'shadow') {
        const shadowDecision = classifyShadowDecision({
          toolName,
          riskLevel:
            decision.allowed === true
              ? classifyExecutionRisk(tool)
              : (decision.riskLevel ?? classifyExecutionRisk(tool)),
          params,
          policyDecision:
            decision.allowed === true
              ? 'allowed'
              : decision.allowed === false
                ? 'denied'
                : 'pending_approval',
          policyReason: decision.allowed === true ? undefined : decision.reason,
          quarantinePreApproved:
            decision.allowed === 'pending_approval' && this.#isQuarantinePreApproved(tool),
          requiresApproval,
          approvalBypassed,
        });
        this.#emitShadowDecision(shadowDecision, policyContext);
        if (!shadowDecision.executed) {
          // Withheld: not executed, no approver asked. `success: false` so
          // generic result handling never mistakes this for a completed call.
          return { ...shadowDecision, success: false };
        }
        // Allowed: fall through and execute for real. The gates below are
        // already known to pass without asking anyone — policy allowed (or
        // quarantine was manifest-approved) and approval is not required or
        // would be bypassed — so enforcement would not prompt either.
      } else {
        if (decision.allowed === false) {
          this.#emitEvent({
            type: 'tool:execution_denied',
            toolName,
            reason: decision.reason,
            agentId: policyContext.agentId,
            timestamp: new Date().toISOString(),
          });
          throw new MatimoError(
            `Policy denied execution of '${toolName}': ${decision.reason}`,
            ErrorCode.POLICY_DENIED,
            {
              toolName,
              reason: decision.reason,
              riskLevel: decision.riskLevel,
              ...denialDetails({
                code: denialCodeForPolicyReason(decision.reason),
                tool: toolName,
                reason: decision.reason,
              }),
            }
          );
        }

        // Handle quarantined tools — check approval manifest or invoke HITL callback
        if (decision.allowed === 'pending_approval') {
          const approved = await this.#resolveHITL(tool, decision, policyContext);
          if (!approved) {
            this.#emitEvent({
              type: 'tool:quarantine_rejected',
              toolName,
              timestamp: new Date().toISOString(),
            });
            throw new MatimoError(
              `Tool '${toolName}' is quarantined and was not approved: ${decision.reason}`,
              ErrorCode.POLICY_DENIED,
              {
                toolName,
                reason: decision.reason,
                riskLevel: decision.riskLevel,
                ...denialDetails({
                  code: 'quarantine_denied',
                  tool: toolName,
                  reason: decision.reason,
                }),
              }
            );
          }
          this.#emitEvent({
            type: 'tool:quarantine_approved',
            toolName,
            timestamp: new Date().toISOString(),
          });
        }
      }

      if (requiresApproval && !approvalBypassed) {
        this.logger.debug(`Approval required for: ${toolName}`, { toolName });
        // Approver routing matches on risk and drops the requester from
        // every tier, so both must travel with the request: risk from the
        // tool definition, raised (never lowered) by any policy-decision
        // risk; requester from the call's policy context. Approvers also
        // decide on the diff, not raw params: a declared preview that
        // fails to compute blocks the call (approving blind is worse).
        const decisionRisk = 'riskLevel' in decision ? decision.riskLevel : undefined;
        const metadataRequester =
          policyContext.metadata?.requesterId ?? policyContext.metadata?.requester_id;
        const preview = tool.preview ? await this.preview(toolName, params, options) : undefined;
        let approverId: string | undefined;
        try {
          const decision = await this.approvalHandler.requestApproval(
            {
              toolName,
              description: tool.description,
              params,
              preview,
              riskLevel: decisionRisk
                ? maxRisk(classifyExecutionRisk(tool), decisionRisk)
                : classifyExecutionRisk(tool),
              requesterId:
                policyContext.agentId ??
                (typeof metadataRequester === 'string' ? metadataRequester : undefined),
              environment: policyContext.environment,
            },
            trustedApproval?.onApproval ??
              (waiverStrict ? undefined : options?.onApproval) ??
              this.#approvalCallback ??
              this.approvalHandler.getApprovalCallback()
          );
          approverId = decision.approverId;
        } catch (approvalError) {
          this.#emitEvent({
            type: 'tool:approval_denied',
            toolName,
            reason: approvalError instanceof Error ? approvalError.message : String(approvalError),
            agentId: options?.context?.agentId,
            timestamp: new Date().toISOString(),
          });
          throw approvalError;
        }
        this.#emitEvent({
          type: 'tool:approval_granted',
          toolName,
          agentId: options?.context?.agentId,
          ...(approverId ? { approverId } : {}),
          timestamp: new Date().toISOString(),
        });
        this.logger.info(`Destructive operation approved: ${toolName}`, { toolName });
      }

      // Budget guard, phase 2 (check + record atomically): approval may
      // have taken time and other calls may have filled the cap meanwhile,
      // so re-check here. Denied calls are not counted; allowed calls are
      // counted at this gate even if execution later fails (conservative
      // for money movement — the tool may have charged before erroring).
      this.#enforceBudget(toolName, params, options, policyContext, true);

      run = { traceId: randomUUID(), startedAt: Date.now() };
      onTraceId?.(run.traceId);
      const credentials = options?.credentials;
      const timeoutOverride = options?.timeout;

      // Auto-inject authentication parameters. When per-call credentials are
      // supplied they take precedence over process.env (multi-tenant support).
      const finalParams = this.injectAuthParameters(tool, params, credentials);

      // After injection, detect any auth-looking placeholders that are still unfilled.
      // This gives a clear actionable error instead of silently sending a bad header to the API.
      this.assertAuthParamsFilled(tool, finalParams, credentials);

      // Apply per-call timeout override if provided. Create a shallow copy so the
      // registered tool definition is never mutated between calls.
      // Built-in interception: matimo_reload_tools must run on the instance
      // itself because reloadTools() clears/rebuilds the in-memory registry.
      // The function executor has no reference to the MatimoInstance, so we
      // handle it directly here. This works identically for SDK, LangChain,
      // and MCP callers.
      if (toolName === 'matimo_reload_tools') {
        const reloadResult = await this.reloadTools();
        this.logger.info('matimo_reload_tools: reload completed', {
          loaded: reloadResult.loaded,
          removed: reloadResult.removed,
          rejected: reloadResult.rejected.length,
        });
        const reloadSummary = {
          success: true,
          loaded: reloadResult.loaded,
          removed: reloadResult.removed,
          revalidated: reloadResult.revalidated,
          rejected: reloadResult.rejected,
          message: `Reload complete. ${reloadResult.loaded} tools loaded, ${reloadResult.removed} removed, ${reloadResult.rejected.length} rejected.`,
        };
        this.#emitRunOutcome(tool, options?.context, run, { result: reloadSummary });
        this.#recordExecution(tool, params, reloadSummary, run.traceId);
        return reloadSummary;
      }

      const effectiveTool =
        timeoutOverride !== undefined
          ? { ...tool, execution: { ...tool.execution, timeout: timeoutOverride } }
          : tool;

      const executor = this.getExecutor(effectiveTool);
      // Function tools also get the caller's PolicyContext (e.g. so
      // matimo_approve_tool can check the approver's role and identity).
      const rawResult =
        effectiveTool.execution.type === 'function'
          ? await runAsInstance(this.instanceId, () =>
              this.functionExecutor.execute(
                effectiveTool,
                finalParams,
                credentials,
                options?.context
              )
            )
          : await executor.execute(effectiveTool, finalParams, credentials);

      // Cap the result size here — the one place every execution path
      // (direct SDK, LangChain, CrewAI, MCP) funnels through — so an
      // oversized page doesn't silently consume the caller's whole
      // context budget regardless of which entry point they used.
      const result = applyResponseSizeGuardrail(
        effectiveTool,
        rawResult,
        this.defaultMaxResponseSize
      );

      this.logger.debug(`Tool executed successfully: ${toolName}`, {
        toolName,
        hasResult: !!result,
      });

      this.#emitRunOutcome(tool, options?.context, run, { result });
      this.#recordExecution(tool, params, result, run.traceId);
      return result;
    } catch (error) {
      this.logger.error(`Tool execution failed: ${toolName}`, {
        toolName,
        error: error instanceof Error ? error.message : String(error),
      });
      if (run) {
        this.#emitRunOutcome(tool, options?.context, run, { error });
      }
      throw error;
    }
  }

  /**
   * Compute the diff preview for a call without executing it: what will
   * change, and whether it can be undone. Pure and declarative — it
   * renders the declared summary template (or a generic param listing)
   * and NEVER runs `preview.code` or any other user code, so computing
   * a preview cannot cause side effects before a human approve/deny
   * decision. Secret-named values are redacted. Policy still applies:
   * a context the policy denies gets no preview.
   */
  async preview(
    toolName: string,
    params: Record<string, unknown>,
    options?: ExecuteOptions
  ): Promise<DiffPreview> {
    const tool = this.registry.get(toolName);
    if (!tool) {
      throw new MatimoError(`Tool '${toolName}' not found in registry`, ErrorCode.TOOL_NOT_FOUND, {
        toolName,
      });
    }
    const decision = this.#policy.canExecute(options?.context ?? {}, tool);
    if (decision.allowed === false) {
      throw new MatimoError(
        `Policy denied preview of '${toolName}': ${decision.reason}`,
        ErrorCode.POLICY_DENIED,
        { toolName, reason: decision.reason }
      );
    }
    const preview = buildPreview(tool, params);
    this.#emitEvent({
      type: 'tool:previewed',
      toolName,
      ...(options?.context?.agentId !== undefined ? { agentId: options.context.agentId } : {}),
      summary: preview.summary,
      changeCount: preview.changes.length,
      reversible: preview.reversible,
      timestamp: new Date().toISOString(),
    });
    return preview;
  }

  /**
   * execute() plus a receipt: the executionId (the audit traceId) a caller
   * later passes to undo(). Plain execute() records undoable calls too;
   * this just surfaces the id without subscribing to events.
   */
  async executeTracked(
    toolName: string,
    params: Record<string, unknown>,
    options?: ExecuteOptions
  ): Promise<ExecutionReceipt> {
    let traceId: string | undefined;
    const result = await this.#executeInternal(toolName, params, options, (id) => {
      traceId = id;
    });
    const tool = this.registry.get(toolName);
    const recorded = traceId !== undefined && this.#executionRecords.has(traceId);
    return {
      executionId: traceId ?? '',
      toolName,
      result,
      undoable: tool?.undo !== undefined && recorded,
      timestamp: new Date().toISOString(),
    };
  }

  /** Executions still available to undo(), oldest first. */
  listUndoable(): ExecutionReceipt[] {
    return [...this.#executionRecords.entries()]
      .filter(([, record]) => !record.undone)
      .map(([executionId, record]) => ({
        executionId,
        toolName: record.toolName,
        result: record.result,
        undoable: true,
        timestamp: record.timestamp,
      }));
  }

  /**
   * Undo an earlier execution by running its declared compensating action.
   * A compensating tool goes through execute(), so policy, quarantine and
   * approval gates all apply to the undo itself — undo is not a bypass.
   * Each execution can be undone once; a failed undo leaves it undoable.
   * Records are in-memory only: undo does not survive a restart.
   */
  async undo(executionId: string, options?: ExecuteOptions): Promise<unknown> {
    const record = this.#executionRecords.get(executionId);
    if (!record) {
      throw new MatimoError(
        `No undoable execution '${executionId}' (unknown, evicted, or the tool declares no undo)`,
        ErrorCode.UNDO_NOT_AVAILABLE,
        { executionId }
      );
    }
    if (record.undone || record.undoing) {
      throw new MatimoError(
        `Execution '${executionId}' was already undone`,
        ErrorCode.UNDO_NOT_AVAILABLE,
        { executionId, toolName: record.toolName }
      );
    }
    const tool = this.registry.get(record.toolName);
    const undo = tool?.undo;
    if (!tool || !undo) {
      throw new MatimoError(
        `Tool '${record.toolName}' no longer declares an undo action`,
        ErrorCode.UNDO_NOT_AVAILABLE,
        { executionId, toolName: record.toolName }
      );
    }
    record.undoing = true;
    try {
      let result: unknown;
      if (undo.tool) {
        const undoParams = resolveUndoParams(undo.params, record.params, record.result);
        result = await this.execute(undo.tool, undoParams, options);
      } else {
        result = await this.#runHook(
          tool,
          undo.code as string,
          { params: record.params, result: record.result },
          options
        );
      }
      record.undone = true;
      this.#emitEvent({
        type: 'tool:undone',
        toolName: record.toolName,
        ...(options?.context?.agentId !== undefined ? { agentId: options.context.agentId } : {}),
        executionId,
        ...(undo.tool !== undefined ? { undoTool: undo.tool } : {}),
        timestamp: new Date().toISOString(),
      });
      return result;
    } catch (error) {
      this.#emitEvent({
        type: 'tool:undo_failed',
        toolName: record.toolName,
        ...(options?.context?.agentId !== undefined ? { agentId: options.context.agentId } : {}),
        executionId,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      });
      throw error;
    } finally {
      record.undoing = false;
    }
  }

  /** Run an undo code hook colocated with the tool definition. Preview hooks are never run. */
  async #runHook(
    tool: ToolDefinition,
    code: string,
    input: Record<string, unknown>,
    options?: ExecuteOptions
  ): Promise<unknown> {
    const hookTool: ToolDefinition = {
      ...tool,
      execution: { type: 'function', code },
    };
    const result = await runAsInstance(this.instanceId, () =>
      this.functionExecutor.execute(hookTool, input, options?.credentials, options?.context)
    );
    if (
      typeof result === 'object' &&
      result !== null &&
      (result as { success?: unknown }).success === false &&
      typeof (result as { error?: unknown }).error === 'string'
    ) {
      throw new MatimoError(
        `Hook for '${tool.name}' failed: ${(result as { error: string }).error}`,
        ErrorCode.EXECUTION_FAILED,
        { toolName: tool.name }
      );
    }
    return result;
  }

  /** Keep an undoable execution for undo(); bounded FIFO, in-memory only. */
  #recordExecution(
    tool: ToolDefinition,
    params: Record<string, unknown>,
    result: unknown,
    traceId: string
  ): void {
    if (!tool.undo) return;
    if (
      typeof result === 'object' &&
      result !== null &&
      (result as { success?: unknown }).success === false
    ) {
      return;
    }
    this.#executionRecords.set(traceId, {
      toolName: tool.name,
      params,
      result,
      timestamp: new Date().toISOString(),
      undone: false,
      undoing: false,
    });
    while (this.#executionRecords.size > this.#maxExecutionRecords) {
      const oldest = this.#executionRecords.keys().next().value as string;
      this.#executionRecords.delete(oldest);
    }
  }

  /**
   * Create a sub-agent with attenuated permissions: fewer tools, a risk
   * ceiling, subset roles, expiry and a call budget. The host is the
   * authority for root grants; `child.delegate(...)` can only narrow
   * further. Delegated calls still pass policy, quarantine and approval
   * gates, under the delegated identity (caller-supplied context cannot
   * escalate it). See policy/delegation.ts.
   */
  delegate(request: DelegationRequest): DelegatedAgent {
    const grant = resolveDelegation(undefined, request, undefined);
    const agent = new DelegatedAgent(
      grant,
      {
        execute: (toolName, params, options) => this.execute(toolName, params, options),
        toolRisk: (toolName) => {
          const tool = this.registry.get(toolName);
          return tool ? classifyExecutionRisk(tool) : undefined;
        },
        listToolNames: () => this.registry.getAll().map((t) => t.name),
        onCreated: (created) =>
          this.#emitEvent({
            type: 'delegation:created',
            agentId: created.agentId,
            ...(created.parentAgentId !== undefined
              ? { parentAgentId: created.parentAgentId }
              : {}),
            tools: created.tools,
            maxRisk: created.maxRisk,
            timestamp: new Date().toISOString(),
          }),
        onRevoked: (revoked) =>
          this.#emitEvent({
            type: 'delegation:revoked',
            agentId: revoked.agentId,
            timestamp: new Date().toISOString(),
          }),
        onDenied: (denied, toolName, reason) =>
          this.#emitEvent({
            type: 'tool:delegation_denied',
            toolName,
            agentId: denied.agentId,
            reason,
            timestamp: new Date().toISOString(),
          }),
      },
      // Budgets live on each agent node and cap its whole subtree;
      // no separate chain budget is needed.
      {}
    );
    this.#emitEvent({
      type: 'delegation:created',
      agentId: grant.agentId,
      tools: grant.tools,
      maxRisk: grant.maxRisk,
      timestamp: new Date().toISOString(),
    });
    return agent;
  }

  /**
   * Emit how a tool's own run ended: `tool:executed` when it returned
   * (`success: false` if it returned `{ success: false }`), or
   * `tool:execution_failed` when it threw. Field names follow
   * conformance/events/execution-events.json, shared with the Python SDK.
   */
  #emitRunOutcome(
    tool: ToolDefinition,
    context: PolicyContext | undefined,
    run: { traceId: string; startedAt: number },
    outcome: { result: unknown } | { error: unknown }
  ): void {
    const common = {
      toolName: tool.name,
      ...(context?.agentId !== undefined ? { agentId: context.agentId } : {}),
      traceId: run.traceId,
      durationMs: Date.now() - run.startedAt,
      riskLevel: classifyExecutionRisk(tool),
      timestamp: new Date().toISOString(),
    };
    if ('error' in outcome) {
      const { error } = outcome;
      this.#emitEvent({
        type: 'tool:execution_failed',
        ...common,
        errorCode: error instanceof MatimoError ? error.code : ErrorCode.UNKNOWN_ERROR,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const { result } = outcome;
    const reportedFailure =
      typeof result === 'object' &&
      result !== null &&
      (result as { success?: unknown }).success === false;
    this.#emitEvent({ type: 'tool:executed', ...common, success: !reportedFailure });
  }

  /**
   * Get a tool definition by name
   * @param toolName - Name of the tool
   * @returns Tool definition or undefined
   */
  getTool(toolName: string): ToolDefinition | undefined {
    return this.registry.get(toolName);
  }

  /**
   * List all available tools, optionally filtered by policy.
   * @param context - PolicyContext for filtering. If omitted and policy is active, returns all tools (backward compatible).
   * @returns Array of tool definitions
   */
  listTools(context?: PolicyContext): ToolDefinition[] {
    const tools = this.registry.getAll();
    if (context) {
      return this.#policy.filterForAgent(context, tools);
    }
    return tools;
  }

  /**
   * Get all available tools (alias for listTools)
   * @returns Array of tool definitions
   */
  getAllTools(context?: PolicyContext): ToolDefinition[] {
    return this.listTools(context);
  }

  /**
   * Return only the tools this agent context is permitted to use.
   * Mirrors: Matimo.get_tools_for_agent() in Python SDK.
   *
   * @param context - PolicyContext (agentId, roles, environment)
   * @returns Tools permitted for this context, filtered through the policy engine
   */
  getToolsForAgent(context: PolicyContext): ToolDefinition[] {
    const tools = this.registry.getAll();
    return this.#policy.filterForAgent(context, tools);
  }

  /**
   * Search tools by name or description
   * @param query - Search query
   * @returns Matching tools
   */
  searchTools(query: string, context?: PolicyContext): ToolDefinition[] {
    const results = this.registry.search(query);
    if (context) {
      return this.#policy.filterForAgent(context, results);
    }
    return results;
  }

  /**
   * Get tools by tag
   * @param tag - Tag to search for
   * @returns Tools with the given tag
   */
  getToolsByTag(tag: string, context?: PolicyContext): ToolDefinition[] {
    const results = this.registry.getByTag(tag);
    if (context) {
      return this.#policy.filterForAgent(context, results);
    }
    return results;
  }

  /**
   * Return the credential key names that a tool expects.
   *
   * This lets multi-tenant callers know exactly what to put in `options.credentials`
   * without having to read the tool's YAML definition.
   *
   * The returned strings are the keys you pass to `execute()`:
   * ```typescript
   * const keys = matimo.getRequiredCredentials('slack-send-message');
   * // → ['SLACK_BOT_TOKEN']
   *
   * // Then collect from your secrets store:
   * const credentials = Object.fromEntries(
   *   keys.map(k => [k, tenant.secrets[k]])
   * );
   * await matimo.execute('slack-send-message', params, { credentials });
   * ```
   *
   * @param toolName - Exact tool name
   * @returns Array of credential key names (may be empty if the tool needs no auth)
   * @throws `MatimoError(TOOL_NOT_FOUND)` if the tool doesn't exist
   */
  getRequiredCredentials(toolName: string): string[] {
    const tool = this.registry.get(toolName);
    if (!tool) {
      const availableTools = this.registry.getAll().map((t) => t.name);
      throw new MatimoError(`Tool '${toolName}' not found in registry`, ErrorCode.TOOL_NOT_FOUND, {
        toolName,
        availableTools,
        ...denialDetails({
          code: 'tool_not_found',
          tool: toolName,
          reason: `Tool '${toolName}' not found in registry`,
          availableTools,
        }),
      });
    }

    const authPatterns = [
      'token',
      'key',
      'secret',
      'password',
      'credential',
      'auth',
      'bearer',
      'api_key',
    ];

    const referencedParams = this.extractParameterPlaceholders(tool);
    const credentialKeys: string[] = [];

    for (const paramName of referencedParams) {
      const lowerName = paramName.toLowerCase();
      if (authPatterns.some((pattern) => lowerName.includes(pattern))) {
        credentialKeys.push(paramName);
      }
    }

    // Also include basic-auth env var names declared in authentication config
    const auth = tool.authentication;
    if (auth?.type === 'basic') {
      if (auth.username_env && !credentialKeys.includes(auth.username_env)) {
        credentialKeys.push(auth.username_env);
      }
      if (auth.password_env && !credentialKeys.includes(auth.password_env)) {
        credentialKeys.push(auth.password_env);
      }
    }

    return credentialKeys;
  }

  // ─── Skills API ──────────────────────────────────────────────────────────

  /**
   * List all available skills (Level 1 discovery - minimal context)
   * @returns Array of skill summaries
   */
  listSkills(): SkillSummary[] {
    return this.skillRegistry.list();
  }

  /**
   * Get a single skill by name (Level 2 activation - full content)
   * @param name - Skill name
   * @returns Skill definition or null
   */
  getSkill(name: string): SkillDefinition | null {
    return this.skillRegistry.get(name) || null;
  }

  /**
   * Get selective skill content — only the sections an agent needs.
   * Prevents dumping entire SKILL.md files into the LLM context window.
   *
   * @example
   * // Get only error handling, max 500 tokens
   * matimo.getSkillContent('postgres-query-operations', {
   *   sections: ['Error Handling'],
   *   maxTokens: 500,
   * })
   */
  getSkillContent(name: string, options?: SkillContentOptions): string | null {
    return this.skillRegistry.getSkillContent(name, options);
  }

  /**
   * List all sections of a skill with their token costs.
   * Agents use this to decide which sections to load before activating.
   */
  getSkillSections(
    name: string
  ): Array<{ path: string; level: number; tokenEstimate: number }> | null {
    return this.skillRegistry.getSkillSections(name);
  }

  /**
   * Search skills by keyword, category, difficulty, etc.
   * Set `options.semantic = true` for embedding-based similarity ranking.
   * @param options - Search options
   * @returns Matching skills
   */
  searchSkills(options: SearchSkillsOptions = {}): SkillSummary[] {
    return this.skillRegistry.search(options);
  }

  /**
   * Semantic search with relevance scores.
   * Uses embeddings to find skills by meaning, not just keywords.
   *
   * @example
   * const results = await matimo.semanticSearchSkills('How do I handle Postgres locking?');
   * // → [{ skill: { name: 'postgres-query-operations' }, score: 0.82 }]
   */
  async semanticSearchSkills(
    query: string,
    options?: { limit?: number; minScore?: number }
  ): Promise<SemanticSearchResult[]> {
    return this.skillRegistry.semanticSearch(query, options);
  }

  /**
   * Set a custom embedding provider for semantic skill search.
   * If not set, a built-in TF-IDF provider is used.
   */
  setSkillEmbeddingProvider(provider: EmbeddingProvider): void {
    this.skillRegistry.setEmbeddingProvider(provider);
  }

  /**
   * Get a bundled resource from a skill (Level 3 resources)
   * @param skillName - Skill name
   * @param resourcePath - Relative path to resource (e.g., "scripts/extract.py")
   * @returns Resource content
   */
  getSkillResource(skillName: string, resourcePath: string): string {
    return this.skillLoader.loadSkillResource(skillName, this.skillPaths[0], resourcePath);
  }

  /**
   * Get all skill paths
   * @returns Array of skill paths
   */
  getSkillPaths(): string[] {
    return [...this.skillPaths];
  }

  /**
   * Add a skill path at runtime — the mutable counterpart to the
   * construction-time `skillPaths` option. A `skillPath` is a filesystem
   * directory (local disk, or anything the OS mounts as one — NFS/EFS/SMB,
   * a synced git checkout, a FUSE-mounted bucket); it is read on the next
   * `reloadSkills()` call, not eagerly. For skills that don't live on a
   * filesystem (Postgres, S3 via its API, an internal service), use
   * `registerSkill()`/`registerSkills()` instead.
   *
   * @example
   * matimo.addSkillPath('/mnt/tenant-42/skills');
   * await matimo.reloadSkills();
   */
  addSkillPath(skillPath: string): void {
    if (!this.skillPaths.includes(skillPath)) {
      this.skillPaths.push(skillPath);
      this.logger.debug('Skill path added', { skillPath });
    }
  }

  /**
   * Get the default directory `matimo_create_skill` writes new skills to
   * when the caller doesn't pass `target_dir` explicitly.
   */
  getDefaultSkillWriteDir(): string | undefined {
    return this.defaultSkillWriteDir;
  }

  /**
   * Register a single skill directly, bypassing the filesystem entirely.
   * The "storage can be anywhere" answer for skills: a host with skills in
   * Postgres, MongoDB, S3, or an internal API fetches them however it
   * wants and pushes plain `SkillDefinition` objects straight into the
   * running instance — visible immediately to `listSkills()`/
   * `searchSkills()`/the `matimo_search_skills` meta-tool.
   *
   * @example
   * matimo.registerSkill({ name: 'my-skill', description: '...', body: '...' });
   */
  registerSkill(skill: SkillDefinition): void {
    this.skillRegistry.register(skill);
  }

  /**
   * Register multiple skills directly. See `registerSkill()`.
   */
  registerSkills(skills: SkillDefinition[]): void {
    this.skillRegistry.registerAll(skills);
  }

  /**
   * Emit a `skill:created` event to the configured `onEvent` handler.
   * Called by the `matimo_create_skill` meta-tool after it successfully
   * writes a new skill to disk, so a host can observe an agent's skill
   * creation in real time and mirror it into its own storage — the
   * counterpart to `registerSkill()` for content flowing the other way.
   */
  notifySkillCreated(skillName: string, source: 'user' | 'catalog' = 'user'): void {
    this.#emitEvent({
      type: 'skill:created',
      skillName,
      source,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Build a per-request system prompt snippet from semantically relevant skills.
   * Instance-method counterpart to the standalone `buildRelevantSkillPrompt()`
   * export in `integrations/langchain.js` — for integrators who already hold a
   * `MatimoInstance` and would rather call a method than import a free function.
   * Both call styles do the same thing; see `docs/skills/SKILLS.md`.
   *
   * @example
   * const skillContext = await matimo.buildSkillPromptContext(userMessage, { topK: 2 });
   */
  async buildSkillPromptContext(
    query: string,
    options?: { topK?: number; minScore?: number; header?: string }
  ): Promise<string> {
    return buildRelevantSkillPrompt(this, query, options);
  }

  /**
   * Automatically inject parameters from environment variables
   * Uses a YAML-native, scale-friendly approach:
   *
   * 1. Scans the execution config for all parameter placeholders
   * 2. For each parameter not provided by user, checks if it looks like auth (TOKEN, KEY, SECRET, etc.)
   * 3. If yes, attempts to load from (in order of priority):
   *    a. `credentials[paramName]`          — per-call override (multi-tenant)
   *    b. `credentials[MATIMO_${paramName}]` — prefixed per-call override
   *    c. `process.env[MATIMO_${paramName}]` — prefixed env var
   *    d. `process.env[paramName]`           — direct env var
   *
   * Credential values are never logged.
   */
  private injectAuthParameters(
    tool: ToolDefinition,
    params: Record<string, unknown>,
    credentials?: Record<string, string>
  ): Record<string, unknown> {
    const result = { ...params };

    // Collect all parameter names referenced in the execution config
    const referencedParams = this.extractParameterPlaceholders(tool);
    // Auth-related parameter name patterns (case-insensitive)
    const authPatterns = [
      'token',
      'key',
      'secret',
      'password',
      'credential',
      'auth',
      'bearer',
      'api_key',
    ];

    // Check each referenced parameter
    for (const paramName of referencedParams) {
      // Skip if user already provided it
      if (paramName in result) {
        continue;
      }

      // Check if parameter name looks like auth
      const lowerName = paramName.toLowerCase();
      const isAuthParam = authPatterns.some((pattern) => lowerName.includes(pattern));

      if (isAuthParam) {
        // Lookup order:
        // 1. Per-call credentials (multi-tenant override — never touches process.env)
        // 2. Per-call credentials with MATIMO_ prefix
        // 3. Environment variable with MATIMO_ prefix
        // 4. Environment variable with the exact param name
        let resolvedValue: string | undefined;

        if (credentials) {
          resolvedValue = credentials[paramName] ?? credentials[`MATIMO_${paramName}`];
        }

        if (!resolvedValue) {
          resolvedValue = process.env[`MATIMO_${paramName}`] ?? process.env[paramName];
        }

        if (resolvedValue) {
          result[paramName] = resolvedValue;
        }
      }
    }

    return result;
  }

  /**
   * After injectAuthParameters(), verify no auth-looking placeholders remain unfilled.
   * Only checks HTTP headers (where auth credentials are injected) — not query params or body.
   * Throws AUTH_FAILED with actionable guidance naming the missing env var(s).
   */
  private assertAuthParamsFilled(
    tool: ToolDefinition,
    finalParams: Record<string, unknown>,
    credentials?: Record<string, string>
  ): void {
    const execution = tool.execution;
    if (!('headers' in execution) || !execution.headers) return;

    const authPatterns = [
      'token',
      'key',
      'secret',
      'password',
      'credential',
      'auth',
      'bearer',
      'api_key',
    ];
    const placeholderRegex = /\{([^}]+)\}/g;
    const missing: string[] = [];

    // Only inspect headers — auth credentials belong there, not in query_params or body
    for (const [headerName, headerValue] of Object.entries(execution.headers)) {
      if (typeof headerValue !== 'string') continue;
      // Only check headers that look auth-related (Authorization, X-API-Key, etc.)
      const lowerHeader = headerName.toLowerCase();
      const isAuthHeader =
        lowerHeader === 'authorization' ||
        lowerHeader.includes('auth') ||
        lowerHeader.includes('token') ||
        lowerHeader.includes('key') ||
        lowerHeader.includes('secret');
      if (!isAuthHeader) continue;

      let match: RegExpExecArray | null;
      placeholderRegex.lastIndex = 0;
      while ((match = placeholderRegex.exec(headerValue)) !== null) {
        const paramName = match[1];
        if (paramName in finalParams) continue;
        const lowerName = paramName.toLowerCase();
        if (authPatterns.some((p) => lowerName.includes(p))) {
          missing.push(paramName);
        }
      }
    }

    if (missing.length === 0) return;

    const hints = missing
      .map((n) => `  • ${n}  →  MATIMO_${n} (or pass via credentials option)`)
      .join('\n');
    const credentialsHint = credentials ? '' : '  (No per-call credentials were supplied.)';

    throw new MatimoError(
      `Authentication credentials are missing for tool "${tool.name}".\n${hints}\n${credentialsHint}`.trim(),
      ErrorCode.AUTH_FAILED,
      { toolName: tool.name, missingCredentials: missing }
    );
  }

  /**
   * Extract all parameter placeholders from execution config
   * Scans headers, body, URL, and query_params for {paramName} patterns
   */
  private extractParameterPlaceholders(tool: ToolDefinition): Set<string> {
    const params = new Set<string>();
    const placeholderRegex = /\{([^}]+)\}/g;

    const execution = tool.execution;

    // Scan URL
    if ('url' in execution && execution.url) {
      let match;
      while ((match = placeholderRegex.exec(execution.url)) !== null) {
        params.add(match[1]);
      }
    }

    // Scan headers
    if ('headers' in execution && execution.headers && typeof execution.headers === 'object') {
      for (const value of Object.values(execution.headers)) {
        if (typeof value === 'string') {
          let match;
          while ((match = placeholderRegex.exec(value)) !== null) {
            params.add(match[1]);
          }
        }
      }
    }

    // Scan body (recursively for nested objects)
    if ('body' in execution && execution.body) {
      this.scanObjectForParams(execution.body, params);
    }

    // Scan query_params
    if (
      'query_params' in execution &&
      execution.query_params &&
      typeof execution.query_params === 'object'
    ) {
      for (const value of Object.values(execution.query_params)) {
        if (typeof value === 'string') {
          let match;
          while ((match = placeholderRegex.exec(value)) !== null) {
            params.add(match[1]);
          }
        }
      }
    }

    return params;
  }

  /**
   * Recursively scan object for parameter placeholders
   */
  private scanObjectForParams(
    obj: unknown,
    params: Set<string>,
    visited = new WeakSet<object>()
  ): void {
    if (!obj || typeof obj !== 'object') {
      return;
    }

    // Prevent infinite loops
    if (visited.has(obj as object)) {
      return;
    }
    visited.add(obj as object);

    const placeholderRegex = /\{([^}]+)\}/g;

    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (typeof item === 'string') {
          let match;
          while ((match = placeholderRegex.exec(item)) !== null) {
            params.add(match[1]);
          }
        } else if (item && typeof item === 'object') {
          this.scanObjectForParams(item, params, visited);
        }
      }
    } else {
      for (const value of Object.values(obj)) {
        if (typeof value === 'string') {
          let match;
          while ((match = placeholderRegex.exec(value)) !== null) {
            params.add(match[1]);
          }
        } else if (value && typeof value === 'object') {
          this.scanObjectForParams(value, params, visited);
        }
      }
    }
  }

  /**
   * Get the appropriate executor for a tool
   */
  private getExecutor(tool: ToolDefinition) {
    const executionType = tool.execution.type as string;
    switch (executionType) {
      case 'command':
        return this.commandExecutor;
      case 'http':
        return this.httpExecutor;
      case 'function':
        return this.functionExecutor;
      default:
        throw new MatimoError(
          `Unsupported execution type: ${executionType}`,
          ErrorCode.EXECUTION_FAILED,
          { executionType }
        );
    }
  }

  /**
   * Check whether a tool's *current on-disk YAML* matches a signed approval
   * record — i.e. it was approved via matimo_approve_tool and hasn't been
   * modified since. Hashes the raw file content the same way
   * matimo_approve_tool does (not JSON.stringify(tool)), since that's what
   * the approval record's hash was computed against.
   */
  #isLegitimatelyApproved(tool: ToolDefinition, defPath: string): boolean {
    if (!this.#approvalManifest || !defPath) return false;
    try {
      const yamlContent = fs.readFileSync(defPath, 'utf-8');
      const hash = this.#approvalManifest.computeHash(yamlContent);
      return this.#approvalManifest.isApproved(tool.name, hash);
    } catch {
      return false;
    }
  }

  /**
   * Why an untrusted tool claiming `status: approved` must not run, or null
   * when it may. The claim is only honoured while the current on-disk YAML
   * hashes to a signed, unexpired approval record; a post-approval edit, a
   * forged status, an expired approval, or a manifest signed under a
   * different (e.g. ephemeral, pre-restart) secret all void it.
   * Trusted/developer-authored tools are not checked — they may legitimately
   * declare `status: approved` in YAML. Mirrors _voided_approval_reason()
   * in the Python SDK.
   */
  #voidedApprovalReason(tool: ToolDefinition): string | null {
    const defPath = tool._definitionPath ?? '';
    const isUntrusted = defPath !== '' && this.#untrustedPaths.some((up) => defPath.startsWith(up));
    if (tool.status !== 'approved' || !isUntrusted) return null;
    // Approvals may have been recorded by another process (CLI review) since
    // this instance loaded; re-read before judging the claim.
    this.#approvalManifest?.refresh();
    if (this.#isLegitimatelyApproved(tool, defPath)) return null;
    return (
      `Tool '${tool.name}' claims status 'approved' but its current ` +
      'definition does not match a signed approval record — editing a ' +
      'tool after approval voids that approval. A reviewer other than ' +
      'its creator must re-approve the current definition with ' +
      'matimo_approve_tool before it can run.'
    );
  }

  /**
   * Emit an audit event to the registered handler.
   */
  #emitEvent(event: MatimoEvent): void {
    if (this.#onEvent) {
      try {
        this.#onEvent(event);
      } catch {
        // Never let event handler errors break SDK execution
      }
    }
    if (this.#auditSink) {
      const reportSinkError = (error: unknown) =>
        this.logger.warn(
          `Audit sink failed to record ${event.type}: ${error instanceof Error ? error.message : String(error)}`
        );
      try {
        Promise.resolve(this.#auditSink.write(event)).catch(reportSinkError);
      } catch (error) {
        reportSinkError(error);
      }
    }
  }

  /**
   * Hot-reload tools from all configured paths.
   * Re-validates untrusted tools via content validator and integrity tracker.
   * Tools that fail validation are rejected and not loaded.
   *
   * Atomic: if loading fails mid-way (e.g. I/O error), the registry is restored
   * to its previous state and `rolledBack: true` is included in the result.
   */
  async reloadTools(): Promise<ReloadResult> {
    const previousNames = new Set(this.registry.getAll().map((t) => t.name));
    // Snapshot the previous registry state for rollback on partial failure
    const snapshot = this.registry.getAll();

    // Approvals are typically granted by matimo_approve_tool, which constructs
    // its own ApprovalManifest instance per call — refresh so this reload sees
    // approvals written since this MatimoInstance was created or last reloaded.
    this.#approvalManifest?.refresh();

    this.registry.clear();

    const result: ReloadResult = {
      loaded: 0,
      removed: 0,
      revalidated: 0,
      rejected: [],
      rolledBack: false,
    };

    let allTools: Map<string, ToolDefinition>;
    try {
      allTools = this.loader.loadToolsFromMultiplePaths(this.toolPaths);
    } catch (err) {
      // I/O failure during load — restore snapshot and signal rollback
      this.registry.registerAll(snapshot);
      result.rolledBack = true;
      this.logger.error('reloadTools: failed to load tools, rolled back to previous state', {
        error: (err as Error).message,
      });
      return result;
    }

    const untrustedSet = new Set(this.#untrustedPaths);

    for (const [, tool] of allTools) {
      const defPath = tool._definitionPath ?? '';
      const isUntrusted =
        untrustedSet.size > 0 && this.#untrustedPaths.some((up) => defPath.startsWith(up));

      if (isUntrusted) {
        // Run policy validation on untrusted tools. If the tool was already
        // legitimately approved via matimo_approve_tool (its current on-disk YAML
        // hash matches a signed approval record), use the looser canReload() gate
        // instead of canCreate() — otherwise the tool's own post-approval
        // status/requires_approval fields trip the "new proposal" rules on every
        // reload and it can never actually be used. Falls back to canCreate()'s
        // stricter gate for anything never legitimately approved (including a
        // hand-edited `status: approved` that bypassed matimo_approve_tool),
        // which keeps the anti-self-approval hole closed.
        const legitimatelyApproved = this.#isLegitimatelyApproved(tool, defPath);
        const policyDecision =
          legitimatelyApproved && this.#policy.canReload
            ? this.#policy.canReload({}, tool)
            : this.#policy.canCreate({}, tool);
        if (policyDecision.allowed === false) {
          result.rejected.push(tool.name);
          this.#emitEvent({
            type: 'tool:rejected',
            toolName: tool.name,
            violations: [
              { rule: 'policy-denied', severity: 'high', message: policyDecision.reason },
            ],
            timestamp: new Date().toISOString(),
          });
          this.logger.warn(`Tool rejected during reload: ${tool.name}`, {
            reason: policyDecision.reason,
          });
          continue;
        }
        if (policyDecision.allowed === 'pending_approval') {
          // Quarantine: mark as pending in the approval manifest
          if (this.#approvalManifest) {
            this.#approvalManifest.markPending(tool.name);
          }
          this.#emitEvent({
            type: 'tool:quarantined',
            toolName: tool.name,
            riskLevel: policyDecision.riskLevel,
            reason: policyDecision.reason,
            timestamp: new Date().toISOString(),
          });
          this.logger.info(`Tool quarantined during reload: ${tool.name}`, {
            riskLevel: policyDecision.riskLevel,
            reason: policyDecision.reason,
          });
          // Still register the tool so it exists, but it will be blocked
          // at execution time until approved via the approval manifest
          result.revalidated++;
        } else {
          result.revalidated++;
        }
      }

      this.registry.register(tool);
      const source = isUntrusted ? 'untrusted' : 'trusted';
      this.#integrityTracker.record(tool.name, JSON.stringify(tool), source);
      result.loaded++;
    }

    // Calculate removed tools
    const currentNames = new Set(this.registry.getAll().map((t) => t.name));
    for (const name of previousNames) {
      if (!currentNames.has(name)) {
        result.removed++;
        this.#integrityTracker.removeEntry(name);
      }
    }

    this.#emitEvent({
      type: 'tools:reloaded',
      loaded: result.loaded,
      removed: result.removed,
      rejected: result.rejected,
      timestamp: new Date().toISOString(),
    });

    this.logger.info('Tools reloaded', {
      loaded: result.loaded,
      removed: result.removed,
      revalidated: result.revalidated,
      rejected: result.rejected.length,
    });

    return result;
  }

  /**
   * Hot-reload skills from all configured skill paths.
   * Structural mirror of `reloadTools()`: clears the skill registry and
   * re-walks `skillPaths` via `skillLoader`, so newly written SKILL.md files
   * become visible without recreating the whole MatimoInstance.
   */
  async reloadSkills(): Promise<{ loaded: number; removed: number }> {
    const previousNames = new Set(this.skillRegistry.list().map((s) => s.name));

    this.skillRegistry.clear();

    for (const skillPath of this.skillPaths) {
      try {
        const skillsFromPath = this.skillLoader.loadSkillsFromDirectory(
          skillPath,
          skillPath.includes('core') ? 'builtin' : 'user'
        );
        this.skillRegistry.registerAll(skillsFromPath);
      } catch (err) {
        this.logger.warn(`reloadSkills: failed to load skills from path: ${skillPath}`, {
          error: (err as Error).message,
        });
      }
    }

    const currentNames = new Set(this.skillRegistry.list().map((s) => s.name));
    let loaded = 0;
    let removed = 0;
    for (const name of currentNames) {
      if (!previousNames.has(name)) loaded++;
    }
    for (const name of previousNames) {
      if (!currentNames.has(name)) removed++;
    }

    this.#emitEvent({
      type: 'skills:reloaded',
      loaded,
      removed,
      timestamp: new Date().toISOString(),
    });

    this.logger.info('Skills reloaded', { loaded, removed });

    return { loaded, removed };
  }

  /**
   * Check if a policy engine is active.
   * Always true — a zero-config instance still gets a DefaultPolicyEngine().
   */
  hasPolicy(): boolean {
    return true;
  }

  /**
   * Get the approval manifest (if policy engine is active).
   */
  getApprovalManifest(): ApprovalManifest | null {
    return this.#approvalManifest;
  }

  /**
   * Get the integrity tracker.
   */
  getIntegrityTracker(): ToolIntegrityTracker {
    return this.#integrityTracker;
  }

  /**
   * Get the tool registry (for advanced use cases).
   */
  getRegistry(): ToolRegistry {
    return this.registry;
  }

  /**
   * Set a Human-in-the-Loop callback for quarantined tools.
   * The callback is invoked when a tool with `pending_approval` status is executed.
   * Return `true` to approve, `false` to reject.
   */
  setHITLCallback(callback: HITLCallback | null): void {
    this.#hitlCallback = callback;
  }

  /**
   * The governance mode in force: `InitOptions.governanceMode`, else the
   * policy config's `governanceMode` (followed across `reloadPolicy()`), else
   * 'secure'.
   */
  getGovernanceMode(): GovernanceMode {
    if (this.#governanceMode) return this.#governanceMode;
    if (this.#policy instanceof DefaultPolicyEngine) {
      return this.#policy.getConfig().governanceMode ?? 'secure';
    }
    return 'secure';
  }

  /**
   * The enforcement mode in force: `InitOptions.enforcement`, else the
   * policy config's `enforcement` (followed across `reloadPolicy()`), else
   * 'enforce'. An unknown value throws instead of being guessed at.
   */
  getEnforcement(): EnforcementMode {
    if (this.#enforcement) return this.#enforcement;
    if (this.#policy instanceof DefaultPolicyEngine) {
      const configured = this.#policy.getConfig().enforcement;
      return configured === undefined ? 'enforce' : assertEnforcementMode(configured);
    }
    return 'enforce';
  }

  /**
   * Record one shadow decision in the audit stream and the log. Params are
   * already redacted by classifyShadowDecision; the audit sink redacts
   * again on write.
   */
  #emitShadowDecision(decision: ShadowDecision, context: PolicyContext): void {
    this.logger.info(
      `Shadow decision for ${decision.toolName}: ${decision.decision} (gate: ${decision.gate})`,
      {
        toolName: decision.toolName,
        decision: decision.decision,
        gate: decision.gate,
        executed: decision.executed,
        riskLevel: decision.riskLevel,
        reason: decision.reason,
        redactedParams: decision.redactedParams,
      }
    );
    this.#emitEvent({
      type: 'tool:shadow_decision',
      toolName: decision.toolName,
      ...(context.agentId !== undefined ? { agentId: context.agentId } : {}),
      decision: decision.decision,
      gate: decision.gate,
      executed: decision.executed,
      riskLevel: decision.riskLevel,
      reason: decision.reason,
      redactedParams: decision.redactedParams,
      timestamp: decision.timestamp,
    });
  }

  /**
   * Whether a quarantined tool's current definition already has a signed
   * approval in the manifest, so it passes quarantine without a human being
   * asked. Read-only: shadow mode uses this to classify the call without
   * invoking the HITL callback or writing to the manifest.
   */
  #isQuarantinePreApproved(tool: ToolDefinition): boolean {
    if (!this.#approvalManifest) return false;
    // Tools loaded at init() have no integrity-tracker entry until the first
    // reload, so fall back to the same definition hash the approval below records.
    const yamlHash =
      this.#integrityTracker.getHash(tool.name) ??
      this.#approvalManifest.computeHash(JSON.stringify(tool));
    return this.#approvalManifest.isApproved(tool.name, yamlHash);
  }

  /**
   * Enforce the budget guard/kill switch for one call. `record=false` is
   * the pre-approval check; `record=true` is the atomic check-and-record
   * gate right before execution. Throws POLICY_DENIED when denied or when
   * the amount is non-finite/negative/non-numeric (fail closed). The
   * amount is `options.budgetAmount`, else `params.amount`, else 0 — but
   * only consulted when a spend cap applies to this tool or the host
   * supplied it explicitly, so rate-limit/kill-only guards never reject a
   * call over an unrelated `amount` param.
   */
  #enforceBudget(
    toolName: string,
    params: Record<string, unknown>,
    options: ExecuteOptions | undefined,
    policyContext: PolicyContext,
    record: boolean
  ): void {
    const guard = this.#budgetGuard;
    if (!guard) return;
    const capApplies =
      guard.spendCap !== undefined || guard.perToolSpendCaps[toolName] !== undefined;
    const amount =
      options?.budgetAmount ?? (capApplies && params.amount !== undefined ? params.amount : 0);
    let decision;
    try {
      decision = record
        ? guard.checkAndRecord(toolName, amount as number)
        : guard.check(toolName, amount as number);
    } catch (budgetError) {
      const reason = budgetError instanceof Error ? budgetError.message : String(budgetError);
      this.#emitEvent({
        type: 'tool:execution_denied',
        toolName,
        reason,
        agentId: policyContext.agentId,
        timestamp: new Date().toISOString(),
      });
      throw new MatimoError(
        `Budget guard rejected execution of '${toolName}': ${reason}`,
        ErrorCode.POLICY_DENIED,
        { toolName, reason: 'invalid_budget_amount' }
      );
    }
    if (!decision.allowed) {
      this.#emitEvent({
        type: 'tool:execution_denied',
        toolName,
        reason: decision.reason,
        agentId: policyContext.agentId,
        timestamp: new Date().toISOString(),
      });
      throw new MatimoError(
        `Budget guard denied execution of '${toolName}': ${decision.reason}`,
        ErrorCode.POLICY_DENIED,
        {
          toolName,
          reason: decision.reason,
          budgetCode: decision.code,
          spent: decision.spent,
          remaining: decision.remaining,
        }
      );
    }
  }

  /**
   * Set this instance's per-call approval callback (see `InitOptions.onApproval`).
   * Pass `null` to fall back to the global approval handler's callback.
   */
  setApprovalCallback(callback: ApprovalCallback | null): void {
    this.#approvalCallback = callback;
  }

  /** The budget guard enforced by `execute()`, if any. */
  getBudgetGuard(): BudgetGuard | null {
    return this.#budgetGuard;
  }

  /** Install/replace the budget guard enforced by `execute()` (null removes it). */
  setBudgetGuard(guard: BudgetGuard | null): void {
    this.#budgetGuard = guard;
  }

  /**
   * Engage the kill switch: every subsequent `execute()` is denied until
   * `releaseKillSwitch()`. Creates a kill-only guard if none is installed.
   */
  engageKillSwitch(reason = 'Kill switch engaged'): void {
    if (!this.#budgetGuard) this.#budgetGuard = new BudgetGuard();
    this.#budgetGuard.engageKillSwitch(reason);
  }

  /** Release the kill switch engaged via `engageKillSwitch()`/env/guard. */
  releaseKillSwitch(): void {
    this.#budgetGuard?.releaseKillSwitch();
  }

  /**
   * Hot-reload the policy engine at runtime.
   *
   * - If `configOrFile` is a `PolicyConfig` object, creates a new `DefaultPolicyEngine`.
   * - If `configOrFile` is a string, re-reads and parses the YAML file.
   * - If omitted and the instance was initialized with `policyFile`, re-reads that file.
   *
   * The new policy is validated before swap — if validation fails, the old policy remains active.
   * After swap, all tools are re-validated against the new policy via `reloadTools()`.
   *
   * @returns The ReloadResult from the subsequent tool re-validation.
   */
  async reloadPolicy(configOrFile?: PolicyConfig | string): Promise<ReloadResult> {
    let newPolicy: PolicyEngine;

    if (typeof configOrFile === 'string') {
      // Re-read from file path
      newPolicy = loadPolicyFromFile(configOrFile);
      this.#policyFile = configOrFile;
    } else if (configOrFile) {
      // Build from inline config
      newPolicy = new DefaultPolicyEngine(configOrFile);
    } else if (this.#policyFile) {
      // Re-read the original policy file
      newPolicy = loadPolicyFromFile(this.#policyFile);
    } else if ('updateConfig' in this.#policy) {
      // No config provided and no file — nothing to reload
      this.logger.warn('reloadPolicy: no config or file provided, nothing to reload');
      return {
        loaded: 0,
        removed: 0,
        revalidated: 0,
        rejected: [],
      };
    } else {
      this.logger.warn('reloadPolicy: no policy engine to reload');
      return {
        loaded: 0,
        removed: 0,
        revalidated: 0,
        rejected: [],
      };
    }

    // Atomic swap: replace the policy engine reference
    this.#policy = newPolicy;
    Object.freeze(this.#policy);

    this.#emitEvent({
      type: 'policy:reloaded',
      timestamp: new Date().toISOString(),
    });

    this.logger.info('Policy engine reloaded');

    // Re-validate all tools against the new policy
    return this.reloadTools();
  }

  /**
   * Resolve a quarantined tool via HITL callback or approval manifest.
   *
   * Resolution order:
   * 1. Check approval manifest — if already approved, allow.
   * 2. Invoke HITL callback — if set, ask the human.
   * 3. If no callback, reject by default (safe fail-closed).
   */
  async #resolveHITL(
    tool: ToolDefinition,
    decision: {
      allowed: 'pending_approval';
      reason: string;
      riskLevel: import('./policy/types.js').RiskLevel;
      toolName?: string;
    },
    context: PolicyContext
  ): Promise<boolean> {
    // 1. Check approval manifest — previously approved tools pass through.
    if (this.#isQuarantinePreApproved(tool)) {
      return true;
    }

    // 2. Invoke HITL callback
    if (this.#hitlCallback) {
      this.#emitEvent({
        type: 'tool:quarantined',
        toolName: tool.name,
        riskLevel: decision.riskLevel,
        reason: decision.reason,
        environment: context.environment,
        timestamp: new Date().toISOString(),
      });

      const callbackPromise = this.#hitlCallback({
        toolName: tool.name,
        riskLevel: decision.riskLevel,
        reason: decision.reason,
        environment: context.environment,
        agentId: context.agentId,
        toolDefinition: tool,
      });

      let approved: boolean;
      if (this.#hitlTimeoutMs !== null) {
        const timeoutPromise = new Promise<boolean | typeof MatimoInstance.HITL_TIMEOUT_SENTINEL>(
          (resolve) =>
            setTimeout(() => resolve(MatimoInstance.HITL_TIMEOUT_SENTINEL), this.#hitlTimeoutMs!)
        );
        const result = await Promise.race([callbackPromise, timeoutPromise]);

        if (result === MatimoInstance.HITL_TIMEOUT_SENTINEL) {
          this.logger.warn(
            `HITL callback timed out after ${this.#hitlTimeoutMs}ms for tool '${tool.name}' — auto-rejecting`
          );
          approved = false;
        } else {
          approved = result;
        }
      } else {
        approved = await callbackPromise;
      }

      // If approved, record in manifest for future calls
      if (approved && this.#approvalManifest) {
        const yamlHash =
          this.#integrityTracker.getHash(tool.name) ??
          this.#approvalManifest.computeHash(JSON.stringify(tool));
        this.#approvalManifest.approve(tool.name, yamlHash);
      }

      return approved;
    }

    // 3. No callback — fail closed
    return false;
  }
}

/**
 * Matimo namespace - Entry point for the SDK
 */
export const matimo = {
  /**
   * Initialize Matimo with a tools directory
   * @param toolsPath - Path to tools directory
   * @returns MatimoInstance ready to use
   */
  async init(toolsPath: string): Promise<MatimoInstance> {
    return MatimoInstance.init(toolsPath);
  },
};
