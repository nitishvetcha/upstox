import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleSwingScan, createDurableSwingMarkers, resetProcessSwingRuns, SWING_SCAN_DURABLE, type SwingRunMarkers } from "./swingScanHandler.ts";
import type { DurableIo } from "../../../../lib/services/durableState.ts";
import type { SwingScanResult } from "../../../../lib/stockV2/swingLiveScanner.ts";

const TOKEN = "test-scheduler-token";
const req = () => new Request("http://localhost/api/cron/swing-scan", { method: "POST", headers: { "x-scheduler-token": TOKEN } });
const pick: SwingScanResult = {
  status: "PICK", scannedAt: "", signalDate: "2026-11-30", universeCount: 1, qualifiedCount: 1,
  pick: {
    symbol: "BEL", setupType: "BREAKOUT", signalDate: "2026-11-30", referenceEntry: 300, qty: 33, capitalAllocated: 9900,
    score: 80, stopLoss: 286.5, stopPct: 4.5, target: 337.5, breakevenTrigger: 322.5, maxExitDate: "2026-12-21",
    rsVsNiftyPct: 1.2, volumeRatio: 1.5,
  } as never,
} as never;
const noSetupOutage: SwingScanResult = { status: "NO_SETUP", scannedAt: "", signalDate: "2026-11-30", universeCount: 0, qualifiedCount: 0, pick: null, reason: "Upstox token unavailable" } as never;

function durable(rows: Record<string, unknown> | "unreadable") {
  const state = { rows: rows === "unreadable" ? null : { ...rows }, writes: 0 };
  const io: DurableIo = {
    enabled: () => true,
    load: async (n) => (state.rows === null ? { ok: false } : { ok: true, value: state.rows[n] ?? null }),
    save: async (n, v) => { state.writes++; if (state.rows) state.rows[n] = v; return true; },
  };
  return { io, state };
}

function run(markers: SwingRunMarkers, scan: SwingScanResult, at: string, alerts: string[]) {
  return handleSwingScan(req(), {
    token: TOKEN,
    now: new Date(at),
    markers,
    scanFn: async () => scan,
    notifyFn: async (p: { symbol: string }) => { alerts.push(p.symbol); return { ok: true }; },
    wrapFn: async () => ({ ok: true }),
  } as never);
}

describe("swing scan runs once per IST date", () => {
  beforeEach(() => resetProcessSwingRuns());

  it("the second run on the same IST date is skipped, including after a process restart that keeps the durable marker", async () => {
    const d = durable({});
    const alerts: string[] = [];
    const markers = createDurableSwingMarkers(d.io);
    await run(markers, pick, "2026-11-30T10:10:00.000Z", alerts);
    const again = await run(markers, pick, "2026-11-30T10:15:00.000Z", alerts);
    assert.equal((await again.json()).status, "ALREADY_RAN_TODAY");

    resetProcessSwingRuns(); // simulated restart: in-process memory is gone, the durable copy remains
    const afterRestart = await run(createDurableSwingMarkers(d.io), pick, "2026-11-30T10:20:00.000Z", alerts);
    assert.equal((await afterRestart.json()).status, "ALREADY_RAN_TODAY");
    assert.deepEqual(alerts, ["BEL"]);
  });

  it("a new IST date runs again", async () => {
    const alerts: string[] = [];
    const markers = createDurableSwingMarkers(durable({}).io);
    await run(markers, pick, "2026-11-30T10:10:00.000Z", alerts);
    await run(markers, pick, "2026-12-01T10:10:00.000Z", alerts);
    assert.equal(alerts.length, 2);
  });

  it("a token outage is not marked, so the 15:45 backup can run the scan", async () => {
    const d = durable({});
    const alerts: string[] = [];
    const markers = createDurableSwingMarkers(d.io);
    await run(markers, noSetupOutage, "2026-11-30T10:10:00.000Z", alerts);
    assert.equal(d.state.writes, 0, "nothing is marked for an outage");
    const retry = await run(markers, pick, "2026-11-30T10:45:00.000Z", alerts);
    assert.equal((await retry.json()).status !== "ALREADY_RAN_TODAY", true);
    assert.deepEqual(alerts, ["BEL"]);
  });

  it("a market-regime no-trade is a completed verdict and is marked for the day", async () => {
    const noTrade = { ...noSetupOutage, reason: "NO_TRADE — Weak Market Regime (NIFTY 50 -1.1% on the day)" } as SwingScanResult;
    const alerts: string[] = [];
    const markers = createDurableSwingMarkers(durable({}).io);
    await run(markers, noTrade, "2026-11-30T10:10:00.000Z", alerts);
    const again = await run(markers, pick, "2026-11-30T10:45:00.000Z", alerts);
    assert.equal((await again.json()).status, "ALREADY_RAN_TODAY");
  });

  it("a pick Telegram did not deliver is not marked, so the 15:45 backup retries it", async () => {
    const d = durable({});
    const alerts: string[] = [];
    const markers = createDurableSwingMarkers(d.io);
    const refused = await handleSwingScan(req(), {
      token: TOKEN,
      now: new Date("2026-11-30T10:10:00.000Z"),
      markers,
      scanFn: async () => pick,
      notifyFn: async () => ({ ok: false }),
      wrapFn: async () => ({ ok: true }),
    } as never);
    assert.equal((await refused.json()).alertSent, false);
    assert.equal(d.state.writes, 0, "nothing is marked for an undelivered pick");
    const retry = await run(markers, pick, "2026-11-30T10:45:00.000Z", alerts);
    assert.notEqual((await retry.json()).status, "ALREADY_RAN_TODAY");
    assert.deepEqual(alerts, ["BEL"]);
  });

  it("an unreadable durable store never writes a marker blind and does not stop the scan", async () => {
    const d = durable("unreadable");
    const alerts: string[] = [];
    const markers = createDurableSwingMarkers(d.io);
    await run(markers, pick, "2026-11-30T10:10:00.000Z", alerts);
    assert.equal(d.state.writes, 0);
    assert.deepEqual(alerts, ["BEL"], "the scan still runs when the marker store is down");
  });

  it("keeps the marker list bounded to recent days", async () => {
    const d = durable({ [SWING_SCAN_DURABLE]: { days: Array.from({ length: 40 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`) } });
    await createDurableSwingMarkers(d.io).markRun("2026-11-30");
    const saved = d.state.rows![SWING_SCAN_DURABLE] as { days: string[] };
    assert.ok(saved.days.length <= 30);
    assert.ok(saved.days.includes("2026-11-30"));
  });
});
