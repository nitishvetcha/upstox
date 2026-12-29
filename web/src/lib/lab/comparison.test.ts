import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { execV1Records, labComparison } from "./comparison.ts";

const T = "2026-10-05T04:00:00.000Z";
const liveOpp = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, provenance: "LIVE_COLLECTOR", source: "LIVE", instrumentType: "INDEX", underlying: "NIFTY", createdAt: T, status: "OPEN", ...over }) as unknown as PaperOpportunity;
const trade = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, index: "NIFTY", instrumentType: "OPTION", strategy: "Lab Candle 5m ORB", status: "OPEN", marketDataSource: "UPSTOX_LIVE", entryTimestamp: T, exitTimestamp: null, realizedPnL: null, riskAmount: 25, transactionCosts: null, legs: [], opportunityId: null, ...over }) as unknown as PaperTrade;

// A closed, costed lab trade with its live signal. realizedR = pnl / riskAmount (25).
function closedLab(id: string, realizedPnL: number) {
  const oppId = `o-${id}`;
  return {
    opp: liveOpp(oppId, { strategyProfile: "lab-candle-5m", openedPaperTradeId: id }),
    trade: trade(id, { opportunityId: oppId, strategyProfile: "lab-candle-5m", status: "TARGET_HIT", exitTimestamp: T, exitPrice: 105, realizedPnL, transactionCosts: 2 }),
  };
}

describe("labComparison", () => {
  it("returns one row per lab profile, in profile order, empty when there are no lab records", () => {
    const rows = labComparison([], []);
    assert.deepEqual(rows.map((r) => r.profile), ["lab-candle-5m", "lab-scalp-2m", "lab-options-runner", "lab-stocks-intraday", "lab-focused-nifty-orb", "lab-nifty-confluence"]);
    for (const r of rows) {
      assert.deepEqual(
        { signals: r.signals, openTrades: r.openTrades, closedTrades: r.closedTrades, costedTrades: r.costedTrades, netR: r.netR, winRate: r.winRate, profitFactor: r.profitFactor, excluded: r.excluded },
        { signals: 0, openTrades: 0, closedTrades: 0, costedTrades: 0, netR: 0, winRate: null, profitFactor: null, excluded: {} },
      );
    }
  });

  it("carries the label and the active rule summary for each profile", () => {
    const [candle, scalp] = labComparison([], []);
    assert.equal(candle!.label, "5m Candle Lab");
    assert.match(candle!.rules, /^5m bars · stop -25% · T1 \+37\.5% \(1\.5R\) · stop to entry at \+1R, then trails 15% below peak · no time exit$/);
    assert.equal(scalp!.label, "5m Trend Pullback Lab");
    assert.match(scalp!.rules, /^5m bars · stop -20% · T1 \+40% \(2R\) · stop to entry at \+1R, then trails 12% below peak · time exit 45m · spread <= 0\.8% of LTP$/);
  });

  it("nets costed R per profile: win rate and profit factor come from the costed trades only", () => {
    const win = closedLab("t-win", 50); // +2R
    const loss = closedLab("t-loss", -25); // -1R
    const [candle, scalp] = labComparison([win.opp, loss.opp], [win.trade, loss.trade]);
    assert.equal(candle!.costedTrades, 2);
    assert.equal(candle!.signals, 2);
    assert.equal(candle!.closedTrades, 2);
    assert.equal(candle!.openTrades, 0);
    assert.equal(candle!.netR, 1);
    assert.equal(candle!.winRate, 0.5);
    assert.equal(candle!.profitFactor, 2);
    assert.equal(scalp!.costedTrades, 0);
  });

  it("reports an open lab trade with no signal as still_open, not as costed evidence", () => {
    const [candle] = labComparison([], [trade("t-open", { strategyProfile: "lab-candle-5m" })]);
    assert.equal(candle!.costedTrades, 0);
    assert.deepEqual(candle!.excluded, { still_open: 1 });
    assert.equal(candle!.openTrades, 1);
  });

  it("keeps exec-v1 records out of every lab row, costed or excluded", () => {
    const lab = closedLab("t-lab", 50);
    const execWin = {
      opp: liveOpp("o-exec", { openedPaperTradeId: "t-exec" }),
      trade: trade("t-exec", { opportunityId: "o-exec", status: "TARGET_HIT", exitTimestamp: T, realizedPnL: 100, transactionCosts: 2 }),
    };
    const execOpen = trade("t-exec-open", { status: "OPEN" });
    const [candle] = labComparison([lab.opp, execWin.opp], [lab.trade, execWin.trade, execOpen]);
    assert.equal(candle!.costedTrades, 1);
    assert.equal(candle!.netR, 2);
    assert.deepEqual(candle!.excluded, {});
  });
});

describe("labComparison: linked trades closed on a last-known mark", () => {
  it("counts a linked lab trade in Costed, Net R, win rate and PF instead of dropping it as stale_exit_mark", () => {
    const marked = closedLab("t-mark", 50); // +2R, exit priced at the last known mark
    const markedTrade = { ...marked.trade, legs: [{ exitFillSource: "LTP_FALLBACK" }] } as unknown as PaperTrade;
    const loss = closedLab("t-loss", -25); // -1R
    const [candle] = labComparison([marked.opp, loss.opp], [markedTrade, loss.trade]);
    assert.equal(candle!.costedTrades, 2);
    assert.equal(candle!.excluded.stale_exit_mark, undefined);
    assert.equal(candle!.netR, 1);
    assert.equal(candle!.winRate, 0.5);
    assert.equal(candle!.profitFactor, 2);
  });
});

describe("execV1Records", () => {
  it("keeps records with no profile or the exec-v1 profile, and drops lab records from both lists", () => {
    const out = execV1Records(
      [liveOpp("o-lab", { strategyProfile: "lab-candle-5m" }), liveOpp("o-exec")],
      [trade("t-lab", { strategyProfile: "lab-candle-5m" }), trade("t-exec", { strategyProfile: "exec-v1" })],
    );
    assert.deepEqual(out.opportunities.map((o) => o.id), ["o-exec"]);
    assert.deepEqual(out.trades.map((t) => t.id), ["t-exec"]);
  });
});

describe("laneVerdict and lossClusters", () => {
  it("never calls a lane good below 20 costed trades, and calls a net loser losing", async () => {
    const { laneVerdict } = await import("./comparison.ts");
    assert.equal(laneVerdict(4, 9, 3), "Too few trades to judge (4 of 20)");
    assert.equal(laneVerdict(25, -1, 0.8), "Losing after costs");
    assert.equal(laneVerdict(25, 6, 1.5), "Making money in paper: keep testing");
    assert.equal(laneVerdict(25, 1, 1.1), "About break-even after costs");
  });

  it("groups closed option trades by IST entry hour, expiry day and spread, in rupees after charges", async () => {
    const { lossClusters } = await import("./comparison.ts");
    const rows = lossClusters([
      trade("a", { status: "STOP_HIT", entryTimestamp: "2026-12-29T09:00:00.000Z", expiry: "2026-12-29", realizedPnL: -100, entrySpreadPct: 2 }), // 14:30 IST, expiry day
      trade("b", { status: "TARGET_HIT", entryTimestamp: "2026-12-28T04:00:00.000Z", expiry: "2026-12-29", realizedPnL: 60, entrySpreadPct: 0.5 }), // 09:30 IST
      trade("c", { status: "OPEN", entryTimestamp: "2026-12-28T04:00:00.000Z", expiry: "2026-12-29", realizedPnL: null }),
    ]);
    const find = (bucket: string) => rows.find((r) => r.bucket === bucket);
    assert.deepEqual(find("14:00 to 15:00"), { group: "Entry time (IST)", bucket: "14:00 to 15:00", trades: 1, wins: 0, netRupees: -100 });
    assert.equal(find("Entered on expiry day")!.netRupees, -100);
    assert.equal(find("Not expiry day")!.wins, 1);
    assert.equal(find("Wider than 1%")!.trades, 1);
    assert.equal(rows.reduce((n, r) => n + (r.group === "Expiry day" ? r.trades : 0), 0), 2);
  });
});
