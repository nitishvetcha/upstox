// Market screener: QVM ordering, chip filtering across the universe, and the digest-worthy gate.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { screenStock, screenUniverse, rowsForPresetId, badgeCounts, DIGEST_PRESETS, type ScreenerStock } from "./marketScreener.ts";
import { QVM_DIGEST_MIN } from "./qvmScore.ts";

const series = (perDay: number, n = 400, start = 100) =>
  Array.from({ length: n }, (_, i) => start * (1 + perDay) ** i * (1 + 0.012 * Math.sin(i * 1.7)));

function stock(symbol: string, over: Partial<ScreenerStock> = {}): ScreenerStock {
  const closes = over.closes ?? series(0.001);
  return {
    symbol,
    closes,
    volumes: over.volumes ?? closes.map(() => 100_000),
    ltp: closes[closes.length - 1]!,
    ema200: 90,
    atr: 3,
    pe: 18, sectorPe: 25, pb: 2, sectorPb: 3,
    roePct: 22, debtToEquity: 0.2, pledgePct: 0,
    ...over,
  };
}

describe("screenStock", () => {
  it("carries the QVM badge, the chip results and the swing plan", () => {
    const r = screenStock(stock("STRONG"));
    assert.equal(r.qvm.badge, "BUY");
    assert.equal(typeof r.presets.GOLDEN_CROSSOVER, "boolean");
    assert.ok(r.qvm.swing, "a BUY row carries the 15-30 day plan");
  });

  it("flags a breakout BUY above the digest floor as digest-worthy", () => {
    const closes = series(0.001);
    closes[closes.length - 1] = Math.max(...closes) * 1.05; // today breaks the 20-session high
    const r = screenStock(stock("BREAKOUT", { closes, ltp: closes[closes.length - 1] }));
    assert.equal(r.presets.DAILY_BREAKOUT, true);
    assert.ok(r.qvm.score !== null && r.qvm.score >= QVM_DIGEST_MIN);
    assert.equal(r.digestWorthy, true);
  });

  it("is never digest-worthy without a trigger chip, however good the score", () => {
    const r = screenStock(stock("NOTRIGGER"));
    const onTrigger = DIGEST_PRESETS.some((id) => r.presets[id] === true);
    if (!onTrigger) assert.equal(r.digestWorthy, false);
  });

  it("is never digest-worthy when the pledge pushes it to AVOID", () => {
    const closes = series(0.001);
    closes[closes.length - 1] = Math.max(...closes) * 1.05;
    const r = screenStock(stock("PLEDGED", { closes, ltp: closes[closes.length - 1], pledgePct: 40 }));
    assert.equal(r.qvm.badge, "AVOID");
    assert.equal(r.digestWorthy, false);
  });
});

describe("screenUniverse", () => {
  it("orders by QVM, highest first, and sorts unscored rows last", () => {
    const rows = screenUniverse([
      stock("WEAK", { closes: series(-0.0015) }),
      stock("NOHISTORY", { closes: [100, 101, 102] }),
      stock("STRONG"),
    ]);
    assert.equal(rows[0]!.symbol, "STRONG");
    assert.equal(rows[rows.length - 1]!.symbol, "NOHISTORY", "a row with no score never outranks a scored one");
  });

  it("filters by chip, and ALL returns every row", () => {
    const rows = screenUniverse([stock("A"), stock("B", { closes: series(-0.0015) })]);
    assert.equal(rowsForPresetId(rows, "ALL").length, 2);
    const leaders = rowsForPresetId(rows, "MOMENTUM_LEADERS");
    assert.ok(leaders.every((r) => r.presets.MOMENTUM_LEADERS === true));
    assert.ok(!leaders.some((r) => r.symbol === "B"), "a falling stock is not a momentum leader");
  });

  it("counts the badges across the screen", () => {
    const counts = badgeCounts(screenUniverse([stock("A"), stock("B", { pledgePct: 40 })]));
    assert.equal(counts.BUY + counts.HOLD + counts.AVOID, 2);
    assert.ok(counts.AVOID >= 1);
  });
});
