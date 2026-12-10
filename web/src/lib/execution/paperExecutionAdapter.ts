// The only execution adapter. It simulates: nothing here sends an order. Every actionable Exec-V1 signal gets one line in
// .data/execution-telemetry.jsonl, with the mid, the chaser's limit, the 5-level book fill and the slippage between the
// expected limit and the book. The entry guard decides whether the simulated order would have been allowed.
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../dataRoot.ts";
import type { DepthLevel } from "../depthFill.ts";
import { evaluateEntryGuard, type GuardState } from "./executionGuard.ts";
import { resolveExecutionMode } from "./executionMode.ts";
import { simulateEntry, type ChaseQuote } from "./smartOrderRouter.ts";

export type SimDecision = "SIMULATED" | "REJECTED" | "BLOCKED_BY_GUARD" | "MODE_REFUSED";

export interface SimulatedOrder {
  at: string;
  mode: "PAPER" | null;
  underlying: string;
  instrumentKey: string | null;
  quantity: number;
  signalMidPrice: number | null;
  limitOrderPrice: number | null;
  bookFillPrice: number | null;
  expectedVsBookSlippageBps: number | null;
  decision: SimDecision;
  reasons: string[];
}

export function simulateOrder(input: {
  at: Date; underlying: string; instrumentKey: string | null; lot: number; quote: ChaseQuote; depthAsk: DepthLevel[] | null;
  maxEntry: number | null; guard: GuardState; modeRaw: string | undefined;
}): SimulatedOrder {
  const base = { at: input.at.toISOString(), underlying: input.underlying, instrumentKey: input.instrumentKey, quantity: input.lot };
  const mode = resolveExecutionMode(input.modeRaw);
  if (!mode.ok) {
    return { ...base, mode: null, signalMidPrice: null, limitOrderPrice: null, bookFillPrice: null, expectedVsBookSlippageBps: null, decision: "MODE_REFUSED", reasons: [mode.reason] };
  }
  const sim = simulateEntry({ quote: input.quote, depthAsk: input.depthAsk, lot: input.lot, maxEntry: input.maxEntry });
  const guard = evaluateEntryGuard(input.guard);
  const common = {
    ...base, mode: mode.mode, signalMidPrice: sim.plan.signalMid, limitOrderPrice: sim.plan.limitPrice,
    bookFillPrice: sim.bookFillPrice, expectedVsBookSlippageBps: sim.expectedVsBookSlippageBps,
  };
  if (!guard.allowed) return { ...common, decision: "BLOCKED_BY_GUARD", reasons: guard.reasons };
  if (sim.plan.status === "REJECT") return { ...common, decision: "REJECTED", reasons: [sim.plan.reason] };
  return { ...common, decision: "SIMULATED", reasons: [] };
}

export function executionTelemetryFile(): string {
  return path.join(dataRoot(), "execution-telemetry.jsonl");
}

export function appendSimulatedOrder(file: string, order: SimulatedOrder): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(order)}\n`);
}

// Today's telemetry for the readiness card. A torn line is skipped.
export function telemetrySummary(file: string, day: string): { orders: number; simulated: number; rejected: number; blocked: number; medianSlippageBps: number | null } {
  const out = { orders: 0, simulated: 0, rejected: 0, blocked: 0, medianSlippageBps: null as number | null };
  if (!fs.existsSync(file)) return out;
  const bps: number[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let o: SimulatedOrder;
    try { o = JSON.parse(line) as SimulatedOrder; } catch { continue; }
    if (new Date(Date.parse(o.at) + 5.5 * 3600e3).toISOString().slice(0, 10) !== day) continue; // IST day
    out.orders++;
    if (o.decision === "SIMULATED") out.simulated++;
    else if (o.decision === "REJECTED") out.rejected++;
    else if (o.decision === "BLOCKED_BY_GUARD") out.blocked++;
    if (typeof o.expectedVsBookSlippageBps === "number") bps.push(o.expectedVsBookSlippageBps);
  }
  if (bps.length) {
    const s = [...bps].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    out.medianSlippageBps = s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
  }
  return out;
}
