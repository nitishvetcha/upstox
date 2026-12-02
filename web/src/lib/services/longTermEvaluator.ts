// Long-term stock evaluation: fundamentals + daily candles -> score, verdict, holding horizon and a capital plan.
// Pure: no I/O, the clock is passed in. Scoring maxima: fundamentals 48, valuation 20, technicals 32 (total 100).
import type { DailyBar } from "../stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../stockV2/risk.ts";
import type { CorporateAction, FundamentalsBundle, Hist } from "./longTermFundamentals.ts";

export const DEFAULT_LONG_TERM_CAPITAL = 25_000;
export const MAX_FUNDAMENTALS = 48;
export const MAX_VALUATION = 20;
export const MAX_TECHNICALS = 32;
const STRONG_FUNDAMENTALS = 30; // of 48
const REASONABLE_VALUATION = 10; // of 20
const STRONG_TECHNICALS = 20; // of 32
const REVIEW_DAYS = 90;

export type Horizon = "CORE_LONG_TERM" | "MEDIUM_POSITIONAL" | "SHORT_POSITIONAL" | "AVOID";
export type Verdict = "CORE_ACCUMULATE" | "ACCUMULATE_ON_DIPS" | "POSITIONAL_ONLY" | "AVOID";

export interface LongTermInput {
  symbol: string;
  capital: number;
  now: Date;
  ltp: number | null;               // last price, if known; otherwise the last candle close is used
  fundamentals: FundamentalsBundle | null;
  candles: DailyBar[];              // oldest first
}

export interface LongTermResult {
  symbol: string;
  score: number;
  verdict: Verdict;
  horizon: { code: Horizon; label: string; reasons: string[] };
  subscores: { fundamentals: number | null; valuation: number | null; technicals: number };
  technicals: { ltp: number | null; sma50: number | null; sma200: number | null; high52w: number | null; low52w: number | null; atr14: number | null };
  valuation: { pe: number | null; sectorPe: number | null; pb: number | null; sectorPb: number | null; verdict: string };
  plan: {
    capital: number;
    qty: number;
    price: number | null;
    deliveryChargesRoundTripEst: number | null;
    accumulationZone: { low: number; high: number } | null;
    reviewLevel: number | null;
    reviewLevelBasis: string | null;
    reviewDate: string;
  };
  corporateActions: { upcoming: CorporateAction[]; recent: CorporateAction[] };
  dataQuality: { partial: boolean; missing: string[] };
}

export const sma = (bars: DailyBar[], n: number): number | null =>
  bars.length >= n ? round2(bars.slice(-n).reduce((s, b) => s + b.close, 0) / n) : null;

export function atr14(bars: DailyBar[]): number | null {
  if (bars.length < 15) return null;
  const trs = bars.slice(1).map((b, i) => {
    const prev = bars[i]!.close;
    return Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
  });
  return round2(trs.slice(-14).reduce((s, v) => s + v, 0) / 14);
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const latest = (h: Hist[] | null | undefined) => (h && h.length ? h[0]! : null);

// Per-endpoint fundamental points. A missing input scores 0 and is listed, never guessed.
function scoreFundamentals(f: FundamentalsBundle, missing: string[]): number {
  let pts = 0;
  const kr = f.keyRatios;
  if (kr?.ROE?.company != null) pts += kr.ROE.company > 15 ? 8 : kr.ROE.company > 10 ? 4 : 0; else missing.push("ROE");
  if (kr?.ROCE?.company != null) pts += kr.ROCE.company > 15 ? 8 : kr.ROCE.company > 10 ? 4 : 0; else missing.push("ROCE");
  const rev = latest(f.revenue);
  if (rev?.change != null) pts += rev.change > 10 ? 6 : rev.change > 0 ? 3 : 0; else missing.push("revenue growth");
  const np = latest(f.netProfit);
  if (np?.change != null) pts += np.change > 10 ? 6 : np.change > 0 ? 3 : 0; else missing.push("net profit growth");
  const ocf = latest(f.operatingCashFlow);
  if (ocf) pts += ocf.value > 0 ? 6 : 0; else missing.push("operating cash flow");
  const debt = f.liabilityToAsset?.[0];
  if (debt) pts += debt.ratio <= 0.6 ? 4 : debt.ratio <= 0.8 ? 2 : 0; else missing.push("balance sheet");
  const prom = f.holdings?.promoters;
  if (prom && prom.length >= 2) pts += prom[0]!.value >= prom[1]!.value ? 5 : 0; else missing.push("promoter holding trend");
  const fii = f.holdings?.fii;
  const dii = f.holdings?.other_dii;
  if (fii && dii && fii.length >= 2 && dii.length >= 2) pts += fii[0]!.value + dii[0]!.value >= fii[1]!.value + dii[1]!.value ? 5 : 0;
  else missing.push("FII/DII holding trend");
  return pts;
}

// Valuation against the sector benchmark served with the key ratios. Up to 10 points each for P/E and P/B.
function scoreValuation(f: FundamentalsBundle, missing: string[]): { points: number; pe: number | null; sectorPe: number | null; pb: number | null; sectorPb: number | null; verdict: string } {
  const pe = f.keyRatios?.["P/E"] ?? null;
  const pb = f.keyRatios?.["P/B"] ?? null;
  let pts = 0;
  const band = (co: number | null | undefined, sec: number | null | undefined): number => {
    if (co == null || sec == null || sec <= 0) return 0;
    if (co <= sec) return 10;
    if (co <= sec * 1.2) return 5;
    return 0;
  };
  if (!pe || pe.company == null || pe.sector == null) missing.push("P/E vs sector");
  if (!pb || pb.company == null || pb.sector == null) missing.push("P/B vs sector");
  pts += band(pe?.company, pe?.sector) + band(pb?.company, pb?.sector);
  const benchmarked = pe?.company != null && pe.sector != null || pb?.company != null && pb.sector != null;
  const verdict = !benchmarked ? "Unknown (no sector benchmark)" : pts >= 15 ? "Reasonable vs sector" : pts >= 5 ? "Slightly rich vs sector" : "Rich vs sector";
  return { points: pts, pe: pe?.company ?? null, sectorPe: pe?.sector ?? null, pb: pb?.company ?? null, sectorPb: pb?.sector ?? null, verdict };
}

// Trend, moving averages, 52-week range, volatility floor. Each rule's points are kept small and explained by the horizon text.
function scoreTechnicals(ltp: number | null, bars: DailyBar[]) {
  const sma50 = sma(bars, 50);
  const sma200 = sma(bars, 200);
  const window = bars.slice(-252);
  const high52w = window.length ? Math.max(...window.map((b) => b.high)) : null;
  const low52w = window.length ? Math.min(...window.map((b) => b.low)) : null;
  const atr = atr14(bars);
  let pts = 0;
  if (ltp != null && sma200 != null) pts += ltp > sma200 ? 10 : 0;
  if (sma50 != null && sma200 != null) pts += sma50 > sma200 ? 8 : 0;
  if (ltp != null && sma50 != null) pts += ltp > sma50 ? 6 : 0;
  if (ltp != null && high52w != null) pts += ltp >= high52w * 0.85 ? 4 : 0;
  if (ltp != null && atr != null) pts += atr / ltp <= 0.04 ? 4 : 0;
  return { points: pts, sma50, sma200, high52w: high52w == null ? null : round2(high52w), low52w: low52w == null ? null : round2(low52w), atr14: atr };
}

function horizonFor(fund: number | null, val: number, tech: number, ltp: number | null, sma200: number | null): { code: Horizon; reasons: string[] } {
  const downtrend = ltp != null && sma200 != null && ltp < sma200;
  const reasons: string[] = [];
  if (fund === null) reasons.push("Fundamentals unavailable: horizon limited to technical evidence only.");
  if (downtrend) reasons.push("Price is below the 200-day average (downtrend).");
  if (fund !== null && fund >= STRONG_FUNDAMENTALS && val >= REASONABLE_VALUATION && !downtrend) {
    return { code: "CORE_LONG_TERM", reasons: [...reasons, "Strong fundamentals with reasonable valuation against the sector."] };
  }
  if (fund !== null && fund >= STRONG_FUNDAMENTALS && val < REASONABLE_VALUATION && !downtrend) {
    return { code: "MEDIUM_POSITIONAL", reasons: [...reasons, "Strong growth and trend, but valuation is rich against the sector: a 6–12 month positional horizon fits better."] };
  }
  if (tech >= STRONG_TECHNICALS && !downtrend) {
    return { code: "SHORT_POSITIONAL", reasons: [...reasons, fund === null ? "Strong technicals; fundamentals not available to support a longer horizon." : "Strong technicals with average fundamentals: a 1–3 month positional horizon."] };
  }
  return { code: "AVOID", reasons: [...reasons, "Weak fundamentals or a downtrend: no long-term holding is supported."] };
}

const HORIZON_LABEL: Record<Horizon, string> = {
  CORE_LONG_TERM: "12–36+ Months (Core Long-Term)",
  MEDIUM_POSITIONAL: "6–12 Months (Medium-Term Positional)",
  SHORT_POSITIONAL: "1–3 Months (Short Positional)",
  AVOID: "0 Months (Avoid)",
};
const VERDICT_FOR: Record<Horizon, Verdict> = {
  CORE_LONG_TERM: "CORE_ACCUMULATE",
  MEDIUM_POSITIONAL: "ACCUMULATE_ON_DIPS",
  SHORT_POSITIONAL: "POSITIONAL_ONLY",
  AVOID: "AVOID",
};

export function evaluateLongTerm(input: LongTermInput): LongTermResult {
  const bars = input.candles;
  const lastClose = bars.length ? bars[bars.length - 1]!.close : null;
  const ltp = input.ltp != null && input.ltp > 0 ? input.ltp : lastClose;
  const missing: string[] = [];
  const f = input.fundamentals;
  if (!f) missing.push("all fundamentals endpoints");
  else missing.push(...f.errors.map((e) => `endpoint failed: ${e}`));
  if (bars.length < 200) missing.push(`${200 - bars.length} daily candles below the 200-day window`);

  const fundPts = f ? scoreFundamentals(f, missing) : null;
  const val = f ? scoreValuation(f, missing) : { points: 0, pe: null, sectorPe: null, pb: null, sectorPb: null, verdict: "Unknown (no fundamentals)" };
  const tech = scoreTechnicals(ltp, bars);
  const score = Math.round((fundPts ?? 0) + val.points + tech.points);

  const h = horizonFor(fundPts, val.points, tech.points, ltp, tech.sma200);
  const qty = ltp && ltp > 0 ? Math.floor(input.capital / ltp) : 0;

  // Accumulation zone: between the 200-day and 50-day averages. Review level: the higher of the 200-day average
  // (structural, if below price) and a 2×ATR volatility floor under price.
  const zone = tech.sma50 != null && tech.sma200 != null ? { low: Math.min(tech.sma50, tech.sma200), high: Math.max(tech.sma50, tech.sma200) } : null;
  const volFloor = ltp != null && tech.atr14 != null ? round2(ltp - 2 * tech.atr14) : null;
  let reviewLevel: number | null = volFloor;
  let basis: string | null = volFloor != null ? "2×ATR volatility floor" : null;
  if (tech.sma200 != null && ltp != null && tech.sma200 < ltp && (volFloor == null || tech.sma200 > volFloor)) {
    reviewLevel = tech.sma200;
    basis = "200-day average (structural)";
  }

  const reviewDate = new Date(input.now.getTime() + REVIEW_DAYS * 86_400_000).toISOString().slice(0, 10);
  const charges = ltp && qty > 0 ? roundTripDeliveryCharges("LONG", ltp, ltp, qty).total : null;

  const today = input.now.getTime();
  const actions = f?.corporateActions ?? [];
  const dated = actions.map((a) => ({ a, t: Date.parse(a.expiryDate) })).filter((x) => Number.isFinite(x.t));
  const upcoming = dated.filter((x) => x.t >= today).map((x) => x.a);
  const recent = dated.filter((x) => x.t < today && today - x.t <= 90 * 86_400_000).map((x) => x.a);

  return {
    symbol: input.symbol,
    score: Math.min(100, Math.max(0, score)),
    verdict: VERDICT_FOR[h.code],
    horizon: { code: h.code, label: HORIZON_LABEL[h.code], reasons: h.reasons },
    subscores: { fundamentals: fundPts, valuation: f ? val.points : null, technicals: tech.points },
    technicals: { ltp, sma50: tech.sma50, sma200: tech.sma200, high52w: tech.high52w, low52w: tech.low52w, atr14: tech.atr14 },
    valuation: { pe: val.pe, sectorPe: val.sectorPe, pb: val.pb, sectorPb: val.sectorPb, verdict: val.verdict },
    plan: {
      capital: input.capital,
      qty,
      price: ltp,
      deliveryChargesRoundTripEst: charges,
      accumulationZone: zone,
      reviewLevel,
      reviewLevelBasis: basis,
      reviewDate,
    },
    corporateActions: { upcoming, recent },
    dataQuality: { partial: missing.length > 0, missing },
  };
}
