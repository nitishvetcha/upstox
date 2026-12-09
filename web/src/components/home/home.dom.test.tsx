// Home's live surfaces: the 5m lab status card (setup and empty states), the top market and quote-freshness strip,
// and the Research / Shadow section, which must stay collapsed (the swing card does not mount). Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LabStatusCard } from "./LabStatusCard.tsx";
import { MarketStatusStrip, quoteFreshnessText } from "./MarketStatusStrip.tsx";
import { ResearchShadowSection, SWING_RESEARCH_LABEL } from "./ResearchShadowSection.tsx";
import type { HomeLabStatus } from "../../lib/lab/homeStatus.ts";
import type { Analysis } from "../../lib/types.ts";

const setup: HomeLabStatus = {
  why: [],
  setups: [
    {
      id: "opp-1",
      label: "NIFTY 24500 CE",
      badge: "5m Candle · VWAP Engulfing",
      grade: "Grade A+ · 88/100",
      status: "OPEN",
      premiumEntry: 120.5,
      premiumStop: 108,
      premiumT1: 140,
      maxEntry: 131.4,
      netAtStop: -750,
      sizing: "2 lots · qty 150 · risk ₹1,500 of ₹2,000",
    },
  ],
};

const empty: HomeLabStatus = {
  setups: [],
  why: ["Why 0 setups right now · last scan 09:45 IST", "Candle 5m NIFTY: gate 3 of 6 failed"],
};

test("the lab card shows the working setup with its premium levels, max entry and post-tax net rupees at stop", () => {
  const html = renderToStaticMarkup(React.createElement(LabStatusCard, { status: setup }));
  assert.match(html, /1 working A\/A\+ setup/);
  assert.match(html, /NIFTY 24500 CE/);
  assert.match(html, /5m Candle · VWAP Engulfing/);
  assert.match(html, /Max entry<\/dt><dd[^>]*>₹131\.40<\/dd>/);
  assert.match(html, /Net ₹ at stop \(1 lot\)<\/dt><dd[^>]*>−₹750\.00<\/dd>/);
  assert.match(html, /href="\/opportunities"/);
});

test("the lab card explains an empty lane with the last scan and gate lines instead of a setup", () => {
  const html = renderToStaticMarkup(React.createElement(LabStatusCard, { status: empty }));
  assert.match(html, /No working A\/A\+ setup right now/);
  assert.match(html, /Why 0 setups right now · last scan 09:45 IST/);
  assert.match(html, /Candle 5m NIFTY: gate 3 of 6 failed/);
  assert.doesNotMatch(html, /Max entry/);
});

const analysis = (index: string, spot: number, prevClose: number, fetchedAt: string | null, regime = "RANGE") =>
  ({
    regime,
    snapshot: { index, spot, prevClose, sources: { market: { fetchedAt } } },
  }) as unknown as Analysis;

test("quote freshness reads Live for a fresh quote and Stale with a refresh warning past two minutes", () => {
  const now = new Date("2026-12-08T04:00:00.000Z");
  const fresh = quoteFreshnessText(new Date(now.getTime() - 5_000).toISOString(), now);
  assert.equal(fresh.stale, false);
  assert.match(fresh.text, /^Live: \d+s ago$/);

  const old = quoteFreshnessText(new Date(now.getTime() - 300_000).toISOString(), now);
  assert.equal(old.stale, true);
  assert.match(old.text, /^Stale: \d+s old\. Quotes are over two minutes old; refresh before acting\.$/);

  assert.equal(quoteFreshnessText(null, now).stale, true, "a missing quote time is never shown as live");
});

test("the market strip shows each index's spot, change and regime, and the freshness of the oldest quote", () => {
  const now = new Date("2026-12-08T04:00:00.000Z");
  const analyses = [
    analysis("nifty", 24500, 24400, new Date(now.getTime() - 5_000).toISOString(), "BULLISH"),
    analysis("banknifty", 52000, 52100, new Date(now.getTime() - 300_000).toISOString(), "RANGE"),
  ];
  const html = renderToStaticMarkup(React.createElement(MarketStatusStrip, { analyses, now }));
  assert.match(html, /NIFTY/);
  assert.match(html, /\+0\.41%/);
  assert.match(html, /BANKNIFTY/);
  assert.match(html, /-0\.19%/);
  assert.match(html, /role="status"[^>]*>Stale: /, "the older feed sets the warning");
});

test("the Research / Shadow section is badged and collapsed, and the swing card does not mount", () => {
  const html = renderToStaticMarkup(React.createElement(ResearchShadowSection));
  assert.ok(html.includes(SWING_RESEARCH_LABEL), "carries the RESEARCH ONLY badge");
  assert.equal(SWING_RESEARCH_LABEL, "RESEARCH ONLY · 2021–2026 PF 0.58");
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /10k Swing Pick/, "the swing card body is not rendered while collapsed");
});

// The Home lookup opens /long-term?symbol=X: the calculator must start with that symbol in its box.
test("the long-term calculator opens with the symbol from Home already in its box", async () => {
  const { LongTermTab } = await import("../LongTermTab.tsx");
  const html = renderToStaticMarkup(React.createElement(LongTermTab, { initialSymbol: "PRESTIGE" }));
  assert.match(html, /aria-label="Stock Symbol"[^>]*value="PRESTIGE"/);
  const bare = renderToStaticMarkup(React.createElement(LongTermTab, {}));
  assert.match(bare, /aria-label="Stock Symbol"[^>]*value=""/);
});
