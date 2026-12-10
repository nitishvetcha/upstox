// Manual execution figures: large rupee values stay on one line, two columns until xl and four from xl.
// Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { ManualExecutionMetrics } from "./ManualExecutionMetrics.tsx";

test("(c) large ₹ values render whole, on one unbroken line, in a 2 / xl:4 column grid", () => {
  const items = [
    { label: "Max entry (≥1.5× net R:R)", value: "₹3,707" },
    { label: "Live LTP vs max", value: "₹3,575 vs ₹3,707" },
    { label: "Net ₹ at target 1 (1 lot)", value: "+₹9,24,128" },
    { label: "Net ₹ at stop (1 lot)", value: "−₹1,89,017" },
  ];
  const doc = new JSDOM(renderToStaticMarkup(React.createElement(ManualExecutionMetrics, { items }))).window.document;
  const grid = doc.querySelector('[data-testid="manual-execution-metrics"]')!;
  const cls: string[] = grid.className.split(/\s+/);
  assert.ok(cls.includes("grid-cols-2") && cls.includes("xl:grid-cols-4"), grid.className);
  assert.ok(!cls.some((c) => c.startsWith("sm:grid-cols")), "no 4-column row at narrow widths");
  const values = Array.from(grid.children as HTMLCollection).map((cell: Element) => cell.children[1]!);
  assert.deepEqual(values.map((v) => v.textContent), items.map((i) => i.value));
  for (const v of values) {
    const c = v.className.split(/\s+/);
    assert.ok(c.includes("whitespace-nowrap") && c.includes("tabular-nums"), v.className);
    assert.equal(v.getAttribute("style"), null, "no overflow-wrap:anywhere (it broke values per character)");
  }
});
