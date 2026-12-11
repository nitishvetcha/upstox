// The operator's real-money journal. Orders are placed by hand in Upstox, so the app cannot see them: this is where
// the operator records what was actually filled, and it is the only real-money source the daily breaker can read.
//
// Two jobs:
//   1. Today's realised real-money P&L feeds the ₹5,000 daily circuit breaker, so a real loss blocks new entries
//      exactly as a paper loss does.
//   2. Open real-money positions per underlying feed the one-position-per-index guard, so overlapping Exec-V1 and
//      Option Runner alerts cannot be taken twice on the same index.
//
// SAFETY: writing here never places, modifies or cancels an order. It is a record of what the operator already did.
import * as fs from "node:fs";
import * as path from "node:path";
import { istDay } from "../paperMath.ts";
import { REAL_MONEY_INDEXES } from "../recommendations/actionVerdict.ts";

export const MANUAL_TRADE_FILE = process.env.MANUAL_TRADE_LOG ?? path.join(process.cwd(), ".data", "manual-trades.json");

export interface ManualTrade {
  id: string;
  underlying: string; // NIFTY, BANKNIFTY, FINNIFTY
  lane: string; // EXEC_V1 or OPTION_RUNNER: which alert the operator acted on
  contract: string;
  lots: number;
  openedAt: string; // ISO
  closedAt: string | null; // ISO once squared off
  netPnlRs: number | null; // realised rupees after charges, set when closed
  // IST YYYY-MM-DD. Optional because the operator may not record it; when present it moves the manual exit
  // reminder to the 14:20 expiry-day slot, ahead of the broker's auto-square-off.
  expiry?: string | null;
}

// --- pure helpers (the testable core) ---

/** Realised real-money rupees booked today, IST. Gains count too: a win raises the loss headroom. */
export function manualRealizedTodayRs(trades: readonly ManualTrade[], now: Date): number {
  const today = istDay(now);
  let total = 0;
  for (const t of trades) {
    if (!t.closedAt || typeof t.netPnlRs !== "number" || !Number.isFinite(t.netPnlRs)) continue;
    if (istDay(t.closedAt) === today) total += t.netPnlRs;
  }
  return total;
}

/** Underlyings with a real-money position still open. */
export function openManualUnderlyings(trades: readonly ManualTrade[]): Set<string> {
  const out = new Set<string>();
  for (const t of trades) if (!t.closedAt) out.add(t.underlying.toUpperCase());
  return out;
}

/** True when a real-money position is already open on this underlying. */
export function hasOpenManualPosition(trades: readonly ManualTrade[], underlying: string): boolean {
  return openManualUnderlyings(trades).has(underlying.trim().toUpperCase());
}

export function openManualOn(trades: readonly ManualTrade[], underlying: string): ManualTrade | null {
  const key = underlying.trim().toUpperCase();
  return trades.find((t) => !t.closedAt && t.underlying.toUpperCase() === key) ?? null;
}

// --- store ---

/** Every recorded manual trade. A missing or unreadable file reads as an empty journal, never as a throw. */
export function readManualTrades(file = MANUAL_TRADE_FILE): ManualTrade[] {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is ManualTrade => {
      const r = t as Partial<ManualTrade>;
      return typeof r?.id === "string" && typeof r?.underlying === "string" && typeof r?.openedAt === "string";
    });
  } catch {
    return [];
  }
}

function writeManualTrades(trades: readonly ManualTrade[], file = MANUAL_TRADE_FILE): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(trades, null, 2), "utf8");
}

export interface ManualTradeInput {
  underlying: string;
  lane: string;
  contract: string;
  lots: number;
  expiry?: string | null; // IST YYYY-MM-DD
  netPnlRs?: number | null; // supply it to log a trade that is already closed
  openedAt?: string;
  closedAt?: string | null;
}

/** Records a real-money fill. Refuses an underlying outside the guarded real-money set, so the breaker stays honest. */
export function recordManualTrade(input: ManualTradeInput, now = new Date(), file = MANUAL_TRADE_FILE): ManualTrade | { error: string } {
  const underlying = input.underlying?.trim().toUpperCase() ?? "";
  if (!REAL_MONEY_INDEXES.includes(underlying)) {
    return { error: `${underlying || "(blank)"} is not a real-money index: expected one of ${REAL_MONEY_INDEXES.join(", ")}` };
  }
  if (!(input.lots > 0)) return { error: "lots must be a positive number" };
  const closed = input.closedAt ?? (input.netPnlRs != null ? now.toISOString() : null);
  if (closed && input.netPnlRs == null) return { error: "a closed trade needs netPnlRs" };

  const trade: ManualTrade = {
    id: `manual-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
    underlying,
    lane: input.lane?.trim() || "EXEC_V1",
    contract: input.contract?.trim() || underlying,
    lots: input.lots,
    expiry: /^\d{4}-\d{2}-\d{2}$/.test(input.expiry ?? "") ? input.expiry! : null,
    openedAt: input.openedAt ?? now.toISOString(),
    closedAt: closed,
    netPnlRs: input.netPnlRs ?? null,
  };
  const all = readManualTrades(file);
  all.push(trade);
  writeManualTrades(all, file);
  return trade;
}

/** Closes an open manual trade with its realised net. Returns null when the id is unknown or already closed. */
export function closeManualTrade(id: string, netPnlRs: number, now = new Date(), file = MANUAL_TRADE_FILE): ManualTrade | null {
  const all = readManualTrades(file);
  const t = all.find((x) => x.id === id && !x.closedAt);
  if (!t || !Number.isFinite(netPnlRs)) return null;
  t.closedAt = now.toISOString();
  t.netPnlRs = netPnlRs;
  writeManualTrades(all, file);
  return t;
}
