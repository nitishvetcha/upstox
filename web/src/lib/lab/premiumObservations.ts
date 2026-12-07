// Compact option-premium observations for lab signals and open lab trades. One JSON line per observation, for the one contract
// a lab signal or trade uses: never a full chain. The file sits under the local app data root, not in the Supabase checkpoint,
// so it adds no database egress. It keeps 7 days and at most MAX_ROWS lines.
import * as fs from "node:fs";
import * as path from "node:path";
import { dataRoot } from "../dataRoot.ts";
import type { Snapshot } from "../types.ts";
import { midSpreadPct } from "../services/executionFilters.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { profileOf } from "./profiles.ts";

export const PREMIUM_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const PREMIUM_MAX_ROWS = 20_000;
const PRUNE_EVERY_MS = 60 * 60_000;

export interface PremiumObservation {
  at: string; // ISO time the quote was read
  source: "SIGNAL" | "TRADE";
  signalId: string | null; // the lab opportunity, for SIGNAL rows
  tradeId: string | null; // the paper trade, for TRADE rows
  profile: string;
  underlying: string;
  expiry: string;
  strike: number;
  optionType: "CE" | "PE";
  bid: number | null;
  ask: number | null;
  ltp: number | null;
  spreadPct: number | null; // mid-price spread in percent, as the collector records it
}

export function premiumLogPath(): string {
  return path.join(process.env.LAB_PREMIUM_DIR ?? path.join(dataRoot(), "lab-premium"), "observations.jsonl");
}

// The quote for one contract in the snapshot, or null when the chain has no such strike.
export function contractObservation(
  snapshot: Snapshot,
  strike: number,
  optionType: "CE" | "PE",
  base: Pick<PremiumObservation, "source" | "signalId" | "tradeId" | "profile" | "underlying">,
  now: Date,
): PremiumObservation | null {
  const row = snapshot.chain.find((r) => r.strike === strike);
  const quote = row ? (optionType === "CE" ? row.call : row.put) : null;
  if (!quote) return null;
  const spread = midSpreadPct(quote.bid, quote.ask);
  return {
    at: now.toISOString(),
    ...base,
    expiry: snapshot.expiry,
    strike,
    optionType,
    bid: quote.bid,
    ask: quote.ask,
    ltp: quote.ltp > 0 ? quote.ltp : null,
    spreadPct: spread === null ? null : Math.round(spread * 10_000) / 100,
  };
}

// One TRADE row per option leg of each open lab trade on this underlying. Exec-v1 trades are skipped.
export function tradeObservations(snapshot: Snapshot, underlying: string, trades: PaperTrade[], now: Date): PremiumObservation[] {
  const rows: PremiumObservation[] = [];
  for (const trade of trades) {
    if (trade.status !== "OPEN" || String(trade.index) !== underlying) continue;
    const profile = profileOf(trade);
    if (profile === "exec-v1") continue;
    for (const leg of trade.legs) {
      if (leg.instrumentKind === "EQUITY") continue;
      const row = contractObservation(snapshot, leg.strike, leg.type, {
        source: "TRADE",
        signalId: trade.opportunityId ?? null,
        tradeId: trade.id,
        profile,
        underlying: underlying.toUpperCase(),
      }, now);
      if (row) rows.push(row);
    }
  }
  return rows;
}

let lastPruneMs = 0;

// Appends rows, then prunes at most once an hour. A write failure is logged by the caller and never blocks trading.
export function recordPremiumObservations(rows: PremiumObservation[], now: Date): void {
  if (rows.length === 0) return;
  const file = premiumLogPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  if (now.getTime() - lastPruneMs >= PRUNE_EVERY_MS) {
    lastPruneMs = now.getTime();
    pruneObservations(file, now);
  }
}

// Keeps rows newer than the retention window, then the newest MAX_ROWS. A torn or unreadable line is dropped.
export function pruneObservations(file: string, now: Date): void {
  if (!fs.existsSync(file)) return;
  const cutoff = now.getTime() - PREMIUM_RETENTION_MS;
  const kept: string[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      if (Date.parse((JSON.parse(line) as PremiumObservation).at) >= cutoff) kept.push(line);
    } catch {
      // torn line: dropped
    }
  }
  const bounded = kept.slice(-PREMIUM_MAX_ROWS);
  fs.writeFileSync(file, bounded.map((l) => `${l}\n`).join(""));
}
