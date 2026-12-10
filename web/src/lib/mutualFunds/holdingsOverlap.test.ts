// Pairwise holdings overlap: the 35% flag, the exact fail-closed reason, and ISIN matching across different names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HOLDINGS_UNAVAILABLE, holdingsOverlap, pairOverlap } from "./analytics.ts";

const h = (isin: string, name: string, weightPct: number) => ({ isin, name, weightPct });
const fund = (schemeCode: number, holdings: ReturnType<typeof h>[] | null) => ({ schemeCode, schemeName: `Fund ${schemeCode}`, holdings });

test("a pair whose shared weight is above 35% is flagged, and exactly 35% is not", () => {
  const big = pairOverlap(fund(1, [h("INE1", "A", 40)]), fund(2, [h("INE1", "A", 45)]));
  assert.deepEqual(big, { status: "AVAILABLE", overlapPct: 40, flagged: true });
  const edge = pairOverlap(fund(1, [h("INE1", "A", 35)]), fund(2, [h("INE1", "A", 60)]));
  assert.deepEqual(edge, { status: "AVAILABLE", overlapPct: 35, flagged: false });
});

test("a fund without holdings is unavailable with the exact reason, never 0%", () => {
  for (const r of [pairOverlap(fund(1, null), fund(2, [h("INE1", "A", 10)])), pairOverlap(fund(1, [h("INE1", "A", 10)]), fund(2, []))]) {
    assert.deepEqual(r, { status: "UNAVAILABLE", reason: HOLDINGS_UNAVAILABLE });
  }
  assert.equal(HOLDINGS_UNAVAILABLE, "Holdings data unavailable");
});

test("the same stock is matched on ISIN even when the names are written differently", () => {
  const r = pairOverlap(fund(1, [h("INE009A01021", "Infosys Ltd", 8)]), fund(2, [h("INE009A01021", "INFOSYS", 6)]));
  assert.deepEqual(r, { status: "AVAILABLE", overlapPct: 6, flagged: false });
});

test("holdings overlap checks every peer, skips the fund itself, and marks peers without holdings unavailable", () => {
  const target = fund(1, [h("INE1", "A", 40)]);
  const pool = [target, fund(2, [h("INE1", "A", 50)]), fund(3, null)];
  const rows = holdingsOverlap(target, pool);
  assert.deepEqual(rows.map((r) => r.schemeCode), [2, 3]);
  assert.equal(rows[0]!.result.status, "AVAILABLE");
  assert.deepEqual(rows[1]!.result, { status: "UNAVAILABLE", reason: HOLDINGS_UNAVAILABLE });
  const noTarget = holdingsOverlap(fund(9, null), pool);
  assert.ok(noTarget.every((r) => r.result.status === "UNAVAILABLE"));
});
