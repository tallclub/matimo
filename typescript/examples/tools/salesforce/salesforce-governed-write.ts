/**
 * Salesforce governed write — approval gate demo (no credentials needed).
 *
 * Every @matimo/salesforce tool declares requires_approval: true, so the
 * call below is held for onApproval. This example's scripted approver
 * denies it, proving the write never reaches Salesforce — which is why it
 * runs without MATIMO_SALESFORCE_ACCESS_TOKEN set. Wire a human approver and set MATIMO_SALESFORCE_ACCESS_TOKEN
 * to run it for real.
 *
 * Run from typescript/examples/tools: npx tsx salesforce/salesforce-governed-write.ts
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { MatimoInstance } from '@matimo/core';

const toolsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/salesforce/tools'
);

async function main(): Promise<void> {
  const matimo = await MatimoInstance.init({
    toolPaths: [toolsDir],
    trustedPaths: [toolsDir],
    logLevel: 'silent',
    // Scripted approver for the example — ask a human in real code.
    onApproval: async (request) => {
      console.log('Approval asked:', request.toolName, request.params);
      return false;
    },
  });
  try {
    await matimo.execute('salesforce_update_opportunity', {
      instance: 'acme',
      opportunity_id: '006xx000004TmiQAAS',
      stage_name: 'Closed Won',
    });
    console.log('EXECUTED (unexpected without approval)');
  } catch {
    console.log('Denied before any Salesforce API call — governance works.');
  } finally {
    await matimo.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
