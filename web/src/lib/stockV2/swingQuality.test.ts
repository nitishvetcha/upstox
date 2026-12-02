import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar } from "./swingV1.ts";
import { evaluateSwingModeB } from "./swingLiveScanner.ts";
import { closeStrength, isAfterSessionClose, niftyRegime, qualityLine, synthesizeTodayBar } from "./swingQuality.ts";

const TODAY = "2026-12-01";
const YESTERDAY = "2026-11-30";
const NOW = new Date("2026-12-01T10:15:00.000Z"); // 15:45 IST

// Rising (or flat) daily closes, ~1.2% daily range, 1,000,000 volume, ending on `endDate`.
function series(n: number, from: number, to: number, endDate = TODAY): DailyBar[] {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => {
    const close = from + ((to - from) * i) / (n - 1);
    return {
      date: new Date(end - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10),
      open: close,
      high: close * 1.002,
      low: close * 0.99,
      close,
      volume: 1_000_000,
    };
  });
}
const withLast = (bars: DailyBar[], patch: Partial<DailyBar>): DailyBar[] => {
  const out = [...bars];
  out[out.length - 1] = { ...out[out.length - 1]!, ...patch };
  return out;
};
// A breakout on the last bar: close above the prior 10-day high, on heavy volume, closing near the high.
const breakout = (base: DailyBar[]) => withLast(base, { close: 136, high: 136 * 1.002, low: 136 * 0.99, open: 131, volume: 2_000_000 });
const stocks = (bars: DailyBar[]) => new Map([["ABC", bars]]);
// The last close moves by exactly `pct` from the close before it.
const dropBy = (bars: DailyBar[], pct: number): DailyBar[] => {
  const prev = bars[bars.length - 2]!.close;
  return withLast(bars, { close: prev * (1 + pct / 100) });
};

describe("synthesizing today's bar", () => {
  it("appends today's finalized bar when the history ends on yesterday", () => {
    const lagged = series(60, 100, 130, YESTERDAY);
    const quote = { open: 131, high: 137, low: 130, ltp: 136, volume: 2_000_000, sessionDate: TODAY };
    const r = synthesizeTodayBar(lagged, quote, TODAY);
    assert.equal(r.synthesized, true);
    assert.equal(r.bars[r.bars.length - 1]!.date, TODAY);
    assert.equal(r.bars[r.bars.length - 1]!.close, 136, "the close is the live last price");
  });

  it("leaves the series alone when the quote is not from today's session", () => {
    const lagged = series(60, 100, 130, YESTERDAY);
    assert.equal(synthesizeTodayBar(lagged, { open: 1, high: 2, low: 1, ltp: 1.5, volume: 1, sessionDate: YESTERDAY }, TODAY).synthesized, false);
    assert.equal(synthesizeTodayBar(lagged, { open: 1, high: 2, low: 1, ltp: 1.5, volume: 1, sessionDate: null }, TODAY).synthesized, false);
  });

  it("never duplicates a bar that is already there, and ignores incomplete quotes", () => {
    const current = series(60, 100, 130, TODAY);
    assert.equal(synthesizeTodayBar(current, { open: 1, high: 2, low: 1, ltp: 1.5, volume: 1, sessionDate: TODAY }, TODAY).synthesized, false);
    const lagged = series(60, 100, 130, YESTERDAY);
    assert.equal(synthesizeTodayBar(lagged, { open: 0, high: 2, low: 1, ltp: 1.5, sessionDate: TODAY }, TODAY).synthesized, false);
  });

  it("a stock still on yesterday is not published next to a current NIFTY", () => {
    const niftyToday = series(60, 100, 120, TODAY);
    const stockLagged = breakout(series(60, 100, 130, YESTERDAY));
    const r = evaluateSwingModeB(stocks(stockLagged), niftyToday, NOW);
    assert.equal(r.status, "NO_SETUP");
  });

  it("is only applied after the 15:30 IST close", () => {
    assert.equal(isAfterSessionClose(new Date("2026-12-01T09:59:00.000Z")), false, "15:29 IST is still in session");
    assert.equal(isAfterSessionClose(new Date("2026-12-01T10:00:00.000Z")), true, "15:30 IST is the close");
  });
});

describe("NIFTY 50 regime", () => {
  it("risk-off on a drop of more than 1.0% in the day", () => {
    const up = series(60, 100, 120, TODAY);
    const down = dropBy(up, -1.1);
    const r = niftyRegime(down);
    assert.equal(r.riskOff, true);
    assert.match(r.reason, /on the day/);
  });

  it("a drop of exactly 1.0% is not risk-off", () => {
    assert.equal(niftyRegime(series(60, 100, 120), -1.0).riskOff, false);
  });

  it("risk-off when NIFTY closes below both its 20 and 50 day averages", () => {
    const r = niftyRegime(withLast(series(60, 120, 100, TODAY), { close: 90 }));
    assert.equal(r.riskOff, true);
    assert.equal(r.status, "BEARISH / RISK-OFF");
  });
});

describe("breakout quality filters", () => {
  const healthyNifty = series(60, 100, 120, TODAY);

  it("(d) passes a clean high-volume breakout with a strong close in a healthy market, and states why", () => {
    const r = evaluateSwingModeB(stocks(breakout(series(60, 100, 130, TODAY))), healthyNifty, NOW);
    assert.equal(r.status, "PICK", r.reason);
    assert.equal(r.pick!.setupType, "BREAKOUT");
    assert.equal(r.pick!.signalDate, TODAY);
    assert.match(r.pick!.qualityLine!, /^Vol 1\.9× avg · Closed top 17% of range · ATR \d\.\d% · Nifty Bullish$/);
  });

  it("(b) suppresses new breakouts on a -1.1% NIFTY day, and says so", () => {
    const selloff = dropBy(healthyNifty, -1.1);
    const r = evaluateSwingModeB(stocks(breakout(series(60, 100, 130, TODAY))), selloff, NOW);
    assert.equal(r.status, "NO_SETUP");
    assert.match(r.reason!, /^NO_TRADE — Weak Market Regime/);
    assert.equal(r.regime?.riskOff, true);
  });

  it("(c) rejects a low-volume breakout", () => {
    const quiet = withLast(series(60, 100, 130, TODAY), { close: 136, high: 136 * 1.002, low: 136 * 0.99, open: 131, volume: 1_000_000 });
    const r = evaluateSwingModeB(stocks(quiet), healthyNifty, NOW);
    assert.equal(r.status, "NO_SETUP");
    assert.equal(r.reason, "No stocks met Swing V1 Mode B criteria today");
  });

  it("(c) rejects a breakout that fades from its high (close in the bottom half of the range)", () => {
    const fading = withLast(series(60, 100, 130, TODAY), { close: 136, high: 136 * 1.05, low: 136 * 0.99, open: 131, volume: 2_000_000 });
    assert.equal(closeStrength(fading.at(-1)!)! < 0.65, true);
    assert.equal(evaluateSwingModeB(stocks(fading), healthyNifty, NOW).status, "NO_SETUP");
  });

  it("(c) rejects a stock whose 14-day ATR is above 3.2% of price", () => {
    const wide = series(60, 100, 130, TODAY).map((b) => ({ ...b, high: b.close * 1.04, low: b.close * 0.97 }));
    const choppy = withLast(wide, { close: 136, high: 136 * 1.002, low: 136 * 0.99, open: 131, volume: 2_000_000 });
    assert.equal(evaluateSwingModeB(stocks(choppy), healthyNifty, NOW).status, "NO_SETUP");
  });

  it("the quality line reads the way the card shows it", () => {
    assert.equal(
      qualityLine({ volumeRatio: 1.8, closeStrength: 0.85, atrPct: 2.1, regime: "BULLISH" }),
      "Vol 1.8× avg · Closed top 15% of range · ATR 2.1% · Nifty Bullish",
    );
  });
});
