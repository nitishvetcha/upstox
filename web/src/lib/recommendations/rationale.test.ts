import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rationaleLine } from "./rationale.ts";

const full = { conviction: "A+", fill: "Prime", spreadPct: 0.84, quoteAgeMs: 1200, netRr: 1.94, dte: 3, rvol: 2.5, trendAligned: true };

describe("rationaleLine", () => {
  it("renders every fact on one line in a fixed order", () => {
    assert.equal(
      rationaleLine(full),
      "Rationale: A+ setup · trend aligned · RVOL 2.50x · DTE 3 · spread 0.84% · quote 1.2s (Prime fill) · post-tax R:R 1.94",
    );
  });

  it("missing facts read n/a, never a guess", () => {
    const line = rationaleLine({ conviction: null, fill: null, spreadPct: null, quoteAgeMs: null, netRr: null, dte: null, rvol: null, trendAligned: null });
    assert.equal(line, "Rationale: UNGRADED setup · trend n/a · RVOL n/a · DTE n/a · spread n/a · quote n/a (n/a fill) · post-tax R:R n/a");
  });

  it("a counter-trend setup says so", () => {
    assert.ok(rationaleLine({ ...full, trendAligned: false }).includes("trend against"));
  });

  it("is one line", () => {
    assert.ok(!rationaleLine(full).includes("\n"));
  });
});

describe("tradingDaysUntil", () => {
  it("counts trading days after today up to the expiry, skipping weekends", async () => {
    const { tradingDaysUntil } = await import("./rationale.ts");
    // 2026-12-11 is a Friday: Mon 14, Tue 15, Wed 16 are trading days
    assert.equal(tradingDaysUntil("2026-12-11", "2026-12-16"), 3);
    assert.equal(tradingDaysUntil("2026-12-11", "2026-12-11"), 0);
  });
});
