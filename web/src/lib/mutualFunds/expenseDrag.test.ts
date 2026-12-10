// Direct vs Regular TER drag: the compounding formula, the null cases and the per-horizon rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { expenseDragRows, terDrag } from "./expenseDrag.ts";

const TER = { direct: 0.5, regular: 1.5, asOf: "2026-10" };

test("the regular value is the direct value times ((1 - regular) / (1 - direct)) to the power of the years", () => {
  const d = terDrag(200_000, 10, TER);
  assert.ok(d);
  const ratio = Math.pow((1 - 0.015) / (1 - 0.005), 10);
  assert.ok(Math.abs(d.regularValue - 200_000 * ratio) < 1e-6);
  assert.ok(Math.abs(d.dragRs - (200_000 - 200_000 * ratio)) < 1e-6);
  assert.ok(Math.abs(d.dragPct - (1 - ratio)) < 1e-12);
  assert.ok(d.dragRs > 0, "a higher regular TER costs money");
});

test("equal ratios give no drag", () => {
  const d = terDrag(100_000, 5, { direct: 0.5, regular: 0.5, asOf: "2026-10" });
  assert.equal(d?.dragRs, 0);
});

test("a missing ratio, a non-positive value or a non-positive horizon gives null, never a guessed drag", () => {
  assert.equal(terDrag(100_000, 5, null), null);
  assert.equal(terDrag(100_000, 5, { direct: null, regular: 1.5, asOf: "2026-10" }), null);
  assert.equal(terDrag(100_000, 5, { direct: 0.5, regular: null, asOf: "2026-10" }), null);
  assert.equal(terDrag(0, 5, TER), null);
  assert.equal(terDrag(100_000, 0, TER), null);
});

test("drag rows come one per horizon that has a direct lumpsum value, and a regular-plan NAV has none", () => {
  const gross = [
    { years: 1, lumpsum: { value: 110_000 } },
    { years: 3, lumpsum: null },
    { years: 5, lumpsum: { value: 180_000 } },
  ];
  const rows = expenseDragRows({ plan: "DIRECT", expenseRatio: TER, gross });
  assert.deepEqual(rows.map((r) => r.years), [1, 5]);
  assert.deepEqual(expenseDragRows({ plan: "REGULAR", expenseRatio: TER, gross }), []);
  assert.deepEqual(expenseDragRows({ plan: "DIRECT", expenseRatio: null, gross }), []);
});
