// Plain-English reading of a long-term result for the cards. Pure and client-safe; it never changes a calculation.
import type { LongTermResult } from "./services/longTermEvaluator.ts";

type Result = Pick<LongTermResult, "technicals" | "valuation" | "subscores">;

const r0 = (n: number) => Math.round(n).toLocaleString("en-IN");
const r2 = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// "1–3 Months (Short Positional)" -> "1–3 Months · Short Positional"
export function horizonDisplay(label: string): string {
  return label.replace(" (", " · ").replace(/\)$/, "");
}

// LTP position relative to the buy zone, as a short phrase for the header.
export function zonePosition(ltp: number | null, zone: { low: number; high: number } | null): string | null {
  if (ltp == null || zone == null) return null;
  if (ltp > zone.high) return `${(((ltp - zone.high) / zone.high) * 100).toFixed(0)}% above Buy Zone`;
  if (ltp < zone.low) return `${(((zone.low - ltp) / zone.low) * 100).toFixed(0)}% below Buy Zone`;
  return "inside Buy Zone";
}

// The instruction, from LTP against the buy zone (50/200 DMA band).
export function entryAction(ltp: number | null, zone: { low: number; high: number } | null): string {
  if (zone == null) return "Buy zone unavailable: not enough price history yet. Review again after more sessions.";
  if (ltp == null) return `Wait for a dip to ₹${r0(zone.low)} – ₹${r0(zone.high)}.`;
  if (ltp > zone.high * 1.05) return `Wait for dip to ₹${r0(zone.low)} – ₹${r0(zone.high)}`;
  if (ltp > zone.high) return `Close to Buy Zone: start small, accumulate fully on a dip to ₹${r0(zone.high)}`;
  if (ltp >= zone.low) return "In Buy Zone — accumulate now";
  return "Below Buy Zone: trend is weakening. Confirm the structure before adding.";
}

// Two stop levels, each labelled, so the structural floor is never mistaken for the current stop.
export function stopLevels(ltp: number | null, atr14: number | null, sma200: number | null) {
  const volatilityStop = ltp != null && atr14 != null ? ltp - 2 * atr14 : null;
  return {
    volatilityStop: volatilityStop == null ? null : Math.round(volatilityStop * 100) / 100,
    volatilityLabel: "Current-Price SL (2×ATR)",
    structuralFloor: sma200,
    structuralLabel: "Structural Floor (200 DMA)",
    format: (n: number | null) => (n == null ? "—" : `₹${r2(n)}`),
  };
}

// Up to three plain-English reasons for the verdict, most important first.
export function whyBullets(r: Result): string[] {
  const out: string[] = [];
  const { pe, sectorPe } = r.valuation;
  if (pe != null && sectorPe != null && sectorPe > 0) {
    out.push(pe > sectorPe * 1.2
      ? `Expensive vs. sector (P/E ${pe} vs ${sectorPe})`
      : `Fairly priced vs. sector (P/E ${pe} vs ${sectorPe})`);
  }
  const f = r.subscores.fundamentals;
  if (f == null) out.push("Fundamentals not available, so the horizon rests on price trend alone");
  else out.push(f >= 30 ? `Strong fundamentals (${f}/48: ROE, growth, cash flow)` : `Weak fundamentals (${f}/48: ROE, growth, cash flow)`);
  const { ltp, sma200 } = r.technicals;
  if (ltp != null && sma200 != null) {
    out.push(ltp >= sma200 ? "Trend is above the 200-day average (uptrend)" : "Trend is below the 200-day average (downtrend)");
  }
  return out.slice(0, 3);
}
