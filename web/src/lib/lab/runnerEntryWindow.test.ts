// The scanner records an Option Runner setup only inside the entry window the paper engine applies at open
// (exec-v1.2: last entry 14:40 IST). Before this, a 14:45 signal was recorded as A+ and then refused at open.
process.env.EXEC_FILTER_VERSION = "exec-v1.2"; // read once when executionFilters.ts loads, so it is set before the imports below
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle, Snapshot } from "../types.ts";

const { collectLabOpportunities } = await import("./collector.ts");
const { LAB_RULES } = await import("./profiles.ts");
const { scanAfternoonRunner } = await import("./runner.ts");
const { mockSnapshotTradeInputs: mockSnapshot } = await import("../testFixtures/mockSnapshotTradeInputs.ts");

const DAILY = { priorHigh: 0, priorLow: 1e9, atr14: 0.01 };

// Same rising tape as optionsRunner.test.ts: its last (odd-count) bar is an up bar on double volume.
function tape(startIst: string, count: number): Candle[] {
  const start = Date.parse(`${startIst}+05:30`);
  let close = 100;
  return Array.from({ length: count }, (_, i) => {
    const open = close;
    close += i % 2 === 0 ? 0.6 : -0.3;
    return { timestamp: new Date(start + i * 5 * 60_000).toISOString(), open, high: Math.max(open, close) + 0.1, low: Math.min(open, close) - 0.1, close, volume: i === count - 1 ? 200 : 100 };
  });
}

async function run(bars: number) {
  const t = tape("2026-12-09T13:30:00", bars);
  const signal = scanAfternoonRunner(t, LAB_RULES["lab-options-runner"], DAILY).filter((s) => s.direction === "LONG").at(-1)!;
  const now = new Date(Date.parse(signal.signalTime) + 6 * 60_000);
  const saved: string[] = [];
  const result = await collectLabOpportunities({
    now: () => now,
    candles: async (index) => (index === "nifty" ? t : []),
    snapshot: async () => ({ ...mockSnapshot("nifty", now), expiry: "2026-12-15" }) as unknown as Snapshot,
    provenanceOk: () => true,
    dailyContext: () => DAILY,
    existing: () => [],
    save: (o) => { if (o.strategyProfile === "lab-options-runner") saved.push(o.id); },
  });
  return { saved, blocked: result.blocked, now };
}

describe("Option Runner entry window at collection (exec-v1.2)", () => {
  it("records a signal before 14:40 IST", async () => {
    const { saved, blocked } = await run(9);
    assert.ok(saved.length > 0, blocked.join(" | "));
  });
  it("does not record a signal after 14:40 IST, and says why", async () => {
    const { saved, blocked } = await run(19);
    assert.equal(saved.length, 0);
    assert.ok(blocked.some((b) => b.includes("lab-options-runner") && b.includes("last entry 14:40")), blocked.join(" | "));
  });
});
