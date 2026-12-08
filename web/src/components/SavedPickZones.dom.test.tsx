// Component test for the saved-pick controls and header totals: Archive vs Re-open, the Chart toggle, and the ₹/R strip.
// Run with: npm run test:dom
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
const { PickControls } = await import("./SavedPickZones.tsx");
const { PickTotalsStrip } = await import("./SavedPickTotals.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

const edit = {
  entry: "", qty: "", entryDate: "", setEntry: () => {}, setQty: () => {}, setEntryDate: () => {},
  saving: false, onStart: () => {}, onSave: () => {}, onCancel: () => {},
};

async function render(el: unknown) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(el as never);
  });
  return container;
}

const buttonByLabel = (c: HTMLElement, label: string) => Array.from(c.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

test("an active pick offers Archive; clicking it calls the handler", async () => {
  let archived = 0;
  const c = await render(React.createElement(PickControls, {
    p: { id: "p1", instrument: "RELIANCE" }, calculatorOpen: false, edit, onToggleCalculator: () => {}, onDelete: () => {},
    isArchived: false, canArchive: true, onArchiveToggle: () => { archived++; }, chartOpen: false, onToggleChart: () => {},
  }));
  const btn = buttonByLabel(c, "Archive");
  assert.ok(btn, "Archive button is present");
  await act(async () => { btn!.click(); });
  assert.equal(archived, 1);
});

test("an archived pick offers Re-open, not Archive", async () => {
  const c = await render(React.createElement(PickControls, {
    p: { id: "p1", instrument: "RELIANCE" }, calculatorOpen: false, edit, onToggleCalculator: () => {}, onDelete: () => {},
    isArchived: true, canArchive: true, onArchiveToggle: () => {}, chartOpen: false, onToggleChart: () => {},
  }));
  assert.ok(buttonByLabel(c, "Re-open"));
  assert.equal(buttonByLabel(c, "Archive"), undefined);
});

test("a pick closed by time gets no Archive button (it is archived already)", async () => {
  const c = await render(React.createElement(PickControls, {
    p: { id: "p1", instrument: "RELIANCE" }, calculatorOpen: false, edit, onToggleCalculator: () => {}, onDelete: () => {},
    isArchived: false, canArchive: false, onArchiveToggle: () => {}, chartOpen: false, onToggleChart: () => {},
  }));
  assert.equal(buttonByLabel(c, "Archive"), undefined);
  assert.equal(buttonByLabel(c, "Re-open"), undefined);
});

test("the Chart toggle reports its state and calls the handler", async () => {
  let toggled = 0;
  const c = await render(React.createElement(PickControls, {
    p: { id: "p1", instrument: "RELIANCE" }, calculatorOpen: false, edit, onToggleCalculator: () => {}, onDelete: () => {},
    isArchived: false, canArchive: true, onArchiveToggle: () => {}, chartOpen: false, onToggleChart: () => { toggled++; },
  }));
  const btn = buttonByLabel(c, "▼ Chart");
  assert.ok(btn);
  assert.equal(btn!.getAttribute("aria-expanded"), "false");
  await act(async () => { btn!.click(); });
  assert.equal(toggled, 1);
});

test("the totals strip shows gross ₹, net ₹ and total R, with a dash when there is no figure", async () => {
  const c = await render(React.createElement(PickTotalsStrip, {
    totals: { gross: 1250.5, net: -25, netPriced: 1, totalR: 0.5, rPriced: 2 }, count: 3,
  }));
  assert.equal(c.querySelector("[data-testid='total-gross']")!.textContent, "+₹1,250.5");
  assert.equal(c.querySelector("[data-testid='total-net']")!.textContent, "−₹25");
  assert.equal(c.querySelector("[data-testid='total-r']")!.textContent, "+0.50R");
  assert.match(c.textContent ?? "", /3 active picks/);

  const empty = await render(React.createElement(PickTotalsStrip, {
    totals: { gross: null, net: null, netPriced: 0, totalR: null, rPriced: 0 }, count: 1,
  }));
  assert.equal(empty.querySelector("[data-testid='total-r']")!.textContent, "—");
  assert.match(empty.textContent ?? "", /1 active pick(?!s)/);
});
