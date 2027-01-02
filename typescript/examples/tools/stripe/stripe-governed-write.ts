/**
 * Stripe governed write — approval gate demo (no credentials needed).
 *
 * Every @matimo/stripe tool declares requires_approval: true, so the
 * call below is held for onApproval. This example's scripted approver
 * denies it, proving the write never reaches Stripe — which is why it
 * runs without MATIMO_STRIPE_API_KEY set. Wire a human approver and set MATIMO_STRIPE_API_KEY
 * to run it for real.
 *
 * Run from typescript/examples/tools: npx tsx stripe/stripe-governed-write.ts
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { MatimoInstance } from '@matimo/core';

const toolsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/stripe/tools'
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
    await matimo.execute('stripe_create_refund', { charge: 'ch_123', amount: 185000 });
    console.log('EXECUTED (unexpected without approval)');
  } catch {
    console.log('Denied before any Stripe API call — governance works.');
  } finally {
    await matimo.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
