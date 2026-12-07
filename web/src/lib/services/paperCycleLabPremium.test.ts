// The paper cycle's option-premium hook: one row per open lab leg, written to the local observation file only. It must never
// change the ledger, and the file must stay inside its retention window and row cap.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PaperTrade } from "../paperTypes.ts";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { atmRow } from "../lab/premium.ts";
import { PREMIUM_MAX_ROWS, PREMIUM_RETENTION_MS, premiumLogPath, type PremiumObservation } from "../lab/premiumObservations.ts";
import { observeLabTradePremiums } from "./paperCycle.ts";

const NOW = new Date("2026-10-05T04:00:00Z"); // 09:30 IST
const snapshot = mockSnapshotTradeInputs("nifty", NOW);
const strike = atmRow(snapshot.chain, snapshot.spot)!.strike;
const HOUR = 60 * 60_000;

function labTrade(over: Partial<PaperTrade> = {}): PaperTrade {
  return {
    id: "t-lab",
    status: "OPEN",
    index: "nifty",
    strategyProfile: "lab-candle-5m",
    opportunityId: "opp-1",
    legs: [{ side: "BUY", type: "CE", instrumentKind: "OPTION", strike, entryLtp: 100, entryFillPrice: 100, entryFillSource: "ASK", currentPrice: 100, exitPrice: null }],
    ...over,
  } as unknown as PaperTrade;
}

describe("paperCycle lab premium hook", () => {
  let dir: string;
  let saved: string | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cycle-premium-"));
    saved = process.env.LAB_PREMIUM_DIR;
    process.env.LAB_PREMIUM_DIR = dir;
  });
  after(() => {
    if (saved === undefined) delete process.env.LAB_PREMIUM_DIR;
    else process.env.LAB_PREMIUM_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes one TRADE row for an open lab leg and leaves the trade object untouched", () => {
    fs.rmSync(premiumLogPath(), { force: true });
    const trades = [labTrade()];
    const before = JSON.stringify(trades);
    observeLabTradePremiums(snapshot, "nifty", trades, NOW);
    const rows = fs.readFileSync(premiumLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as PremiumObservation);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.source, "TRADE");
    assert.equal(rows[0]?.tradeId, "t-lab");
    assert.equal(rows[0]?.strike, strike);
    assert.equal(JSON.stringify(trades), before, "observing a trade never changes the ledger record");
  });

  it("writes nothing for exec-v1 trades, so an exec-only cycle creates no file", () => {
    fs.rmSync(premiumLogPath(), { force: true });
    const exec = labTrade({ strategyProfile: undefined, id: "t-exec" });
    observeLabTradePremiums(snapshot, "nifty", [exec], NOW);
    assert.equal(fs.existsSync(premiumLogPath()), false);
  });

  it("drops rows older than the 7-day window when the hourly prune is due", () => {
    fs.mkdirSync(path.dirname(premiumLogPath()), { recursive: true });
    const row = (at: number): string => JSON.stringify({ at: new Date(at).toISOString(), source: "TRADE", tradeId: `row-${at}` });
    const later = new Date(NOW.getTime() + 3 * HOUR);
    const recentAt = later.getTime() - 24 * HOUR;
    const oldAt = later.getTime() - PREMIUM_RETENTION_MS - HOUR;
    fs.writeFileSync(premiumLogPath(), `${row(oldAt)}\n${row(recentAt)}\n`);
    observeLabTradePremiums(snapshot, "nifty", [labTrade()], later);
    const kept = fs.readFileSync(premiumLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as PremiumObservation);
    assert.deepEqual(kept.map((r) => r.tradeId), [`row-${recentAt}`, "t-lab"], "the 8-day-old row is gone; the recent row and the new row remain");
    assert.ok(kept.every((r) => Date.parse(r.at) >= later.getTime() - PREMIUM_RETENTION_MS));
  });

  it("never holds more than the row cap, keeping the newest rows", () => {
    const later = new Date(NOW.getTime() + 6 * HOUR);
    const stamp = new Date(later.getTime() - HOUR).toISOString();
    const lines = Array.from({ length: PREMIUM_MAX_ROWS + 5 }, (_, i) => JSON.stringify({ at: stamp, source: "TRADE", tradeId: `r-${i}` }));
    fs.writeFileSync(premiumLogPath(), `${lines.join("\n")}\n`);
    observeLabTradePremiums(snapshot, "nifty", [labTrade({ id: "t-newest" })], later);
    const kept = fs.readFileSync(premiumLogPath(), "utf8").trim().split("\n");
    assert.equal(kept.length, PREMIUM_MAX_ROWS);
    assert.equal((JSON.parse(kept[kept.length - 1]!) as PremiumObservation).tradeId, "t-newest", "the newest row is kept");
  });
});
