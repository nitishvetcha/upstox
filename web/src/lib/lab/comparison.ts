// Strategy Lab comparison: one row per lab profile, built with the same costed-ledger rules as exec-v1 readiness.
// Lab rows never feed exec-v1 metrics; the readiness route passes exec-v1 records to currentPaperReadiness and lab
// records only here.
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { istMinute } from "./bars.ts";
import { istDay } from "../paperMath.ts";
import { classifyPopulation } from "../services/readinessPopulation.ts";
import { isExecV1Record, LAB_PROFILES, LAB_RULES, labRuleSummary, profileOf, type LabProfile, type StrategyProfile } from "./profiles.ts";

// The exec-v1 population: option records without a lab profile (isExecV1Record). Every exec-v1 readiness caller uses this filter.
export function execV1Records(opportunities: PaperOpportunity[], trades: PaperTrade[]): { opportunities: PaperOpportunity[]; trades: PaperTrade[] } {
  return { opportunities: opportunities.filter(isExecV1Record), trades: trades.filter(isExecV1Record) };
}

export interface LabComparisonRow {
  profile: LabProfile;
  label: string;
  rules: string;          // the active rule summary, one line
  signals: number;        // lab opportunities recorded by the live collector
  openTrades: number;     // lab paper trades still open
  closedTrades: number;   // lab paper trades closed, costed or excluded
  costedTrades: number;
  netR: number;
  winRate: number | null;
  profitFactor: number | null;
  excluded: Record<string, number>;
  avgR: number | null;    // net R per costed trade: what one more trade is worth on average, after costs
  verdict: string;        // plain reading of the numbers; never a real-money approval
}

// Below this many costed trades a lane result is mostly luck (the Confluence pre-registered test also uses 20).
export const MIN_EVIDENCE_TRADES = 20;

export function laneVerdict(costed: number, netR: number, profitFactor: number | null): string {
  if (costed < MIN_EVIDENCE_TRADES) return `Too few trades to judge (${costed} of ${MIN_EVIDENCE_TRADES})`;
  if (netR <= 0) return "Losing after costs";
  return profitFactor !== null && profitFactor >= 1.3 ? "Making money in paper: keep testing" : "About break-even after costs";
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const NOT_CLOSED = new Set(["OPEN", "PENDING", "SETTLEMENT_PENDING"]);

export function labComparison(opportunities: PaperOpportunity[], trades: PaperTrade[]): LabComparisonRow[] {
  return LAB_PROFILES.map((profile) => {
    const ownOpps = opportunities.filter((o) => profileOf(o) === profile);
    const ownTrades = trades.filter((t) => profileOf(t) === profile);
    // Linked lab trades count even when their exit was a last-known mark; exec-v1 readiness keeps the verified-quote rule.
    const records = classifyPopulation({ opportunities: ownOpps, trades: ownTrades, linkedMarksCount: true });
    const realized = records.flatMap((r) => (r.outcome.kind === "COSTED" ? [r.outcome.realizedR] : []));
    const excluded: Record<string, number> = {};
    for (const r of records) if (r.outcome.kind === "EXCLUDED") excluded[r.outcome.reason] = (excluded[r.outcome.reason] ?? 0) + 1;
    const grossWin = realized.filter((r) => r > 0).reduce((sum, r) => sum + r, 0);
    const grossLoss = Math.abs(realized.filter((r) => r < 0).reduce((sum, r) => sum + r, 0));
    return {
      profile,
      label: LAB_RULES[profile].label,
      rules: labRuleSummary(profile),
      signals: ownOpps.length,
      openTrades: ownTrades.filter((t) => t.status === "OPEN").length,
      closedTrades: ownTrades.filter((t) => !NOT_CLOSED.has(t.status)).length,
      costedTrades: realized.length,
      netR: round2(realized.reduce((sum, r) => sum + r, 0)),
      winRate: realized.length ? round2(realized.filter((r) => r > 0).length / realized.length) : null,
      profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : null,
      excluded,
      avgR: realized.length ? round2(realized.reduce((sum, r) => sum + r, 0) / realized.length) : null,
      verdict: laneVerdict(realized.length, round2(realized.reduce((sum, r) => sum + r, 0)), grossLoss > 0 ? round2(grossWin / grossLoss) : null),
    };
  });
}

export interface LossClusterRow { group: string; bucket: string; trades: number; wins: number; netRupees: number }

// Where closed paper option trades make and lose money, after charges: by entry hour, expiry day, entry spread and whether the lane was halted.
// A bucket that loses across many trades is a candidate block, to be tested only on new days, never the ones counted here.
export function lossClusters(trades: PaperTrade[]): LossClusterRow[] {
  const closed = trades.filter((t) => t.instrumentType !== "STOCK" && !NOT_CLOSED.has(t.status) && typeof t.realizedPnL === "number" && t.entryTimestamp);
  const rows = new Map<string, LossClusterRow>();
  const add = (group: string, bucket: string, pnl: number) => {
    const key = `${group}|${bucket}`;
    const row = rows.get(key) ?? { group, bucket, trades: 0, wins: 0, netRupees: 0 };
    row.trades += 1;
    if (pnl > 0) row.wins += 1;
    row.netRupees = round2(row.netRupees + pnl);
    rows.set(key, row);
  };
  for (const t of closed) {
    const pnl = t.realizedPnL as number;
    const hour = Math.floor(istMinute(t.entryTimestamp!) / 60);
    add("Entry time (IST)", `${String(hour).padStart(2, "0")}:00 to ${String(hour + 1).padStart(2, "0")}:00`, pnl);
    add("Expiry day", istDay(t.entryTimestamp!) === t.expiry ? "Entered on expiry day" : "Not expiry day", pnl);
    const spread = t.entrySpreadPct;
    add("Entry spread", typeof spread !== "number" ? "Not recorded" : spread > 1 ? "Wider than 1%" : "1% or less", pnl);
    // Lab trades a halted lane would have refused (afterHalt): do the halts save money?
    add("Loss limit", t.afterHalt ? "Taken after the lane's halt" : "Normal entry", pnl);
  }
  return [...rows.values()].sort((a, b) => a.group.localeCompare(b.group) || a.bucket.localeCompare(b.bucket));
}
