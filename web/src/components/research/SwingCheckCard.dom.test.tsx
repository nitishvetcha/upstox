// Component test for the swing check's post-tax output: Net ₹ at target and at stop, and the data-quality row.
// Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";

const vc = new VirtualConsole();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", virtualConsole: vc });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { SwingPostTaxNet, SwingDataQualityRow } = await import("./SwingCheckCard.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

const costs = { brokerage: 40, exchange: 0.5, sebi: 0.01, stt: 25, stamp: 3, dpCharge: 20, gst: 12.3, total: 100.81 };

async function render(el: unknown) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(el as never); });
  return { container, root };
}

test("post-tax output shows net ₹ at target and net ₹ risk at stop, with the cost breakdown", async () => {
  const { container, root } = await render(React.createElement(SwingPostTaxNet, {
    result: { qty: 10, estimatedTargetNetPnl: 412.5, estimatedStopNetPnl: -305.2, estimatedDeliveryCosts: costs },
  }));
  const text = container.textContent ?? "";
  assert.match(text, /Net ₹ Profit at Target/);
  assert.match(text, /\+₹412\.50/);
  assert.match(text, /Net ₹ Risk at Stop-Loss/);
  assert.match(text, /−₹305\.20/, "a loss shows a minus sign");
  assert.match(text, /Costs ₹100\.81 · brok ₹40\.00 · DP ₹20\.00 · STT ₹25\.00 · GST ₹12\.30/);
  await act(async () => root.unmount());
});

test("with no quantity the net figures show a dash, not a zero", async () => {
  const { container, root } = await render(React.createElement(SwingPostTaxNet, {
    result: { qty: 0, estimatedTargetNetPnl: 0, estimatedStopNetPnl: 0, estimatedDeliveryCosts: costs },
  }));
  assert.equal((container.textContent ?? "").match(/—/g)?.length, 2);
  assert.doesNotMatch(container.textContent ?? "", /Costs ₹/);
  await act(async () => root.unmount());
});

test("the data-quality row names a stale quote and a failed price-gap guard", async () => {
  const { container, root } = await render(React.createElement(SwingDataQualityRow, {
    dq: {
      quote: { status: "STALE", ageMinutes: 42, detail: "Quote is 42 min old while the market is open (limit 10 min)." },
      corporateActions: { source: "corporate-actions-validation.json", applied: 0, detail: "No verified split or bonus record applied." },
      unadjustedGap: { flagged: true, date: "2026-11-02", movePct: -50.3, detail: "Unadjusted price gap -50.3% on 2026-11-02." },
    },
  }));
  const text = container.textContent ?? "";
  assert.match(text, /Quote: STALE · Quote is 42 min old/);
  assert.match(text, /Price gap guard: FAILED · Unadjusted price gap -50\.3% on 2026-11-02\./);
  await act(async () => root.unmount());
});
