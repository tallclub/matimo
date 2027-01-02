/**
 * ============================================================================
 * AUDIT ANCHORING — detecting tail truncation of the audit log
 * ============================================================================
 *
 * A hash chain detects edited, deleted or reordered lines, but not *tail
 * truncation*: deleting the last lines leaves a shorter chain that still
 * verifies. JsonlFileSink therefore maintains a chain-head anchor — a small
 * commitment to { entries, headHash } — in a sidecar file after every write,
 * and verifyAuditLog() checks the log against it.
 *
 * This example:
 *   1. Writes 14 audit entries; the log verifies as anchored
 *   2. Deletes the last 2 entries -> verification fails (tail truncated)
 *   3. Shows a signed anchor (HMAC) rejecting a forged shorter anchor
 *   4. Shows publishing sink.anchor() externally and verifying against it
 *
 * No API keys, no network. Mirrors audit_anchor_demo.py.
 *
 * Run: pnpm policy:audit-anchor
 * ============================================================================
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonlFileSink, verifyAuditLog, type MatimoEvent } from '@matimo/core';

function event(toolName: string): MatimoEvent {
  return {
    type: 'tool:execution_denied',
    toolName,
    reason: 'demo',
    timestamp: '2026-09-30T00:00:00.000Z',
  };
}

function main(): void {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-audit-anchor-'));
  try {
    const logFile = path.join(workDir, 'audit.jsonl');
    const sink = new JsonlFileSink(logFile);
    for (let i = 0; i < 14; i++) sink.write(event(`tool_${i}`));

    console.info('1. Fourteen entries, anchored');
    console.info('   anchor:', JSON.stringify(sink.anchor()));
    console.info('   sidecar:', fs.readFileSync(`${logFile}.anchor.json`, 'utf8').trim());
    let result = verifyAuditLog(logFile);
    console.info('  ', JSON.stringify(result));
    assert(result.valid && result.anchored && result.entries === 14);

    console.info('\n2. Delete the last 2 entries (tail truncation)');
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    fs.writeFileSync(logFile, lines.slice(0, 12).join('\n') + '\n');
    result = verifyAuditLog(logFile);
    console.info('  ', JSON.stringify(result));
    assert(!result.valid && result.reason?.includes('tail truncated'));

    console.info('\n   Reopening the truncated log is refused, not re-anchored:');
    try {
      new JsonlFileSink(logFile);
      assert.fail('expected the truncated log to be refused');
    } catch (err) {
      console.info('  ', err instanceof Error ? err.message : err);
    }

    console.info('\n3. Signed anchor: a forged shorter anchor does not verify');
    const signedLog = path.join(workDir, 'signed.jsonl');
    const signed = new JsonlFileSink(signedLog, { anchorSecret: 'demo-anchor-secret' });
    ['a', 'b', 'c'].forEach((name) => signed.write(event(name)));
    const firstHash = JSON.parse(fs.readFileSync(signedLog, 'utf8').trim().split('\n')[0]).hash;
    const forged = {
      version: 1 as const,
      entries: 1,
      headHash: firstHash,
      signature: signed.anchor().signature,
    };
    result = verifyAuditLog(signedLog, { anchor: forged, anchorSecret: 'demo-anchor-secret' });
    console.info('  ', JSON.stringify(result));
    assert(!result.valid);
    assert(verifyAuditLog(signedLog, { anchorSecret: 'demo-anchor-secret' }).anchored);

    console.info('\n4. Publish the anchor somewhere the log writer cannot rewrite');
    const published = signed.anchor();
    console.info('   published:', JSON.stringify(published));
    const signedLines = fs.readFileSync(signedLog, 'utf8').trim().split('\n');
    fs.writeFileSync(signedLog, signedLines.slice(0, 2).join('\n') + '\n');
    result = verifyAuditLog(signedLog, { anchor: published, anchorSecret: 'demo-anchor-secret' });
    console.info('   after truncation:', JSON.stringify(result));
    assert(!result.valid);
    console.info('\n✅ Tail truncation is detected in every case above.');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main();
