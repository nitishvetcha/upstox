// The 15:40 stock digest: the window, the once-a-day claim, the message body and the failed-send retry.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildStockDigest, inStockDigestWindow, runStockDigest, MAX_PICKS, RESEARCH_BADGE,
  DIGEST_START_MIN, type HeldAction,
} from "./stockDigest.ts";
import { clearAlertCache } from "./notificationService.ts";
import { screenStock, type ScreenerStock } from "./marketScreener.ts";

const series = (perDay: number, n = 400, start = 100) =>
  Array.from({ length: n }, (_, i) => start * (1 + perDay) ** i * (1 + 0.012 * Math.sin(i * 1.7)));

function breakoutStock(symbol: string): ScreenerStock {
  const closes = series(0.001);
  closes[closes.length - 1] = Math.max(...closes) * 1.05;
  return {
    symbol, closes, volumes: closes.map(() => 100_000),
    ltp: closes[closes.length - 1]!, ema200: 90, atr: 3,
    pe: 18, sectorPe: 25, pb: 2, sectorPb: 3, roePct: 22, debtToEquity: 0.2, pledgePct: 0,
  };
}

// 2026-12-14 is a Monday. 15:40 IST is 10:10 UTC.
const at = (hhmmUtc: string) => new Date(`2026-12-14T${hhmmUtc}:00.000Z`);

describe("inStockDigestWindow", () => {
  it("is open from 15:40 to 15:55 IST on a trading day", () => {
    assert.equal(inStockDigestWindow(at("10:10")), true, "15:40 IST");
    assert.equal(inStockDigestWindow(at("10:24")), true, "15:54 IST");
  });

  it("is shut before 15:40, at 15:55 and on a Sunday", () => {
    assert.equal(inStockDigestWindow(at("10:09")), false, "15:39 IST");
    assert.equal(inStockDigestWindow(at("10:25")), false, "15:55 IST");
    assert.equal(inStockDigestWindow(new Date("2026-12-13T10:10:00.000Z")), false, "Sunday");
  });

  it("starts at 15:40 IST", () => {
    assert.equal(DIGEST_START_MIN, 15 * 60 + 40);
  });
});

describe("buildStockDigest", () => {
  const picks = [screenStock(breakoutStock("TATASTEEL"))];

  it("carries the research badge, the 30-day horizon tag and the rebalance exit rule", () => {
    const text = buildStockDigest({ day: "2026-12-14", picks, heldActions: [], scanned: 30, universe: 258 });
    assert.ok(text.includes(RESEARCH_BADGE), "the research-only badge is on the message");
    assert.match(text, /Horizon: 30 Calendar Days \(20 Sessions\)/);
    assert.match(text, /Exit: 30-Day Rebalance \(20 Sessions\) or NIFTY &lt; 200-DMA Regime Exit/);
    // The 2.5x ATR trail is refuted In-Sample, so no price stop may appear in the digest.
    assert.ok(!/2\.5× ATR/.test(text), "no 2.5x ATR stop may be published");
    assert.match(text, /Screened 30 of 258 NSE universe names/);
  });

  it("says so plainly when nothing triggered and nothing is held", () => {
    const text = buildStockDigest({ day: "2026-12-14", picks: [], heldActions: [], scanned: 30, universe: 258 });
    assert.match(text, /none today/);
    assert.match(text, /none — no holding downgraded/);
  });

  it("lists held downgrades and earnings cautions", () => {
    const held: HeldAction[] = [
      { symbol: "ITC", rating: "TRIM", reason: "below EMA200 with valuation above the sector median" },
      { symbol: "INFY", rating: "WATCH", reason: "corporate event within 3 trading sessions" },
    ];
    const text = buildStockDigest({ day: "2026-12-14", picks: [], heldActions: held, scanned: 30, universe: 258 });
    assert.match(text, /ITC<\/b> → 🔴 AVOID \/ EXIT/);
    assert.match(text, /INFY<\/b> → 🟡 HOLD \/ WATCH/);
  });

  it("never lists more than the pick cap", () => {
    const many = Array.from({ length: MAX_PICKS + 3 }, (_, i) => screenStock(breakoutStock(`S${i}`)));
    const text = buildStockDigest({ day: "2026-12-14", picks: many, heldActions: [], scanned: 30, universe: 258 });
    // Count the pick header lines; "QVM n/100" also appears inside each rationale.
    assert.equal([...text.matchAll(/• <b>S\d+<\/b> · QVM/g)].length, MAX_PICKS);
  });
});

describe("runStockDigest", () => {
  const deps = (sent: string[], ok = true) => ({
    rows: async () => [screenStock(breakoutStock("TATASTEEL"))],
    heldActions: async () => [],
    coverage: () => ({ scanned: 30, universe: 258 }),
    send: async (t: string) => { if (ok) sent.push(t); return ok; },
  });

  it("sends once per trading day and never twice", async () => {
    clearAlertCache();
    const sent: string[] = [];
    assert.equal(await runStockDigest(at("10:10"), deps(sent)), true);
    assert.equal(await runStockDigest(at("10:12"), deps(sent)), false, "the day is already claimed");
    assert.equal(sent.length, 1);
  });

  it("sends nothing outside the window", async () => {
    clearAlertCache();
    const sent: string[] = [];
    assert.equal(await runStockDigest(at("09:00"), deps(sent)), false);
    assert.equal(sent.length, 0);
  });

  it("releases the claim when the send fails, so the next tick retries", async () => {
    clearAlertCache();
    const sent: string[] = [];
    assert.equal(await runStockDigest(at("10:10"), deps(sent, false)), false);
    assert.equal(await runStockDigest(at("10:11"), deps(sent)), true, "the retry goes through");
    assert.equal(sent.length, 1);
  });

  it("only promotes digest-worthy rows", async () => {
    clearAlertCache();
    const sent: string[] = [];
    const weak: ScreenerStock = { ...breakoutStock("WEAK"), closes: series(-0.0015), pledgePct: 40 };
    await runStockDigest(at("10:10"), { ...deps(sent), rows: async () => [screenStock(weak)] });
    assert.match(sent[0]!, /none today/, "an AVOID row never reaches the digest");
  });
});

describe("the positional swing section of the digest", () => {
  const rows = [screenStock(breakoutStock("TATASTEEL"))];
  const base = { day: "2026-12-14", heldActions: [], scanned: 60, universe: 258 };

  it("uses the OOS-FAILED header and names the lane while unpromoted", () => {
    const text = buildStockDigest({ ...base, picks: rows, allRows: rows, regime: "ACTIVE", status: "VALIDATING" });
    assert.match(text, /⚪ POSITIONAL SWING · OOS FAILED — RESEARCH ONLY \(₹0\)/);
    assert.match(text, /Positional-Momentum-V1 \(30 Days\)/);
    assert.match(text, /Closed, ₹0 real capital: this lane was never promoted/);
    assert.match(text, /FAILED its single-shot 2025-2026 out-of-sample read/);
  });

  it("uses the BUY header once promoted, and drops the paper-only note", () => {
    const text = buildStockDigest({ ...base, picks: rows, allRows: rows, regime: "ACTIVE", status: "ACTIVE" });
    assert.match(text, /🟢 POSITIONAL SWING · BUY \(30 DAYS\)/);
    assert.ok(!/Closed, ₹0 real capital/.test(text));
  });

  it("carries the 30-day horizon, the entry zone and the rebalance exit, with no price stop", () => {
    const text = buildStockDigest({ ...base, picks: rows, allRows: rows, regime: "ACTIVE", status: "ACTIVE" });
    assert.match(text, /Horizon: 30 Calendar Days \(20 Sessions\)/);
    assert.match(text, /Entry ₹[\d.]+–₹[\d.]+/);
    assert.match(text, /Exit: 30-Day Rebalance \(20 Sessions\) or NIFTY &lt; 200-DMA Regime Exit/);
    assert.ok(!/2\.5× ATR/.test(text), "no 2.5x ATR stop may be published");
  });

  it("opens nothing when NIFTY is below its 200-DMA", () => {
    const text = buildStockDigest({ ...base, picks: rows, allRows: rows, regime: "CASH_PROTECTION", status: "ACTIVE" });
    assert.match(text, /cash protection, no new positional longs/);
    assert.match(text, /lane opens nothing while the regime is not active/);
  });

  it("fails closed when the regime is unknown", () => {
    const text = buildStockDigest({ ...base, picks: rows, allRows: rows, status: "ACTIVE" });
    assert.match(text, /regime unknown — fail closed/);
    assert.match(text, /lane opens nothing/);
  });

  it("keeps the held-stock section after the positional one", () => {
    const text = buildStockDigest({ ...base, picks: rows, allRows: rows, regime: "ACTIVE", status: "ACTIVE" });
    assert.match(text, /<b>3\) Held stocks needing a look:<\/b>/);
  });
});
