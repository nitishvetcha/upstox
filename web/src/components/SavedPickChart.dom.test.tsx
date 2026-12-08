// SavedPickChart for option picks: the chart asks the intraday route with the underlying and the contract key, and a pick saved
// without its key shows the no-chart note instead of fetching. Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";

const vc = new VirtualConsole();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/saved-picks", virtualConsole: vc });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { SavedPickChart } = await import("./SavedPickChart.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

const pause = () => new Promise((r) => setTimeout(r, 0));
const optionPick = {
  instrument: "NIFTY 2026-12-10 24500 CE", instrumentType: "INDEX_OPTION" as const, instrumentKey: "NSE_FO|35123", note: "",
  savedAt: "2026-12-08T04:00:00.000Z", entryDate: null, direction: "LONG" as const, entry: 120, stopLoss: 96, targets: [168],
};

async function mount(pick: Parameters<typeof SavedPickChart>[0]["pick"]) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(SavedPickChart, { pick })); });
  return { container, root };
}

test("an option pick with its contract key fetches the option premium feed", async () => {
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ available: false, reason: "test" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const { container, root } = await mount(optionPick);
    await act(async () => { await pause(); });
    assert.deepEqual(requested, ["/api/intraday-chart?index=NIFTY&option=NSE_FO%7C35123&minutes=5"]);
    assert.match(container.textContent ?? "", /Live bars are not available right now\./);
    await act(async () => root.unmount());
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an option pick saved before its key was stored shows the no-chart note and fetches nothing", async () => {
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    requested.push(String(url));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const { container, root } = await mount({ ...optionPick, instrumentKey: null });
    await act(async () => { await pause(); });
    assert.deepEqual(requested, []);
    assert.match(container.textContent ?? "", /No chart for this pick: it was saved before its contract key was stored/);
    await act(async () => root.unmount());
  } finally {
    globalThis.fetch = realFetch;
  }
});
