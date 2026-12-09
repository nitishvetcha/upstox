// Component test for the long-term tab. A pick's model estimate (direction, horizon bucket, labelled targets) and its
// conviction score render as separate, labelled things, and a snapshot saved before the model existed still renders.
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
const { LongTermTab } = await import("./LongTermTab.tsx");
const act = (React as unknown as { act: (f: () => Promise<void>) => Promise<void> }).act;

const pause = () => new Promise((r) => setTimeout(r, 0));

// A pick in the shape the recommendations API returns, with only what the card reads.
function pick(overrides: Record<string, unknown>) {
  return {
    symbol: "ACME", score: 72, verdict: "CORE_ACCUMULATE",
    horizon: { code: "H2", label: "6–12 Months (Positional)", reasons: [] },
    technicals: { ltp: 1000, sma50: 950, sma200: 900, high52w: 1100, low52w: 700, atr14: 20 },
    subscores: { fundamentals: 40, valuation: 30, technicals: 2 },
    valuation: { pe: 20, sectorPe: 25, pb: 3, sectorPb: 4, verdict: "FAIR" },
    plan: {
      capital: 25000, qty: 25, price: 1000, deliveryChargesRoundTripEst: 30,
      accumulationZone: { low: 960, high: 990 }, reviewLevel: 900, reviewLevelBasis: "200 DMA", reviewDate: "2027-03-05",
    },
    corporateActions: { upcoming: [] },
    dataQuality: { partial: false, missing: [] },
    ...overrides,
  };
}

// The numbers agree with the model: base = LTP + 3 ATR = 1060 (+6.0%), invalidation = LTP - 2 ATR = 960.
const increase = pick({
  model: {
    directionLabel: "Increase", horizon: { bucket: "6–12 months", basis: "ATR_DISTANCE" },
    targets: { conservative: 1040, base: 1060, invalidation: 960, expectedMovePct: 6 },
    basis: "Base is 3 ATR above price. Conservative is confirmed resistance when it sits inside that base, else 1.5 ATR. Invalidation is confirmed support within 3 ATR below price, else 2 ATR below.",
  },
});
const sideways = pick({
  symbol: "SIDE",
  model: {
    directionLabel: "Sideways-Hold", horizon: { bucket: "12–24 months", basis: "UNAVAILABLE" }, targets: null,
    basis: "Sideways-Hold: no directional target. The confirmed pivots mark the range to watch.",
  },
});
const legacy = pick({ symbol: "OLD", score: 60 }); // saved before the model existed: no model field

let picks: unknown[] = [];
g.fetch = async (url: string | URL) => {
  const body = String(url).includes("/api/long-term/recommendations")
    ? { snapshot: { weekKey: "2026-W49", generatedAt: "2026-12-04T10:00:00.000Z", status: "DONE", screened: 500, stage1Passed: 40, evaluated: picks.length, picks }, running: false }
    : { holdings: [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
};

async function mount() {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(LongTermTab)); });
  // The snapshot arrives through fetch and json(), so wait until the cards are on screen.
  for (let i = 0; i < 50 && container.querySelectorAll("article").length < picks.length; i++) {
    await act(async () => { await pause(); });
  }
  assert.equal(container.querySelectorAll("article").length, picks.length, "one card per pick");
  return { container, root };
}

const cards = (container: HTMLElement) => Array.from(container.querySelectorAll("article")) as HTMLElement[];
const spanTexts = (card: HTMLElement) => Array.from(card.querySelectorAll("span")).map((s) => s.textContent);
const labelledValues = (card: HTMLElement) =>
  Object.fromEntries(Array.from(card.querySelectorAll("dt")).map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));

test("a pick with a model shows its direction, labelled targets, and conviction as a ranking aid", async () => {
  picks = [increase];
  const { container, root } = await mount();
  const card = cards(container)[0];
  assert.ok(card, "one card is rendered");
  assert.ok(spanTexts(card).includes("Increase"), "direction badge");
  assert.ok(spanTexts(card).includes("6–12 months"), "the model horizon bucket is the one horizon shown");
  assert.doesNotMatch(card.textContent ?? "", /Holding horizon/, "no second, verdict-based horizon beside the model's");
  assert.doesNotMatch(card.textContent ?? "", /Insufficient history/, "a model with a measured horizon shows no default note");
  assert.match(card.querySelector("details")?.textContent ?? "", /Base is 3 ATR above price/, "how the levels are set sits behind a toggle");
  assert.match(card.textContent ?? "", /Model estimate from ATR and structural levels\. Not a forecast or a guarantee\./);
  assert.deepEqual(labelledValues(card), {
    "Conservative target": "₹1,040",
    "Base expected target": "₹1,060 (+6.0%)",
    "Downside invalidation": "₹960",
  });
  const conviction = card.querySelector('[title^="Ranking aid"]');
  assert.equal(conviction?.textContent, "Conviction 72/100");
  assert.equal(conviction?.getAttribute("title"), "Ranking aid from fundamentals, valuation and technicals. Not a probability of gain.");
  await act(async () => root.unmount());
});

test("a Sideways-Hold pick shows no target figures, and a snapshot saved before the model existed still renders", async () => {
  picks = [sideways, legacy];
  const { container, root } = await mount();
  const sidewaysCard = cards(container)[0];
  const legacyCard = cards(container)[1];
  assert.ok(sidewaysCard, "sideways card is rendered");
  assert.ok(legacyCard, "legacy card is rendered");
  assert.ok(spanTexts(sidewaysCard).includes("12–24 months"), "model horizon bucket");
  assert.deepEqual(labelledValues(sidewaysCard), {});
  assert.match(sidewaysCard.textContent ?? "", /Sideways-Hold: no directional target\./);
  const note = Array.from(sidewaysCard.querySelectorAll("p")).find((el) => el.textContent === "Insufficient history — default horizon");
  assert.ok(note, "an UNAVAILABLE horizon says it is the default");
  assert.match(note.className, /text-zinc-500/, "the note is muted");
  assert.equal(legacyCard.querySelector("h3")?.textContent, "OLD");
  assert.doesNotMatch(legacyCard.textContent ?? "", /Model estimate/);
  assert.equal(legacyCard.querySelectorAll("dt").length, 0);
  assert.match(legacyCard.textContent ?? "", /Holding horizon:/, "a snapshot without a model keeps its verdict horizon, its only one");
  await act(async () => root.unmount());
});

test("a pick shows its P/E repriced to the current price, the fundamentals as-of period, and the price basis", async () => {
  picks = [pick({
    symbol: "REPR",
    valuation: { pe: 20, sectorPe: 25, pb: 3, sectorPb: 4, verdict: "FAIR", peRepriced: 30, pbRepriced: 4.5, earningsYieldPct: 3.33, valuationBasis: "REPRICED_AT_CURRENT_PRICE", repricedFrom: { date: "2026-11-04", close: 100 } },
    plan: { capital: 25000, qty: 25, price: 150, priceSource: "LIVE_QUOTE", deliveryChargesRoundTripEst: 30, accumulationZone: { low: 960, high: 990 }, reviewLevel: 900, reviewLevelBasis: "200 DMA", reviewDate: "2027-03-05" },
    fundamentals: { asOf: "Mar 2026", fetchedAt: "2026-11-04T04:30:00.000Z", source: "Upstox fundamentals" },
  })];
  const { container, root } = await mount();
  const text = cards(container)[0]?.textContent ?? "";
  assert.match(text, /P\/E 30\.0 vs sector 25\.0/, "P/E shown is the repriced one");
  assert.match(text, /Earnings yield 3\.3%/);
  assert.match(text, /Repriced to ₹150 from the ₹100 close on 2026-11-04; served P\/E 20\.0\./, "the basis is stated");
  assert.match(text, /Fundamentals as of Mar 2026 · fetched 2026-11-04 · source: Upstox fundamentals · price: live quote/);
  await act(async () => root.unmount());
});

test("a pick without a recorded price basis says so instead of implying a live quote", async () => {
  picks = [pick({ symbol: "NOBASIS" })];
  const { container, root } = await mount();
  const text = cards(container)[0]?.textContent ?? "";
  assert.match(text, /Fundamentals as of — · fetched — · source: unavailable · price: price basis not recorded/);
  assert.match(text, /Multiples as served by the data source \(no price basis available\)\./);
  await act(async () => root.unmount());
});
