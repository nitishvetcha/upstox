import { test } from "node:test";
import assert from "node:assert/strict";
import { equityIntradayCharges, optionSpreadCharges, runOrbLane, runSwingLane, realisedVol, SLOT, type Day, type Min } from "./equityV6.ts";
import { stockExpiry } from "../../../scripts/research/equity-v6-intraday-spreads.ts";

test("intraday equity charges: STT on sell side only, flat brokerage, GST on brokerage+exchange+SEBI", () => {
  // 40 brokerage + 25 STT + 5.94 exchange + 0.2 SEBI + 3 stamp + 18% of (40 + 5.94 + 0.2) = 82.4452
  assert.equal(equityIntradayCharges({ buyTurnover: 100_000, sellTurnover: 100_000, orders: 2 }), 82.45);
});

test("option spread charges: 0.15% STT on sell premium, 4 orders", () => {
  // 80 brokerage + 15 STT + 10.06 exchange + 0.02 SEBI + 0.3 stamp + 18% of (80 + 10.06 + 0.02) = 121.5944
  assert.equal(optionSpreadCharges({ buyTurnover: 10_000, sellTurnover: 10_000, orders: 4 }), 121.59);
});

test("stock expiry is the last Thursday on or after the day, rolling into next month", () => {
  assert.equal(stockExpiry("2024-01-15"), "2024-01-25");
  assert.equal(stockExpiry("2024-01-26"), "2024-02-29");
  assert.equal(stockExpiry("2024-12-31"), "2025-01-30");
});

test("realised vol falls back to 30% with too few returns and clamps to 15%..60%", () => {
  assert.equal(realisedVol([100, 101]), 0.3);
  assert.equal(realisedVol(Array(30).fill(100)), 0.15);
  const swingy = Array.from({ length: 30 }, (_, i) => (i % 2 ? 100 : 130));
  assert.equal(realisedVol(swingy), 0.6);
});

// ── Lane 1 synthetic scenario ─────────────────────────────────────────────────────
const PRIOR = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08", "2024-01-09"];
const DAY = "2024-01-10";
const bar = (day: string, m: number, o: number, h: number, l: number, c: number, v: number): Min => ({
  m, ts: `${day}T${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00+05:30`, o, h, l, c, v,
});
const session = (fn: (m: number) => Min): Min[] => Array.from({ length: 929 - 555 + 1 }, (_, i) => fn(555 + i));

// Flat prior days: range 99.5–100.5, volume 1000/min. These never break the 09:15–09:29 range.
const flat = (day: string) => session((m) => bar(day, m, 100, 100.5, 99.5, 100, 1000));

function scenario(sectorBreaks: boolean) {
  const stock = new Map<string, Min[]>();
  const sector = new Map<string, Min[]>();
  for (const d of PRIOR) { stock.set(d, flat(d)); sector.set(d, flat(d)); }
  // Breakout day: stock opens range 99.5–101, then closes 102 at 09:30 on 5x volume; sector index breaks 100.5 the same minute.
  stock.set(DAY, session((m) => {
    if (m < 570) return bar(DAY, m, 100, 101, 99.5, 100.5, 5000);
    if (m === 570) return bar(DAY, m, 100.8, 102.2, 100.7, 102, 5000);
    return bar(DAY, m, 102, 102.2, 101.8, 102, 5000);
  }));
  sector.set(DAY, session((m) => {
    if (m < 570) return bar(DAY, m, 100, 100.5, 99.5, 100, 5000);
    if (m === 570) return sectorBreaks ? bar(DAY, m, 100, 101.2, 100, 101, 5000) : bar(DAY, m, 100, 100.2, 99.8, 100, 5000);
    return bar(DAY, m, 100, 100.2, 99.8, 100, 5000);
  }));
  return runOrbLane({ stocks: [{ symbol: "TEST", sector: "BANK", days: stock }], sectorDays: new Map([["BANK", sector]]) });
}

test("ORB: a stock breakout confirmed by its sector index is entered long and squared off at 15:10", () => {
  const { trades } = scenario(true);
  assert.equal(trades.length, 1);
  const t = trades[0]!;
  assert.equal(t.direction, "LONG");
  assert.equal(t.reason, "SQUARE_OFF_1510");
  assert.equal(t.qty, Math.floor(SLOT / t.entry));
  assert.ok(t.costsRs > 0);
  assert.ok(t.netRs < t.grossRs, "costs reduce the trade");
});

test("ORB: no trade when the sector index does not break its own range the same minute", () => {
  assert.equal(scenario(false).trades.length, 0);
});

// ── Lane 2 synthetic scenario ─────────────────────────────────────────────────────
const dayAt = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);

test("swing spread: a 20-day high close opens a bull call spread sized to one slot of premium", () => {
  const days: Day[] = [];
  for (let i = 0; i < 25; i++) days.push({ day: dayAt(i), o: 1000, h: 1005, l: 995, c: 1000 });
  days.push({ day: dayAt(25), o: 1000, h: 1101, l: 1000, c: 1100 }); // breakout close
  for (let i = 26; i < 45; i++) days.push({ day: dayAt(i), o: 1100, h: 1102, l: 1098, c: 1100 });
  const { trades } = runSwingLane({ series: [{ symbol: "TEST", days }], expiryOn: () => "2030-01-31" });
  assert.equal(trades.length, 1);
  const t = trades[0]!;
  assert.equal(t.lane, "L2-SPREAD");
  assert.equal(t.direction, "LONG");
  assert.ok(["TIME", "TARGET_2X", "BREAK_FAILED"].includes(t.reason), t.reason);
  assert.ok(t.riskRs <= SLOT && t.riskRs > SLOT * 0.9, `risk ${t.riskRs} should be about one slot`);
  assert.ok(t.strikes[0] < t.strikes[1], "bull call: long the lower strike, short the higher");
});
