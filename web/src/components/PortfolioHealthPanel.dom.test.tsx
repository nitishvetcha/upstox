// My Portfolio Health: rating badges, the research-only badge, the preset chips, and the fail-closed empty states.
import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { PortfolioHealthView, rowsForPreset, type PortfolioData, type PortfolioRow } from "./PortfolioHealthPanel.tsx";

const row = (over: Partial<PortfolioRow> = {}): PortfolioRow => ({
  symbol: "TCS", quantity: 2, avgPrice: 3500, ltp: 3600, ema200: 3400, rating: "HOLD", reasons: ["all clear"],
  presets: { FUNDAMENTALLY_STRONG: true, VOLUME_SHOCKER: false }, ...over,
});

const data = (rows: PortfolioRow[], over: Partial<PortfolioData> = {}): PortfolioData => ({
  source: "CSV", error: null, truncated: false, badge: "MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING",
  presets: [{ id: "ALL", label: "All" }, { id: "FUNDAMENTALLY_STRONG", label: "Fundamentally Strong (Low Debt / High ROE)" }],
  rows, ...over,
});

test("the research-only badge and the chips render", () => {
  const html = renderToStaticMarkup(<PortfolioHealthView data={data([row()])} />);
  assert.ok(html.includes("MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING"));
  assert.ok(html.includes("Fundamentally Strong (Low Debt / High ROE)"));
  assert.match(html, /aria-pressed="true"[^>]*>All</);
});

test("each rating shows its label and tone", () => {
  const html = renderToStaticMarkup(<PortfolioHealthView data={data([row({ symbol: "A", rating: "HOLD" }), row({ symbol: "B", rating: "WATCH" }), row({ symbol: "C", rating: "TRIM" })])} />);
  assert.ok(html.includes("🟢 HOLD / ACCUMULATE"));
  assert.ok(html.includes("🟡 WATCH / REVIEW"));
  assert.ok(html.includes("🔴 TRIM / EXIT"));
});

test("a stock with no rating reads NO RATING, never a green badge", () => {
  const html = renderToStaticMarkup(<PortfolioHealthView data={data([row({ rating: null, reasons: ["No Upstox connection"] })])} />);
  assert.ok(html.includes("NO RATING"));
  assert.ok(!html.includes("HOLD / ACCUMULATE"));
});

test("an unavailable source says so with the reason", () => {
  const html = renderToStaticMarkup(<PortfolioHealthView data={data([], { source: "UNAVAILABLE", error: "No Upstox connection and no holdings CSV" })} />);
  assert.ok(html.includes("unavailable"));
  assert.ok(html.includes("No Upstox connection and no holdings CSV"));
  assert.ok(html.includes("No holdings to rate."));
});

test("a preset shows only the rows it matched; a preset with no match says so", () => {
  const rows = [row({ symbol: "STRONG" }), row({ symbol: "WEAK", presets: { FUNDAMENTALLY_STRONG: false } }), row({ symbol: "NOPRESET", presets: null })];
  assert.deepEqual(rowsForPreset(rows, "ALL").map((r) => r.symbol), ["STRONG", "WEAK", "NOPRESET"]);
  assert.deepEqual(rowsForPreset(rows, "FUNDAMENTALLY_STRONG").map((r) => r.symbol), ["STRONG"], "unrated rows never match");
  const html = renderToStaticMarkup(<PortfolioHealthView data={data(rows)} activePreset="VOLUME_SHOCKER" />);
  assert.ok(html.includes("No held stock matches this preset."));
});
