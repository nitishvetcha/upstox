// Long-term stock evaluation: fundamentals + daily candles -> score, verdict, holding horizon and a capital plan.
// Pure: no I/O, the clock is passed in. Scoring maxima: fundamentals 48, valuation 20, technicals 32 (total 100).
import type { DailyBar } from "../stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../stockV2/risk.ts";
import type { CorporateAction, FundamentalsBundle, Hist } from "./longTermFundamentals.ts";
import { buildLongTermModel, type LongTermModel } from "./longTermTargets.ts";
import { pledgeWarning, priceToBook, priceToEarnings, type QuarterlyFundamentals } from "./longTermQuarterly.ts";

export const DEFAULT_LONG_TERM_CAPITAL = 25_000;
export const MAX_FUNDAMENTALS = 48;
export const MAX_VALUATION = 20;
export const MAX_TECHNICALS = 32;
const STRONG_FUNDAMENTALS = 30; // of 48
const REASONABLE_VALUATION = 10; // of 20
const STRONG_TECHNICALS = 20; // of 32
const REVIEW_DAYS = 90;

export type Horizon = "CORE_LONG_TERM" | "MEDIUM_POSITIONAL" | "SHORT_POSITIONAL" | "AVOID";
export type Verdict = "CORE_ACCUMULATE" | "ACCUMULATE_ON_DIPS" | "POSITIONAL_ONLY" | "AVOID" | "WATCHLIST_DOWNTREND";

export interface LongTermInput {
  symbol: string;
  capital: number;
  now: Date;
  ltp: number | null;               // last price, if known; otherwise the last candle close is used
  fundamentals: FundamentalsBundle | null;
  candles: DailyBar[];              // oldest first
  quarterly?: QuarterlyFundamentals | null; // trailing four-quarter EPS and BVPS: P/E and P/B at the live price when present
}

export interface LongTermProof {
  profitCagr3y: number | null;     // percent, latest fiscal year against three years earlier
  roe: number | null;
  roce: number | null;
  liabToEquity: number | null;     // total liabilities / equity: an upper bound for D/E (borrowings are not served)
  multiYear: string;               // e.g. "2 of 3 fiscal years with revenue and profit growth"
  ltpVs200: "ABOVE" | "BELOW" | null;
  goldenCross: boolean | null;     // 50 DMA at or above 200 DMA
  promoterPledgePct?: number | null; // share of promoter holding pledged, when a quarterly record serves it
  pledgeWarning?: boolean;           // pledge above the risk threshold: shown as a warning, does not change the verdict
}

export interface LongTermResult {
  symbol: string;
  score: number;
  verdict: Verdict;
  proof: LongTermProof;
  horizon: { code: Horizon; label: string; reasons: string[] };
  model: LongTermModel; // directional model estimate: direction, horizon bucket and ATR / structural levels
  subscores: { fundamentals: number | null; valuation: number | null; technicals: number };
  technicals: { ltp: number | null; sma50: number | null; sma200: number | null; high52w: number | null; low52w: number | null; atr14: number | null };
  // pe / pb are the key-ratio values as served (snapshot). peRepriced / pbRepriced scale them to the current price; the
  // band score uses the repriced values when they exist. earningsYieldPct = 100 / peRepriced ?? pe.
  valuation: {
    pe: number | null; sectorPe: number | null; pb: number | null; sectorPb: number | null; verdict: string;
    peRepriced?: number | null; pbRepriced?: number | null; earningsYieldPct?: number | null;
    valuationBasis?: "TTM_EPS_BVPS_AT_LIVE_PRICE" | "REPRICED_AT_CURRENT_PRICE" | "SNAPSHOT_AS_SERVED";
    repricedFrom?: { date: string; close: number } | null; // the daily close the served multiples are taken to match
  };
  // asOf: the newest fiscal period in the income statement ("Mar 2026"); fetchedAt: when the bundle was pulled.
  fundamentals: { asOf: string | null; fetchedAt: string | null; source: "Upstox fundamentals" | "unavailable" };
  plan: {
    capital: number;
    qty: number;
    price: number | null;
    priceSource: "LIVE_QUOTE" | "LAST_CLOSE" | "NONE";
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

// Served multiples scale with price: P/E at today's price = served P/E x price / the close the snapshot was taken on.
const repriced = (served: number | null | undefined, price: number | null, ref: { close: number } | null): number | null =>
  served != null && price != null && price > 0 && ref != null && ref.close > 0 ? round2((served * price) / ref.close) : null;

// The daily close on the IST date the bundle was fetched (or the last close before it). Null when the bars do not reach back.
export function snapshotReference(bars: DailyBar[], fetchedAt: string | null): { date: string; close: number } | null {
  const t = fetchedAt ? Date.parse(fetchedAt) : NaN;
  if (!Number.isFinite(t)) return null;
  const ymd = new Date(t + 330 * 60_000).toISOString().slice(0, 10);
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i]!.date <= ymd) return { date: bars[i]!.date, close: bars[i]!.close };
  return null;
}

// Valuation against the sector benchmark served with the key ratios. Up to 10 points each for P/E and P/B.
// P/E and P/B from the live price and the trailing four-quarter EPS and BVPS when the quarterly record has them. Otherwise
// the served multiples are rescaled from the snapshot close, labelled as repriced.
function scoreValuation(f: FundamentalsBundle, missing: string[], price: number | null, ref: { date: string; close: number } | null, q: QuarterlyFundamentals | null) {
  const pe = f.keyRatios?.["P/E"] ?? null;
  const pb = f.keyRatios?.["P/B"] ?? null;
  const peDirect = priceToEarnings(price, q);
  const pbDirect = priceToBook(price, q);
  const peServed = repriced(pe?.company, price, ref);
  const pbServed = repriced(pb?.company, price, ref);
  const peNow = peDirect ?? peServed;
  const pbNow = pbDirect ?? pbServed;
  const servedUsed = (peDirect === null && peServed !== null) || (pbDirect === null && pbServed !== null);
  const directUsed = peDirect !== null || pbDirect !== null;
  let pts = 0;
  const band = (co: number | null | undefined, sec: number | null | undefined): number => {
    if (co == null || sec == null || sec <= 0) return 0;
    if (co <= sec) return 10;
    if (co <= sec * 1.2) return 5;
    return 0;
  };
  if (!pe || pe.company == null || pe.sector == null) missing.push("P/E vs sector");
  if (!pb || pb.company == null || pb.sector == null) missing.push("P/B vs sector");
  pts += band(peNow ?? pe?.company, pe?.sector) + band(pbNow ?? pb?.company, pb?.sector);
  const benchmarked = pe?.company != null && pe.sector != null || pb?.company != null && pb.sector != null;
  const verdict = !benchmarked ? "Unknown (no sector benchmark)" : pts >= 15 ? "Reasonable vs sector" : pts >= 5 ? "Slightly rich vs sector" : "Rich vs sector";
  const repricedAny = servedUsed;
  return {
    points: pts, pe: pe?.company ?? null, sectorPe: pe?.sector ?? null, pb: pb?.company ?? null, sectorPb: pb?.sector ?? null, verdict,
    peRepriced: peNow, pbRepriced: pbNow,
    earningsYieldPct: (peNow ?? pe?.company ?? 0) > 0 ? round2(100 / (peNow ?? pe!.company!)) : null,
    valuationBasis: repricedAny ? "REPRICED_AT_CURRENT_PRICE" as const : directUsed ? "TTM_EPS_BVPS_AT_LIVE_PRICE" as const : "SNAPSHOT_AS_SERVED" as const,
    repricedFrom: repricedAny && ref ? { date: ref.date, close: ref.close } : null,
  };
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

// ── Multi-year consistency, leverage and trend guards ───────────────────────────

export function fiscalYearOf(period: string): number | null {
  const m = period.match(/(\d{4})/);
  return m ? Number(m[1]) : null;
}

// Value per fiscal year. The served history can skip years, so years are keyed, never taken by list position.
export function valueByYear(hist: Hist[] | null | undefined): Map<number, number> {
  const out = new Map<number, number>();
  for (const h of hist ?? []) {
    const y = fiscalYearOf(h.period);
    if (y != null && Number.isFinite(h.value)) out.set(y, h.value);
  }
  return out;
}

// Growth in percent for each fiscal year whose previous year is also served.
export function yearlyGrowth(hist: Hist[] | null | undefined): Map<number, number> {
  const byYear = valueByYear(hist);
  const out = new Map<number, number>();
  for (const [y, v] of byYear) {
    const prev = byYear.get(y - 1);
    if (prev != null && prev > 0) out.set(y, (v / prev - 1) * 100);
  }
  return out;
}

// Core compounders must show revenue and profit growth in at least 2 of the last 3 fiscal years.
// One strong year after flat or falling years is a cyclical spike, not a compounder.
export function multiYearConsistency(f: FundamentalsBundle | null): { ok: boolean; positiveYears: number; checkedYears: number; profitCagr3y: number | null } {
  const profitByYear = valueByYear(f?.netProfit);
  const latest = Math.max(...valueByYear(f?.revenue).keys(), -Infinity);
  if (!f || !Number.isFinite(latest)) return { ok: false, positiveYears: 0, checkedYears: 0, profitCagr3y: null };
  const rg = yearlyGrowth(f.revenue);
  const pg = yearlyGrowth(f.netProfit);
  let positive = 0;
  let checked = 0;
  for (const y of [latest, latest - 1, latest - 2]) {
    if (!rg.has(y) || !pg.has(y)) continue;
    checked++;
    if ((rg.get(y) as number) > 0 && (pg.get(y) as number) > 0) positive++;
  }
  const p0 = profitByYear.get(latest - 3);
  const p1 = profitByYear.get(latest);
  const profitCagr3y = p0 != null && p1 != null && p0 > 0 && p1 > 0 ? round2((Math.pow(p1 / p0, 1 / 3) - 1) * 100) : null;
  return { ok: positive >= 2, positiveYears: positive, checkedYears: checked, profitCagr3y };
}

// Liabilities over equity from the latest balance sheet. Equity = assets - liabilities. Not a true D/E.
export function liabilitiesToEquity(f: FundamentalsBundle | null): number | null {
  const r = f?.liabilityToAsset?.[0]?.ratio;
  if (r == null || !Number.isFinite(r)) return null;
  if (r >= 1) return Infinity; // equity is zero or negative
  return round2(r / (1 - r));
}

export function applyVerdictGuards(args: {
  verdict: Verdict;
  fundamentalsStrong: boolean;
  ltp: number | null;
  sma50: number | null;
  sma200: number | null;
  multiYearOk: boolean;
  liabToEquity: number | null;
  ocfPositive: boolean | null;
}): { verdict: Verdict; notes: string[] } {
  const notes: string[] = [];
  let v = args.verdict;
  const knife = args.ltp != null && args.sma200 != null && args.ltp < args.sma200;
  // Falling-knife guard: strong fundamentals below the 200 DMA are watch-only until price reclaims it.
  if (args.fundamentalsStrong && knife) {
    notes.push("Price is below the 200-day average: wait for it to reclaim the 200 DMA before deploying capital.");
    return { verdict: "WATCHLIST_DOWNTREND", notes };
  }
  if (v === "CORE_ACCUMULATE") {
    if (!args.multiYearOk) {
      v = "ACCUMULATE_ON_DIPS";
      notes.push("Fewer than 2 of the last 3 fiscal years show revenue and profit growth: not a multi-year compounder.");
    }
    if (args.sma50 == null || args.sma200 == null || args.sma50 < args.sma200) {
      v = v === "CORE_ACCUMULATE" ? "ACCUMULATE_ON_DIPS" : v;
      notes.push("50-day average is below the 200-day average: no golden cross yet.");
    }
  }
  if (args.liabToEquity != null && args.liabToEquity > 1.0) {
    const weakCash = args.ocfPositive !== true;
    notes.push(`Liabilities are ${args.liabToEquity === Infinity ? "above equity" : `${args.liabToEquity}× equity`} (a D/E upper bound above 1.0).`);
    if (weakCash) {
      v = "AVOID";
      notes.push("Operating cash flow is not clearly positive: avoid.");
    } else if (v === "CORE_ACCUMULATE" || v === "ACCUMULATE_ON_DIPS") {
      v = "POSITIONAL_ONLY";
    }
  }
  return { verdict: v, notes };
}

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
  const ref = f ? snapshotReference(bars, f.fetchedAt) : null;
  const val = f
    ? scoreValuation(f, missing, ltp, ref, input.quarterly ?? null)
    : {
        points: 0, pe: null, sectorPe: null, pb: null, sectorPb: null, verdict: "Unknown (no fundamentals)",
        peRepriced: null, pbRepriced: null, earningsYieldPct: null, valuationBasis: "SNAPSHOT_AS_SERVED" as const, repricedFrom: null,
      };
  const tech = scoreTechnicals(ltp, bars);
  const model = buildLongTermModel({
    bars, ltp, atr: tech.atr14, sma50: tech.sma50, sma200: tech.sma200, sma50TwentyAgo: sma(bars.slice(0, -20), 50),
  });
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

  const multi = multiYearConsistency(f);
  if (f && multi.checkedYears < 3) missing.push(`multi-year income history (${multi.checkedYears} of 3 fiscal years checkable)`);
  const liabToEquity = liabilitiesToEquity(f);
  const ocfLatest = f?.operatingCashFlow?.[0]?.value ?? null;
  const guard = applyVerdictGuards({
    verdict: VERDICT_FOR[h.code],
    fundamentalsStrong: fundPts != null && fundPts >= STRONG_FUNDAMENTALS,
    ltp,
    sma50: tech.sma50,
    sma200: tech.sma200,
    multiYearOk: multi.ok,
    liabToEquity,
    ocfPositive: ocfLatest == null ? null : ocfLatest > 0,
  });
  const roe = f?.keyRatios?.ROE?.company ?? null;
  const roce = f?.keyRatios?.ROCE?.company ?? null;
  const ltpVs200 = ltp != null && tech.sma200 != null ? (ltp >= tech.sma200 ? "ABOVE" : "BELOW") : null;
  const goldenCross = tech.sma50 != null && tech.sma200 != null ? tech.sma50 >= tech.sma200 : null;
  const proof: LongTermProof = {
    profitCagr3y: multi.profitCagr3y,
    roe,
    roce,
    liabToEquity: liabToEquity === Infinity ? null : liabToEquity,
    multiYear: multi.checkedYears === 0 ? "not enough fiscal years served" : `${multi.positiveYears} of ${multi.checkedYears} checkable fiscal years with revenue and profit growth`,
    ltpVs200,
    goldenCross,
    promoterPledgePct: input.quarterly?.promoterPledgePct ?? null,
    pledgeWarning: pledgeWarning(input.quarterly?.promoterPledgePct),
  };
  return {
    symbol: input.symbol,
    score: Math.min(100, Math.max(0, score)),
    verdict: guard.verdict,
    proof,
    horizon: { code: h.code, label: HORIZON_LABEL[h.code], reasons: [...h.reasons, ...guard.notes] },
    model,
    subscores: { fundamentals: fundPts, valuation: f ? val.points : null, technicals: tech.points },
    technicals: { ltp, sma50: tech.sma50, sma200: tech.sma200, high52w: tech.high52w, low52w: tech.low52w, atr14: tech.atr14 },
    valuation: {
      pe: val.pe, sectorPe: val.sectorPe, pb: val.pb, sectorPb: val.sectorPb, verdict: val.verdict,
      peRepriced: val.peRepriced, pbRepriced: val.pbRepriced, earningsYieldPct: val.earningsYieldPct,
      valuationBasis: val.valuationBasis, repricedFrom: val.repricedFrom,
    },
    fundamentals: {
      asOf: f ? (f.netProfit?.[0]?.period ?? f.revenue?.[0]?.period ?? null) : null,
      fetchedAt: f?.fetchedAt ?? null,
      source: f ? "Upstox fundamentals" : "unavailable",
    },
    plan: {
      capital: input.capital,
      qty,
      price: ltp,
      priceSource: input.ltp != null && input.ltp > 0 ? "LIVE_QUOTE" : lastClose != null ? "LAST_CLOSE" : "NONE",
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
