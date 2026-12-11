// Overview summary: null-safe readiness, the alert status is never guessed, and the exec-v1.2 badge shows until activation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildOverviewSummary, readinessMetrics } from "./summary.ts";

const REQ = { minimumCompletedTrades: 250, minimumProfitFactor: 1.15, maximumDrawdownR: 15, minimumNetR: 0, minimumDistinctRegimes: 3 };

describe("readinessMetrics", () => {
  it("a null profit factor is unknown, not a pass", () => {
    const m = readinessMetrics({ completedTrades: 28, profitFactor: null, maxDrawdownR: 2, netR: 1, distinctRegimes: 1 }, REQ);
    assert.equal(m.find((x) => x.name === "Profit factor")?.pass, null);
    assert.equal(m.find((x) => x.name === "Completed trades")?.pass, false);
  });
  it("passes only when every bar is met", () => {
    const m = readinessMetrics({ completedTrades: 250, profitFactor: 1.2, maxDrawdownR: 10, netR: 5, distinctRegimes: 3 }, REQ);
    assert.ok(m.every((x) => x.pass === true));
  });
});

describe("buildOverviewSummary", () => {
  it("never reports a guessed alert status", () => {
    const s = buildOverviewSummary({ now: new Date("2026-12-11T08:00:00Z"), openPositions: 0, readiness: null });
    assert.equal(s.alertHealth, "NOT_INSTRUMENTED");
  });
  it("shows the exec-v1.2 badge before activation and drops it afterwards", () => {
    const before = buildOverviewSummary({ now: new Date("2026-12-11T08:00:00Z"), openPositions: 0, readiness: null });
    const after = buildOverviewSummary({ now: new Date("2026-12-12T08:00:00Z"), openPositions: 0, readiness: null });
    assert.equal(before.lanes.find((l) => l.lane === "exec-v1.2")?.versionBadge, "exec-v1.2 · activates 2026-12-12");
    assert.equal(after.lanes.find((l) => l.lane === "exec-v1.2")?.versionBadge, "exec-v1.2 · active");
    assert.equal(after.lanes.find((l) => l.lane === "lab/v3")?.versionBadge, null);
  });
});
