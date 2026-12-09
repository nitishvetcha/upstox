// Step 2 backend guards: one shared cost schedule, fail-closed leg guard and IV percentile gate, mid-basis spreads,
// swing profit factor with small losses, and fail-closed back-adjustment.
import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { costsFor, DEFAULT_TRANSACTION_COSTS } from "./services/transactionCosts.ts";
import { DEFAULT_COSTS } from "./engine/positionalBacktest.ts";
import { chargesFor, evaluate } from "./options/recommend.ts";
import { syntheticChain, syntheticRisk, syntheticUnderlying } from "./options/fixture.ts";
import { optionChargesRupees } from "./lab/optionReplay.ts";
import { checkPlanLegs } from "./services/optionLegGuard.ts";
import { adjustBackward, verifiedCorporateActions } from "./stockV2/dataset.ts";
import type { Bar } from "./stockV2/indicators.ts";
import { summarizeSwingTrades, type SwingTrade } from "./stockV2/swingV1.ts";
import { validateExecutableQuote } from "./optionsPricingEngine.ts";
import type { Snapshot } from "./types.ts";

const NOW = "2026-12-09T10:00:00+05:30";

describe("one cost schedule", () => {
  it("options STT is 0.15% on the sell side, and the recommender and lab replay agree on the round trip", () => {
    const c = costsFor([{ side: "BUY", price: 100, quantity: 65 }, { side: "SELL", price: 110, quantity: 65 }], DEFAULT_TRANSACTION_COSTS);
    assert.ok(Math.abs(c.stt - 110 * 65 * 0.0015) < 0.01, `stt ${c.stt}`);
    assert.ok(Math.abs(chargesFor(100, 110, 65).stt - c.stt) < 0.01);
    assert.ok(Math.abs(chargesFor(100, 110, 65).total - optionChargesRupees(100, 110, 65)) < 0.02);
  });

  it("positional backtest uses the delivery schedule (exchange 0.00307%, DP ₹20)", () => {
    assert.ok(Math.abs(DEFAULT_COSTS.exchangePct - 0.00307) < 1e-12);
    assert.equal(DEFAULT_COSTS.dpPerSell, 20);
  });
});

describe("fail-closed gates", () => {
  it("leg guard rejects every leg when the snapshot has no price verification", () => {
    const s = { spot: 24000, chain: [] } as unknown as Snapshot;
    const g = checkPlanLegs(s, [{ side: "BUY", type: "CE", strike: 24000 }]);
    assert.equal(g.applicable, true);
    assert.equal(g.verdicts[0].ok, false);
    assert.equal(g.blockers.length, 1);
    assert.match(g.blockers[0], /price verification is missing/);
  });

  it("IV percentile above 55 skips single-leg longs; a missing IV percentile fails closed", () => {
    const chain = syntheticChain(NOW, 24000, "2026-12-17");
    const high = evaluate({ underlying: syntheticUnderlying(NOW, 24000, { ivPercentile: 70 }), chain, risk: syntheticRisk, now: NOW });
    assert.equal(high.status, "NO_TRADE");
    assert.ok(high.reasons.some((r) => /above 55: single-leg long options skipped/.test(r)), high.reasons.join(" | "));
    const missing = evaluate({ underlying: syntheticUnderlying(NOW, 24000, { ivPercentile: null }), chain, risk: syntheticRisk, now: NOW });
    assert.equal(missing.status, "NO_TRADE");
    assert.ok(missing.reasons.some((r) => /IV percentile unavailable/.test(r)));
  });
});

describe("spreads on the mid price", () => {
  it("validateExecutableQuote reports (ask − bid) / mid, not / LTP", () => {
    // mid 100, spread 2 → 2%; the old LTP basis (95) would give 2.1%
    const v = validateExecutableQuote({ ltp: 95, bid: 99, ask: 101 }, "BUY");
    assert.equal(v.spreadPct, 2);
  });
});

describe("swing profit factor", () => {
  it("a small net loss (−₹10) counts in the denominator", () => {
    const trade = (netPnl: number) => ({
      netPnl, grossPnl: netPnl, netR: netPnl / 100, holdingDays: 3, exitReason: "STOP",
      charges: { total: 0, dpCharge: 0, brokerage: 0 },
    }) as unknown as SwingTrade;
    const m = summarizeSwingTrades([trade(100), trade(-10)]);
    assert.equal(m.profitFactor, 10);
  });
});

describe("back-adjustment (fail closed)", () => {
  const bar = (ts: string, close: number, volume: number): Bar => ({ timestamp: ts, open: close, high: close, low: close, close, volume });
  const bars = [bar("2026-04-01T09:15:00+05:30", 200, 1000), bar("2026-04-10T09:15:00+05:30", 100, 500)];

  it("applies only VERIFIED events: bars before ex-date are scaled, later bars unchanged", () => {
    const events = [{ symbol: "X", exDate: "2026-04-05", factor: 0.5, verdict: "VERIFIED" }];
    const r = adjustBackward(bars, "X", events);
    assert.equal(r.applied, 1);
    assert.equal(r.bars[0].close, 100);
    assert.equal(r.bars[0].volume, 2000);
    assert.equal(r.bars[1].close, 100);
    assert.equal(r.bars[1].volume, 500);
  });

  it("a CONTRADICTED or AMBIGUOUS event is skipped and leaves prices untouched", () => {
    const events = [{ symbol: "X", exDate: "2026-04-05", factor: 0.5, verdict: "CONTRADICTED (no price step at ex-date)" }];
    const r = adjustBackward(bars, "X", events);
    assert.equal(r.applied, 0);
    assert.equal(r.skipped, 1);
    assert.equal(r.bars[0].close, 200);
  });

  it("verifiedCorporateActions keeps only VERIFIED rows and converts the date", () => {
    const json = {
      tests: [
        { symbol: "X", exDate: "24-Apr-2006", factor: 0.5, verdict: "VERIFIED" },
        { symbol: "Y", exDate: "24-Apr-2006", factor: 0.5, verdict: "CONTRADICTED (no price step at ex-date)" },
      ],
    };
    const ev = verifiedCorporateActions(json);
    assert.deepEqual(ev, [{ symbol: "X", exDate: "2006-04-24", factor: 0.5, verdict: "VERIFIED" }]);
  });
});
