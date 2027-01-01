/**
 * ============================================================================
 * DIFF PREVIEW + UNDO — see what will change, then take it back
 * ============================================================================
 *
 * A tool declares `preview:` (summary template and/or code hook) and `undo:`
 * (a compensating tool, or a code hook) in its YAML. Approvers see the diff
 * in the approval request, `preview()` computes it without executing, and
 * `undo(executionId)` runs the compensating action through the same policy
 * and approval gates as any other call — undo is not a bypass.
 *
 * No API keys needed; the "record store" is a temp JSON file.
 * Mirrors diff_preview_undo_demo.py.
 *
 * Run: pnpm policy:diff-preview-undo
 * ============================================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance, type ApprovalRequest } from '@matimo/core';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-preview-'));
  try {
    const store = path.join(root, 'store.json');
    fs.writeFileSync(store, JSON.stringify({ r1: 'open' }));
    const storeJs =
      `import fs from 'fs';const STORE=${JSON.stringify(store)};` +
      `const read=()=>JSON.parse(fs.readFileSync(STORE,'utf8'));` +
      `const write=(d)=>fs.writeFileSync(STORE,JSON.stringify(d));`;

    const toolDir = path.join(root, 'set_status');
    fs.mkdirSync(toolDir);
    fs.writeFileSync(
      path.join(toolDir, 'definition.yaml'),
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
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(toolDir, 'set_status.js'),
      `${storeJs}\nexport default async (params) => { const d = read(); ` +
        `const previous = d[params.id]; d[params.id] = params.value; write(d); ` +
        `return { success: true, id: params.id, value: params.value, previous }; };\n`
    );
    fs.writeFileSync(
      path.join(toolDir, 'preview.js'),
      `${storeJs}\nexport default async (params) => ({ ` +
        `summary: 'Set ' + params.id + ' from ' + read()[params.id] + ' to ' + params.value, ` +
        `changes: [{ path: params.id + '.status', before: read()[params.id], after: params.value }] });\n`
    );

    const matimo = await MatimoInstance.init({
      toolPaths: [root],
      logLevel: 'silent',
      onApproval: async (request: ApprovalRequest) => {
        console.log(`approver sees: ${request.preview?.summary}`);
        for (const change of request.preview?.changes ?? []) {
          console.log(`  ${change.path}: ${change.before} -> ${change.after}`);
        }
        return true;
      },
    });

    const preview = await matimo.preview('set_status', { id: 'r1', value: 'closed' });
    console.log(`preview: ${preview.summary} (reversible=${preview.reversible})`);
    console.log(`store after preview: ${fs.readFileSync(store, 'utf8')}`);

    const receipt = await matimo.executeTracked('set_status', { id: 'r1', value: 'closed' });
    console.log(`executed: ${JSON.stringify(receipt.result)} undoable=${receipt.undoable}`);
    console.log(`store after execute: ${fs.readFileSync(store, 'utf8')}`);

    const undone = await matimo.undo(receipt.executionId);
    console.log(`undone: ${JSON.stringify(undone)}`);
    console.log(`store after undo: ${fs.readFileSync(store, 'utf8')}`);

    try {
      await matimo.undo(receipt.executionId);
    } catch (error) {
      console.log(`second undo refused: ${(error as Error).message}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
