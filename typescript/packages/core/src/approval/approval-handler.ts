import * as fs from 'fs';
import * as path from 'path';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import type { ToolDefinition } from '../core/schema.js';
import type { GovernanceMode } from '../policy/types.js';
import { denialDetails } from '../policy/denial.js';

/**
 * Tools whose approval prompt nothing may skip: neither MATIMO_AUTO_APPROVE
 * nor an approved pattern (not even `*`). Approving a tool is the step that
 * lets agent-written code run, so a human must always see it.
 */
export const NEVER_PRE_APPROVED_TOOLS: ReadonlySet<string> = new Set(['matimo_approve_tool']);

/**
 * Whether this particular call needs a human decision that nothing may skip:
 * neither MATIMO_AUTO_APPROVE, an approved pattern (not even `*`), nor a
 * caller-supplied `approved` flag. `execute` with a `shell` runs its command
 * through that shell, where metacharacters are live, so every such call is
 * shown to a human. Mirrors requires_mandatory_human_approval() in the Python SDK.
 */
export function requiresMandatoryHumanApproval(
  toolName: string,
  params?: Record<string, unknown>
): boolean {
  const shell = params?.shell;
  return toolName === 'execute' && shell !== undefined && shell !== null && shell !== '';
}

/**
 * Whether a tool's definition alone makes every call need approval.
 * An explicit `requires_approval` in the YAML always wins, so a developer can
 * opt a tool out with `requires_approval: false`. When it is absent, in
 * `secure` mode the calls that can't be undone or can do anything need
 * approval by default: HTTP DELETE and `type: command` (shell) tools. `legacy`
 * mode has no such default.
 */
export function definitionRequiresApproval(
  tool: ToolDefinition,
  mode: GovernanceMode = 'secure'
): boolean {
  if (tool.requires_approval !== undefined) {
    return tool.requires_approval;
  }
  if (mode === 'legacy') {
    return false;
  }
  const exec = tool.execution;
  return (
    exec.type === 'command' || (exec.type === 'http' && exec.method.toUpperCase() === 'DELETE')
  );
}

/**
 * Approval request for any tool operation
 */
export interface ApprovalRequest {
  toolName: string;
  description?: string;
  params: Record<string, unknown>;
}

/**
 * Generic approval callback - simple and scalable
 * Returns true if approved, false if rejected or user declines
 */
export type ApprovalCallback = (request: ApprovalRequest) => Promise<boolean>;

/**
 * Generic, simple approval handler for all tools
 *
 * Design: Single, scalable approval flow for any number of tools
 * - Tools declare requires_approval in YAML OR contain destructive keywords
 * - Check MATIMO_AUTO_APPROVE env var (approve all)
 * - Check MATIMO_APPROVED_PATTERNS env var (pre-approved patterns)
 * - If not pre-approved, invoke single generic callback
 * - No per-provider validators or custom logic needed
 */
export class ApprovalHandler {
  private autoApprove: boolean = false;
  private approvedPatterns: Set<string> = new Set();
  private approvalCallback: ApprovalCallback | null = null;
  private destructiveKeywords: string[] = [];

  constructor() {
    // Load destructive keywords from YAML configuration
    this.loadDestructiveKeywords();

    // Load from environment variables
    this.autoApprove = process.env.MATIMO_AUTO_APPROVE === 'true';

    // Load pre-approved patterns (comma-separated)
    // Example: "tool-name,pattern-*,prefix-*"
    const approvedEnv = process.env.MATIMO_APPROVED_PATTERNS || '';
    if (approvedEnv) {
      approvedEnv.split(',').forEach((pattern) => {
        const trimmed = pattern.trim();
        if (trimmed) {
          this.approvedPatterns.add(trimmed);
        }
      });
    }
  }

  /**
   * Load destructive keywords from YAML configuration file
   * Searches for destructive-keywords.yaml in:
   * 1. packages/core/ (development/workspace)
   * 2. node_modules/@matimo/core/ (installed package)
   * 3. Relative to current working directory
   */
  private loadDestructiveKeywords(): void {
    try {
      // Possible locations for destructive-keywords.yaml
      const possiblePaths = [
        path.join(process.cwd(), 'packages/core/destructive-keywords.yaml'), // workspace root
        path.join(process.cwd(), 'node_modules/@matimo/core/destructive-keywords.yaml'), // installed
        path.join(process.cwd(), 'destructive-keywords.yaml'), // current directory
      ];

      let configContent: string | null = null;

      for (const filePath of possiblePaths) {
        try {
          if (fs.existsSync(filePath)) {
            configContent = fs.readFileSync(filePath, 'utf8');
            break;
          }
        } catch {
          // Continue to next path
        }
      }

      // If file not found, use fallback keywords defined below
      if (!configContent) {
        this.useDefaultKeywords();
        return;
      }

      // Simple YAML parsing for flat structure
      // Parse lines and extract keywords from each section
      const lines = configContent.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        // Skip comments and empty lines and section headers
        if (trimmed && !trimmed.startsWith('#') && !trimmed.endsWith(':')) {
          // Extract keyword (remove leading dash and whitespace)
          const keyword = trimmed.replace(/^-\s*/, '').trim();
          if (keyword) {
            this.destructiveKeywords.push(keyword);
          }
        }
      }

      // Fallback: If no keywords loaded, use defaults
      if (this.destructiveKeywords.length === 0) {
        this.useDefaultKeywords();
      }
    } catch {
      // Fallback to hardcoded keywords if file parsing fails
      this.useDefaultKeywords();
    }
  }

  /**
   * Set default destructive keywords
   */
  private useDefaultKeywords(): void {
    this.destructiveKeywords = [
      'CREATE',
      'DELETE',
      'DROP',
      'ALTER',
      'TRUNCATE',
      'UPDATE',
      'INSERT',
      'UPSERT',
      'REPLACE',
      'MERGE',
      'GRANT',
      'REVOKE',
      'COPY',
      'PROGRAM',
      'CALL',
      'DO $$',
      'DO LANGUAGE',
      'VACUUM',
      'REINDEX',
      'PG_READ_FILE',
      'PG_READ_BINARY_FILE',
      'PG_LS_DIR',
      'PG_STAT_FILE',
      'LO_IMPORT',
      'LO_EXPORT',
      'DBLINK',
      'SET_CONFIG',
      'PG_TERMINATE_BACKEND',
      'PG_CANCEL_BACKEND',
      'EDIT',
      'WRITE',
      'APPEND',
      'REMOVE',
      'RENAME',
      'SHUTDOWN',
      'EXECUTE',
      'EXEC',
    ];
  }

  /**
   * Set approval callback for interactive/custom approval
   */
  setApprovalCallback(callback: ApprovalCallback | null): void {
    this.approvalCallback = callback;
  }

  /**
   * Get the current approval callback (for save/restore patterns)
   */
  getApprovalCallback(): ApprovalCallback | null {
    return this.approvalCallback;
  }

  /**
   * Check if a tool requires approval based on YAML definition or supplied content.
   * @param requiresApproval In Yaml - From tool definition `requires_approval` field
   * @param content - Optional content (SQL, shell command, etc.) to check for destructive keywords
   *
   * Notes:
   * -  We now accept any textual content so keyword detection also applies to command/shell and sql
   *   based tools (e.g. `params.command`).
   */
  requiresApproval(requiresApprovalInYaml: boolean | undefined, content?: string): boolean {
    // Explicit YAML definition takes precedence
    if (requiresApprovalInYaml === true) {
      return true;
    }

    // Check provided content (SQL, shell command, etc.) for destructive keywords
    if (content) {
      const upper = String(content).toUpperCase();
      return this.destructiveKeywords.some((keyword) => upper.includes(keyword));
    }

    return false;
  }

  /** True when MATIMO_AUTO_APPROVE=true: every approval request is granted unseen. */
  isAutoApproveEnabled(): boolean {
    return this.autoApprove;
  }

  /**
   * Pre-approve tools matching a glob, as an entry in MATIMO_APPROVED_PATTERNS
   * would. Mirrors add_approved_pattern() in the Python SDK.
   */
  addApprovedPattern(pattern: string): void {
    const trimmed = pattern.trim();
    if (trimmed) {
      this.approvedPatterns.add(trimmed);
    }
  }

  /**
   * Check if operation is pre-approved via env vars
   */
  isPreApproved(toolName: string, params?: Record<string, unknown>): boolean {
    if (
      NEVER_PRE_APPROVED_TOOLS.has(toolName) ||
      requiresMandatoryHumanApproval(toolName, params)
    ) {
      return false;
    }

    // Auto-approve everything
    if (this.autoApprove) {
      return true;
    }

    // Check against patterns
    for (const pattern of this.approvedPatterns) {
      if (this.matchesPattern(toolName, pattern)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Request approval for an operation
   * Throws if not approved and no callback available
   * @param callback - Overrides this handler's callback for this request
   *   (a MatimoInstance passes its own `onApproval` here).
   */
  async requestApproval(
    request: ApprovalRequest,
    callback: ApprovalCallback | null = this.approvalCallback
  ): Promise<void> {
    // If no callback set, fail safely
    if (!callback) {
      throw new MatimoError(
        `Destructive operation requires approval: ${request.toolName}`,
        ErrorCode.EXECUTION_FAILED,
        {
          toolName: request.toolName,
          hint: 'Pass onApproval to MatimoInstance.init() (or matimo.setApprovalCallback()) to have a human decide, or pre-approve trusted tools with MATIMO_APPROVED_PATTERNS',
          ...denialDetails({
            code: 'approval_unavailable',
            tool: request.toolName,
            reason: `Destructive operation requires approval: ${request.toolName}`,
          }),
        }
      );
    }

    // Call callback to get approval
    const approved = await callback(request);
    if (!approved) {
      throw new MatimoError(
        `Operation rejected by approval handler: ${request.toolName}`,
        ErrorCode.EXECUTION_FAILED,
        {
          toolName: request.toolName,
          message: 'User or policy rejected the operation',
          ...denialDetails({
            code: 'approval_denied',
            tool: request.toolName,
            reason: `Operation rejected by approval handler: ${request.toolName}`,
          }),
        }
      );
    }
  }

  /**
   * Simple pattern matching (supports wildcards)
   */
  private matchesPattern(toolName: string, pattern: string): boolean {
    if (pattern === '*') {
      return true;
    }

    // Convert glob pattern to regex:
    // 1. Escape all regex metacharacters, including backslashes.
    // 2. Turn escaped '*' back into a wildcard '.*'.
    const escapedPattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexPattern = escapedPattern.replace(/\\\*/g, '.*');
    const regex = new RegExp(`^${regexPattern}$`, 'i');
    return regex.test(toolName);
  }
}

// Global instance
let globalApprovalHandler: ApprovalHandler | null = null;

/**
 * Get or create global approval handler
 */
export function getGlobalApprovalHandler(): ApprovalHandler {
  if (!globalApprovalHandler) {
    globalApprovalHandler = new ApprovalHandler();
  }
  return globalApprovalHandler;
}
