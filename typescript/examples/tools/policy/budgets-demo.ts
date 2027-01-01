/**
 * Budgets, spend caps, rate limits, and kill switch demo.
 * Mirrors python/examples/native/policy/budgets_demo.py
 */
import { BudgetGuard } from '@matimo/core';

const guard = new BudgetGuard({
  spendCap: 1000,
  perToolSpendCaps: { stripe_create_refund: 800 },
  rateLimitCalls: 3,
  rateLimitWindowSeconds: 3600,
});

for (const [tool, amount] of [
  ['stripe_create_refund', 750],
  ['stripe_create_refund', 100],
  ['send_email', 0],
  ['send_email', 0],
  ['send_email', 0],
] as Array<[string, number]>) {
  const d = guard.checkAndRecord(tool, amount, 1000);
  console.log(`${tool} amount=${amount} -> allowed=${d.allowed} code=${d.code} spent=${d.spent}`);
}
guard.engageKillSwitch('incident: pausing all agent spend');
const blocked = guard.check('send_email', 0, 1001);
console.log(
  `kill switch -> allowed=${blocked.allowed} code=${blocked.code} reason=${blocked.reason}`
);
guard.releaseKillSwitch();
console.log('snapshot:', JSON.stringify(guard.snapshot(1002)));
