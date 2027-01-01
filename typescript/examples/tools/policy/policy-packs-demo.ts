/**
 * Policy packs demo: refunds / support / finance / exports.
 * Mirrors python/examples/native/policy/policy_packs_demo.py
 */
import { evaluatePolicyPacks, listPolicyPacks } from '@matimo/core';

const CALLS: Array<[string, Record<string, unknown>]> = [
  ['get_refund_status', {}],
  ['update_refund_status', {}],
  // Write named like a read: default-deny read classification.
  ['mark_refund_status_paid', {}],
  // Stripe amounts are minor units (cents): 15000 = $150, not blocked.
  ['stripe_create_refund', { amount: 4200 }],
  ['stripe_create_refund', { amount: 15000 }],
  ['stripe_create_refund', { amount: 75000 }],
  ['stripe_create_refund', { amount: 2000000 }],
  ['zendesk_reply_ticket', {}],
  ['send_email', { recipient_count: 500 }],
  ['create_payment', { amount: 2000 }],
  ['delete_ledger_entry', {}],
  ['export_customers', { row_count: 200000 }],
  ['export_data', { include_secrets: true }],
];

console.log(
  'packs:',
  listPolicyPacks()
    .map((p) => p.name)
    .join(', ')
);
for (const [toolName, params] of CALLS) {
  const result = evaluatePolicyPacks(
    ['refunds', 'support', 'finance', 'exports'],
    toolName,
    params
  );
  console.log(`${toolName} ${JSON.stringify(params)} -> ${result.decision} (${result.ruleId})`);
}
