import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { mockSnapshotTradeInputs } from "../../lib/testFixtures/mockSnapshotTradeInputs.ts";
import { buildLabAnalysis } from "../../lib/lab/premium.ts";
import type { Snapshot } from "../../lib/types.ts";
import { profileOf } from "../../lib/lab/profiles.ts";

const NOW = new Date("2026-10-05T07:00:00Z");

function liveSnap(now: Date): Snapshot {
  const s = mockSnapshotTradeInputs("nifty", now) as unknown as Record<string, unknown>;
  const live = { source: "LIVE", provider: "UPSTOX", fetchedAt: now.toISOString(), lastTradeTime: now.toISOString() };
  const sources = s.sources as Record<string, unknown>;
  for (const k of Object.keys(sources)) sources[k] = live;
  if (s.breadth) (s.breadth as Record<string, unknown>).source = live;
  return s as unknown as Snapshot;
}

describe("PaperTrading section page profile isolation", () => {
  const root = path.join(process.cwd(), ".test-data", `section-pt-${randomUUID()}`);
  let SectionPage: typeof import("../../app/(dashboard)/[section]/page.tsx").default;

  before(async () => {
    fs.mkdirSync(root, { recursive: true });
    process.env.ACCOUNT_CAPITAL = "100000";
    process.env.PAPER_TRADES_DIR = path.join(root, "trades");
    process.env.PAPER_LEDGER_DB_PATH = path.join(root, "paper_ledger.db");
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    delete g.__upstoxPaperEngine;

    const { getPaperTradingEngine } = await import("../../lib/services/paperStore.ts");
    const base = liveSnap(NOW);
    const atmStrike = Math.round(base.spot / 50) * 50;
    const snap: Snapshot = {
      ...base,
      lotSize: 65,
      chain: base.chain.map((r) =>
        r.strike === atmStrike
          ? { ...r, call: { ...r.call, ltp: 100, bid: 99.8, ask: 100, instrumentKey: r.call.instrumentKey ?? "NSE_FO|SEC_CE" } }
          : r,
      ),
    };
    const engine = getPaperTradingEngine();
    const labAnalysis = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: atmStrike, optionType: "CE" }, NOW);
    const execAnalysis = {
      ...labAnalysis,
      plan: {
        ...labAnalysis.plan!,
        strategy: "Long Call" as const,
        credit: false,
        entry: 100,
        stop: 92,
        target1: 112,
        target2: 120,
        rr: 1.5,
        legs: [{ side: "BUY" as const, type: "CE" as const, strike: atmStrike, ltp: 100 }],
      },
    };
    assert.equal(engine.processRecommendation(execAnalysis, NOW).created, true);
    assert.equal(engine.processRecommendation(labAnalysis, NOW, undefined, { strategyProfile: "lab-candle-5m" }).created, true);
    SectionPage = (await import("../../app/(dashboard)/[section]/page.tsx")).default;
  });

  after(() => {
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    delete g.__upstoxPaperEngine;
    delete process.env.ACCOUNT_CAPITAL;
    delete process.env.PAPER_TRADES_DIR;
    delete process.env.PAPER_LEDGER_DB_PATH;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("defaults to exec-v1 (₹1,00,000) and supports ?profile=lab-candle-5m and ?profile=all", async () => {
    const defHtml = renderToStaticMarkup(await SectionPage({
      params: Promise.resolve({ section: "paper-trading" }),
      searchParams: Promise.resolve({}),
    }));
    assert.ok(defHtml.includes("1,00,000"));
    assert.ok(defHtml.includes("Open Positions (1)"));
    assert.ok(!defHtml.includes("5m Candle Lab</span>"));

    const labHtml = renderToStaticMarkup(await SectionPage({
      params: Promise.resolve({ section: "paper-trading" }),
      searchParams: Promise.resolve({ profile: "lab-candle-5m" }),
    }));
    assert.ok(labHtml.includes("5,00,000"));
    assert.ok(labHtml.includes("Open Positions (1)"));
    assert.ok(labHtml.includes("5m Candle Lab"));

    const allHtml = renderToStaticMarkup(await SectionPage({
      params: Promise.resolve({ section: "paper-trading" }),
      searchParams: Promise.resolve({ profile: "all" }),
    }));
    assert.ok(allHtml.includes("Open Positions (2)"));
  });

  it("shows the KPI strip labels and a closed trade's exit reason as a badge", async () => {
    const { getPaperTradingEngine } = await import("../../lib/services/paperStore.ts");
    const engine = getPaperTradingEngine();
    const lab = engine.getTrades().find((t) => profileOf(t) === "lab-candle-5m" && t.status === "OPEN");
    assert.ok(lab, "the seeded lab trade is open");
    engine.closeTrade(lab, "TARGET_HIT", undefined, NOW);

    const html = renderToStaticMarkup(await SectionPage({
      params: Promise.resolve({ section: "paper-trading" }),
      searchParams: Promise.resolve({ profile: "lab-candle-5m" }),
    }));
    for (const label of ["Capital", "Net P&amp;L", "Win rate", "Open risk", "Closed Trade History (1)"]) {
      assert.ok(html.includes(label), `"${label}" is shown`);
    }
    assert.ok(html.includes(">TARGET</span>"), "the closed trade shows its exit reason as a badge");
  });
});
