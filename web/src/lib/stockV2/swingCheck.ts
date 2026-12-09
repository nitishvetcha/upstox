// On-demand single-stock evaluator for Swing v1 (Mode B, ₹10k delivery equity)
// plus read-only advisory checks. Leaves swingV1.ts and Strategy 11.4 untouched.

import {
  emaSeries,
  highestHigh,
  return10d,
  smaSeries,
  SWING_CONFIG_DEFAULTS,
  type DailyBar,
} from "./swingV1.ts";
import { addWeekdays } from "../entryDate.ts";
import { roundTripDeliveryCharges, type DeliveryOrderCharges } from "./risk.ts";
import { istMinutes, istToday, isTradingDay } from "../time.ts";

export interface SwingCheckLiveQuote {
  ltp: number | null;
  open?: number;
  high?: number;
  low?: number;
  volume?: number;
  exchangeTimestamp?: string | null;
  sessionDate?: string | null;
  freshness?: string;
}

export interface SwingAdvisoryChecks {
  niftyTrend: {
    status: "BULLISH" | "BEARISH" | "UNAVAILABLE";
    aboveEma50: boolean | null;
    niftyClose: number | null;
    niftyEma50: number | null;
    detail: string;
  };
  emaVolume: {
    status: "STRONG" | "MIXED" | "WEAK" | "UNAVAILABLE";
    nearOrAboveEma: boolean;
    ema20Rising: boolean;
    ema50Rising: boolean;
    aboveAvgVolume: boolean;
    volumeRatio: number | null;
    ema20: number | null;
    ema50: number | null;
    detail: string;
  };
  liquidityWarning: {
    flagged: boolean;
    severity: "OK" | "CAUTION" | "WARNING";
    avgDailyValueCr: number | null;
    zeroVolumeDays: number;
    detail: string;
  };
}

export interface LastCompletedEodVerdict {
  signalDate: string;
  verdict: "BUY_SETUP" | "NO_TRADE";
  setupType: "BREAKOUT" | "PULLBACK" | "NONE";
  entryPrice: number;
  stopLoss: number;
  targetPrice: number;
  volumeRatio: number | null;
  rsVsNiftyPct: number | null;
  summaryReason: string;
}

export interface SwingDataQuality {
  quote: { status: "LIVE" | "STALE" | "UNAVAILABLE"; ageMinutes: number | null; detail: string };
  corporateActions: { source: string; applied: number; detail: string };
  unadjustedGap: { flagged: boolean; date: string | null; movePct: number | null; detail: string };
}

export interface SwingCheckEvaluation {
  symbol: string;
  name: string | null;
  instrumentKey: string | null;
  checkedAt: string;
  signalDate: string;
  isIntradayPartial: boolean;
  intradayNotice: string | null;
  lastCompletedEod: LastCompletedEodVerdict | null;
  verdict: "BUY_SETUP" | "NO_TRADE";
  setupType: "BREAKOUT" | "PULLBACK" | "NONE";
  entryPrice: number;
  stopLoss: number;
  stopPct: number;
  targetPrice: number;
  breakevenTrigger: number;
  riskReward: number;
  maxHoldDays: number;
  maxExitDate: string;
  qty: number;
  capitalAllocated: number;
  estimatedTargetGrossPnl: number;
  estimatedTargetNetPnl: number;
  estimatedStopNetPnl: number;
  estimatedDeliveryCosts: DeliveryOrderCharges;
  metrics: {
    lastClose: number;
    liveLtp: number | null;
    ema20: number | null;
    ema50: number | null;
    volumeRatio: number | null;
    stockReturn10dPct: number | null;
    niftyReturn10dPct: number | null;
    rsVsNiftyPct: number | null;
  };
  passedReasons: string[];
  failedReasons: string[];
  advisoryChecks: SwingAdvisoryChecks;
  dataQuality: SwingDataQuality;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

// A bar that opens more than 25% away from the prior close. The stored daily series is mostly back-adjusted, but not every
// corporate action is (SIEMENS 2025 demerger), so such a gap makes the EMAs and ATR untrustworthy: the check fails closed.
export const UNADJUSTED_MOVE_LIMIT = 0.25;
export function firstUnadjustedGap(bars: DailyBar[]): { date: string; movePct: number } | null {
  for (let i = 1; i < bars.length; i++) {
    const move = bars[i].open / bars[i - 1].close - 1;
    if (Math.abs(move) > UNADJUSTED_MOVE_LIMIT) return { date: bars[i].date, movePct: r2(move * 100) };
  }
  return null;
}
const gapReason = (g: { date: string; movePct: number }) =>
  `Unadjusted price gap ${g.movePct}% on ${g.date}: a split, bonus or demerger may not be adjusted in the price data. Fail closed.`;

const QUOTE_STALE_MINUTES = 10;
// Market open: the quote must carry an exchange timestamp no older than QUOTE_STALE_MINUTES. Market closed: last traded price.
export function quoteFreshness(q: SwingCheckLiveQuote | null | undefined, now: Date, marketOpen: boolean): SwingDataQuality["quote"] {
  if (!q || q.ltp == null || !Number.isFinite(q.ltp) || q.ltp <= 0) {
    return { status: "UNAVAILABLE", ageMinutes: null, detail: "No live quote returned. The check ran on the last completed daily bar." };
  }
  const ts = q.exchangeTimestamp ? Date.parse(q.exchangeTimestamp) : NaN;
  const ageMinutes = Number.isFinite(ts) ? r2((now.getTime() - ts) / 60_000) : null;
  if (marketOpen && (ageMinutes === null || ageMinutes > QUOTE_STALE_MINUTES)) {
    return {
      status: "STALE",
      ageMinutes,
      detail: ageMinutes === null
        ? "Quote has no exchange timestamp while the market is open."
        : `Quote is ${ageMinutes} min old while the market is open (limit ${QUOTE_STALE_MINUTES} min).`,
    };
  }
  return { status: "LIVE", ageMinutes, detail: marketOpen ? `Quote is ${ageMinutes} min old` : "Market closed: last traded price" };
}

function mergeTodayBar(
  bars: DailyBar[],
  liveQuote: SwingCheckLiveQuote | null | undefined,
  now: Date
): DailyBar[] {
  const out = bars.slice().sort((a, b) => a.date.localeCompare(b.date));
  const ltp = liveQuote?.ltp;
  if (ltp == null || !Number.isFinite(ltp) || ltp <= 0) return out;

  const quoteDate = liveQuote?.sessionDate ?? istToday(now);
  const last = out[out.length - 1];
  if (last && last.date === quoteDate) {
    out[out.length - 1] = {
      date: last.date,
      open: liveQuote?.open && liveQuote.open > 0 ? liveQuote.open : last.open,
      high: Math.max(last.high, liveQuote?.high ?? ltp, ltp),
      low: Math.min(last.low, liveQuote?.low ?? ltp, ltp),
      close: ltp,
      volume: Math.max(last.volume, liveQuote?.volume ?? 0),
    };
    return out;
  }

  // Only append an intraday daily bar if we actually have a fresh session timestamp matching quoteDate
  const exDate = liveQuote?.exchangeTimestamp ? istToday(new Date(liveQuote.exchangeTimestamp)) : null;
  if ((!last || quoteDate > last.date) && exDate === quoteDate) {
    out.push({
      date: quoteDate,
      open: liveQuote?.open && liveQuote.open > 0 ? liveQuote.open : ltp,
      high: Math.max(liveQuote?.high ?? ltp, ltp),
      low: Math.min(liveQuote?.low ?? ltp, ltp),
      close: ltp,
      volume: liveQuote?.volume ?? 0,
    });
  }
  return out;
}

export const INTRADAY_PARTIAL_NOTICE =
  "Intraday Partial Candle — volume is incomplete; re-check after 3:15 PM IST";

interface ModeBSeriesEval {
  signalDate: string;
  verdict: "BUY_SETUP" | "NO_TRADE";
  setupType: "BREAKOUT" | "PULLBACK" | "NONE";
  entryPrice: number;
  stopLoss: number;
  stopPct: number;
  targetPrice: number;
  breakevenTrigger: number;
  riskReward: number;
  qty: number;
  capitalAllocated: number;
  e20Series: (number | null)[];
  e50Series: (number | null)[];
  e20: number | null;
  e50: number | null;
  volumeRatio: number | null;
  stockRet10: number | null;
  niftyRet10: number | null;
  rsVsNifty: number | null;
  passedReasons: string[];
  failedReasons: string[];
}

function evaluateModeBSeries(
  bars: DailyBar[],
  niftyBars: DailyBar[],
  cfg: (typeof SWING_CONFIG_DEFAULTS)["MODE_B_10K"],
  now: Date
): ModeBSeriesEval {
  const passedReasons: string[] = [];
  const failedReasons: string[] = [];

  const i = bars.length - 1;
  const latestBar = i >= 0 ? bars[i] : null;
  const signalDate = latestBar?.date ?? istToday(now);

  if (!latestBar || bars.length < 50) {
    failedReasons.push(`Need at least 50 daily candles (got ${bars.length})`);
  }
  if (niftyBars.length < 15) {
    failedReasons.push(`Need at least 15 NIFTY daily candles (got ${niftyBars.length})`);
  }

  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const volumes = bars.map((b) => b.volume);
  const niftyCloses = niftyBars.map((b) => b.close);
  const niftyIdx = niftyBars.length - 1;

  const e20Series = emaSeries(closes, 20);
  const e50Series = emaSeries(closes, 50);
  const volSmaSeries = smaSeries(volumes, 20);

  const e20 = i >= 0 ? e20Series[i] : null;
  const e50 = i >= 0 ? e50Series[i] : null;
  const volSma20 = i >= 0 ? volSmaSeries[i] : null;
  const volumeRatio = latestBar && volSma20 && volSma20 > 0 ? r2(latestBar.volume / volSma20) : null;

  const stockRet10 = i >= 10 ? return10d(closes, i) : null;
  const niftyRet10 = niftyIdx >= 10 ? return10d(niftyCloses, niftyIdx) : null;
  const rsVsNifty = stockRet10 !== null && niftyRet10 !== null ? stockRet10 - niftyRet10 : null;

  const entryPrice = latestBar ? r2(latestBar.close) : 0;

  if (latestBar && bars.length >= 50 && niftyBars.length >= 15) {
    // Gate A: Price filter ₹100 - ₹3,500
    if (latestBar.close >= cfg.minPrice && latestBar.close <= cfg.maxPrice) {
      passedReasons.push(`Price ₹${entryPrice} within ₹${cfg.minPrice}–₹${cfg.maxPrice} band`);
    } else {
      failedReasons.push(`Price ₹${entryPrice} outside ₹${cfg.minPrice}–₹${cfg.maxPrice} Mode B band`);
    }

    // Gate B: Trend alignment Close > 20 EMA > 50 EMA
    if (e20 !== null && e50 !== null && latestBar.close > e20 && e20 > e50) {
      passedReasons.push(`Uptrend intact: Close (₹${entryPrice}) > 20 EMA (₹${r2(e20)}) > 50 EMA (₹${r2(e50)})`);
    } else {
      failedReasons.push(
        e20 === null || e50 === null
          ? "20/50 EMA unavailable"
          : `Trend alignment failed: Close ₹${entryPrice}, 20 EMA ₹${r2(e20)}, 50 EMA ₹${r2(e50)}`
      );
    }

    // Gate C: Volume >= 1.3x 20-day SMA
    if (volumeRatio !== null && volumeRatio >= cfg.volumeMultiplier) {
      passedReasons.push(`Volume surge ${volumeRatio}x >= ${cfg.volumeMultiplier}x 20d avg`);
    } else {
      failedReasons.push(
        `Volume ${volumeRatio !== null ? `${volumeRatio}x` : "unavailable"} below ${cfg.volumeMultiplier}x 20d avg`
      );
    }

    // Gate D: 10d Relative Strength > NIFTY 50
    if (rsVsNifty !== null && rsVsNifty > 0) {
      passedReasons.push(`10d outperformance vs NIFTY (+${r2(rsVsNifty * 100)}%)`);
    } else {
      failedReasons.push(
        rsVsNifty === null
          ? "10-day relative strength unavailable"
          : `Underperforming NIFTY over 10d (${r2(rsVsNifty * 100)}%)`
      );
    }
  }

  // Gate E: Setup (10d High Breakout OR 20 EMA Pullback Bounce)
  const h10 = i >= cfg.lookbackHighDays ? highestHigh(highs, cfg.lookbackHighDays, i) : null;
  const isBreakout = Boolean(latestBar && h10 !== null && latestBar.close > h10);
  const isPullback = Boolean(latestBar && e20 !== null && latestBar.low <= e20 && latestBar.close > e20);
  const setupType: "BREAKOUT" | "PULLBACK" | "NONE" = isBreakout
    ? "BREAKOUT"
    : isPullback
    ? "PULLBACK"
    : "NONE";

  if (latestBar && bars.length >= 50) {
    if (isBreakout) {
      passedReasons.push(`10-day high breakout (Close ₹${entryPrice} > ₹${r2(h10!)})`);
    } else if (isPullback) {
      passedReasons.push(`20 EMA pullback bounce (Low ₹${r2(latestBar.low)} <= ₹${r2(e20!)} < Close)`);
    } else {
      failedReasons.push(
        `No Breakout (10d high ₹${h10 !== null ? r2(h10) : "—"}) or 20 EMA pullback trigger`
      );
    }
  }

  // Gate F & Structural Levels
  const qty = entryPrice > 0 ? Math.floor(cfg.allocationPerTrade / entryPrice) : 0;
  if (latestBar && bars.length >= 50 && qty <= 0) {
    failedReasons.push(`Cannot size >= 1 share within ₹${cfg.allocationPerTrade.toLocaleString("en-IN")}`);
  } else if (qty > 0 && latestBar && bars.length >= 50) {
    passedReasons.push(`₹10k position sizing: ${qty} sh (₹${r2(qty * entryPrice).toLocaleString("en-IN")})`);
  }

  const trailingStart = Math.max(0, i - cfg.trailingLowDays);
  const swingLow = i >= 0 ? Math.min(...lows.slice(trailingStart, i + 1)) : 0;
  const rawStopDist = latestBar ? Math.max(0, latestBar.close - swingLow) : 0;
  const stopDist = latestBar
    ? Math.max(
        latestBar.close * cfg.minStopPct,
        Math.min(latestBar.close * cfg.maxStopPct, rawStopDist)
      )
    : 0;
  const stopLoss = latestBar ? r2(latestBar.close - stopDist) : 0;
  const stopPct = latestBar && latestBar.close > 0 ? r2((stopDist / latestBar.close) * 100) : 0;
  const targetPrice = latestBar ? r2(latestBar.close + cfg.targetMultiplier * stopDist) : 0;
  const breakevenTrigger = latestBar ? r2(latestBar.close + cfg.breakevenThresholdR * stopDist) : 0;
  const riskReward =
    entryPrice > stopLoss ? r2((targetPrice - entryPrice) / (entryPrice - stopLoss)) : cfg.targetMultiplier;
  const capitalAllocated = r2(qty * entryPrice);

  return {
    signalDate,
    verdict: failedReasons.length === 0 ? "BUY_SETUP" : "NO_TRADE",
    setupType,
    entryPrice,
    stopLoss,
    stopPct,
    targetPrice,
    breakevenTrigger,
    riskReward,
    qty,
    capitalAllocated,
    e20Series,
    e50Series,
    e20,
    e50,
    volumeRatio,
    stockRet10,
    niftyRet10,
    rsVsNifty,
    passedReasons,
    failedReasons,
  };
}

export function evaluateSingleStockSwingModeB(input: {
  symbol: string;
  name?: string | null;
  instrumentKey?: string | null;
  stockBars: DailyBar[];
  niftyBars: DailyBar[];
  liveQuote?: SwingCheckLiveQuote | null;
  now?: Date;
  // Set by the handler after adjustBackward: where the adjustments came from and how many were applied to these bars.
  corporateActions?: { source: string; applied: number };
}): SwingCheckEvaluation {
  const now = input.now ?? new Date();
  const cfg = SWING_CONFIG_DEFAULTS.MODE_B_10K;
  const bars = mergeTodayBar(input.stockBars, input.liveQuote, now);
  const niftyBars = input.niftyBars.slice().sort((a, b) => a.date.localeCompare(b.date));

  const todayYmd = istToday(now);
  const istMins = istMinutes(now).minutes;
  const tradingDay = isTradingDay(todayYmd);
  const isIntradayPartial = tradingDay && istMins >= 9 * 60 + 15 && istMins < 15 * 60 + 15;
  const intradayNotice = isIntradayPartial ? INTRADAY_PARTIAL_NOTICE : null;
  const todaySessionCompleted = !tradingDay || istMins >= 15 * 60 + 30;
  const quote = quoteFreshness(input.liveQuote, now, isIntradayPartial);
  const gap = firstUnadjustedGap(bars);
  const corporateActions = input.corporateActions ?? { source: "none", applied: 0 };

  const liveEval = evaluateModeBSeries(bars, niftyBars, cfg, now);
  const {
    signalDate,
    verdict,
    setupType,
    entryPrice,
    stopLoss,
    stopPct,
    targetPrice,
    breakevenTrigger,
    riskReward,
    qty,
    capitalAllocated,
    e20Series,
    e50Series,
    e20,
    e50,
    volumeRatio,
    stockRet10,
    niftyRet10,
    rsVsNifty,
    passedReasons,
    failedReasons,
  } = liveEval;
  const i = bars.length - 1;
  const latestBar = i >= 0 ? bars[i] : null;

  // Evaluate most recent closed EOD candle independently of ongoing intraday session
  const completedStockBars = todaySessionCompleted ? bars : bars.filter((b) => b.date < todayYmd);
  const completedNiftyBars = todaySessionCompleted ? niftyBars : niftyBars.filter((b) => b.date < todayYmd);
  let lastCompletedEod: LastCompletedEodVerdict | null = null;
  if (completedStockBars.length > 0) {
    const eodEval = evaluateModeBSeries(completedStockBars, completedNiftyBars, cfg, now);
    const eodGap = firstUnadjustedGap(completedStockBars);
    lastCompletedEod = {
      signalDate: eodEval.signalDate,
      verdict: eodGap ? "NO_TRADE" : eodEval.verdict,
      setupType: eodEval.setupType,
      entryPrice: eodEval.entryPrice,
      stopLoss: eodEval.stopLoss,
      targetPrice: eodEval.targetPrice,
      volumeRatio: eodEval.volumeRatio,
      rsVsNiftyPct: eodEval.rsVsNifty !== null ? r2(eodEval.rsVsNifty * 100) : null,
      summaryReason: eodGap
        ? gapReason(eodGap)
        : eodEval.verdict === "BUY_SETUP"
          ? `Qualified all Mode B gates (${eodEval.setupType}) on EOD close`
          : eodEval.failedReasons[0] ?? "Did not qualify Mode B criteria",
    };
  }

  // Advisory Check 1: NIFTY Trend (50-day EMA)
  const niftyCloses = niftyBars.map((b) => b.close);
  const niftyIdx = niftyBars.length - 1;
  const niftyClose = niftyIdx >= 0 ? r2(niftyCloses[niftyIdx]) : null;
  const niftyEma50Raw = niftyIdx >= 49 ? emaSeries(niftyCloses, 50)[niftyIdx] : null;
  const niftyEma50 = niftyEma50Raw !== null ? r2(niftyEma50Raw) : null;
  const aboveEma50 = niftyClose !== null && niftyEma50 !== null ? niftyClose > niftyEma50 : null;
  const niftyTrend: SwingAdvisoryChecks["niftyTrend"] = {
    status: aboveEma50 === null ? "UNAVAILABLE" : aboveEma50 ? "BULLISH" : "BEARISH",
    aboveEma50,
    niftyClose,
    niftyEma50,
    detail:
      aboveEma50 === null
        ? "Insufficient NIFTY 50 daily history for 50-day EMA"
        : aboveEma50
        ? `NIFTY 50 (${niftyClose!.toLocaleString("en-IN")}) is above 50-day EMA (${niftyEma50!.toLocaleString("en-IN")})`
        : `NIFTY 50 (${niftyClose!.toLocaleString("en-IN")}) is below 50-day EMA (${niftyEma50!.toLocaleString("en-IN")})`,
  };

  const estimatedDeliveryCosts =
    qty > 0 && entryPrice > 0 && targetPrice > 0
      ? roundTripDeliveryCharges("LONG", entryPrice, targetPrice, qty, false)
      : { brokerage: 0, exchange: 0, sebi: 0, stt: 0, stamp: 0, dpCharge: 0, gst: 0, total: 0 };
  const stopCosts =
    qty > 0 && entryPrice > 0 && stopLoss > 0
      ? roundTripDeliveryCharges("LONG", entryPrice, stopLoss, qty, false)
      : { total: 0 };

  const estimatedTargetGrossPnl = r2((targetPrice - entryPrice) * qty);
  const estimatedTargetNetPnl = r2(estimatedTargetGrossPnl - estimatedDeliveryCosts.total);
  const estimatedStopNetPnl = r2((stopLoss - entryPrice) * qty - stopCosts.total);

  // Advisory Check 2: Rising 20/50 EMA & Volume
  const e20Prev5 = i >= 5 ? e20Series[i - 5] : null;
  const e50Prev5 = i >= 5 ? e50Series[i - 5] : null;
  const ema20Rising = e20 !== null && e20Prev5 !== null ? e20 > e20Prev5 : false;
  const ema50Rising = e50 !== null && e50Prev5 !== null ? e50 > e50Prev5 : false;
  const nearOrAboveEma = Boolean(
    latestBar && e20 !== null && e50 !== null && latestBar.close >= e20 * 0.985 && latestBar.close >= e50
  );
  const aboveAvgVolume = Boolean(volumeRatio !== null && volumeRatio > 1);
  const emaVolumeStatus: SwingAdvisoryChecks["emaVolume"]["status"] =
    e20 === null || e50 === null
      ? "UNAVAILABLE"
      : nearOrAboveEma && ema20Rising && ema50Rising && aboveAvgVolume
      ? "STRONG"
      : nearOrAboveEma || aboveAvgVolume
      ? "MIXED"
      : "WEAK";

  // Advisory Check 3: Liquidity & Surveillance warning
  const recent20 = bars.slice(-20);
  const zeroVolumeDays = recent20.filter((b) => !(b.volume > 0)).length;
  const avgDailyValueInr =
    recent20.length > 0
      ? recent20.reduce((sum, b) => sum + b.close * b.volume, 0) / recent20.length
      : null;
  const avgDailyValueCr = avgDailyValueInr !== null ? r2(avgDailyValueInr / 1e7) : null;
  const labelText = `${input.symbol} ${input.name ?? ""}`.toUpperCase();
  const surveillanceHint = /-BE\b|\b(ASM|GSM|T2T|SURVEILLANCE)\b/.test(labelText);

  let liquiditySeverity: "OK" | "CAUTION" | "WARNING" = "OK";
  let liquidityFlagged = false;
  let liquidityDetail = "Healthy daily traded value";
  if (surveillanceHint) {
    liquiditySeverity = "WARNING";
    liquidityFlagged = true;
    liquidityDetail = "Surveillance / T2T marker detected in symbol or series name";
  } else if (avgDailyValueCr === null || recent20.length < 5) {
    liquiditySeverity = "CAUTION";
    liquidityFlagged = true;
    liquidityDetail = "Insufficient recent sessions to measure daily turnover";
  } else if (avgDailyValueCr < 5 || zeroVolumeDays > 1) {
    liquiditySeverity = "WARNING";
    liquidityFlagged = true;
    liquidityDetail = `Low liquidity: avg daily turnover ₹${avgDailyValueCr} Cr (${zeroVolumeDays} zero-vol days in 20d)`;
  } else if (avgDailyValueCr < 15 || zeroVolumeDays === 1) {
    liquiditySeverity = "CAUTION";
    liquidityFlagged = true;
    liquidityDetail = `Moderate liquidity: avg daily turnover ₹${avgDailyValueCr} Cr`;
  } else {
    liquidityDetail = `Liquid: avg daily turnover ₹${avgDailyValueCr} Cr over ${recent20.length}d`;
  }

  return {
    symbol: input.symbol.toUpperCase(),
    name: input.name ?? null,
    instrumentKey: input.instrumentKey ?? null,
    checkedAt: now.toISOString(),
    signalDate,
    isIntradayPartial,
    intradayNotice,
    lastCompletedEod,
    verdict: gap ? "NO_TRADE" : verdict,
    setupType,
    entryPrice,
    stopLoss,
    stopPct,
    targetPrice,
    breakevenTrigger,
    riskReward,
    maxHoldDays: cfg.maxHoldingDays,
    maxExitDate: addWeekdays(signalDate, cfg.maxHoldingDays),
    qty,
    capitalAllocated,
    estimatedTargetGrossPnl,
    estimatedTargetNetPnl,
    estimatedStopNetPnl,
    estimatedDeliveryCosts: {
      brokerage: r2(estimatedDeliveryCosts.brokerage),
      exchange: r2(estimatedDeliveryCosts.exchange),
      sebi: r2(estimatedDeliveryCosts.sebi),
      stt: r2(estimatedDeliveryCosts.stt),
      stamp: r2(estimatedDeliveryCosts.stamp),
      dpCharge: r2(estimatedDeliveryCosts.dpCharge),
      gst: r2(estimatedDeliveryCosts.gst),
      total: r2(estimatedDeliveryCosts.total),
    },
    metrics: {
      lastClose: entryPrice,
      liveLtp: input.liveQuote?.ltp != null ? r2(input.liveQuote.ltp) : null,
      ema20: e20 !== null ? r2(e20) : null,
      ema50: e50 !== null ? r2(e50) : null,
      volumeRatio,
      stockReturn10dPct: stockRet10 !== null ? r2(stockRet10 * 100) : null,
      niftyReturn10dPct: niftyRet10 !== null ? r2(niftyRet10 * 100) : null,
      rsVsNiftyPct: rsVsNifty !== null ? r2(rsVsNifty * 100) : null,
    },
    passedReasons,
    failedReasons: gap ? [gapReason(gap), ...failedReasons] : failedReasons,
    advisoryChecks: {
      niftyTrend,
      emaVolume: {
        status: emaVolumeStatus,
        nearOrAboveEma,
        ema20Rising,
        ema50Rising,
        aboveAvgVolume,
        volumeRatio,
        ema20: e20 !== null ? r2(e20) : null,
        ema50: e50 !== null ? r2(e50) : null,
        detail:
          e20 === null || e50 === null
            ? "20/50 EMA unavailable"
            : `20 EMA ${ema20Rising ? "rising" : "flat/falling"}, 50 EMA ${ema50Rising ? "rising" : "flat/falling"}, Vol ${volumeRatio ?? "—"}x 20d avg`,
      },
      liquidityWarning: {
        flagged: liquidityFlagged,
        severity: liquiditySeverity,
        avgDailyValueCr,
        zeroVolumeDays,
        detail: liquidityDetail,
      },
    },
    dataQuality: {
      quote,
      corporateActions: {
        source: corporateActions.source,
        applied: corporateActions.applied,
        detail: corporateActions.applied > 0
          ? `${corporateActions.applied} verified split/bonus adjustment(s) applied before the indicators`
          : "No verified split or bonus record applied; prices are used as stored. The gap guard below still applies.",
      },
      unadjustedGap: gap
        ? { flagged: true, date: gap.date, movePct: gap.movePct, detail: gapReason(gap) }
        : { flagged: false, date: null, movePct: null, detail: `No open gap above ${UNADJUSTED_MOVE_LIMIT * 100}% in the stored bars` },
    },
  };
}
