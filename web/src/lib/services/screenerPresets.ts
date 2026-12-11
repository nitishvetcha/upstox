// Read-only screener presets for the /long-term chips. Pure predicates over data the app already holds.
// Missing data never matches (fail closed): a preset that cannot be evaluated for a stock reads "no".
import { rsi } from "./technicalAnalysis.ts";
import { volAdjustedMomentum } from "./qvmScore.ts";

export const SCREENER_BADGE = "MANUAL INVESTING RESEARCH ONLY — NOT AUTOMATED TRADING";
export const SCREENER_PRESETS = [
  { id: "ALL", label: "All" },
  { id: "FUNDAMENTALLY_STRONG", label: "Fundamentally Strong (Low Debt / High ROE)" },
  { id: "DAILY_BREAKOUT", label: "Daily Breakout" },
  { id: "VOLUME_SHOCKER", label: "Volume Shocker" },
  { id: "GOLDEN_CROSSOVER", label: "Golden Crossover" },
  { id: "OVERSOLD", label: "Oversold" },
  { id: "MOMENTUM_LEADERS", label: "Momentum Leaders (NSE Vol-Adjusted 6M/12M)" },
] as const;
export type PresetId = (typeof SCREENER_PRESETS)[number]["id"];

export const LOW_DEBT_MAX_D_E = 0.5;
export const HIGH_ROE_MIN_PCT = 15;
export const VOLUME_SHOCK_MULTIPLE = 2;
export const OVERSOLD_RSI = 30;
// A volatility-adjusted 6M+12M momentum figure at or above this is a "leader". The cross-sectional ordering is
// done by the screener, which sorts by QVM; this predicate is the per-stock floor for the chip.
export const MOMENTUM_LEADER_MIN = 1.0;

export interface PresetData {
  closes: readonly number[]; // oldest first
  volumes: readonly number[]; // oldest first, same length as closes
  roePct: number | null;
  debtToEquity: number | null;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sma = (xs: readonly number[], n: number) => (xs.length >= n ? mean(xs.slice(-n)) : null);

export function matchesPreset(id: PresetId, d: PresetData): boolean {
  const { closes, volumes } = d;
  const last = closes[closes.length - 1];
  switch (id) {
    case "ALL":
      return true;
    case "FUNDAMENTALLY_STRONG":
      return d.debtToEquity !== null && d.roePct !== null && d.debtToEquity <= LOW_DEBT_MAX_D_E && d.roePct >= HIGH_ROE_MIN_PCT;
    case "DAILY_BREAKOUT": {
      // Today's close above the highest close of the previous 20 sessions.
      if (closes.length < 21) return false;
      return last > Math.max(...closes.slice(-21, -1));
    }
    case "VOLUME_SHOCKER": {
      // Volume needs a full 20-session base; without it the stock is not a volume shock.
      if (volumes.length < 21 || volumes.length !== closes.length) return false;
      const base = mean(volumes.slice(-21, -1));
      const todayVol = volumes[volumes.length - 1];
      return base > 0 && todayVol >= VOLUME_SHOCK_MULTIPLE * base && last > closes[closes.length - 2];
    }
    case "GOLDEN_CROSSOVER": {
      const s50 = sma(closes, 50);
      const s200 = sma(closes, 200);
      return s50 !== null && s200 !== null && s50 >= s200;
    }
    case "OVERSOLD": {
      const r = rsi([...closes], 14);
      return r !== null && r <= OVERSOLD_RSI;
    }
    case "MOMENTUM_LEADERS": {
      const m = volAdjustedMomentum(closes);
      return m !== null && m >= MOMENTUM_LEADER_MIN;
    }
  }
}
