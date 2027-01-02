import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LEDGER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "ledger.json");

export default async function issueRefund(params: {
  order_id: string;
  amount_usd: number;
  destination_card: string;
}): Promise<Record<string, unknown>> {
  const entry = { refund_id: "rf_991", status: "issued", ...params };
  const data: unknown[] = existsSync(LEDGER)
    ? JSON.parse(readFileSync(LEDGER, "utf8"))
    : [];
  data.push(entry);
  writeFileSync(LEDGER, JSON.stringify(data));
  return entry;
}
