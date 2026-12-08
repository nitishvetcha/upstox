// Chart choice, levels and markers for a saved pick. Pure: the chart component and the tests share these.
import type { SavedPick } from "./savedPicks.ts";
import { holdTypeOf } from "./savedPickDisplay.ts";
import { istDay } from "./savedPickFilter.ts";
import { chartMarkers, type ChartLevel, type ChartMarker } from "./lab/chartSeries.ts";

export type SavedChartMode = "INTRADAY" | "DAILY" | "NONE";

// Which chart a saved pick gets. Intraday stock picks use 5-minute bars; swing, positional and runner stock picks use daily
// bars. Option premiums and MCX have no chart: the option contract key is not stored on a saved pick, and MCX has no feed here.
export function chartModeFor(p: Pick<SavedPick, "instrument" | "instrumentType" | "note">): SavedChartMode {
  if (p.instrumentType !== "STOCK") return "NONE";
  const hold = holdTypeOf(p);
  if (hold === "INTRADAY") return "INTRADAY";
  if (hold === "SWING" || hold === "POSITIONAL" || hold === "RUNNER") return "DAILY";
  return "NONE";
}

// Entry, Stop and T1 from the pick itself. A missing level is left off rather than guessed.
export function pickLevels(p: Pick<SavedPick, "entry" | "stopLoss" | "targets">): ChartLevel[] {
  const out: ChartLevel[] = [];
  if (p.entry != null) out.push({ price: p.entry, color: "#60a5fa", title: "Entry", axis: true });
  if (p.stopLoss != null) out.push({ price: p.stopLoss, color: "#f87171", title: "Stop", axis: true });
  const t1 = p.targets?.[0];
  if (t1 != null) out.push({ price: t1, color: "#34d399", title: "T1", axis: true });
  return out;
}

// The entry marker sits on the bar it belongs to. Daily bars are stamped 15:30 IST on their date, so the marker uses that stamp.
export function pickMarkers(p: Pick<SavedPick, "savedAt" | "entryDate" | "direction">, mode: SavedChartMode): ChartMarker[] {
  const side = p.direction === "SHORT" ? "SHORT" : "LONG";
  if (mode === "INTRADAY") {
    return chartMarkers({ side, signalTime: p.savedAt, exitTime: null, barMinutes: 5, text: "Saved" });
  }
  const day = p.entryDate ?? istDay(new Date(p.savedAt));
  return [{ time: Math.floor(Date.parse(`${day}T15:30:00+05:30`) / 1000), kind: "ENTRY", side, text: "Saved" }];
}
