// Interactive test for the investment plan builder: editing a plan's amount, adding a third plan, and adding and removing
// an extra top-up. The server call is mocked, and its answer follows the plans it receives. Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/mutual-funds", virtualConsole: new VirtualConsole() });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { SipLumpsumPanel } = await import("./SipLumpsumPanel.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

type Plan = { id: string; type: string; lumpsumAmount?: number; sipAmount?: number; topUps?: unknown[] };
const requests: Plan[][] = [];

// Fake server: invested is the lumpsum, or 12 instalments a year. Final value is 10% above invested.
g.fetch = async (_url: string, init: { body: string }) => {
  const { scenarios } = JSON.parse(init.body) as { scenarios: Plan[] };
  requests.push(scenarios);
  const results = Object.fromEntries(scenarios.map((s) => [
    s.id,
    Object.fromEntries([1, 3, 5, 10].map((y) => {
      const invested = s.lumpsumAmount ?? (s.sipAmount ?? 0) * 12 * y;
      return [y, { startDate: "2020-01-01", endDate: "2021-01-01", invested, finalValue: invested * 1.1, gain: invested * 0.1, gainPct: 0.1, xirr: 0.1, installmentsCount: 1 }];
    })),
  ]));
  return new Response(JSON.stringify({ schemeName: "Fund", horizons: [1, 3, 5, 10], results }), { status: 200, headers: { "content-type": "application/json" } });
};

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 350)); await new Promise((r) => setTimeout(r, 10)); });

function mount() {
  const el = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(el);
  const root = createRoot(el);
  return { el, root };
}

const buttons = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].filter((b) => b.textContent?.trim() === text);

// React tracks controlled values, so set through the native setter and then fire the event React listens for.
function change(el: Element, value: string) {
  const isSelect = el.tagName === "SELECT";
  const proto = isSelect ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event(isSelect ? "change" : "input", { bubbles: true }));
}

const click = (b: HTMLButtonElement | undefined) => act(async () => { b!.click(); });
const lastRequest = () => requests[requests.length - 1]!;

test("editing a plan's amount sends the new amount, and the horizon table follows the answer", async () => {
  requests.length = 0;
  const { el, root } = mount();
  await act(async () => { root.render(React.createElement(SipLumpsumPanel, { code: 122639, fundName: "Fund", cagr3y: 0.18 })); });
  await settle();
  assert.equal(lastRequest()[1]!.sipAmount, 10000);
  assert.match(el.textContent ?? "", /₹1,20,000/); // 10,000 a month for one year

  await click(buttons(el, "Edit")[1]);
  await act(async () => { change(el.querySelector('input[aria-label="Amount"]')!, "5000"); });
  await settle();
  assert.equal(lastRequest()[1]!.sipAmount, 5000);
  assert.match(el.textContent ?? "", /₹60,000/);
  await act(async () => { root.unmount(); });
});

test("a third plan can be added, the grid marks the highest corpus, and the add button goes at three", async () => {
  requests.length = 0;
  const { el, root } = mount();
  await act(async () => { root.render(React.createElement(SipLumpsumPanel, { code: 122639, fundName: "Fund", cagr3y: null })); });
  await settle();
  await click(buttons(el, "+ Add Plan")[0]);
  await settle();
  assert.equal(lastRequest().length, 3);
  assert.equal(buttons(el, "+ Add Plan").length, 0);
  assert.match(el.textContent ?? "", /Highest corpus/);
  await act(async () => { root.unmount(); });
});

test("an extra top-up can be added and removed, and each change is sent with the plan", async () => {
  requests.length = 0;
  const { el, root } = mount();
  await act(async () => { root.render(React.createElement(SipLumpsumPanel, { code: 122639, fundName: "Fund", cagr3y: null })); });
  await settle();
  await click(buttons(el, "Edit")[1]);
  await act(async () => { change(el.querySelector('select[aria-label="Plan type"]')!, "SIP_WITH_TOPUP"); });
  await click(buttons(el, "+ Add top-up")[0]);
  await settle();
  assert.equal((lastRequest()[1]!.topUps ?? []).length, 1);
  assert.ok(el.querySelector('input[aria-label="Top-up amount"]'));

  await click(el.querySelector('button[aria-label="Remove top-up"]') as HTMLButtonElement);
  await settle();
  assert.equal((lastRequest()[1]!.topUps ?? []).length, 0);
  assert.equal(el.querySelector('input[aria-label="Top-up amount"]'), null);
  await act(async () => { root.unmount(); });
});
