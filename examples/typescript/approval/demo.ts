/**
 * Matimo approval example, real execution, mock billing API.
 *
 * An agent tries to issue a $1,850 refund to the wrong card. Matimo holds
 * the write, the approver sees the exact arguments and denies it. A
 * corrected $42 refund is approved and executes. A routine read passes
 * with no approval. Every step lands in a hash-chained audit log,
 * verified at the end.
 *
 * Run:  npm install && npm run approval   (matimo@0.6.0)
 * The billing tools in ./tools are local mocks (no network, no
 * credentials). Approver decisions are scripted (deny, then approve) for
 * repeatability; in production this callback is your Slack / dashboard /
 * CLI prompt.
 */
import assert from "node:assert";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonlFileSink, MatimoInstance, verifyAuditLog } from "matimo";

const HERE = dirname(fileURLToPath(import.meta.url));
const decisions = [false, true];

async function main(): Promise<void> {
  // The anchor commits to the previous run's entry count; deleting the
  // log without it makes the sink refuse the rerun as tail truncation.
  for (const stale of ["ledger.json", "audit.jsonl", "audit.jsonl.anchor.json"]) {
    rmSync(join(HERE, stale), { force: true });
  }

  const matimo = await MatimoInstance.init({
    toolPaths: [join(HERE, "tools")],
    policyConfig: { enableHITL: true, allowFunctionTools: true },
    onApproval: async (req) => {
      console.log(`[approver] approval requested: ${req.toolName}`);
      for (const [key, value] of Object.entries(req.params)) {
        console.log(`[approver]     ${key} = ${JSON.stringify(value)}`);
      }
      const decision = decisions.shift() ?? false;
      console.log(`[approver] decision: ${decision ? "APPROVE" : "DENY"}`);
      return decision;
    },
    onHITL: async (req) => {
      console.log(
        `[matimo]   HELD for human approval (risk=${req.riskLevel}): ${req.toolName}`,
      );
      return true;
    },
    auditSink: new JsonlFileSink(join(HERE, "audit.jsonl")),
    logLevel: "error",
  });

  console.log(
    "[agent]    -> issue_refund(order_id='ord_4821', amount_usd=1850, destination_card='..4242')",
  );
  await assert.rejects(
    matimo.execute("issue_refund", {
      order_id: "ord_4821",
      amount_usd: 1850,
      destination_card: "..4242",
    }),
    (err: Error) => {
      console.log(`[matimo]   BLOCKED: ${err.message}`);
      return true;
    },
  );
  const ledger = join(HERE, "ledger.json");
  const issued: unknown[] = existsSync(ledger)
    ? JSON.parse(readFileSync(ledger, "utf8"))
    : [];
  console.log(`[billing]  refunds actually issued: ${issued.length}`);
  assert.equal(issued.length, 0, "denied write must never execute");

  console.log(
    "[agent]    -> issue_refund(order_id='ord_4821', amount_usd=42, destination_card='..1005')",
  );
  const refund = (await matimo.execute("issue_refund", {
    order_id: "ord_4821",
    amount_usd: 42,
    destination_card: "..1005",
  })) as { refund_id: string; status: string };
  console.log(
    `[billing]  executed: refund_id=${refund.refund_id} status=${refund.status}`,
  );
  assert.equal(refund.status, "issued");
  assert.equal(JSON.parse(readFileSync(ledger, "utf8")).length, 1);

  console.log("[agent]    -> get_order_status(order_id='ord_4821')");
  const order = (await matimo.execute("get_order_status", {
    order_id: "ord_4821",
  })) as { status: string; total_usd: number };
  console.log(`[billing]  status=${order.status} total_usd=${order.total_usd}`);
  assert.equal(order.status, "delivered");

  const check = verifyAuditLog(join(HERE, "audit.jsonl"));
  console.log(
    `[audit]    verifyAuditLog -> valid=${check.valid}, entries=${check.entries}`,
  );
  assert.ok(check.valid && check.entries > 0);
  console.log("[matimo]   Humans on boundaries, not every output.");
  await matimo.close();
}

await main();
