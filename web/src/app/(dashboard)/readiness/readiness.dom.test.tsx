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
  strategies: [{
    strategy: "EXEC_V1", verdict: "HOLD", completedTrades: 12, netR: -0.5, profitFactor: null, maxDrawdownR: 2.25,
    distinctRegimes: ["BULLISH"], costedLedgerRecords: 12, quarantinedTrades: 0, excludedRecords: 3,
    blockers: ["Needs 100 costed trades (12 so far)"], exclusionReasons: { still_open: 3 },
    setups: [{ setup: "ORB", completedTrades: 5, netR: 0.4, profitFactor: 1.2, status: "WATCH_ONLY" }],
    nextRequirement: "Collect 88 more costed trades before judging the profit factor.",
  }],
  labComparison: [
    {
      profile: "lab-candle-5m", label: "5m Candle Lab", rules: "5m bars · stop -25% · T1 +37.5% (1.5R) · trail to entry at +1R · time exit 25m",
      signals: 3, openTrades: 1, closedTrades: 2, costedTrades: 2, netR: 1, winRate: 0.5, profitFactor: 2, excluded: { still_open: 1 }, avgR: 0.5, verdict: "Too few trades to judge (2 of 20)",
    },
    {
      profile: "lab-scalp-2m", label: "2m Scalp Lab", rules: "2m bars · stop -18% · T1 +22% (1.22R) · no trail · time exit 8m · spread <= 0.8% of LTP",
      signals: 0, openTrades: 0, closedTrades: 0, costedTrades: 0, netR: 0, winRate: null, profitFactor: null, excluded: {}, avgR: null, verdict: "Too few trades to judge (0 of 20)",
    },
  ],
  mcxContractHealth: [],
  disclaimer: "test disclaimer",
};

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
  const candle = rows.find((tr) => cellsOf(tr)[0] === "5m Candle Lab");
  assert.ok(candle, "the 5m Candle Lab row is rendered");
  assert.deepEqual(cellsOf(candle), [
    "5m Candle Lab", "Too few trades to judge (2 of 20)", "3", "1", "2", "2", "1.00", "0.50", "50%", "2.00",
    "5m bars · stop -25% · T1 +37.5% (1.5R) · trail to entry at +1R · time exit 25m", "still_open 1",
  ]);
  const scalp = rows.find((tr) => cellsOf(tr)[0] === "2m Scalp Lab");
  assert.ok(scalp, "the 2m Scalp Lab row is rendered");
  assert.deepEqual(cellsOf(scalp), [
    "2m Scalp Lab", "Too few trades to judge (0 of 20)", "0", "0", "0", "0", "0.00", "—", "—", "—",
    "2m bars · stop -18% · T1 +22% (1.22R) · no trail · time exit 8m · spread <= 0.8% of LTP", "none",
  ]);
  await act(async () => root.unmount());
});

test("an exec-v1 card keeps its ledger detail behind a toggle and shows no NaN, undefined, null or Infinity", async () => {
  const { container, root } = await mount();
  await settle();
  const card = (Array.from(container.querySelectorAll("article")) as HTMLElement[]).find((a) => a.querySelector("h2")?.textContent === "EXEC V1");
  assert.ok(card, "the exec-v1 card is rendered");
  assert.match(card.textContent ?? "", /Needs 100 costed trades \(12 so far\)/, "the blocker stays visible");
  assert.match(card.textContent ?? "", /Collect 88 more costed trades/, "the next requirement stays visible");
  assert.equal(card.querySelector("dd")?.textContent, "12", "the trade count is the first figure");
  const detail = card.querySelector("details");
  assert.ok(detail, "the ledger detail sits behind a toggle");
  assert.match(detail.textContent ?? "", /Drawdown 2\.25R/);
  assert.doesNotMatch(container.textContent ?? "", /NaN|undefined|null|Infinity/, "a missing profit factor reads as a dash");
  await act(async () => root.unmount());
});

test("a strategy with 3 costed trades in quarantine shows that progress, keeps the 30-per-setup and 250-trade gates, and shows the entry strip", async () => {
  const quarantined = {
    ...report,
    requirements: { minimumCompletedTrades: 250, minimumProfitFactor: 1.15, maximumDrawdownR: 15, setupQuarantineTrades: 30 },
    gate: { entries: "ACTIVE", eventRisk: "NONE", line: "Exec-V1 entries: ACTIVE (EQUITY + MCX) · Event risk: NONE" },
    labComparison: [],
    strategies: [{
      strategy: "EXEC_V1", verdict: "INSUFFICIENT_EVIDENCE", completedTrades: 0, netR: 0.6, profitFactor: 1.5, maxDrawdownR: 0.4,
      distinctRegimes: [], costedLedgerRecords: 3, quarantinedTrades: 3, excludedRecords: 0, blockers: ["3 verified outcome(s) remain in the 30-trade setup quarantine", "0/250 verified completed live-paper trades"],
      exclusionReasons: {}, setups: [{ setup: "ORB", completedTrades: 3, netR: 0.6, profitFactor: 1.5, maxDrawdownR: 0.4, status: "INSUFFICIENT_SAMPLE" }],
      nextRequirement: "Continue collecting exchange-verified LIVE paper observations.", realMoneyEligible: false,
    }],
  };
  const previousFetch = g.fetch;
  g.fetch = async () => new Response(JSON.stringify(quarantined), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const { container, root } = await mount();
    await settle();
    const card = (Array.from(container.querySelectorAll("article")) as HTMLElement[]).find((a) => a.querySelector("h2")?.textContent === "EXEC V1");
    assert.ok(card, "the exec-v1 card is rendered");
    assert.match(card.textContent ?? "", /Costed ledger: 3 \(needs 30\/setup to unlock readiness\)/);
    assert.match(card.textContent ?? "", /0\/250 verified completed live-paper trades/);
    assert.match(card.textContent ?? "", /INSUFFICIENT EVIDENCE/);
    assert.match(container.textContent ?? "", /Exec-V1 entries: ACTIVE \(EQUITY \+ MCX\) · Event risk: NONE/);
    await act(async () => root.unmount());
  } finally {
    g.fetch = previousFetch;
  }
});

test("the Option Runner scorecard shows progress, the verdict and dashes for missing figures", async () => {
  const previousFetch = g.fetch;
  const card = { status: "COLLECTING", required: 50, minProfitFactor: 1.2, trades: 3, netPnl: -1250.4, profitFactor: 0.8, netWithoutBest: null, open: 1, repeats: 2, unusable: 0, before: { trades: 0, netPnl: 0, profitFactor: null, netWithoutBest: null } };
  g.fetch = async () => new Response(JSON.stringify({ ...report, runnerScorecard: card }), { status: 200 });
  try {
    const { container, root } = await mount();
    await settle();
    const text = container.querySelector('[aria-label="Option Runner scorecard"]')?.textContent ?? "";
    assert.match(text, /TOO EARLY TO JUDGE/);
    assert.match(text, /3 of 50/);
    assert.match(text, /₹0\.80/);
    assert.match(text, /−₹1,250/);
    assert.doesNotMatch(text, /NaN|undefined|null|Infinity/);
    await act(async () => root.unmount());
  } finally {
    g.fetch = previousFetch;
  }
});

const mcxGroup = (container: HTMLElement) =>
  (Array.from(container.querySelectorAll("details")) as HTMLDetailsElement[]).find((d) => /MCX Options Readiness/.test(d.querySelector("summary")?.textContent ?? ""));

const laneCard = (name: string, completedTrades: number) => ({
  strategy: name, verdict: "INSUFFICIENT_EVIDENCE", completedTrades, netR: 0, profitFactor: null, maxDrawdownR: 0,
  distinctRegimes: [], costedLedgerRecords: completedTrades, quarantinedTrades: 0, excludedRecords: 0, blockers: [],
  exclusionReasons: {}, setups: [], nextRequirement: "Collect more.", realMoneyEligible: false,
});
const laneReport = (mcxTrades: number) => ({
  ...report,
  labComparison: [],
  strategies: [
    laneCard("EQUITY_STOCKS", 0), laneCard("NIFTY_OPTIONS", 2), laneCard("BANKNIFTY_OPTIONS", 0), laneCard("OTHER_INDEX_OPTIONS", 0),
    laneCard("MCX_CRUDEOIL", mcxTrades), laneCard("MCX_NATURALGAS", 0), laneCard("MCX_GOLDM", 0), laneCard("MCX_SILVERM", 0),
  ],
  // "Today" is the current IST day: a hardcoded date stops matching the page's today as soon as the clock moves on.
  execV1Scan: {
    day: new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10), cycles: 40, evaluated: 120, passed: 3,
    reasons: { SPREAD_WIDE: 70, DELTA_OUT_OF_RANGE: 30, NO_QUOTE: 17 }, at: new Date().toISOString(),
  },
});

async function withFetch(payload: unknown, fn: () => Promise<void>) {
  const previous = g.fetch;
  g.fetch = async () => new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  try { await fn(); } finally { g.fetch = previous; }
}

test("the stock card is off the grid; index lanes lead; MCX sits in a collapsed optional group when it has no trades", async () => {
  await withFetch(laneReport(0), async () => {
    const { container, root } = await mount();
    await settle();
    const titles = (Array.from(container.querySelectorAll("article h2")) as HTMLElement[]).map((h) => h.textContent);
    assert.ok(!titles.includes("EQUITY STOCKS"), "Exec-V1 is options-only: no stock card");
    assert.deepEqual(titles.slice(0, 3), ["NIFTY OPTIONS", "BANKNIFTY OPTIONS", "OTHER INDEX OPTIONS"]);
    const group = mcxGroup(container);
    assert.ok(group, "the optional MCX group is rendered");
    assert.match(group.querySelector("summary")?.textContent ?? "", /MCX Options Readiness \(Optional\)/);
    assert.equal(group.open, false, "no MCX trades: the group stays collapsed");
    assert.equal(group.querySelectorAll("article").length, 4, "the four MCX cards live inside the group");
    await act(async () => root.unmount());
  });
});

test("the MCX group opens by itself once any MCX card has trades", async () => {
  await withFetch(laneReport(2), async () => {
    const { container, root } = await mount();
    await settle();
    const group = mcxGroup(container)!;
    assert.equal(group.open, true, "MCX trades recorded: the group is open");
    await act(async () => root.unmount());
  });
});

test("today's Exec-V1 scan line shows evaluated, passed, refused and the top rejection reasons", async () => {
  await withFetch(laneReport(0), async () => {
    const { container, root } = await mount();
    await settle();
    assert.match(container.textContent ?? "", /Exec-V1 scan today: 40 cycles · 120 candidates evaluated · 3 passed · 117 refused · top reasons: spread wide 70, delta out of range 30, no quote 17\./);
    await act(async () => root.unmount());
  });
});

test("before any cycle today, the scan line says so instead of showing zeros", async () => {
  await withFetch({ ...laneReport(0), execV1Scan: null }, async () => {
    const { container, root } = await mount();
    await settle();
    assert.match(container.textContent ?? "", /Exec-V1 scan today: no option collector cycle has evaluated a candidate yet\./);
    await act(async () => root.unmount());
  });
});

test("the IVP warm-up shows sessions out of 20, and the execution card shows fail-closed mode, the guard and today's slippage", async () => {
  const payload = {
    ...laneReport(0),
    ivpTelemetry: [
      { index: "NIFTY", sessionsCollected: 3, required: 20, currentAtmIv: 12.5, ivp: null, reason: "INSUFFICIENT_HISTORY: 3 of 20 sessions" },
      { index: "SENSEX", sessionsCollected: 22, required: 20, currentAtmIv: 14, ivp: 61, reason: null },
    ],
    execution: {
      mode: { ok: true, mode: "PAPER" },
      guard: { allowed: false, lockedOut: true, reasons: ["daily loss -2.10R reached the -2R lockout"] },
      telemetry: { orders: 9, simulated: 4, rejected: 2, blocked: 3, medianSlippageBps: 38 },
    },
  };
  await withFetch(payload, async () => {
    const { container, root } = await mount();
    await settle();
    const text = container.textContent ?? "";
    assert.match(text, /NIFTY3 \/ 20 sessions collected|3 \/ 20 sessions collected/);
    assert.match(text, /IVP warming up · ATM IV today 12\.5/);
    assert.match(text, /IVP 61 · ATM IV 14/);
    assert.match(text, /LOCKED OUT/);
    assert.match(text, /daily loss -2\.10R reached the -2R lockout/);
    assert.match(text, /Simulated orders today: ?9 · filled 4 · rejected 2 · guard-blocked 3|9 · filled 4 · rejected 2 · guard-blocked 3/);
    assert.match(text, /Median slippage vs expected limit: 38 bps/);
    assert.match(text, /Exchange-side stop-loss orders are not built/);
    await act(async () => root.unmount());
  });
});
