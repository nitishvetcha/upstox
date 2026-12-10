// Checks our internal order-cost calculator (costsFor) against Upstox's own charges endpoint for live paper entries.
// Verification only: nothing here changes a fill, a stop or a trade. Fail closed: a missing or unreadable Upstox answer is
// recorded as UNVERIFIED, never as a match.
//
// Endpoint (Upstox v2): GET /v2/charges/brokerage (per-order charges). A read only: no POST, so the repo's rule that the
// only POST to Upstox is the OAuth exchange (SAFETY-03) still holds. Margin is not checked: its endpoint is a POST, which SAFETY-03 forbids outside OAuth.
// The response field name is read defensively; a shape that differs yields UNVERIFIED, not a guess.
import fs from "node:fs";
import path from "node:path";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";
import { costsFor, type Fill, type TransactionCostConfig } from "./transactionCosts.ts";

export interface UpstoxBrokerageOrder {
  instrumentKey: string;
  quantity: number;
  price: number;
  side: "BUY" | "SELL";
  product?: "I" | "D";   // I = intraday, D = delivery
}

export interface ChargeComparison {
  status: "MATCH" | "MISMATCH" | "UNVERIFIED";
  upstoxTotal: number | null;
  internalTotal: number;
  diff: number | null;
  reason?: string;
}

// Our side of the comparison: the same single order priced by the internal calculator.
export function internalOrderCharges(order: UpstoxBrokerageOrder, cfg?: TransactionCostConfig): number {
  const fills: Fill[] = [{ side: order.side, price: order.price, quantity: order.quantity, orderId: "verify-order" }];
  return costsFor(fills, cfg).totalCosts;
}

// Pure. Tolerance is absolute rupees; the default allows for paise rounding on each charge line.
export function compareCharges(upstoxTotal: number | null, internalTotal: number, toleranceRs = 1): ChargeComparison {
  if (upstoxTotal === null || !Number.isFinite(upstoxTotal)) {
    return { status: "UNVERIFIED", upstoxTotal: null, internalTotal, diff: null, reason: "no readable Upstox charges response" };
  }
  const diff = Math.round((upstoxTotal - internalTotal) * 100) / 100;
  return { status: Math.abs(diff) <= toleranceRs ? "MATCH" : "MISMATCH", upstoxTotal, internalTotal, diff };
}

// GET /v2/charges/brokerage. Returns Upstox's total charges for the order, or null when it cannot be read.
export async function fetchUpstoxBrokerage(token: string, order: UpstoxBrokerageOrder, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  const qs = new URLSearchParams({
    instrument_token: order.instrumentKey,
    quantity: String(order.quantity),
    product: order.product ?? "I",
    transaction_type: order.side,
    price: String(order.price),
  });
  const res = await fetchImpl(`${UPSTOX_API_BASE}/v2/charges/brokerage?${qs}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    cache: "no-store",
  });
  const body = (await res.json().catch(() => null)) as { status?: string; data?: { charges?: { total?: unknown } } } | null;
  if (!res.ok || body?.status !== "success") return null;
  const total = body.data?.charges?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : null;
}

// The log line for one entry: what Upstox charged for the entry order and what we modelled.
export interface EntryChargeRecord {
  at: string;
  tradeId: string;
  instrumentKey: string;
  quantity: number;
  price: number;
  comparison: ChargeComparison;
}

export function appendChargeRecord(file: string, record: EntryChargeRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

// One entry, end to end: fetch Upstox's brokerage for the entry order, compare, append to the log.
export async function verifyEntryCharges(input: {
  token: string; tradeId: string; order: UpstoxBrokerageOrder; cfg?: TransactionCostConfig; logFile: string; fetchImpl?: typeof fetch;
}): Promise<EntryChargeRecord> {
  const { token, order, fetchImpl = fetch } = input;
  const internalTotal = internalOrderCharges(order, input.cfg);
  const upstoxTotal = await fetchUpstoxBrokerage(token, order, fetchImpl).catch(() => null);
  const record: EntryChargeRecord = {
    at: new Date().toISOString(),
    tradeId: input.tradeId,
    instrumentKey: order.instrumentKey,
    quantity: order.quantity,
    price: order.price,
    comparison: compareCharges(upstoxTotal, internalTotal),
  };
  appendChargeRecord(input.logFile, record);
  return record;
}
