import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PaperTrade } from "../paperTypes.ts";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { atmRow } from "./premium.ts";
import {
  contractObservation, premiumLogPath, pruneObservations, PREMIUM_RETENTION_MS, tradeObservations, type PremiumObservation,
} from "./premiumObservations.ts";

const NOW = new Date("2026-10-05T04:00:00Z"); // 09:30 IST
const snapshot = mockSnapshotTradeInputs("nifty", NOW);
const row = atmRow(snapshot.chain, snapshot.spot)!;
const base = { source: "SIGNAL" as const, signalId: "opp-1", tradeId: null, profile: "lab-candle-5m", underlying: "NIFTY" };

// A lab trade carries its option leg and a strategyProfile. Fields the observation code does not read are cast away.
const trade = (over: Partial<PaperTrade> & { legs?: unknown[] } = {}) =>
  ({
    id: "t-lab",
    status: "OPEN",
    index: "nifty",
    strategyProfile: "lab-candle-5m",
    opportunityId: "opp-1",
    legs: [{ side: "BUY", type: "CE", instrumentKind: "OPTION", strike: row.strike, entryLtp: 100, currentPrice: 100 }],
    ...over,
  }) as unknown as PaperTrade;

describe("contractObservation", () => {
  it("records the bid, ask, ltp and spread of the one contract a signal would trade", () => {
    const obs = contractObservation(snapshot, row.strike, "CE", base, NOW);
    assert.ok(obs);
    assert.equal(obs.strike, row.strike);
    assert.equal(obs.optionType, "CE");
    assert.equal(obs.bid, row.call.bid);
    assert.equal(obs.ask, row.call.ask);
    assert.equal(obs.expiry, snapshot.expiry);
    assert.equal(obs.at, NOW.toISOString());
    assert.equal(obs.signalId, "opp-1");
  });

  it("returns null for a strike the chain does not carry, so no row is written", () => {
    assert.equal(contractObservation(snapshot, 1, "CE", base, NOW), null);
  });
});

describe("tradeObservations", () => {
  it("writes one TRADE row for an open lab trade on this underlying", () => {
    const rows = tradeObservations(snapshot, "nifty", [trade()], NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.source, "TRADE");
    assert.equal(rows[0]?.tradeId, "t-lab");
    assert.equal(rows[0]?.profile, "lab-candle-5m");
    assert.equal(rows[0]?.underlying, "NIFTY");
  });

  it("skips closed trades, exec-v1 trades and other underlyings", () => {
    const closed = trade({ status: "CLOSED" as PaperTrade["status"] });
    const exec = trade({ strategyProfile: undefined });
    const bank = trade({ index: "banknifty" });
    assert.deepEqual(tradeObservations(snapshot, "nifty", [closed, exec, bank], NOW), []);
  });
});

describe("pruneObservations", () => {
  let dir: string;
  let saved: string | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-obs-"));
    saved = process.env.LAB_PREMIUM_DIR;
    process.env.LAB_PREMIUM_DIR = dir;
  });
  after(() => {
    if (saved === undefined) delete process.env.LAB_PREMIUM_DIR;
    else process.env.LAB_PREMIUM_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps rows inside the 7-day window and drops older rows and torn lines", () => {
    const DAY = 24 * 60 * 60_000;
    const obsAgo = (ms: number): PremiumObservation => ({
      ...base, at: new Date(NOW.getTime() - ms).toISOString(), source: "SIGNAL", signalId: `s-${ms}`, tradeId: null,
      expiry: "2026-10-06", strike: 24000, optionType: "CE", bid: 1, ask: 1.1, ltp: 1.05, spreadPct: 9.52,
    });
    const file = premiumLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [JSON.stringify(obsAgo(PREMIUM_RETENTION_MS + 60_000)), JSON.stringify(obsAgo(DAY)), "{torn"];
    fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(""));
    pruneObservations(file, NOW);
    const kept = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as PremiumObservation);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.signalId, `s-${DAY}`);
  });
});
