// /overview Positional Swing (15-30 Days) card: lane name, status badge, regime, picks and the /long-term link.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { PositionalSwingCard } from "./PositionalSwingCard.tsx";
import type { PositionalSnapshot } from "@/lib/services/positionalSwingLane";

const pick = {
  symbol: "TATASTEEL", score: 82, entryLow: 149.75, entryHigh: 151.25,
  exitRule: "Exit: 30-Day Rebalance (20 Sessions) or NIFTY < 200-DMA Regime Exit",
  rationale: "QVM 82/100 · vol-adj momentum 1.84 · above EMA200",
};

const snap = (over: Partial<PositionalSnapshot> = {}): PositionalSnapshot => ({
  generatedAt: "2026-12-11T10:10:00.000Z",
  tradingDay: "2026-12-11",
  regime: "ACTIVE",
  status: "VALIDATING",
  picks: [pick],
  scanned: 60,
  universe: 258,
  ...over,
});

describe("PositionalSwingCard", () => {
  it("names the lane and keeps the retired Swing-V1 out of the numbers", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap()} tradingDay="2026-12-11" />);
    assert.match(html, /Positional Swing \(30 Days\)/);
    assert.match(html, /Positional-Momentum-V1 \(30 Days\)/);
    assert.match(html, /Swing-V1 \(3–5 day, retired\): retired, not shown here/);
  });

  it("shows the validating badge and the honest In-Sample note while unpromoted", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap()} tradingDay="2026-12-11" />);
    assert.match(html, /⚪ OOS FAILED — RESEARCH ONLY \(₹0\)/);
    assert.match(html, /19\.7% CAGR for a 20\.3% drawdown/);
    // The card must state that the out-of-sample read is spent and failed, not just the flattering IS number.
    assert.match(html, /out-of-sample read is spent and the edge did not hold/);
    assert.match(html, /net PF 1\.10, 1\.54% CAGR against NIFTY 50/);
  });

  it("shows the active badge and drops the note once promoted", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap({ status: "ACTIVE" })} tradingDay="2026-12-11" />);
    assert.match(html, /🟢 ACTIVE · 30 DAY SWING/);
    assert.ok(!/out-of-sample read is spent/.test(html));
  });

  it("states the regime for each of the three states", () => {
    const active = renderToStaticMarkup(<PositionalSwingCard snapshot={snap()} tradingDay="2026-12-11" />);
    assert.match(active, /NIFTY 50 above its 200-DMA and its 50-DMA/);
    const cash = renderToStaticMarkup(<PositionalSwingCard snapshot={snap({ regime: "CASH_PROTECTION", picks: [] })} tradingDay="2026-12-11" />);
    assert.match(cash, /cash protection, no new positional longs/);
    assert.match(cash, /Lane opens nothing while the regime is not active/);
    const unknown = renderToStaticMarkup(<PositionalSwingCard snapshot={snap({ regime: "UNKNOWN", picks: [] })} tradingDay="2026-12-11" />);
    assert.match(unknown, /regime unknown — fail closed/);
  });

  it("shows the 30-day horizon, the entry zone and the rebalance exit, with no price stop", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap()} tradingDay="2026-12-11" />);
    assert.match(html, /Horizon: 30 Calendar Days \(20 Sessions\)/);
    assert.match(html, /Entry ₹149\.75–₹151\.25/);
    assert.match(html, /Exit: 30-Day Rebalance \(20 Sessions\) or NIFTY &lt; 200-DMA Regime Exit/);
    // The 2.5x ATR trail is refuted In-Sample, so the card must publish no price stop at all.
    assert.ok(!/ATR SL/.test(html), "no ATR stop may reach the card");
    assert.match(html, /QVM 82\/100/);
  });

  it("links to the full screen on /long-term", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap()} tradingDay="2026-12-11" />);
    assert.match(html, /href="\/long-term"/);
  });

  it("says it has nothing yet when no scan has run", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={null} tradingDay="2026-12-11" />);
    assert.match(html, /No screen yet/);
    assert.match(html, /15:40 IST post-market scan/);
    assert.match(html, /⚪ OOS FAILED — RESEARCH ONLY \(₹0\)/, "an absent snapshot is never shown as active");
  });

  it("dates a snapshot from an earlier day rather than passing it off as today", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap({ tradingDay: "2026-12-10" })} tradingDay="2026-12-11" />);
    assert.match(html, /on 2026-12-10/);
  });

  it("reports an empty active screen plainly", () => {
    const html = renderToStaticMarkup(<PositionalSwingCard snapshot={snap({ picks: [] })} tradingDay="2026-12-11" />);
    assert.match(html, /No stock cleared QVM 75/);
  });
});
