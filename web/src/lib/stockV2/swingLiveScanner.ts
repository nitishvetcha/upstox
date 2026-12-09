import { addWeekdays } from "../entryDate.ts";
import { fetchUpstoxDailyBars } from "../services/upstoxCandles.ts";
// Live EOD Swing V1 Mode B (₹10,000 / 1 Position / 15-Day Cap) Scanner & Persistence
// Isolated from Strategy 11.4 options math and stock-v2 intraday baselines.

import * as fs from "node:fs";
import * as path from "node:path";
import { ALL_LIQUID_CONSTITUENTS } from "../services/breadthConstituents.generated.ts";
import { getAccessToken } from "../services/upstoxAuth.ts";
import { istToday } from "../time.ts";
import { atrPctOf, closeStrength, isAfterSessionClose, MAX_ATR_PCT, MIN_CLOSE_STRENGTH, niftyRegime, qualityLine, synthesizeTodayBar, type NiftyRegime } from "./swingQuality.ts";
import { stockQuote } from "../services/stockService.ts";
import { firstUnadjustedGap, quoteFreshness, type SwingCheckLiveQuote } from "./swingCheck.ts";
import {
  emaSeries,
  highestHigh,
  return10d,
  smaSeries,
  SWING_CONFIG_DEFAULTS,
  type DailyBar,
  type SwingConfig,
} from "./swingV1.ts";

export interface SwingLivePick {
  symbol: string;
  setupType: "BREAKOUT" | "PULLBACK";
  signalDate: string;
  referenceEntry: number;
  qty: number;
  capitalAllocated: number;
  stopLoss: number;
  stopPct: number;
  target: number;
  breakevenTrigger: number;
  maxExitDate: string;
  rsVsNiftyPct: number;
  volumeRatio: number;
  score: number;
  closeTopPct?: number;   // how far below the day's high the close sat, percent of range
  atrPct?: number;        // 14-day ATR as percent of close
  regime?: string;        // NIFTY 50 regime at the scan
  qualityLine?: string;   // one-line "why this pick" for the card
  quoteStatus?: "LIVE" | "STALE" | "UNAVAILABLE"; // today's bar came from a live exchange quote (set by annotatePickQuality)
  priceGapGuard?: "PASS" | "FAILED"; // no unadjusted price gap in the pick's bars (set by annotatePickQuality)
}

// Attaches the Telegram/UI data-quality status to the pick. Pure, so the rule is testable without the network.
export function annotatePickQuality(
  result: SwingScanResult,
  bars: Map<string, DailyBar[]>,
  quotes: Map<string, SwingCheckLiveQuote | null>,
  now: Date,
): SwingScanResult {
  if (!result.pick) return result;
  const symbol = result.pick.symbol;
  const quoteStatus = quoteFreshness(quotes.get(symbol) ?? null, now, false).status;
  const priceGapGuard = firstUnadjustedGap(bars.get(symbol) ?? []) ? "FAILED" : "PASS";
  return { ...result, pick: { ...result.pick, quoteStatus, priceGapGuard } };
}

export interface SwingScanResult {
  status: "PICK" | "NO_SETUP";
  scannedAt: string;
  signalDate: string;
  universeCount: number;
  qualifiedCount: number;
  pick: SwingLivePick | null;
  regime?: NiftyRegime;
  reason?: string;
}

export function getSwingTodayPath(): string {
  if (process.env.SWING_TODAY_PATH) return process.env.SWING_TODAY_PATH;
  const isTest =
    process.env.NODE_ENV === "test" ||
    process.argv.some((a) => a.includes(".test.") || a.includes("/test/") || a.includes("test-runner"));
  return path.join(process.cwd(), isTest ? ".test-data" : ".data", "swing-today.json");
}

export function saveTodaySwingScan(result: SwingScanResult): void {
  const filePath = getSwingTodayPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(result, null, 2), "utf8");
}

export function loadTodaySwingScan(): SwingScanResult | null {
  const filePath = getSwingTodayPath();
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as SwingScanResult;
  } catch {
    return null;
  }
}


/** Pure evaluation of Swing V1 Mode B on pre-loaded daily bars. */
export function evaluateSwingModeB(
  stockData: Map<string, DailyBar[]>,
  niftyBars: DailyBar[],
  now = new Date(),
  config: SwingConfig = SWING_CONFIG_DEFAULTS.MODE_B_10K,
  marketChangePct: number | null = null
): SwingScanResult {
  const scannedAt = now.toISOString();
  if (niftyBars.length < 15) {
    return {
      status: "NO_SETUP",
      scannedAt,
      signalDate: istToday(now),
      universeCount: stockData.size,
      qualifiedCount: 0,
      pick: null,
      reason: "Insufficient NIFTY 50 daily history",
    };
  }

  const niftyCloses = niftyBars.map((b) => b.close);
  const niftyIdx = niftyBars.length - 1;
  const niftyRet10 = return10d(niftyCloses, niftyIdx);
  const signalDate = niftyBars[niftyIdx].date;

  if (niftyRet10 === null) {
    return {
      status: "NO_SETUP",
      scannedAt,
      signalDate,
      universeCount: stockData.size,
      qualifiedCount: 0,
      pick: null,
      reason: "NIFTY 10-day return unavailable",
    };
  }

  const candidates: SwingLivePick[] = [];
  const regime = niftyRegime(niftyBars, marketChangePct);
  let suppressedByRegime = 0;

  for (const [symbol, bars] of stockData) {
    if (bars.length < 50) continue;
    const i = bars.length - 1;
    const bar = bars[i];
    // Every candidate is judged on the signal date. A stock whose series still ends earlier is not published.
    if (bar.date !== signalDate) continue;

    // A. Price filter: ₹100 - ₹3,500
    if (bar.close < config.minPrice || bar.close > config.maxPrice) continue;

    const closes = bars.map((b) => b.close);
    const highs = bars.map((b) => b.high);
    const lows = bars.map((b) => b.low);
    const volumes = bars.map((b) => b.volume);

    // B. Trend filter: Price > 20 EMA and 20 EMA > 50 EMA
    const e20 = emaSeries(closes, 20)[i];
    const e50 = emaSeries(closes, 50)[i];
    if (e20 === null || e50 === null) continue;
    if (bar.close <= e20 || e20 <= e50) continue;

    // C. Volume filter: >= 1.3x 20-day SMA
    const volSma = smaSeries(volumes, 20)[i];
    if (volSma === null || volSma <= 0) continue;
    const volumeRatio = bar.volume / volSma;
    if (volumeRatio < config.volumeMultiplier) continue;

    // C2. Close strength: the close finishes in the top 35% of today's range (fading, wicked candles are out)
    const strength = closeStrength(bar);
    if (strength === null || strength < MIN_CLOSE_STRENGTH) continue;

    // C3. ATR noise guard: 14-day ATR must be at most 3.2% of price
    const atrPct = atrPctOf(bars);
    if (atrPct === null || atrPct > MAX_ATR_PCT) continue;

    // D. Relative Strength vs NIFTY 50 (10-day)
    const stockRet10 = return10d(closes, i);
    if (stockRet10 === null || stockRet10 <= niftyRet10) continue;
    const rsVsNifty = stockRet10 - niftyRet10;

    // E. Setup criteria: Breakout above 10-day high OR pullback bounce off 20 EMA
    const h10 = highestHigh(highs, config.lookbackHighDays, i);
    const isBreakout = h10 !== null && bar.close > h10;
    const isPullback = bar.low <= e20 && bar.close > e20;
    if (!isBreakout && !isPullback) continue;

    // Market regime: in a risk-off session no new breakouts are published. Pullbacks stay, tagged with the regime.
    if (regime.riskOff && !isPullback) {
      suppressedByRegime++;
      continue;
    }

    // F. Structural Stop-Loss (trailing 10-day low, clamped 3.0% - 4.5%)
    const trailingStart = Math.max(0, i - config.trailingLowDays);
    const swingLow = Math.min(...lows.slice(trailingStart, i + 1));
    const rawStopDist = bar.close - swingLow;
    const stopDist = Math.max(
      bar.close * config.minStopPct,
      Math.min(bar.close * config.maxStopPct, rawStopDist)
    );

    const qty = Math.floor(config.allocationPerTrade / bar.close);
    if (qty <= 0) continue;

    const stopLoss = Math.round((bar.close - stopDist) * 100) / 100;
    const target = Math.round((bar.close + config.targetMultiplier * stopDist) * 100) / 100;
    const breakevenTrigger = Math.round((bar.close + config.breakevenThresholdR * stopDist) * 100) / 100;
    const score = rsVsNifty * 100 * 0.6 + volumeRatio * 0.4;

    candidates.push({
      symbol,
      setupType: isBreakout ? "BREAKOUT" : "PULLBACK",
      signalDate: bar.date,
      referenceEntry: Math.round(bar.close * 100) / 100,
      qty,
      capitalAllocated: Math.round(qty * bar.close * 100) / 100,
      stopLoss,
      stopPct: Math.round((stopDist / bar.close) * 10000) / 100,
      target,
      breakevenTrigger,
      maxExitDate: addWeekdays(bar.date, config.maxHoldingDays),
      rsVsNiftyPct: Math.round(rsVsNifty * 10000) / 100,
      volumeRatio: Math.round(volumeRatio * 100) / 100,
      score: Math.round(score * 100) / 100,
      closeTopPct: Math.round((1 - strength) * 100),
      atrPct,
      regime: regime.status,
      qualityLine: qualityLine({ volumeRatio, closeStrength: strength, atrPct, regime: regime.status }),
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0] ?? null;
  const regimeBlocked = !top && suppressedByRegime > 0;

  return {
    status: top ? "PICK" : "NO_SETUP",
    scannedAt,
    signalDate,
    universeCount: stockData.size,
    qualifiedCount: candidates.length,
    pick: top,
    regime,
    reason: top
      ? undefined
      : regimeBlocked
      ? `NO_TRADE — Weak Market Regime${regime.reason ? ` (${regime.reason})` : ""}`
      : "No stocks met Swing V1 Mode B criteria today",
  };
}


const SWING_ETFS = [
  { symbol: "GOLDBEES", instrumentKey: "NSE_EQ|INF204KB17I5" },
  { symbol: "SILVERBEES", instrumentKey: "NSE_EQ|INF204KC1402" },
];

export function resolveSwingInstrumentKey(symbol: string): string | null {
  const upper = symbol.trim().toUpperCase();
  const match =
    ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol.toUpperCase() === upper) ??
    SWING_ETFS.find((c) => c.symbol.toUpperCase() === upper);
  return match?.instrumentKey ?? null;
}

/** Run live EOD Swing V1 Mode B scan across ALL_LIQUID_CONSTITUENTS and persist result. */
export async function runLiveSwingScan(now = new Date()): Promise<SwingScanResult> {
  const token = await getAccessToken();
  if (!token) {
    const res: SwingScanResult = {
      status: "NO_SETUP",
      scannedAt: now.toISOString(),
      signalDate: istToday(now),
      universeCount: 0,
      qualifiedCount: 0,
      pick: null,
      reason: "Upstox token unavailable",
    };
    saveTodaySwingScan(res);
    return res;
  }

  const toDate = istToday(now);
  const fromDate = new Date(now.getTime() - 120 * 86_400_000).toISOString().slice(0, 10);

  let niftyBars = await fetchUpstoxDailyBars(token, "NSE_INDEX|Nifty 50", toDate, fromDate);
  const stockData = new Map<string, DailyBar[]>();

  const universe = [...ALL_LIQUID_CONSTITUENTS, ...SWING_ETFS];

  // Fetch in batches of 10 with 150ms spacing to respect Upstox rate limits
  for (let i = 0; i < universe.length; i += 10) {
    const batch = universe.slice(i, i + 10);
    const results = await Promise.all(
      batch.map(async (c) => {
        const bars = await fetchUpstoxDailyBars(token, c.instrumentKey, toDate, fromDate).catch(() => []);
        return { symbol: c.symbol, bars };
      })
    );
    for (const r of results) {
      if (r.bars.length >= 50) stockData.set(r.symbol, r.bars);
    }
    if (i + 10 < universe.length) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // After the 15:30 close the historical series can still end on yesterday. Append today's finalized bar from the live
  // session quote (NIFTY first, then only the names that could still pass the uptrend pre-screen).
  let marketChangePct: number | null = null;
  const liveQuotes = new Map<string, SwingCheckLiveQuote | null>();
  if (isAfterSessionClose(now)) {
    const niftyQuote = await stockQuote(NIFTY_QUOTE_INSTRUMENT, now).catch(() => null);
    niftyBars = synthesizeTodayBar(niftyBars, niftyQuote, toDate).bars;
    if (niftyQuote?.sessionDate === toDate) marketChangePct = niftyQuote.changePercent ?? null;
    const keyOf = new Map(universe.map((c) => [c.symbol, c.instrumentKey]));
    for (const [symbol, bars] of stockData) {
      if (bars[bars.length - 1]!.date >= toDate || !uptrendPreScreen(bars)) continue;
      const key = keyOf.get(symbol);
      if (!key) continue;
      const q = await stockQuote({ symbol, name: symbol, exchange: "NSE", instrumentKey: key, kind: "EQUITY" }, now).catch(() => null);
      liveQuotes.set(symbol, q);
      const synth = synthesizeTodayBar(bars, q, toDate);
      if (synth.synthesized) stockData.set(symbol, synth.bars);
      await new Promise((r) => setTimeout(r, 120));
    }
    // Refuse to publish against yesterday's NIFTY: the regime and signal date would be a day stale.
    if (niftyBars[niftyBars.length - 1]!.date < toDate) {
      const stale: SwingScanResult = { status: "NO_SETUP", scannedAt: now.toISOString(), signalDate: toDate, universeCount: stockData.size, qualifiedCount: 0, pick: null, reason: "Today's NIFTY 50 session bar is not available yet" };
      saveTodaySwingScan(stale);
      return stale;
    }
  }

  const result = annotatePickQuality(evaluateSwingModeB(stockData, niftyBars, now, undefined, marketChangePct), stockData, liveQuotes, now);
  saveTodaySwingScan(result);
  return result;
}

const NIFTY_QUOTE_INSTRUMENT = { symbol: "NIFTY", name: "Nifty 50", exchange: "NSE" as const, instrumentKey: "NSE_INDEX|Nifty 50", kind: "INDEX" as const };

// Cheap test on the lagged series: only names that are already in an uptrend are worth a live quote call.
function uptrendPreScreen(bars: DailyBar[]): boolean {
  const closes = bars.map((b) => b.close);
  const i = bars.length - 1;
  const e20 = emaSeries(closes, 20)[i];
  const e50 = emaSeries(closes, 50)[i];
  return e20 != null && e50 != null && bars[i]!.close > e20 && e20 > e50;
}
