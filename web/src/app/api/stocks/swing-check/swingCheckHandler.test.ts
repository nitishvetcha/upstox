import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DailyBar } from "../../../../lib/stockV2/swingV1.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swing-check-test-"));
const picksFile = path.join(tmpDir, "picks.json");
process.env.SAVED_PICKS_FILE = picksFile;
process.env.OPERATOR_TOKEN = "test-operator-token-0123456789abcdef";

const TOKEN = process.env.OPERATOR_TOKEN;
function authedReq(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${TOKEN}`);
  return new Request(url, { ...init, headers });
}

const { handleSwingCheck, clearSwingCheckCache, normalizeEquitySymbolInput } = await import(
  "./swingCheckHandler.ts"
);
const { POST: savePickPost, GET: getPicks, DELETE: deletePick } = await import(
  "../../saved-picks/route.ts"
);
const { pickFromSwingPick } = await import("../../../../lib/savedPickMapping.ts");

function makeBars(
  days: number,
  startPrice: number,
  step: number,
  vol = 200_000,
  lastVolMultiplier = 1,
): DailyBar[] {
  const out: DailyBar[] = [];
  const base = new Date("2026-08-15T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const d = new Date(base.getTime() + i * 86_400_000);
    const close = startPrice + i * step;
    const isLast = i === days - 1;
    out.push({
      date: d.toISOString().slice(0, 10),
      open: close - step * 0.4,
      high: close + 0.5,
      low: close - 2,
      close,
      volume: isLast ? Math.round(vol * lastVolMultiplier) : vol,
    });
  }
  return out;
}

describe("POST /api/stocks/swing-check", () => {
  beforeEach(() => {
    clearSwingCheckCache();
    try {
      fs.unlinkSync(picksFile);
    } catch {}
  });

  it("1. rejects unauthenticated requests with 401", async () => {
    const req = new Request("http://localhost/api/stocks/swing-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "BEL" }),
    });
    const res = await handleSwingCheck(req);
    assert.equal(res.status, 401);
  });

  it("2. validates symbol input (400) and rejects unknown / non-equity symbols (404)", async () => {
    const badReq = authedReq("http://localhost/api/stocks/swing-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "" }),
    });
    const badRes = await handleSwingCheck(badReq);
    assert.equal(badRes.status, 400);

    assert.equal(normalizeEquitySymbolInput(" bel.ns "), "BEL");

    const indexReq = authedReq("http://localhost/api/stocks/swing-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "NIFTY" }),
    });
    const indexRes = await handleSwingCheck(indexReq, {
      resolveSymbolFn: async () => ({
        symbol: "NIFTY",
        name: "NIFTY 50",
        exchange: "NSE",
        instrumentKey: "NSE_INDEX|Nifty 50",
        kind: "INDEX",
      }),
    });
    assert.equal(indexRes.status, 404);
  });

  it("3. evaluates BUY_SETUP with exact Mode B levels, ₹10k delivery costs, and advisory checks", async () => {
    const now = new Date("2026-11-30T06:00:00.000Z");
    const stockBars = makeBars(65, 400, 2, 400_000, 2.0); // ₹400..₹528, turnover ~₹18.6 Cr/d (> ₹15 Cr OK), 2x vol
    const niftyBars = makeBars(65, 24000, 10, 1_000_000, 1.0); // bullish above 50 EMA

    const req = authedReq("http://localhost/api/stocks/swing-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "bel.ns" }),
    });

    const res = await handleSwingCheck(req, {
      now,
      resolveSymbolFn: async (sym) => ({
        symbol: sym,
        name: "Bharat Electronics Ltd",
        exchange: "NSE",
        instrumentKey: "NSE_EQ|INE263A01024",
        kind: "EQUITY",
      }),
      fetchMarketInputsFn: async () => ({
        stockBars,
        niftyBars,
        liveQuote: null,
      }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.symbol, "BEL");
    assert.equal(body.verdict, "BUY_SETUP");
    assert.equal(body.setupType, "BREAKOUT");
    assert.equal(body.maxHoldDays, 15);
    assert.equal(body.qty, Math.floor(10_000 / body.entryPrice));
    assert.ok(body.stopLoss < body.entryPrice);
    assert.ok(body.targetPrice > body.breakevenTrigger);
    assert.equal(body.estimatedDeliveryCosts.brokerage, 40);
    assert.equal(body.estimatedDeliveryCosts.dpCharge, 20);
    assert.ok(body.estimatedDeliveryCosts.total > 60);
    assert.equal(
      body.estimatedTargetNetPnl,
      Math.round((body.estimatedTargetGrossPnl - body.estimatedDeliveryCosts.total) * 100) / 100,
    );
    assert.equal(body.advisoryChecks.niftyTrend.status, "BULLISH");
    assert.equal(body.advisoryChecks.niftyTrend.aboveEma50, true);
    assert.equal(body.advisoryChecks.emaVolume.status, "STRONG");
    assert.equal(body.advisoryChecks.liquidityWarning.flagged, false);
    assert.equal(body.advisoryChecks.liquidityWarning.severity, "OK");
    assert.equal(body.savedPick, null);
  });

  it("4. keeps Mode B BUY_SETUP independent of bearish advisory NIFTY 50 EMA and flags low liquidity", async () => {
    const now = new Date("2026-11-30T06:00:00.000Z");
    const stockBars = makeBars(65, 200, 1.5, 5_000, 2.0); // ~₹15L/day -> < ₹5 Cr -> WARNING
    const niftyBars = makeBars(65, 25000, -15, 1_000_000, 1.0); // falling below 50 EMA, stock outperforms

    const req = authedReq("http://localhost/api/stocks/swing-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "ILLIQCO" }),
    });

    const res = await handleSwingCheck(req, {
      now,
      resolveSymbolFn: async (sym) => ({
        symbol: sym,
        name: "Illiquid Co",
        exchange: "NSE",
        instrumentKey: "NSE_EQ|TESTILLIQ",
        kind: "EQUITY",
      }),
      fetchMarketInputsFn: async () => ({ stockBars, niftyBars, liveQuote: null }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verdict, "BUY_SETUP"); // Advisory checks do NOT override Mode B verdict
    assert.equal(body.advisoryChecks.niftyTrend.status, "BEARISH");
    assert.equal(body.advisoryChecks.niftyTrend.aboveEma50, false);
    assert.equal(body.advisoryChecks.liquidityWarning.flagged, true);
    assert.equal(body.advisoryChecks.liquidityWarning.severity, "WARNING");
  });

  it("5. returns NO_TRADE with failedReasons when Mode B gates fail", async () => {
    const now = new Date("2026-11-30T06:00:00.000Z");
    const stockBars = makeBars(65, 400, 0, 100_000, 0.8); // flat, no vol surge, no RS
    const niftyBars = makeBars(65, 24000, 20, 1_000_000, 1.0);

    const req = authedReq("http://localhost/api/stocks/swing-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "FLATCO" }),
    });

    const res = await handleSwingCheck(req, {
      now,
      resolveSymbolFn: async (sym) => ({
        symbol: sym,
        name: "Flat Co",
        exchange: "NSE",
        instrumentKey: "NSE_EQ|FLAT1",
        kind: "EQUITY",
      }),
      fetchMarketInputsFn: async () => ({ stockBars, niftyBars, liveQuote: null }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verdict, "NO_TRADE");
    assert.ok(body.failedReasons.length >= 2);
  });

  it("6. persists Save and Delete through Saved Picks store and reflects state on subsequent checks", async () => {
    const now = new Date("2026-11-30T06:00:00.000Z");
    const stockBars = makeBars(65, 400, 2, 200_000, 2.0);
    const niftyBars = makeBars(65, 24000, 10, 1_000_000, 1.0);
    const deps = {
      now,
      resolveSymbolFn: async (sym: string) => ({
        symbol: sym,
        name: "Bharat Electronics Ltd",
        exchange: "NSE" as const,
        instrumentKey: "NSE_EQ|INE263A01024",
        kind: "EQUITY" as const,
      }),
      fetchMarketInputsFn: async () => ({ stockBars, niftyBars, liveQuote: null }),
    };

    const checkRes1 = await handleSwingCheck(
      authedReq("http://localhost/api/stocks/swing-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: "BEL" }),
      }),
      deps,
    );
    const checked = await checkRes1.json();
    assert.equal(checked.savedPick, null);

    const saveRes = await savePickPost(
      authedReq("http://localhost/api/saved-picks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          pickFromSwingPick({
            symbol: checked.symbol,
            setupType: checked.setupType,
            signalDate: checked.signalDate,
            referenceEntry: checked.entryPrice,
            qty: checked.qty,
            capitalAllocated: checked.capitalAllocated,
            stopLoss: checked.stopLoss,
            target: checked.targetPrice,
            breakevenTrigger: checked.breakevenTrigger,
            maxExitDate: checked.maxExitDate,
            verdict: checked.verdict,
          }),
        ),
      }),
    );
    assert.equal(saveRes.status, 201);
    const savedJson = await saveRes.json();

    const listRes = await getPicks(authedReq("http://localhost/api/saved-picks"));
    const listJson = await listRes.json();
    assert.equal(listJson.picks.length, 1);
    assert.equal(listJson.picks[0].id, savedJson.pick.id);

    const checkRes2 = await handleSwingCheck(
      authedReq("http://localhost/api/stocks/swing-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: "BEL" }),
      }),
      deps,
    );
    const checkedAfterSave = await checkRes2.json();
    assert.equal(checkedAfterSave.savedPick?.id, savedJson.pick.id);

    const delRes = await deletePick(
      authedReq(`http://localhost/api/saved-picks?id=${encodeURIComponent(savedJson.pick.id)}`, {
        method: "DELETE",
      }),
    );
    assert.equal(delRes.status, 200);

    const checkRes3 = await handleSwingCheck(
      authedReq("http://localhost/api/stocks/swing-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: "BEL" }),
      }),
      deps,
    );
    const checkedAfterDel = await checkRes3.json();
    assert.equal(checkedAfterDel.savedPick, null);
  });

  it("7. flags Intraday Partial Candle during 09:15-15:15 IST and returns separate Last Completed EOD verdict", async () => {
    // 2026-11-30 is Monday trading day; 05:17 UTC = 10:47 IST (inside 09:15-15:15 IST intraday window)
    const intradayNow = new Date("2026-11-30T05:17:00.000Z");
    const closedStockBars = makeBars(65, 400, 2, 400_000, 2.0); // dates through ~2026-10-18 (< 2026-11-30) -> strong EOD BUY_SETUP
    const niftyBars = makeBars(65, 24000, 10, 1_000_000, 1.0);

    const res = await handleSwingCheck(
      authedReq("http://localhost/api/stocks/swing-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: "BEL" }),
      }),
      {
        now: intradayNow,
        resolveSymbolFn: async (sym) => ({
          symbol: sym,
          name: "Bharat Electronics Ltd",
          exchange: "NSE",
          instrumentKey: "NSE_EQ|INE263A01024",
          kind: "EQUITY",
        }),
        fetchMarketInputsFn: async () => ({
          stockBars: closedStockBars,
          niftyBars,
          // Live morning partial quote has low morning volume (0.2x) causing intraday NO_TRADE on vol
          liveQuote: {
            ltp: 530,
            open: 528,
            high: 531,
            low: 527,
            volume: 80_000,
            exchangeTimestamp: "2026-11-30T10:46:00+05:30",
            sessionDate: "2026-11-30",
          },
        }),
      },
    );

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.isIntradayPartial, true);
    assert.equal(
      body.intradayNotice,
      "Intraday Partial Candle — volume is incomplete; re-check after 3:15 PM IST",
    );
    assert.equal(body.signalDate, "2026-11-30");
    assert.equal(body.verdict, "NO_TRADE"); // morning partial vol fails 1.3x
    assert.ok(body.lastCompletedEod);
    assert.equal(body.lastCompletedEod.verdict, "BUY_SETUP"); // closed EOD bar passed cleanly
    assert.equal(body.lastCompletedEod.setupType, "BREAKOUT");
    assert.ok(body.lastCompletedEod.signalDate < "2026-11-30");

    // After 15:30 IST (10:10 UTC = 15:40 IST): NOT partial intraday anymore
    clearSwingCheckCache();
    const afterCloseRes = await handleSwingCheck(
      authedReq("http://localhost/api/stocks/swing-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: "BEL" }),
      }),
      {
        now: new Date("2026-11-30T10:10:00.000Z"),
        resolveSymbolFn: async (sym) => ({
          symbol: sym,
          name: "Bharat Electronics Ltd",
          exchange: "NSE",
          instrumentKey: "NSE_EQ|INE263A01024",
          kind: "EQUITY",
        }),
        fetchMarketInputsFn: async () => ({
          stockBars: closedStockBars,
          niftyBars,
          liveQuote: null,
        }),
      },
    );
    const afterCloseBody = await afterCloseRes.json();
    assert.equal(afterCloseBody.isIntradayPartial, false);
    assert.equal(afterCloseBody.intradayNotice, null);
    assert.equal(afterCloseBody.lastCompletedEod?.verdict, "BUY_SETUP");
  });
});
