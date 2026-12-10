import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  emaSeries, regimeAllows, regimeByDay, riskSizedLots, runRiskSizedSpreadLane, runStockInPlayLane, selectStocksInPlay,
  SPREAD_MAX_RISK_RS, SPREAD_ONE_LOT_CAP_RS, type RegimeDay,
} from "./equityV7.ts";
import type { Day, Min } from "./equityV6.ts";

describe("fixed-risk spread sizing (Equity-V7 lane 2)", () => {
  it("sizes lots = max(1, floor(3750 / (netDebit × lotSize)))", () => {
    assert.equal(SPREAD_MAX_RISK_RS, 3750);
    const three = riskSizedLots({ netDebit: 10, lotSize: 100 });      // 1,000 per lot → 3 lots
    assert.deepEqual([three.lots, three.riskRs, three.skip], [3, 3000, null]);
    const one = riskSizedLots({ netDebit: 40, lotSize: 100 });        // 4,000 per lot: above 3,750, still one lot
    assert.deepEqual([one.lots, one.riskRs, one.skip], [1, 4000, null]);
  });

  it("skips when one lot already risks more than ₹5,000", () => {
    assert.equal(SPREAD_ONE_LOT_CAP_RS, 5000);
    const over = riskSizedLots({ netDebit: 60, lotSize: 100 });      // 6,000 per lot
    assert.equal(over.lots, 0);
    assert.match(over.skip ?? "", /above ₹5000/);
  });

  it("skips when the lot size or the debit is unknown", () => {
    assert.equal(riskSizedLots({ netDebit: 10, lotSize: null }).skip, "lot size unknown");
    assert.equal(riskSizedLots({ netDebit: 10, lotSize: 0 }).skip, "lot size unknown");
    assert.equal(riskSizedLots({ netDebit: 0, lotSize: 100 }).skip, "no debit");
  });
});

describe("regime (lane 2 entry gate)", () => {
  const ok: RegimeDay = { niftyAboveEma200: true, breadthPct: 60, breadthRising10: true };
  it("allows entries only when NIFTY is above EMA200, breadth is at least 60, and breadth is rising", () => {
    assert.equal(regimeAllows(ok), true);
    assert.equal(regimeAllows({ ...ok, breadthPct: 59.9 }), false);
    assert.equal(regimeAllows({ ...ok, breadthRising10: false }), false);
    assert.equal(regimeAllows({ ...ok, niftyAboveEma200: false }), false);
    assert.equal(regimeAllows({ ...ok, niftyAboveEma200: null }), false, "warm-up is not a green light");
    assert.equal(regimeAllows(undefined), false);
  });

  it("emaSeries seeds with the mean of the first period, then smooths", () => {
    const e = emaSeries([1, 2, 3, 4, 5], 3);
    assert.deepEqual(e, [null, null, 2, 3, 4]);
  });
});

describe("stocks-in-play selection at 09:30 (lane 1)", () => {
  const c = (symbol: string, gapPct: number, rvol15: number, sectorPct: number | null) => ({ symbol, sector: "BANK", gapPct, rvol15, sectorPct });

  it("needs a gap of 1.5% or a 15-minute RVOL of 3.0x, and a sector index moving the same way", () => {
    const picks = selectStocksInPlay({
      candidates: [
        c("GAP_UP", 2, 0, 0.4),          // in play, sector up: in
        c("RVOL_ONLY", 0.3, 3.5, 0.2),   // RVOL qualifies, gap small: in
        c("QUIET", 0.5, 1, 0.3),         // neither: out
        c("AGAINST", 2, 0, -0.4),        // sector moves the other way: out
        c("NO_SECTOR", 2, 0, null),      // no sector reading: out
        c("FLAT", 0, 9, 0.5),            // no gap direction: out
      ],
    });
    assert.deepEqual(picks.map((p) => p.symbol), ["GAP_UP", "RVOL_ONLY"]);
    assert.equal(picks[0]!.dir, "LONG");
  });

  it("keeps the top five by gap size, short when the gap is down", () => {
    const many = [3.0, -2.6, 2.4, 2.2, 2.0, 1.9, 1.6].map((g, i) => c(`S${i}`, g, 0, Math.sign(g) * 0.3));
    const picks = selectStocksInPlay({ candidates: many });
    assert.equal(picks.length, 5);
    assert.deepEqual(picks.map((p) => p.symbol), ["S0", "S1", "S2", "S3", "S4"]);
    assert.equal(picks[1]!.dir, "SHORT");
  });
});

const dayAt = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);

describe("regime from daily bars", () => {
  it("NIFTY above EMA200 and universe breadth of 100 once the series is long enough", () => {
    const n = 215;
    const nifty: Day[] = Array.from({ length: n }, (_, i) => ({ day: dayAt(i), o: 100 + i * 0.1, h: 100 + i * 0.1, l: 100 + i * 0.1, c: 100 + i * 0.1 }));
    const stock: Day[] = nifty.map((d) => ({ ...d }));
    const regime = regimeByDay(nifty, [{ days: stock }]);
    const last = regime.get(dayAt(n - 1))!;
    assert.equal(last.niftyAboveEma200, true);
    assert.equal(last.breadthPct, 100);
    assert.equal(last.breadthRising10, false, "breadth flat at 100 is not rising");
    assert.equal(regime.get(dayAt(50))!.niftyAboveEma200, null, "no EMA200 before 200 sessions");
  });
});

// ── Lane 1 scenario ─────────────────────────────────────────────────────────────────
const PRIOR = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08", "2024-01-09"];
const DAY = "2024-01-10";
const bar = (day: string, m: number, o: number, h: number, l: number, c: number, v: number): Min => ({
  m, ts: `${day}T${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00+05:30`, o, h, l, c, v,
});
const session = (day: string, fn: (m: number) => Min): Min[] => Array.from({ length: 929 - 555 + 1 }, (_, i) => fn(555 + i)).map((b) => ({ ...b, ts: bar(day, b.m, 0, 0, 0, 0, 0).ts }));

function laneOne(sectorClose: number) {
  const stock = new Map<string, Min[]>();
  const sector = new Map<string, Min[]>();
  for (const d of PRIOR) {
    stock.set(d, session(d, (m) => bar(d, m, 100, 100.5, 99.5, 100, 1000)));
    sector.set(d, session(d, (m) => bar(d, m, 100, 100, 100, 100, 1000)));
  }
  // Gap up 2% at the open, opening range 102±0.5 on 5x volume, a pullback to 101.8 at 09:30–09:35, then a reclaim at 09:36.
  stock.set(DAY, session(DAY, (m) => {
    if (m < 570) return bar(DAY, m, 102, 102.5, 101.5, 102, 5000);
    if (m < 576) return bar(DAY, m, 102, 102.2, 101.8, 102, 3000);
    if (m === 576) return bar(DAY, m, 101.9, 102.8, 101.9, 102.6, 3000);
    return bar(DAY, m, 102.6, 102.8, 102.4, 102.6, 3000);
  }));
  sector.set(DAY, session(DAY, (m) => bar(DAY, m, sectorClose, sectorClose, sectorClose, sectorClose, 5000)));
  return runStockInPlayLane({ stocks: [{ symbol: "TEST", sector: "BANK", days: stock }], sectorDays: new Map([["BANK", sector]]) });
}

describe("stocks-in-play lane, synthetic session", () => {
  it("enters long on the first VWAP and EMA9 reclaim after 09:30 and squares off at 15:10", () => {
    const { trades, selectedDays } = laneOne(100.5);        // sector +0.5% on the day: aligned with the +2% gap
    assert.equal(selectedDays, 1);
    assert.equal(trades.length, 1);
    const t = trades[0]!;
    assert.equal(t.direction, "LONG");
    assert.ok(t.entryTs.endsWith("T09:36:00+05:30"), t.entryTs);
    assert.equal(t.reason, "SQUARE_OFF_1510");
    assert.ok(t.costsRs > 0);
  });

  it("takes no trade when the sector index moves against the gap", () => {
    const { trades, selectedDays } = laneOne(99.5);         // sector −0.5%: misaligned
    assert.equal(selectedDays, 0);
    assert.equal(trades.length, 0);
  });
});

// ── Lane 2 scenario ─────────────────────────────────────────────────────────────────
function breakoutSeries(): Day[] {
  const days: Day[] = [];
  for (let i = 0; i < 25; i++) days.push({ day: dayAt(i), o: 1000, h: 1005, l: 995, c: 1000 });
  days.push({ day: dayAt(25), o: 1000, h: 1101, l: 1000, c: 1100 });   // breakout close
  for (let i = 26; i < 70; i++) days.push({ day: dayAt(i), o: 1100, h: 1102, l: 1098, c: 1100 });
  return days;
}
const allowAll = (): Map<string, RegimeDay> => new Map(breakoutSeries().map((d) => [d.day, { niftyAboveEma200: true, breadthPct: 70, breadthRising10: true }]));

describe("risk-sized spread lane, gates", () => {
  it("opens a sized spread after a breakout when the regime and the calendar allow it", () => {
    const r = runRiskSizedSpreadLane({
      series: [{ symbol: "TEST", days: breakoutSeries() }], regime: allowAll(), expiryOn: () => "2030-01-31",
      lotSize: () => 100, blackout: () => false,
    });
    assert.equal(r.trades.length, 1);
    assert.ok(r.trades[0]!.riskRs <= SPREAD_ONE_LOT_CAP_RS * 10, "sized, not unbounded");
    assert.equal(r.trades[0]!.lot % 100, 0, "whole lots of the lot size");
  });

  it("takes no entry when the earnings calendar does not cover the symbol (fail closed)", () => {
    const r = runRiskSizedSpreadLane({
      series: [{ symbol: "TEST", days: breakoutSeries() }], regime: allowAll(), expiryOn: () => "2030-01-31",
      lotSize: () => 100, blackout: () => null,
    });
    assert.equal(r.trades.length, 0);
    assert.ok((r.skipped.calendar_unavailable ?? 0) >= 1);
  });

  it("takes no entry inside the earnings window or when the lot size is unknown", () => {
    const inWindow = runRiskSizedSpreadLane({
      series: [{ symbol: "TEST", days: breakoutSeries() }], regime: allowAll(), expiryOn: () => "2030-01-31",
      lotSize: () => 100, blackout: () => true,
    });
    assert.equal(inWindow.trades.length, 0);
    assert.ok((inWindow.skipped.earnings_blackout ?? 0) >= 1);

    const noLot = runRiskSizedSpreadLane({
      series: [{ symbol: "TEST", days: breakoutSeries() }], regime: allowAll(), expiryOn: () => "2030-01-31",
      lotSize: () => null, blackout: () => false,
    });
    assert.equal(noLot.trades.length, 0);
    assert.ok((noLot.skipped.lot_unknown ?? 0) >= 1);
  });

  it("takes no entry when the regime is off", () => {
    const off = new Map(breakoutSeries().map((d) => [d.day, { niftyAboveEma200: false, breadthPct: 70, breadthRising10: true }] as const));
    const r = runRiskSizedSpreadLane({
      series: [{ symbol: "TEST", days: breakoutSeries() }], regime: off, expiryOn: () => "2030-01-31",
      lotSize: () => 100, blackout: () => false,
    });
    assert.equal(r.trades.length, 0);
    assert.ok((r.skipped.regime ?? 0) >= 1);
  });
});
