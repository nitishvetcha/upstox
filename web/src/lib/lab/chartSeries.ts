// Pure chart data for the lab intraday chart: EMA 9/21, session VWAP, RSI(14), volume and the price lines. No I/O, no React,
// so the client component and the tests share one set of numbers. Times are unix seconds; labels are always IST.
import type { Candle } from "../types.ts";

export interface Point { time: number; value: number }
export interface VolumeBar { time: number; value: number; color: string }
export interface OhlcBar { time: number; open: number; high: number; low: number; close: number }

// Relative volume at or above this is drawn with stronger colour (the scanner's breakout gate is 1.8x-2.2x).
export const STRONG_VOLUME_RATIO = 1.5;

const IST = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });

// "09:30 IST" for a unix-seconds time: every tick and crosshair label is Indian time, never UTC.
export function istLabel(unixSeconds: number): string {
  return `${IST.format(new Date(unixSeconds * 1000))} IST`;
}

// Day-only label for daily bars: "03 Dec".
const IST_DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short" });
export function istDayLabel(unixSeconds: number): string {
  return IST_DAY.format(new Date(unixSeconds * 1000));
}

export const toSeconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

// Start of the bar that contains a time, in unix seconds. Bars open on the minute grid of their own length.
export function barStart(unixSeconds: number, barMinutes: number): number {
  const step = barMinutes * 60;
  return Math.floor(unixSeconds / step) * step;
}

// EMA seeded the way the scanner seeds it: the mean of the first n closes, then the standard recursion. Before n closes the
// value is the running mean. Incremental, so one pass covers the whole session.
export function emaSeries(bars: Candle[], n: number): Point[] {
  const a = 2 / (n + 1);
  const out: Point[] = [];
  let sum = 0;
  let e = 0;
  bars.forEach((b, i) => {
    sum += b.close;
    if (i < n - 1) e = sum / (i + 1);
    else if (i === n - 1) e = sum / n;
    else e = b.close * a + e * (1 - a);
    out.push({ time: toSeconds(b.timestamp), value: e });
  });
  return out;
}

// Running session VWAP (typical price weighted by volume). Bars without volume produce no point.
export function vwapSeries(bars: Candle[]): Point[] {
  const out: Point[] = [];
  let pv = 0;
  let v = 0;
  for (const b of bars) {
    if (b.volume === null) continue;
    pv += ((b.high + b.low + b.close) / 3) * b.volume;
    v += b.volume;
    if (v > 0) out.push({ time: toSeconds(b.timestamp), value: pv / v });
  }
  return out;
}

// Wilder RSI(14) at each bar, using the closes seen so far (the same seeding the scanner uses). Null-free: the first bars
// get the RSI of the short window available, matching rsiLast in stocks.ts.
export function rsiSeries(bars: Candle[], n = 14): Point[] {
  const closes = bars.map((b) => b.close);
  const out: Point[] = [];
  for (let i = 1; i < closes.length; i++) {
    const span = Math.min(n, i);
    let ag = 0;
    let al = 0;
    for (let k = 1; k <= span; k++) {
      const d = closes[k]! - closes[k - 1]!;
      if (d >= 0) ag += d; else al -= d;
    }
    ag /= span;
    al /= span;
    for (let k = span + 1; k <= i; k++) {
      const d = closes[k]! - closes[k - 1]!;
      ag = (ag * (span - 1) + Math.max(d, 0)) / span;
      al = (al * (span - 1) + Math.max(-d, 0)) / span;
    }
    const rsi = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    out.push({ time: toSeconds(bars[i]!.timestamp), value: rsi });
  }
  return out;
}

// This bar's volume over the mean of the up to `lookback` bars before it. Null when either side has no volume.
export function volumeRatios(bars: Candle[], lookback = 20): (number | null)[] {
  return bars.map((b, i) => {
    if (b.volume === null) return null;
    const prior = bars.slice(Math.max(0, i - lookback), i).map((p) => p.volume);
    if (prior.length === 0 || prior.some((v) => v === null)) return null;
    const mean = (prior as number[]).reduce((s, v) => s + v, 0) / prior.length;
    return mean > 0 ? b.volume / mean : null;
  });
}

// Volume histogram: green on an up bar, red on a down bar, and the full colour at or above STRONG_VOLUME_RATIO.
export function volumeBars(bars: Candle[], lookback = 20): VolumeBar[] {
  const ratios = volumeRatios(bars, lookback);
  return bars.flatMap((b, i) => {
    if (b.volume === null) return [];
    const up = b.close >= b.open;
    const strong = (ratios[i] ?? 0) >= STRONG_VOLUME_RATIO;
    const color = up ? (strong ? "rgba(52,211,153,0.9)" : "rgba(52,211,153,0.35)") : strong ? "rgba(248,113,113,0.9)" : "rgba(248,113,113,0.35)";
    return [{ time: toSeconds(b.timestamp), value: b.volume, color }];
  });
}

// Which overlays a chart draws: intraday uses EMA 9/21 and session VWAP; daily uses EMA 20/50 (VWAP is not meaningful per day).
export interface MomentumConfig { fast: number; slow: number; vwap: boolean }
export const INTRADAY_MOMENTUM: MomentumConfig = { fast: 9, slow: 21, vwap: true };
export const DAILY_MOMENTUM: MomentumConfig = { fast: 20, slow: 50, vwap: false };

export interface MomentumSeries {
  ohlc: OhlcBar[];
  fastLabel: string;
  slowLabel: string;
  emaFast: Point[];
  emaSlow: Point[];
  vwap: Point[];
  rsi: Point[];
  volume: VolumeBar[];
  volumeRatio: (number | null)[];
}

export function momentumSeries(bars: Candle[], cfg: MomentumConfig = INTRADAY_MOMENTUM): MomentumSeries {
  return {
    ohlc: bars.map((b) => ({ time: toSeconds(b.timestamp), open: b.open, high: b.high, low: b.low, close: b.close })),
    fastLabel: `EMA${cfg.fast}`,
    slowLabel: `EMA${cfg.slow}`,
    emaFast: emaSeries(bars, cfg.fast),
    emaSlow: emaSeries(bars, cfg.slow),
    vwap: cfg.vwap ? vwapSeries(bars) : [],
    rsi: rsiSeries(bars),
    volume: volumeBars(bars),
    volumeRatio: volumeRatios(bars),
  };
}

const price = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(2));

// Live values for the bar at `index` (default: the newest bar): the compact legend above the chart.
export function momentumLegend(series: MomentumSeries, index = series.ohlc.length - 1): string {
  if (index < 0 || index >= series.ohlc.length) return "";
  const parts: string[] = [];
  const ef = series.emaFast[index];
  const es = series.emaSlow[index];
  const v = series.vwap.find((p) => p.time === series.ohlc[index]!.time);
  const r = series.rsi.find((p) => p.time === series.ohlc[index]!.time);
  const ratio = series.volumeRatio[index];
  if (ef) parts.push(`${series.fastLabel} ${price(ef.value)}`);
  if (es) parts.push(`${series.slowLabel} ${price(es.value)}`);
  if (v) parts.push(`VWAP ${price(v.value)}`);
  if (r) parts.push(`RSI ${Math.round(r.value)}`);
  if (ratio !== null && ratio !== undefined) parts.push(`Vol ${ratio.toFixed(1)}x`);
  return parts.join(" · ");
}

// Bars the chart shows for a view: today's completed bars, cut at the exit bar once the trade has closed.
export function visibleBars(bars: Candle[], exitTime: string | null, barMinutes: number): Candle[] {
  if (exitTime === null) return bars;
  const cut = barStart(toSeconds(exitTime), barMinutes);
  return bars.filter((b) => toSeconds(b.timestamp) <= cut);
}

export interface ChartLevel { price: number; color: string; title: string; axis: boolean }
export interface ChartMarker { time: number; kind: "ENTRY" | "EXIT"; side: "LONG" | "SHORT"; text: string }

export interface OptionLevels { entry: number; stop: number; trailStop: number | null; t1: number | null }
export interface UnderlyingLevels { entry: number; stop: number; t1: number; orHigh: number | null; orLow: number | null }

const LINE = { entry: "#60a5fa", stop: "#f87171", t1: "#34d399", or: "#a3a3a3" };

// Option view: premium levels in ₹. The Entry is the only line with an axis label that reads "Entry", so no duplicate.
export function optionLevelLines(l: OptionLevels): ChartLevel[] {
  return [
    { price: l.entry, color: LINE.entry, title: "Entry", axis: true },
    { price: l.trailStop ?? l.stop, color: LINE.stop, title: l.trailStop === null ? "Stop" : "Trail stop", axis: true },
    ...(l.t1 === null ? [] : [{ price: l.t1, color: LINE.t1, title: "T1", axis: true }]),
  ];
}

// Underlying view: index levels. Entry, stop and T1 carry the axis labels; OR High and OR Low are drawn without them.
export function underlyingLevelLines(l: UnderlyingLevels): ChartLevel[] {
  return [
    { price: l.entry, color: LINE.entry, title: "Entry (underlying)", axis: true },
    { price: l.stop, color: LINE.stop, title: "Stop (underlying)", axis: true },
    { price: l.t1, color: LINE.t1, title: "T1 (underlying)", axis: true },
    ...(l.orHigh === null ? [] : [{ price: l.orHigh, color: LINE.or, title: "OR High", axis: false }]),
    ...(l.orLow === null ? [] : [{ price: l.orLow, color: LINE.or, title: "OR Low", axis: false }]),
  ];
}

// Entry and exit markers on the bar they belong to: the entry on the signal bar, the exit on the bar that closed the trade.
export function chartMarkers(opts: { side: "LONG" | "SHORT"; signalTime: string; exitTime: string | null; barMinutes: number; text: string }): ChartMarker[] {
  const markers: ChartMarker[] = [{ time: barStart(toSeconds(opts.signalTime), opts.barMinutes), kind: "ENTRY", side: opts.side, text: opts.text }];
  if (opts.exitTime !== null) {
    markers.push({ time: barStart(toSeconds(opts.exitTime), opts.barMinutes), kind: "EXIT", side: opts.side, text: "Exit" });
  }
  return markers;
}
