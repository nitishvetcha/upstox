// The operator's real-money journal: today's realised P&L for the breaker, and open positions per index for the guard.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  manualRealizedTodayRs, openManualUnderlyings, hasOpenManualPosition, openManualOn,
  readManualTrades, recordManualTrade, closeManualTrade, type ManualTrade,
} from "./manualTradeLog.ts";

// 2026-12-11 12:00 IST is 06:30 UTC.
const NOW = new Date("2026-12-11T06:30:00.000Z");

const trade = (over: Partial<ManualTrade> = {}): ManualTrade => ({
  id: "m1", underlying: "NIFTY", lane: "EXEC_V1", contract: "NIFTY 26000 CE", lots: 1,
  openedAt: "2026-12-11T04:00:00.000Z", closedAt: null, netPnlRs: null, ...over,
});

describe("manualRealizedTodayRs", () => {
  it("sums only trades closed today, IST", () => {
    const trades = [
      trade({ id: "a", closedAt: "2026-12-11T05:00:00.000Z", netPnlRs: -3000 }),
      trade({ id: "b", closedAt: "2026-12-11T05:30:00.000Z", netPnlRs: -1500 }),
      trade({ id: "c", closedAt: "2026-12-10T05:00:00.000Z", netPnlRs: -9000 }), // yesterday
    ];
    assert.equal(manualRealizedTodayRs(trades, NOW), -4500);
  });

  it("counts a win, so it raises the remaining loss room", () => {
    const trades = [
      trade({ id: "a", closedAt: "2026-12-11T05:00:00.000Z", netPnlRs: -4000 }),
      trade({ id: "b", closedAt: "2026-12-11T05:30:00.000Z", netPnlRs: 2500 }),
    ];
    assert.equal(manualRealizedTodayRs(trades, NOW), -1500);
  });

  it("ignores open trades and trades with no net recorded", () => {
    assert.equal(manualRealizedTodayRs([trade(), trade({ id: "x", closedAt: "2026-12-11T05:00:00.000Z", netPnlRs: null })], NOW), 0);
  });

  it("is zero on an empty journal, which leaves the breaker on the paper book alone", () => {
    assert.equal(manualRealizedTodayRs([], NOW), 0);
  });
});

describe("one position per index", () => {
  const open = [trade({ id: "a", underlying: "NIFTY" }), trade({ id: "b", underlying: "BANKNIFTY", closedAt: "2026-12-11T05:00:00.000Z", netPnlRs: 100 })];

  it("lists only underlyings with a position still open", () => {
    assert.deepEqual([...openManualUnderlyings(open)], ["NIFTY"]);
  });

  it("answers the guard question for an index, case and space insensitive", () => {
    assert.equal(hasOpenManualPosition(open, "NIFTY"), true);
    assert.equal(hasOpenManualPosition(open, " nifty "), true);
    assert.equal(hasOpenManualPosition(open, "BANKNIFTY"), false, "closed does not count");
    assert.equal(hasOpenManualPosition(open, "FINNIFTY"), false);
  });

  it("returns the open trade so the badge can name the contract", () => {
    assert.equal(openManualOn(open, "NIFTY")?.contract, "NIFTY 26000 CE");
    assert.equal(openManualOn(open, "FINNIFTY"), null);
  });
});

describe("the journal file", () => {
  let dir = "";
  let file = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "manual-log-"));
    file = path.join(dir, "manual-trades.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reads an empty journal when the file is missing or corrupt", () => {
    assert.deepEqual(readManualTrades(file), []);
    fs.writeFileSync(file, "not json", "utf8");
    assert.deepEqual(readManualTrades(file), []);
    fs.writeFileSync(file, '{"not":"an array"}', "utf8");
    assert.deepEqual(readManualTrades(file), []);
  });

  it("records an open trade and reads it back", () => {
    const res = recordManualTrade({ underlying: "NIFTY", lane: "EXEC_V1", contract: "NIFTY 26000 CE", lots: 1 }, NOW, file);
    assert.ok(!("error" in res), "a valid trade is recorded");
    const all = readManualTrades(file);
    assert.equal(all.length, 1);
    assert.equal(all[0]!.closedAt, null);
    assert.equal(hasOpenManualPosition(all, "NIFTY"), true);
  });

  it("records an already-closed trade and counts it toward today", () => {
    recordManualTrade({ underlying: "BANKNIFTY", lane: "OPTION_RUNNER", contract: "BN 54000 PE", lots: 1, netPnlRs: -5200 }, NOW, file);
    assert.equal(manualRealizedTodayRs(readManualTrades(file), NOW), -5200);
  });

  it("refuses an index outside the real-money set, so the breaker cannot be fed junk", () => {
    const res = recordManualTrade({ underlying: "SENSEX", lane: "EXEC_V1", contract: "x", lots: 1 }, NOW, file);
    assert.ok("error" in res && /not a real-money index/.test(res.error));
    assert.deepEqual(readManualTrades(file), []);
  });

  it("refuses zero lots and a closed trade with no net", () => {
    assert.ok("error" in recordManualTrade({ underlying: "NIFTY", lane: "EXEC_V1", contract: "x", lots: 0 }, NOW, file));
    assert.ok("error" in recordManualTrade({ underlying: "NIFTY", lane: "EXEC_V1", contract: "x", lots: 1, closedAt: NOW.toISOString() }, NOW, file));
  });

  it("closes an open trade once, and not twice", () => {
    const res = recordManualTrade({ underlying: "FINNIFTY", lane: "EXEC_V1", contract: "FN 26000 CE", lots: 1 }, NOW, file);
    assert.ok(!("error" in res));
    const id = (res as ManualTrade).id;
    assert.equal(closeManualTrade(id, -2000, NOW, file)?.netPnlRs, -2000);
    assert.equal(closeManualTrade(id, -2000, NOW, file), null, "already closed");
    assert.equal(manualRealizedTodayRs(readManualTrades(file), NOW), -2000);
  });

  it("returns null when the id is unknown", () => {
    assert.equal(closeManualTrade("nope", -1, NOW, file), null);
  });
});
