import { it } from "node:test";
import assert from "node:assert/strict";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { runnerScorecard } from "./runnerScorecard.ts";

const at = (day: number, min = 0) => new Date(Date.parse("2026-12-24T08:30:00.000Z") + day * 86_400_000 + min * 60_000).toISOString();
function make(pnls: number[], day0 = 0, over: Record<string, unknown> = {}) {
  const trades = pnls.map((realizedPnL, i) => ({
    id: `t${day0}-${i}`, opportunityId: `o${day0}-${i}`, strategyProfile: "lab-options-runner", index: "NIFTY", instrumentType: "OPTION", expiry: "2027-12-28",
    status: "CLOSED", marketDataSource: "UPSTOX_LIVE", entryTimestamp: at(day0 + i), exitTimestamp: at(day0 + i, 30), exitPrice: 100, realizedPnL, riskAmount: 100,
    transactionCosts: { totalCosts: 1 }, legs: [{ side: "BUY", strike: 25000, type: "CE" }], ...over,
  })) as unknown as PaperTrade[];
  const opps = trades.map((t) => ({ id: t.opportunityId, openedPaperTradeId: t.id, strategyProfile: "lab-options-runner", provenance: "LIVE_COLLECTOR", source: "LIVE", createdAt: t.entryTimestamp, status: "CLOSED" })) as unknown as PaperOpportunity[];
  return { trades, opps };
}
const score = (...sets: ReturnType<typeof make>[]) => runnerScorecard(sets.flatMap((s) => s.opps), sets.flatMap((s) => s.trades));
const mix = (win: number, loss: number) => Array.from({ length: 50 }, (_, i) => (i % 2 ? -loss : win));

it("collects until 50, then passes a broad edge", () => {
  assert.equal(score(make(mix(150, 100).slice(0, 49))).status, "COLLECTING");
  const s = score(make(mix(150, 100)));
  assert.deepEqual([s.status, s.trades, s.profitFactor, s.netPnl, s.netWithoutBest], ["PASS", 50, 1.5, 1250, 500]);
});
it("fails below 1.20, and fails when the best 5 trades carry the profit", () => {
  assert.equal(score(make(mix(119, 100))).status, "FAIL");
  const lucky = score(make([1000, 1000, 1000, 1000, 1000, ...Array(45).fill(-50)]));
  assert.ok(lucky.profitFactor! > 1.2 && lucky.netPnl > 0);
  assert.equal(lucky.status, "FAIL");
});
it("locks the verdict on the first 50 trades", () => {
  const s = score(make(mix(150, 100)), make(Array(20).fill(-500), 60));
  assert.deepEqual([s.status, s.trades], ["PASS", 50]);
});
it("counts a contract once a day, keeps earlier trades apart, and skips other lanes and unusable closes", () => {
  const first = make([100]), again = make([100]);
  again.trades[0]!.id = "again"; again.trades[0]!.entryTimestamp = at(0, 60);
  const s = score(first, again, make([-40], -5), make([70], 3, { strategyProfile: "exec-v1" }), make([5], 4, { transactionCosts: null }), make([0], 5, { status: "OPEN" }));
  assert.deepEqual([s.trades, s.repeats, s.unusable, s.open], [1, 1, 1, 1]);
  assert.deepEqual([s.before.trades, s.before.netPnl], [1, -40]);
});
it("starts at midnight IST on 24 December", () => {
  const edge = (ts: string) => score(make([10], 0, { entryTimestamp: ts, exitTimestamp: at(1) })).trades;
  assert.deepEqual([edge("2026-12-23T18:29:59.000Z"), edge("2026-12-23T18:30:00.000Z")], [0, 1]);
});
