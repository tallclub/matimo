/**
 * Diff preview + undo (compensating action) declarations.
 *
 * A tool may declare, in its YAML definition:
 *
 * ```yaml
 * preview:
 *   summary: "Set {field} to {value} on record {id}"  # {param} templates
 *   code: "./preview.js"   # optional hook: async (params) => ({ summary?, changes? })
 * undo:
 *   tool: revert_record    # compensating tool, run through execute() gates, OR
 *   code: "./undo.js"      # hook: async ({ params, result }) => unknown
 *   params:                # templates resolved from the original call
 *     id: "{params.id}"
 *     value: "{result.previous}"
 *   description: "Restore the previous value"
 * ```
 *
 * `preview.code` / `undo.code` are arbitrary code, exactly like a
 * `type: function` tool: the content validator blocks them on
 * agent-created tools unless function tools are allowed.
 *
 * This module is pure (no I/O): template rendering, change normalisation
 * and undo-parameter resolution. The instance runs the hooks and the
 * compensating tool. Mirrors policy/preview.py in the Python SDK; both
 * assert conformance/policy/diff-preview-undo.json.
 */

import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import { redactSecrets } from './audit-sink.js';
import type { ToolDefinition } from '../core/schema.js';

/** Declared `preview:` block in a tool definition. At least one field. */
export interface PreviewDeclaration {
  /** Human summary template; `{name}` / `{params.name}` placeholders. */
  summary?: string;
  /** Path to a hook file exporting `async (params) => ({ summary?, changes? })`. */
  code?: string;
}

/** Declared `undo:` block. Exactly one of `tool` / `code`. */
export interface UndoDeclaration {
  /** Compensating tool name. Executed via execute(), so every gate applies. */
  tool?: string;
  /** Path to a hook file exporting `async ({ params, result }) => unknown`. */
  code?: string;
  /** Parameter templates for the compensating tool: `{params.x}` / `{result.x}`. */
  params?: Record<string, string>;
  /** Human description of what undo does, shown in previews. */
  description?: string;
}

export type ChangeKind = 'create' | 'update' | 'delete' | 'set';

export interface PreviewChange {
  path: string;
  kind: ChangeKind;
  before?: unknown;
  after?: unknown;
}

/** What `matimo.preview(tool, params)` returns, and what approvers see. */
export interface DiffPreview {
  toolName: string;
  summary: string;
  changes: PreviewChange[];
  /** True when the tool declares an undo/compensating action. */
  reversible: boolean;
  undoTool?: string;
  undoDescription?: string;
  /** True when the tool declared a preview; false for the generic fallback. */
  declared: boolean;
}

/** Receipt returned by executeTracked(); executionId is the audit traceId. */
export interface ExecutionReceipt {
  executionId: string;
  toolName: string;
  result: unknown;
  undoable: boolean;
  timestamp: string;
}

const PLACEHOLDER = /\{([^{}]+)\}/g;

/** Resolve a dotted path (`a.b.0`) inside a value; undefined when absent. */
export function lookupPath(root: unknown, dotted: string): unknown {
  let current: unknown = root;
  for (const part of dotted.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function renderValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

/**
 * Render a `{placeholder}` template against named roots. A placeholder is
 * either `root.path` or a bare name looked up in the first root. Secret-named
 * values are redacted before rendering. Throws INVALID_PARAMETER when a
 * placeholder cannot be resolved — a declared template that names a missing
 * value is a definition bug, and a preview must not silently misdescribe
 * the call an approver is about to allow.
 */
export function renderTemplate(
  template: string,
  roots: Record<string, unknown>,
  what: string
): string {
  const safeRoots = redactSecrets(roots) as Record<string, unknown>;
  const rootNames = Object.keys(safeRoots);
  return template.replace(PLACEHOLDER, (_match, expr: string) => {
    const name = expr.trim();
    const dot = name.indexOf('.');
    let value: unknown;
    if (dot > 0 && rootNames.includes(name.slice(0, dot))) {
      value = lookupPath(safeRoots[name.slice(0, dot)], name.slice(dot + 1));
    } else {
      value = lookupPath(safeRoots[rootNames[0]], name);
    }
    if (value === undefined) {
      throw new MatimoError(
        `${what} template references missing value '{${name}}'`,
        ErrorCode.INVALID_PARAMETER,
        { template, placeholder: name }
      );
    }
    return renderValue(value);
  });
}

/**
 * Resolve undo parameter templates against the original params and result.
 * A template that is exactly one placeholder keeps the value's type
 * (`"{result.previous}"` may resolve to a number/object); anything else is
 * rendered as a string. Unlike summaries, values are NOT redacted here —
 * they are inputs to the compensating call, not display text.
 */
export function resolveUndoParams(
  templates: Record<string, string> | undefined,
  params: Record<string, unknown>,
  result: unknown
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [key, template] of Object.entries(templates ?? {})) {
    const whole = /^\{([^{}]+)\}$/.exec(template.trim());
    if (whole) {
      const name = whole[1].trim();
      const dot = name.indexOf('.');
      const roots: Record<string, unknown> = { params, result };
      const value =
        dot > 0 && name.slice(0, dot) in roots
          ? lookupPath(roots[name.slice(0, dot)], name.slice(dot + 1))
          : lookupPath(params, name);
      if (value === undefined) {
        throw new MatimoError(
          `undo params template references missing value '{${name}}'`,
          ErrorCode.INVALID_PARAMETER,
          { template, placeholder: name }
        );
      }
      resolved[key] = value;
    } else {
      resolved[key] = renderTemplateRaw(template, { params, result });
    }
  }
  return resolved;
}

function renderTemplateRaw(template: string, roots: Record<string, unknown>): string {
  return template.replace(PLACEHOLDER, (_match, expr: string) => {
    const name = expr.trim();
    const dot = name.indexOf('.');
    const value =
      dot > 0 && name.slice(0, dot) in roots
        ? lookupPath(roots[name.slice(0, dot)], name.slice(dot + 1))
        : lookupPath(roots.params, name);
    if (value === undefined) {
      throw new MatimoError(
        `undo params template references missing value '{${name}}'`,
        ErrorCode.INVALID_PARAMETER,
        { template, placeholder: name }
      );
    }
    return renderValue(value);
  });
}

/** Infer/normalise one change from a preview hook; redacts secret values. */
export function normalizeChange(raw: unknown): PreviewChange {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MatimoError('preview hook change must be an object', ErrorCode.INVALID_PARAMETER, {
      change: raw,
    });
  }
  const entry = raw as Record<string, unknown>;
  if (typeof entry.path !== 'string' || entry.path.length === 0) {
    throw new MatimoError(
      'preview hook change needs a non-empty string path',
      ErrorCode.INVALID_PARAMETER,
      { change: raw }
    );
  }
  const hasBefore = 'before' in entry && entry.before !== undefined;
  const hasAfter = 'after' in entry && entry.after !== undefined;
  const kinds: ChangeKind[] = ['create', 'update', 'delete', 'set'];
  let kind: ChangeKind;
  if (entry.kind !== undefined) {
    if (!kinds.includes(entry.kind as ChangeKind)) {
      throw new MatimoError(
        `preview hook change kind must be one of ${kinds.join(', ')}`,
        ErrorCode.INVALID_PARAMETER,
        { change: raw }
      );
    }
    kind = entry.kind as ChangeKind;
  } else if (!hasBefore && hasAfter) {
    kind = 'create';
  } else if (hasBefore && !hasAfter) {
    kind = 'delete';
  } else {
    kind = 'update';
  }
  const change: PreviewChange = { path: entry.path, kind };
  // Redact through a wrapper keyed by the leaf name so a change at
  // `credentials.api_key` is redacted like a secret-named param.
  const leaf = entry.path.split('.').pop() as string;
  if (hasBefore) {
    change.before = (redactSecrets({ [leaf]: entry.before }) as Record<string, unknown>)[leaf];
  }
  if (hasAfter) {
    change.after = (redactSecrets({ [leaf]: entry.after }) as Record<string, unknown>)[leaf];
  }
  return change;
}

/**
 * Build a DiffPreview from a tool, its params and an optional hook result.
 * Without a hook, changes are the (redacted) params themselves, kind `set` —
 * an honest generic preview that claims no before-state it does not know.
 */
export function buildPreview(
  tool: ToolDefinition,
  params: Record<string, unknown>,
  hookResult?: unknown
): DiffPreview {
  const declaration = tool.preview;
  const undo = tool.undo;
  let summary: string | undefined;
  let changes: PreviewChange[] | undefined;

  if (hookResult !== undefined) {
    if (hookResult === null || typeof hookResult !== 'object' || Array.isArray(hookResult)) {
      throw new MatimoError(
        'preview hook must return an object { summary?, changes? }',
        ErrorCode.INVALID_PARAMETER,
        { toolName: tool.name }
      );
    }
    const hook = hookResult as Record<string, unknown>;
    if (hook.summary !== undefined) {
      if (typeof hook.summary !== 'string') {
        throw new MatimoError(
          'preview hook summary must be a string',
          ErrorCode.INVALID_PARAMETER,
          {
            toolName: tool.name,
          }
        );
      }
      summary = hook.summary;
    }
    if (hook.changes !== undefined) {
      if (!Array.isArray(hook.changes)) {
        throw new MatimoError(
          'preview hook changes must be an array',
          ErrorCode.INVALID_PARAMETER,
          { toolName: tool.name }
        );
      }
      changes = hook.changes.map(normalizeChange);
    }
  }

  if (summary === undefined && declaration?.summary !== undefined) {
    summary = renderTemplate(declaration.summary, { params }, 'preview summary');
  }
  if (summary === undefined) {
    summary = `${tool.name}: ${tool.description}`;
  }
  if (changes === undefined) {
    const safeParams = redactSecrets(params) as Record<string, unknown>;
    changes = Object.entries(safeParams).map(([path, after]) => ({
      path,
      kind: 'set' as ChangeKind,
      after,
    }));
  }

  const preview: DiffPreview = {
    toolName: tool.name,
    summary,
    changes,
    reversible: undo !== undefined,
    declared: declaration !== undefined,
  };
  if (undo?.tool !== undefined) preview.undoTool = undo.tool;
  if (undo?.description !== undefined) preview.undoDescription = undo.description;
  return preview;
}

/**
 * Validate preview/undo declarations. Returns human-readable problems;
 * empty means valid. The YAML schema enforces the same rules at load time;
 * this is the shared conformance surface for programmatic definitions.
 */
export function validatePreviewUndo(tool: {
  preview?: PreviewDeclaration;
  undo?: UndoDeclaration;
}): string[] {
  const problems: string[] = [];
  if (tool.preview !== undefined && !tool.preview.summary && !tool.preview.code) {
    problems.push('preview must declare summary and/or code');
  }
  if (tool.undo !== undefined) {
    const hasTool = Boolean(tool.undo.tool);
    const hasCode = Boolean(tool.undo.code);
    if (hasTool === hasCode) {
      problems.push('undo must declare exactly one of tool or code');
    }
    if (hasCode && tool.undo.params !== undefined) {
      problems.push('undo params only apply to a compensating tool, not a code hook');
    }
  }
  return problems;
}
