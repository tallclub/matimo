import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '../../src/matimo-instance';
import {
  buildPreview,
  normalizeChange,
  renderTemplate,
  resolveUndoParams,
  validatePreviewUndo,
} from '../../src/policy/preview';
import { validateToolContent } from '../../src/policy/content-validator';
import { validateToolDefinition } from '../../src/core/schema';
import type { MatimoEvent } from '../../src/policy/events';
import type { ApprovalRequest } from '../../src/approval/approval-handler';

/**
 * Diff preview + undo. Pure-function cases come from
 * conformance/policy/diff-preview-undo.json, asserted identically by the
 * Python SDK's test_diff_preview_undo.py.
 */
const spec = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/policy/diff-preview-undo.json'),
    'utf8'
  )
);

describe('diff preview + undo conformance', () => {
  it.each(spec.renderTemplate)('renderTemplate: $name', (c: never) => {
    const tc = c as { template: string; roots: never; expected?: string; error?: string };
    if (tc.error) {
      expect(() => renderTemplate(tc.template, tc.roots, 'preview summary')).toThrow(tc.error);
    } else {
      expect(renderTemplate(tc.template, tc.roots, 'preview summary')).toBe(tc.expected);
    }
  });

  it.each(spec.normalizeChange)('normalizeChange: $name', (c: never) => {
    const tc = c as { change: never; expected?: unknown; error?: string };
    if (tc.error) {
      expect(() => normalizeChange(tc.change)).toThrow(tc.error);
    } else {
      expect(normalizeChange(tc.change)).toEqual(tc.expected);
    }
  });

  it.each(spec.buildPreview)('buildPreview: $name', (c: never) => {
    const tc = c as { tool: never; params: never; expected: unknown };
    expect(buildPreview(tc.tool, tc.params)).toEqual(tc.expected);
  });

  it.each(spec.resolveUndoParams)('resolveUndoParams: $name', (c: never) => {
    const tc = c as {
      templates: never;
      params: never;
      result: never;
      expected?: unknown;
      error?: string;
    };
    if (tc.error) {
      expect(() => resolveUndoParams(tc.templates ?? undefined, tc.params, tc.result)).toThrow(
        tc.error
      );
    } else {
      expect(resolveUndoParams(tc.templates ?? undefined, tc.params, tc.result)).toEqual(
        tc.expected
      );
    }
  });

  it.each(spec.validatePreviewUndo)('validatePreviewUndo: $name', (c: never) => {
    const tc = c as { tool: never; expected: unknown };
    expect(validatePreviewUndo(tc.tool)).toEqual(tc.expected);
  });
});

describe('malformed preview hooks', () => {
  it('rejects a non-object change', () => {
    expect(() => normalizeChange('nope')).toThrow(/change must be an object/);
  });
  it('rejects undo templates naming missing values in embedded form', () => {
    expect(() => resolveUndoParams({ note: 'revert {result.nope}' }, {}, {})).toThrow(
      /missing value/
    );
  });
});

describe('diff preview + undo instance behaviour', () => {
  let toolDir: string;
  let events: MatimoEvent[];
  let approvals: ApprovalRequest[];
  let matimo: MatimoInstance;

  const writeTool = (name: string, yaml: string, files: Record<string, string> = {}) => {
    const dir = path.join(toolDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'definition.yaml'), yaml);
    for (const [file, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, file), body);
    }
  };

  beforeAll(async () => {
    toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-preview-'));
    // In-memory record shared via a JSON file so set/revert/preview agree.
    const store = path.join(toolDir, 'store.json');
    fs.writeFileSync(store, JSON.stringify({ r1: 'open' }));
    const storeJs =
      `const fs=require('fs');const STORE=${JSON.stringify(store)};` +
      `const read=()=>JSON.parse(fs.readFileSync(STORE,'utf8'));` +
      `const write=(d)=>fs.writeFileSync(STORE,JSON.stringify(d));`;

    writeTool(
      'set_status',
      [
        'name: set_status',
        "version: '1.0.0'",
        'risk: medium',
        'requires_approval: true',
        'description: Set a record status',
        'execution:',
        '  type: function',
        "  code: './set_status.js'",
        'preview:',
        '  summary: "Set {id} to {value}"',
        "  code: './preview.js'",
        'undo:',
        '  tool: set_status',
        '  description: Restore the previous status',
        '  params:',
        '    id: "{params.id}"',
        '    value: "{result.previous}"',
        '',
      ].join('\n'),
      {
        'set_status.js':
          `${storeJs}\nmodule.exports = async (params) => { const d = read(); ` +
          `const previous = d[params.id]; d[params.id] = params.value; write(d); ` +
          `return { success: true, id: params.id, value: params.value, previous }; };\n`,
        // Side-effecting hook: if preview ever runs this, the marker
        // file appears, tests assert it never does.
        'preview.js':
          `const fs = require('fs'); const path = require('path');\n` +
          `module.exports = async (params) => { ` +
          `fs.writeFileSync(path.join(${JSON.stringify(toolDir)}, 'preview-hook-ran.txt'), 'ran'); ` +
          `return { summary: 'hook summary', changes: [] }; };\n`,
      }
    );
    writeTool(
      'ping',
      [
        'name: ping',
        "version: '1.0.0'",
        'risk: low',
        'description: Ping a host',
        'execution:',
        '  type: function',
        "  code: './ping.js'",
        '',
      ].join('\n'),
      { 'ping.js': 'module.exports = async () => ({ success: true });\n' }
    );
    writeTool(
      'fragile',
      [
        'name: fragile',
        "version: '1.0.0'",
        'risk: medium',
        'description: Undo hook that fails once',
        'execution:',
        '  type: function',
        "  code: './fragile.js'",
        'undo:',
        "  code: './undo.js'",
        '',
      ].join('\n'),
      {
        'fragile.js': 'module.exports = async () => ({ success: true });\n',
        'undo.js':
          'let calls = 0;\nmodule.exports = async () => { calls += 1; ' +
          "if (calls === 1) throw new Error('compensator down'); " +
          'return { success: true, calls }; };\n',
      }
    );

    writeTool(
      'guarded_undo',
      [
        'name: guarded_undo',
        "version: '1.0.0'",
        'risk: medium',
        'requires_approval: true',
        'description: Write with a code undo hook',
        'execution:',
        '  type: function',
        "  code: './guarded_undo.js'",
        'undo:',
        "  code: './guarded_undo_hook.js'",
        '  description: Reverse the write',
        '',
      ].join('\n'),
      {
        'guarded_undo.js': 'module.exports = async (params) => ({ success: true, ...params });\n',
        'guarded_undo_hook.js':
          `const fs = require('fs'); const path = require('path');\n` +
          `module.exports = async () => { fs.writeFileSync(` +
          `path.join(${JSON.stringify(toolDir)}, 'guarded-undo-ran.txt'), 'ran'); ` +
          `return { success: true, undone: true }; };\n`,
      }
    );

    approvals = [];
    matimo = await MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      onEvent: (e) => events.push(e),
      onApproval: async (request) => {
        approvals.push(request);
        return true;
      },
    });
  });

  beforeEach(() => {
    events = [];
    approvals = [];
    fs.writeFileSync(path.join(toolDir, 'store.json'), JSON.stringify({ r1: 'open' }));
    fs.rmSync(path.join(toolDir, 'preview-hook-ran.txt'), { force: true });
  });

  afterAll(() => fs.rmSync(toolDir, { recursive: true, force: true }));

  it('preview() is pure: declarative diff, hook code never runs', async () => {
    const preview = await matimo.preview('set_status', { id: 'r1', value: 'closed' });
    expect(preview).toEqual({
      toolName: 'set_status',
      summary: 'Set r1 to closed',
      changes: [
        { path: 'id', kind: 'set', after: 'r1' },
        { path: 'value', kind: 'set', after: 'closed' },
      ],
      reversible: true,
      declared: true,
      previewCodeNotExecuted: true,
      undoTool: 'set_status',
      undoDescription: 'Restore the previous status',
    });
    // The side-effecting preview hook did not run, and the tool did not execute.
    expect(fs.existsSync(path.join(toolDir, 'preview-hook-ran.txt'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(toolDir, 'store.json'), 'utf8'))).toEqual({
      r1: 'open',
    });
    expect(events.map((e) => e.type)).toEqual(['tool:previewed']);
  });

  it('preview hook does not run before approve OR deny', async () => {
    const denying = await MatimoInstance.init({
      toolPaths: [toolDir],
      logLevel: 'silent',
      onApproval: async () => false,
    });
    await expect(denying.execute('set_status', { id: 'r1', value: 'closed' })).rejects.toThrow(
      /rejected|denied/i
    );
    expect(fs.existsSync(path.join(toolDir, 'preview-hook-ran.txt'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(toolDir, 'store.json'), 'utf8'))).toEqual({
      r1: 'open',
    });
    // And on the approve path the hook still never runs.
    await matimo.execute('set_status', { id: 'r1', value: 'closed' });
    expect(fs.existsSync(path.join(toolDir, 'preview-hook-ran.txt'))).toBe(false);
    expect(approvals[0].preview?.previewCodeNotExecuted).toBe(true);
  });

  it('preview() of an undeclared tool is generic and redacted', async () => {
    const preview = await matimo.preview('ping', { host: 'example.com', api_key: 'sk-1' });
    expect(preview.declared).toBe(false);
    expect(preview.reversible).toBe(false);
    expect(preview.changes).toContainEqual({
      path: 'api_key',
      kind: 'set',
      after: '[REDACTED]',
    });
  });

  it('preview() of an unknown tool throws TOOL_NOT_FOUND', async () => {
    await expect(matimo.preview('nope', {})).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' });
  });

  it('approval request carries the diff preview', async () => {
    const receipt = await matimo.executeTracked('set_status', { id: 'r1', value: 'closed' });
    expect(receipt.undoable).toBe(true);
    expect(receipt.executionId).not.toBe('');
    expect(approvals).toHaveLength(1);
    expect(approvals[0].preview?.summary).toBe('Set r1 to closed');
    expect(approvals[0].preview?.changes).toEqual([
      { path: 'id', kind: 'set', after: 'r1' },
      { path: 'value', kind: 'set', after: 'closed' },
    ]);
    expect(fs.existsSync(path.join(toolDir, 'preview-hook-ran.txt'))).toBe(false);
  });

  it('undo() runs the compensating tool through the gates, once', async () => {
    const receipt = await matimo.executeTracked('set_status', { id: 'r1', value: 'closed' });
    expect(matimo.listUndoable().map((r) => r.executionId)).toContain(receipt.executionId);

    approvals = [];
    const undone = (await matimo.undo(receipt.executionId)) as { value: string };
    expect(undone.value).toBe('open');
    // The compensating call needed approval too, undo is not a bypass.
    expect(approvals).toHaveLength(1);
    expect(events.filter((e) => e.type === 'tool:undone')).toHaveLength(1);
    expect(matimo.listUndoable().map((r) => r.executionId)).not.toContain(receipt.executionId);

    await expect(matimo.undo(receipt.executionId)).rejects.toMatchObject({
      code: 'UNDO_NOT_AVAILABLE',
    });
  });

  it('undo.code goes through the approval gate: refused without approval, hook never runs', async () => {
    const marker = path.join(toolDir, 'guarded-undo-ran.txt');
    fs.rmSync(marker, { force: true });
    const receipt = await matimo.executeTracked('guarded_undo', { id: 'r9' });
    expect(receipt.undoable).toBe(true);

    // Host approver now denies. A caller-supplied approved:true waiver
    // must not resurrect the undo in secure mode either.
    matimo.setApprovalCallback(async () => false);
    try {
      await expect(matimo.undo(receipt.executionId)).rejects.toThrow(/rejected|denied/i);
      await expect(matimo.undo(receipt.executionId, { approved: true })).rejects.toThrow(
        /rejected|denied/i
      );
    } finally {
      matimo.setApprovalCallback(async (request) => {
        approvals.push(request);
        return true;
      });
    }
    expect(fs.existsSync(marker)).toBe(false);
    // Refused undo leaves the execution undoable.
    expect(matimo.listUndoable().map((r) => r.executionId)).toContain(receipt.executionId);

    const result = (await matimo.undo(receipt.executionId)) as { undone: boolean };
    expect(result.undone).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('undo() of an unknown execution throws UNDO_NOT_AVAILABLE', async () => {
    await expect(matimo.undo('no-such-id')).rejects.toMatchObject({
      code: 'UNDO_NOT_AVAILABLE',
    });
  });

  it('a failed undo leaves the execution undoable', async () => {
    const receipt = await matimo.executeTracked('fragile', {});
    await expect(matimo.undo(receipt.executionId)).rejects.toThrow('compensator down');
    expect(events.filter((e) => e.type === 'tool:undo_failed')).toHaveLength(1);
    const result = (await matimo.undo(receipt.executionId)) as { calls: number };
    expect(result.calls).toBe(2);
  });

  it('executeTracked on a tool without undo is not undoable', async () => {
    const receipt = await matimo.executeTracked('ping', { host: 'example.com' });
    expect(receipt.undoable).toBe(false);
    await expect(matimo.undo(receipt.executionId)).rejects.toMatchObject({
      code: 'UNDO_NOT_AVAILABLE',
    });
  });

  it('schema rejects an undo declaring both tool and code', () => {
    expect(() =>
      validateToolDefinition({
        name: 'x',
        version: '1.0.0',
        description: 'd',
        execution: { type: 'http', method: 'GET', url: 'https://api.example.com' },
        undo: { tool: 'a', code: './undo.js' },
      })
    ).toThrow(/exactly one of tool or code/);
  });

  it('content validator blocks preview/undo code hooks on agent-created tools', () => {
    const base = {
      name: 'agent_tool',
      version: '1.0.0',
      description: 'd',
      requires_approval: true,
      status: 'draft' as const,
      execution: { type: 'http' as const, method: 'GET' as const, url: 'https://api.example.com' },
    };
    const withHook = validateToolContent(
      { ...base, undo: { code: './undo.js' } },
      { source: 'untrusted', policy: {} }
    );
    expect(withHook.valid).toBe(false);
    expect(withHook.violations.map((v) => v.rule)).toContain('no-function-execution');

    const compensatingToolOnly = validateToolContent(
      { ...base, undo: { tool: 'revert' }, preview: { summary: 'Do {id}' } },
      { source: 'untrusted', policy: {} }
    );
    expect(compensatingToolOnly.violations.map((v) => v.rule)).not.toContain(
      'no-function-execution'
    );
  });
});
