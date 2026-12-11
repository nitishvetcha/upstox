// Market Screener over the /long-term NSE universe (not only the Demat holdings). Pure: the route supplies the
// bars and fundamentals it has already fetched, this module ranks and badges them.
//
// RESEARCH ONLY. Both equity models behind this screen were tested In-Sample and neither graduated:
// Intraday-SIP-V1 is REFUTED / CLOSED (₹0) and gets no live alerts, and Positional-Momentum-V1 beat NIFTY 50 per unit of
// drawdown. These rows are research output, never an automated trading signal.
import { matchesPreset, SCREENER_PRESETS, type PresetId } from "./screenerPresets.ts";
import { qvmScore, QVM_DIGEST_MIN, type QvmBadge, type QvmResult } from "./qvmScore.ts";

export const SCREENER_UNIVERSE_LABEL = "Market Screener (NSE Universe)";
export const DIGEST_PRESETS: PresetId[] = ["DAILY_BREAKOUT", "MOMENTUM_LEADERS", "VOLUME_SHOCKER"];

export interface ScreenerStock {
  symbol: string;
  closes: readonly number[]; // oldest first
  volumes: readonly number[]; // oldest first, same length as closes
  ltp: number | null;
  ema200: number | null;
  atr: number | null;
  pe: number | null;
  sectorPe: number | null;
  pb: number | null;
  sectorPb: number | null;
  roePct: number | null;
  debtToEquity: number | null;
  pledgePct: number | null;
}

export interface ScreenerRow {
  symbol: string;
  ltp: number | null;
  qvm: QvmResult;
  presets: Record<string, boolean>;
  /** True when this row is a fresh BUY on a trigger chip and clears the digest's stricter score floor. */
  digestWorthy: boolean;
}

export function screenStock(s: ScreenerStock): ScreenerRow {
  const qvm = qvmScore({
    closes: s.closes, ltp: s.ltp, ema200: s.ema200, atr: s.atr,
    pe: s.pe, sectorPe: s.sectorPe, pb: s.pb, sectorPb: s.sectorPb,
    roePct: s.roePct, debtToEquity: s.debtToEquity, pledgePct: s.pledgePct,
  });
  const presetData = { closes: s.closes, volumes: s.volumes, roePct: s.roePct, debtToEquity: s.debtToEquity };
  const presets = Object.fromEntries(SCREENER_PRESETS.map((p) => [p.id, matchesPreset(p.id as PresetId, presetData)]));
  const onTrigger = DIGEST_PRESETS.some((id) => presets[id] === true);
  return {
    symbol: s.symbol,
    ltp: s.ltp,
    qvm,
    presets,
    digestWorthy: qvm.badge === "BUY" && qvm.score !== null && qvm.score >= QVM_DIGEST_MIN && onTrigger,
  };
}

// Highest QVM first. A row without a score sorts last: it is never promoted over a scored row.
export function screenUniverse(stocks: readonly ScreenerStock[]): ScreenerRow[] {
  return stocks
    .map(screenStock)
    .sort((a, b) => (b.qvm.score ?? -1) - (a.qvm.score ?? -1) || a.symbol.localeCompare(b.symbol));
}

export function rowsForPresetId(rows: readonly ScreenerRow[], id: PresetId): ScreenerRow[] {
  return id === "ALL" ? [...rows] : rows.filter((r) => r.presets[id] === true);
}

export function badgeCounts(rows: readonly ScreenerRow[]): Record<QvmBadge, number> {
  const out: Record<QvmBadge, number> = { BUY: 0, HOLD: 0, AVOID: 0 };
  for (const r of rows) out[r.qvm.badge]++;
  return out;
}
