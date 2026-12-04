// Component test for the readiness page: the Strategy Lab Comparison table renders from the report payload.
// Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";

const vc = new VirtualConsole();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/readiness", virtualConsole: vc });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: ReadinessPage } = await import("./page.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

const pause = () => new Promise((r) => setTimeout(r, 0));
const report = {
  generatedAt: "2026-12-04T00:00:00.000Z",
  requirements: { minimumCompletedTrades: 100, minimumProfitFactor: 1, maximumDrawdownR: 10 },
  strategies: [],
  labComparison: [
    {
      profile: "lab-candle-5m", label: "5m Candle Lab", rules: "5m bars · stop -25% · T1 +37.5% (1.5R) · trail to entry at +1R · time exit 25m",
      signals: 3, openTrades: 1, closedTrades: 2, costedTrades: 2, netR: 1, winRate: 0.5, profitFactor: 2, excluded: { still_open: 1 },
    },
    {
      profile: "lab-scalp-2m", label: "2m Scalp Lab", rules: "2m bars · stop -18% · T1 +22% (1.22R) · no trail · time exit 8m · spread <= 0.8% of LTP",
      signals: 0, openTrades: 0, closedTrades: 0, costedTrades: 0, netR: 0, winRate: null, profitFactor: null, excluded: {},
    },
  ],
  mcxContractHealth: [],
  disclaimer: "test disclaimer",
};

// The token banner also fetches on mount; only the readiness URL carries the report.
g.fetch = async (url: string | URL) => {
  const body = String(url).includes("/api/readiness/paper") ? report : {};
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
};

async function mount() {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(ReadinessPage)); });
  return { container, root };
}

async function settle() {
  await act(async () => { await pause(); await pause(); });
}

test("the Strategy Lab Comparison table renders one row per lab profile with its costed numbers", async () => {
  const { container, root } = await mount();
  await settle();
  assert.match(container.textContent ?? "", /Strategy Lab Comparison/);
  const rows = Array.from(container.querySelectorAll("tr")) as HTMLTableRowElement[];
  const cellsOf = (row: HTMLTableRowElement) => (Array.from(row.querySelectorAll("td")) as HTMLTableCellElement[]).map((td) => td.textContent);
  const candle = rows.find((tr) => cellsOf(tr)[0] === "lab-candle-5m");
  assert.ok(candle, "lab-candle-5m row is rendered");
  assert.deepEqual(cellsOf(candle), [
    "lab-candle-5m", "3", "1", "2", "2", "1.00", "50%", "2.00",
    "5m bars · stop -25% · T1 +37.5% (1.5R) · trail to entry at +1R · time exit 25m", "still_open 1",
  ]);
  const scalp = rows.find((tr) => cellsOf(tr)[0] === "lab-scalp-2m");
  assert.ok(scalp, "lab-scalp-2m row is rendered");
  assert.deepEqual(cellsOf(scalp), [
    "lab-scalp-2m", "0", "0", "0", "0", "0.00", "—", "—",
    "2m bars · stop -18% · T1 +22% (1.22R) · no trail · time exit 8m · spread <= 0.8% of LTP", "none",
  ]);
  await act(async () => root.unmount());
});
