// Component test for the lab intraday chart: option is the default pill for option picks, the toggle switches views, and the
// live fetch carries the option key. Empty bar sets keep lightweight-charts out of jsdom.
// Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";

const vc = new VirtualConsole();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/opportunities", virtualConsole: vc });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

const calls: string[] = [];
g.fetch = async (url: string) => {
  calls.push(url);
  return new Response(JSON.stringify({ available: true, reason: null, underlying: [], option: [] }), { status: 200, headers: { "content-type": "application/json" } });
};

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { LabIntradayChart } = await import("./LabIntradayChart.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

const props = {
  index: "BANKNIFTY",
  isStock: false,
  minutes: 5 as const,
  optionKey: "NSE_FO|64200",
  optionLabel: "BANKNIFTY 64200 PE",
  side: "SHORT" as const,
  markText: "A+ breakdown",
  signalTime: "2026-12-03T10:17:40+05:30",
  exitTime: null,
  underlyingBars: [],
  optionLevels: { entry: 852.4, stop: 810, trailStop: null, t1: 920 },
  underlyingLevels: { entry: 52100, stop: 52180, t1: 51900, orHigh: 52140, orLow: 51980 },
};

test("option is the default pill for an option pick; opening fetches the option key once; the toggle switches views", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(LabIntradayChart, props)); });

  const details = container.querySelector("details")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  const pills = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
  assert.equal(pills.length, 2);
  assert.equal(pills[0]!.textContent, "Option Chart (BANKNIFTY 64200 PE)");
  assert.equal(pills[0]!.getAttribute("aria-pressed"), "true");
  assert.equal(pills[1]!.textContent, "Underlying (BANKNIFTY)");
  assert.equal(pills[1]!.getAttribute("aria-pressed"), "false");

  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /index=BANKNIFTY/);
  assert.match(calls[0]!, /minutes=5/);
  assert.match(calls[0]!, /option=NSE_FO%7C64200|option=NSE_FO\|64200/);

  await act(async () => { pills[1]!.click(); });
  const after = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
  assert.equal(after[1]!.getAttribute("aria-pressed"), "true");
  assert.equal(after[0]!.getAttribute("aria-pressed"), "false");
  assert.equal(calls.length, 1, "switching views reuses the fetched bars");
});

test("a non-option pick shows no instrument toggle", async () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(LabIntradayChart, { ...props, optionKey: null, optionLevels: null })); });
  const details = container.querySelector("details")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
  });
  assert.equal(container.querySelectorAll("button").length, 0);
});
