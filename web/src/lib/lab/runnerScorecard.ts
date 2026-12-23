// Option Runner paper test, fixed on 2026-12-23 before its first trade: the first 50 closed, costed trades entered from 24 Dec 2026,
// one per contract per IST day. Pass = at least ₹1.20 won per ₹1 lost after costs AND still in profit without the best 5 trades.
// The verdict reads the first 50 only, so later trades cannot change it. Do not edit these numbers once trades are counted.
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { istDay } from "../paperMath.ts";
import { classifyPopulation, tradeWindowTime } from "../services/readinessPopulation.ts";
import { profileOf } from "./profiles.ts";

export const RUNNER_TEST = { from: "2026-12-23T18:30:00.000Z", trades: 50, minProfitFactor: 1.2, dropBest: 5 } as const;

export interface RunnerTally { trades: number; netPnl: number; profitFactor: number | null; netWithoutBest: number | null }
export interface RunnerScorecard extends RunnerTally {
  status: "COLLECTING" | "PASS" | "FAIL";
  required: number;
  minProfitFactor: number;
  open: number;
  repeats: number;  // same contract again on the same day: not counted
  unusable: number; // closed without a usable price, cost or signal link: not counted
  before: RunnerTally; // trades entered before the test began, for reference only
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function tally(pnl: number[]): RunnerTally {
  const loss = -sum(pnl.filter((x) => x < 0));
  return {
    trades: pnl.length,
    netPnl: sum(pnl),
    profitFactor: loss > 0 ? sum(pnl.filter((x) => x > 0)) / loss : null,
    netWithoutBest: pnl.length > RUNNER_TEST.dropBest ? sum([...pnl].sort((a, b) => b - a).slice(RUNNER_TEST.dropBest)) : null,
  };
}

export function runnerScorecard(opportunities: PaperOpportunity[], trades: PaperTrade[]): RunnerScorecard {
  const own = trades.filter((t) => profileOf(t) === "lab-options-runner").sort((a, b) => tradeWindowTime(a).localeCompare(tradeWindowTime(b)));
  const seen = new Set<string>();
  const unique = own.filter((t) => {
    if (t.status === "PENDING" || t.status === "CANCELLED" || t.status === "REJECTED") return false; // never opened
    const key = [istDay(tradeWindowTime(t)), t.index, t.expiry, ...t.legs.map((l) => `${l.side}${l.strike}${l.type}`)].join("|");
    return seen.has(key) ? false : Boolean(seen.add(key));
  });
  // Same evidence rules as the Strategy Lab Comparison table.
  const read = (window: { from?: string; to?: string }) => {
    const records = classifyPopulation({ opportunities, trades: unique, linkedMarksCount: true, ...window }).filter((r) => r.trade);
    const closed = records.flatMap((r) => (r.outcome.kind === "COSTED" ? [{ at: r.outcome.closedAt, pnl: r.trade!.realizedPnL! }] : []));
    const open = records.filter((r) => r.outcome.kind === "EXCLUDED" && r.outcome.reason === "still_open").length;
    return { pnl: closed.sort((a, b) => a.at.localeCompare(b.at)).map((c) => c.pnl), open, unusable: records.length - closed.length - open };
  };
  const test = read({ from: RUNNER_TEST.from });
  const result = tally(test.pnl.slice(0, RUNNER_TEST.trades));
  const passed = result.netPnl > 0 && (result.profitFactor ?? Infinity) >= RUNNER_TEST.minProfitFactor && (result.netWithoutBest ?? 0) > 0;
  const opened = (t: PaperTrade) => !["PENDING", "CANCELLED", "REJECTED"].includes(t.status) && Date.parse(tradeWindowTime(t)) >= Date.parse(RUNNER_TEST.from);
  return {
    ...result,
    status: result.trades < RUNNER_TEST.trades ? "COLLECTING" : passed ? "PASS" : "FAIL",
    required: RUNNER_TEST.trades,
    minProfitFactor: RUNNER_TEST.minProfitFactor,
    open: test.open,
    repeats: own.filter(opened).length - unique.filter(opened).length,
    unusable: test.unusable,
    before: tally(read({ to: RUNNER_TEST.from }).pnl),
  };
}
