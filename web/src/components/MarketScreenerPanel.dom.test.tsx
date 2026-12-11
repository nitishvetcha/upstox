// Market Screener panel: badge, coverage line, chips, the 15-30 day horizon block and the research notice.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { MarketScreenerView, rowsForChip, type ScreenerApiResponse, type ScreenerApiRow } from "./MarketScreenerPanel.tsx";

const row = (over: Partial<ScreenerApiRow> = {}): ScreenerApiRow => ({
  symbol: "TATASTEEL",
  ltp: 150.5,
  score: 82,
  badge: "BUY",
  rationale: "QVM 82/100 · vol-adj momentum 1.84 · valuation at or below sector · above EMA200",
  swing: {
    horizonLabel: "Horizon: 30 Calendar Days (20 Sessions)",
    entryLow: 149.75, entryHigh: 151.25,
    exitRule: "Exit: 30-Day Rebalance (20 Sessions) or NIFTY < 200-DMA Regime Exit",
  },
  presets: { ALL: true, DAILY_BREAKOUT: true, MOMENTUM_LEADERS: true, OVERSOLD: false },
  digestWorthy: true,
  ...over,
});

const data = (over: Partial<ScreenerApiResponse> = {}): ScreenerApiResponse => ({
  label: "Market Screener (NSE Universe)",
  badge: "MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING",
  universe: 258, scanned: 30, requested: 30, tradingDay: "2026-12-11",
  counts: { BUY: 1, HOLD: 0, AVOID: 0 },
  rows: [row()],
  error: null,
  ...over,
});

describe("MarketScreenerView", () => {
  it("shows the research-only badge and the scan coverage", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data()} />);
    assert.match(html, /MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING/);
    assert.match(html, /Screened 30 of 258 universe names/);
    assert.match(html, /Market Screener \(NSE Universe\)/);
  });

  it("states plainly that the model did not beat the benchmark", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data()} />);
    assert.match(html, /did not beat NIFTY 50 per unit of drawdown/);
    assert.match(html, /Place any order yourself in Upstox/);
  });

  it("renders every chip, including Momentum Leaders, with All pressed first", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data()} />);
    assert.match(html, /Momentum Leaders \(NSE Vol-Adjusted 6M\/12M\)/);
    assert.match(html, /Fundamentally Strong/);
    assert.match(html, /aria-pressed="true"[^>]*>All</);
  });

  it("shows the 30-day horizon and the rebalance exit rule, with no price stop", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data()} />);
    assert.match(html, /Horizon: 30 Calendar Days \(20 Sessions\)/);
    assert.match(html, /Entry ₹149\.75–₹151\.25/);
    assert.match(html, /Exit: 30-Day Rebalance \(20 Sessions\) or NIFTY &lt; 200-DMA Regime Exit/);
    // The 2.5x ATR trail is refuted In-Sample, so no price stop may reach the screener row.
    assert.ok(!/2\.5× ATR SL/.test(html), "no 2.5x ATR stop may be published");
  });

  it("shows the QVM badge and score on each row", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data()} />);
    assert.match(html, /🟢 BUY \/ ACCUMULATE/);
    assert.match(html, /QVM 82\/100/);
  });

  it("shows n/a rather than a number when a stock has no score", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data({ rows: [row({ score: null, badge: "HOLD", swing: null })] })} />);
    assert.match(html, /QVM n\/a\/100/);
    assert.match(html, /🟡 HOLD \/ WATCH/);
  });

  it("surfaces the no-connection error", () => {
    const html = renderToStaticMarkup(<MarketScreenerView data={data({ rows: [], error: "No Upstox connection: the screen needs live daily bars." })} />);
    assert.match(html, /No Upstox connection/);
  });
});

describe("rowsForChip", () => {
  it("returns everything for ALL and filters on a chip", () => {
    const rows = [row(), row({ symbol: "ITC", presets: { ALL: true, DAILY_BREAKOUT: false, MOMENTUM_LEADERS: false } })];
    assert.equal(rowsForChip(rows, "ALL").length, 2);
    assert.deepEqual(rowsForChip(rows, "DAILY_BREAKOUT").map((r) => r.symbol), ["TATASTEEL"]);
    assert.deepEqual(rowsForChip(rows, "OVERSOLD"), []);
  });
});
