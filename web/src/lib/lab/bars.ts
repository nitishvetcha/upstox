// IST session helpers and N-minute resampling for NSE bars (pure).
import type { Candle } from "../types.ts";

const IST_MS = 5.5 * 3_600_000;
export const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
export const SESSION_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST
export const SQUARE_OFF_MIN = 15 * 60 + 15; // index options square off at 15:15

export function istMinute(timestamp: string): number {
  const d = new Date(Date.parse(timestamp) + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function istDate(timestamp: string): string {
  return new Date(Date.parse(timestamp) + IST_MS).toISOString().slice(0, 10);
}

// Groups 1-minute bars (any order) into N-minute candles aligned to 09:15 IST, one array per IST session, oldest first.
// Volume stays null when every minute in the bucket has none (indices), so a volume rule can fail closed.
export function resampleSessions(bars: Candle[], minutes: number): Candle[][] {
  const sorted = [...bars].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const buckets = new Map<string, { date: string; start: number; items: Candle[] }>();
  for (const bar of sorted) {
    const m = istMinute(bar.timestamp);
    if (m < SESSION_OPEN_MIN || m >= SESSION_CLOSE_MIN) continue;
    const start = SESSION_OPEN_MIN + Math.floor((m - SESSION_OPEN_MIN) / minutes) * minutes;
    const date = istDate(bar.timestamp);
    const key = `${date}|${start}`;
    const bucket = buckets.get(key) ?? { date, start, items: [] };
    bucket.items.push(bar);
    buckets.set(key, bucket);
  }
  const sessions = new Map<string, Candle[]>();
  for (const { date, start, items } of [...buckets.values()].sort((a, b) => a.start - b.start)) {
    const hh = String(Math.floor(start / 60)).padStart(2, "0");
    const mm = String(start % 60).padStart(2, "0");
    const volumes = items.map((c) => c.volume).filter((v): v is number => v !== null);
    const candle: Candle = {
      timestamp: `${date}T${hh}:${mm}:00+05:30`,
      open: items[0]!.open,
      high: Math.max(...items.map((c) => c.high)),
      low: Math.min(...items.map((c) => c.low)),
      close: items[items.length - 1]!.close,
      volume: volumes.length ? volumes.reduce((sum, v) => sum + v, 0) : null,
    };
    const list = sessions.get(date) ?? [];
    list.push(candle);
    sessions.set(date, list);
  }
  return [...sessions.keys()].sort().map((date) => sessions.get(date)!);
}

// Index spot bars carry no volume. The futures bar at the same timestamp supplies it; a spot bar with no match keeps null,
// so every volume rule fails closed on it.
export function withVolume(bars: Candle[], volumeBars: Candle[]): Candle[] {
  const volumeAt = new Map(volumeBars.map((c) => [c.timestamp, c.volume]));
  return bars.map((c) => ({ ...c, volume: volumeAt.get(c.timestamp) ?? null }));
}

// Session VWAP through bar `index`, from the bars that carry volume. Null until the first volume bar.
export function runningVwap(session: Candle[], index: number): number | null {
  let typicalVolume = 0;
  let volume = 0;
  for (let i = 0; i <= index && i < session.length; i++) {
    const c = session[i]!;
    if (c.volume === null) continue;
    typicalVolume += ((c.high + c.low + c.close) / 3) * c.volume;
    volume += c.volume;
  }
  return volume > 0 ? typicalVolume / volume : null;
}
