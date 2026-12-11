import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendIvCycle, atmIvOf, dailyAtmIv, ivpTelemetry, ivPercentile, IVP_MIN_SESSIONS, type IvCycleRecord } from "./ivHistory.ts";
import { chainSnapshotOf, type ChainSnapshotRow } from "../engine/opportunityEngine.ts";

const row = (strike: number, optionType: "CE" | "PE", iv: number | null, ivProvenance: string | null): ChainSnapshotRow => ({
  strike, optionType, bid: 90, ask: 110, ltp: 100, iv, delta: 0.5, theta: -5, gamma: 0.001, oi: 1000, volume: 500,
  ivProvenance, greeksProvenance: ivProvenance, quoteFetchedAt: "2026-12-10T05:00:00.000Z",
});

describe("option-chain IV history", () => {
  it("ATM IV uses only independently derived or verified IV: vendor-only IV is not history", () => {
    const rows = [row(22000, "CE", 14, "INDEPENDENTLY_DERIVED"), row(22000, "PE", 16, "VERIFIED")];
    assert.equal(atmIvOf(rows, 22000), 15);
    assert.equal(atmIvOf([row(22000, "CE", 14, "VENDOR_REPORTED_UNVERIFIED"), row(22000, "PE", null, null)], 22000), null);
    assert.equal(atmIvOf([row(21900, "CE", 14, "VERIFIED")], 22000), null, "no ATM row, no ATM IV");
  });

  it("IVP is null with a reason until enough prior sessions exist (fail closed)", () => {
    const few = Array.from({ length: IVP_MIN_SESSIONS - 1 }, (_, i) => ({ atmIv: 10 + i }));
    const r = ivPercentile(few, 15);
    assert.equal(r.value, null);
    assert.match(r.reason ?? "", /INSUFFICIENT_HISTORY: 19 of 20/);
    assert.equal(ivPercentile([], 15).value, null);
  });

  it("IVP is the share of prior sessions at or below today's ATM IV once history is sufficient", () => {
    const history = Array.from({ length: 20 }, (_, i) => ({ atmIv: 10 + i })); // 10..29
    const r = ivPercentile(history, 19.5);
    assert.equal(r.value, 50, "10 of 20 sessions are at or below 19.5");
    assert.equal(r.reason, null);
    assert.equal(ivPercentile(history, null).value, null, "no usable IV today: null, not a percentile");
  });

  it("persists cycles per index and day, then reads one median ATM IV per prior session", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iv-"));
    const base = { index: "NIFTY", spot: 22000, atmStrike: 22000, rows: [] as ChainSnapshotRow[] };
    const rec = (day: string, atmIv: number | null, at: string): IvCycleRecord => ({ ...base, at, day, atmIv });
    appendIvCycle(dir, rec("2026-12-07", 12, "2026-12-07T05:00:00Z"));
    appendIvCycle(dir, rec("2026-12-07", 16, "2026-12-07T05:01:00Z"));
    appendIvCycle(dir, rec("2026-12-07", 14, "2026-12-07T05:02:00Z"));
    appendIvCycle(dir, rec("2026-12-08", null, "2026-12-08T05:00:00Z"));
    appendIvCycle(dir, rec("2026-12-10", 30, "2026-12-10T05:00:00Z")); // today: excluded from history
    const series = dailyAtmIv(dir, "NIFTY", "2026-12-10");
    assert.deepEqual(series, [{ day: "2026-12-07", atmIv: 14 }]);
    assert.deepEqual(dailyAtmIv(dir, "BANKNIFTY", "2026-12-10"), []);
  });
});

describe("engine chain snapshot", () => {
  it("keeps the 15 strikes nearest ATM (ATM±7, the pre-warm window), both sides, each stamped with its quote fetch time", () => {
    const quote = (iv: number) => ({ ltp: 100, bid: 99, ask: 101, oi: 5000, chgOi: null, volume: 800, iv, delta: 0.5, theta: -3, gamma: 0.002, ivProvenance: "VERIFIED", greeksProvenance: "VERIFIED", instrumentKey: "k" });
    const chain = Array.from({ length: 40 }, (_, i) => ({ strike: 21000 + i * 50, call: quote(14), put: quote(15) }));
    const snap = { chain } as unknown as Parameters<typeof chainSnapshotOf>[0];
    const rows = chainSnapshotOf(snap, 22000, "2026-12-10T05:00:00.000Z");
    assert.equal(rows.length, 30);
    assert.deepEqual([...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b), [21650, 21700, 21750, 21800, 21850, 21900, 21950, 22000, 22050, 22100, 22150, 22200, 22250, 22300, 22350]);
    assert.ok(rows.every((r) => r.quoteFetchedAt === "2026-12-10T05:00:00.000Z"));
    assert.equal(rows.filter((r) => r.optionType === "PE").length, 15);
    assert.equal(atmIvOf(rows, 22000), 14.5, "ATM IV is the mean of the verified call and put");
  });
});

describe("IVP warm-up telemetry", () => {
  it("shows sessions collected out of 20, and the percentile only once 20 prior sessions exist", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ivp-"));
    const base = { index: "NIFTY", spot: 22000, atmStrike: 22000, rows: [] as ChainSnapshotRow[] };
    for (let i = 1; i <= 3; i++) appendIvCycle(dir, { ...base, at: `2026-12-0${i}T05:00:00Z`, day: `2026-12-0${i}`, atmIv: 10 + i });
    appendIvCycle(dir, { ...base, at: "2026-12-10T05:00:00Z", day: "2026-12-10", atmIv: 12.5 });
    const [nifty, sensex] = ivpTelemetry(dir, "2026-12-10", ["NIFTY", "SENSEX"]);
    assert.equal(nifty!.sessionsCollected, 3);
    assert.equal(nifty!.required, 20);
    assert.equal(nifty!.currentAtmIv, 12.5);
    assert.equal(nifty!.ivp, null);
    assert.match(nifty!.reason ?? "", /3 of 20 sessions/);
    assert.equal(sensex!.sessionsCollected, 0);
    assert.equal(sensex!.currentAtmIv, null);
  });
});
